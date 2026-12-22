import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AUTO_SYNC_INTERVAL_MS, PromotionStore, PromotionWorker, Registry, RegistryError, SettingsStore } from '../src/index.js';
import { makeFixture } from './fixture.js';
import { FakeGitHub } from './fakeGithub.js';

const STAGES = ['develop', 'qa', 'stage', 'main'];

async function setup(branches: Record<string, string[]>, keep = true) {
  const dir = mkdtempSync(join(tmpdir(), 'git-tidy-auto-'));
  const registry = new Registry(join(dir, 'repos.json'));
  await registry.add(makeFixture().work, { name: 'api' });
  registry.setPipeline('api', { stages: STAGES });
  if (keep) registry.setKeepInSync('api', true);
  const github = new FakeGitHub(branches);
  let clock = Date.parse('2026-12-22T10:00:00Z');
  const worker = new PromotionWorker({
    store: new PromotionStore(join(dir, 'promotions.json')), registry, github, settings: new SettingsStore(join(dir, 'settings.json')),
    lockFile: join(dir, 'worker.lock'), intervalMs: 3_600_000, now: () => new Date(clock),
  });
  return { registry, github, worker, advance: (ms: number) => (clock += ms) };
}

const waiting = { main: ['a'], stage: ['a'], qa: ['a'], develop: ['a', 'b'] };
const steps = (ps: { steps: { from: string; to: string }[] }[]) => ps.map((p) => p.steps.map((s) => `${s.from}→${s.to}`).join(','));
const compares = (g: FakeGitHub) => g.calls.filter((c) => c === 'compare').length;

describe('keep-in-sync flag', () => {
  it('is set, cleared, kept across a stage edit, and needs a pipeline', async () => {
    const { registry } = await setup(waiting, false);
    expect(registry.setKeepInSync('api', true).pipeline).toEqual({ stages: STAGES, keepInSync: true });
    expect(registry.setPipeline('api', { stages: ['develop', 'qa', 'main'], autoMerge: ['develop→qa'] }).pipeline).toEqual({ stages: ['develop', 'qa', 'main'], autoMerge: ['develop→qa'], keepInSync: true });
    expect(registry.setKeepInSync('api', false).pipeline!.keepInSync).toBeUndefined();
    registry.setPipeline('api', null);
    expect(() => registry.setKeepInSync('api', true)).toThrow(RegistryError);
  });
});

describe('auto-sync', () => {
  it('opens a PR for every waiting step at once, except the one into the last stage', async () => {
    const { worker, github } = await setup({ main: ['a'], stage: ['a', 's'], qa: ['a', 's', 'q'], develop: ['a', 's', 'q', 'd'] });
    expect(steps(await worker.autoSync())).toEqual(['develop→qa', 'qa→stage']);
    expect(github.prs.map((p) => `${p.head}→${p.base}`)).toEqual(['develop→qa', 'qa→stage']);
    expect(await worker.autoSync()).toEqual([]); // both still open: nothing new
    expect(github.prs).toHaveLength(2);
  });

  it('opens the next step once the first PR is merged', async () => {
    const { worker, github } = await setup(waiting);
    expect(steps(await worker.autoSync())).toEqual(['develop→qa']);
    github.merge(1);
    await worker.tick();
    expect(steps(await worker.autoSync())).toEqual(['qa→stage']);
    expect(github.prs).toHaveLength(2);
  });

  it('only the given repos when asked', async () => {
    const { worker, registry } = await setup(waiting);
    const web = await registry.add(makeFixture().work, { name: 'web' });
    registry.setPipeline('web', { stages: STAGES });
    registry.setKeepInSync('web', true);
    expect((await worker.autoSync({ repoIds: [web.id] })).map((p) => p.repoName)).toEqual(['web']);
  });

  it('a manual sync of another step runs beside it; the same step is refused', async () => {
    const { worker } = await setup({ main: ['a'], stage: ['a'], qa: ['a', 'q'], develop: ['a', 'q', 'd'] });
    await worker.startPromotion('api', { from: 'develop', single: true });
    expect((await worker.startPromotion('api', { from: 'qa', single: true })).status).toBe('running');
    await expect(worker.startPromotion('api', { from: 'develop', single: true })).rejects.toThrow(/already has a running promotion/);
    await expect(worker.startPromotion('api')).rejects.toThrow(/already has a running promotion/);
  });

  it('never opens the step into the last stage', async () => {
    const { worker, github } = await setup({ main: ['a'], stage: ['a', 'b'], qa: ['a', 'b'], develop: ['a', 'b'] });
    expect(await worker.autoSync()).toEqual([]);
    expect(github.prs).toEqual([]);
  });

  it('does nothing for a repo that is switched off, and compares only switched-on repos', async () => {
    const { worker, github, registry } = await setup(waiting, false);
    expect(await worker.autoSync()).toEqual([]);
    expect(github.calls).toEqual([]);
    await registry.add(makeFixture().work, { name: 'web' });
    registry.setPipeline('web', { stages: STAGES });
    registry.setKeepInSync('web', true);
    await worker.autoSync();
    await new Promise((r) => setTimeout(r, 20));
    // web's three steps, the engine's own check when opening its PR, and web's row refresh after that.
    expect(compares(github)).toBe(3 + 1 + 3);
    const rows = worker.matrix.snapshot().rows;
    expect(rows.find((r) => r.repoName === 'api')!.steps.map((s) => s.ahead)).toEqual([null, null, null]);
    expect(rows.find((r) => r.repoName === 'web')).toMatchObject({ keepInSync: true });
    expect(worker.store.list().map((p) => p.repoName)).toEqual(['web']);
  });

  it('does not open another promotion after one was stopped or failed', async () => {
    const { worker, github } = await setup(waiting);
    const [p] = await worker.autoSync();
    worker.stopPromotion(p!.id);
    expect(await worker.autoSync()).toEqual([]);
    worker.deletePromotion(p!.id);
    github.close(1);
    github.failNext.findOpenPr = 'boom';
    const [failed] = await worker.autoSync();
    expect(failed!.status).toBe('failed');
    expect(await worker.autoSync()).toEqual([]);
    expect(worker.store.list()).toHaveLength(1);
  });

  it('makes no GitHub calls while checks are off', async () => {
    const { worker, github } = await setup(waiting);
    worker.setChecksEnabled(false);
    expect(await worker.autoSync()).toEqual([]);
    expect(github.calls).toEqual([]);
  });

  it('runs from the polling process only, on the first tick and then every interval', async () => {
    const { worker, github, advance } = await setup(waiting);
    await worker.tick(); // not the lock owner: no auto-sync
    expect(github.prs).toEqual([]);
    expect(worker.start()).toBe(true);
    await worker.tick();
    expect(github.prs).toHaveLength(1);
    github.merge(1);
    await worker.tick(); // promotion done, but the next pass is not due yet
    expect(github.prs).toHaveLength(1);
    advance(AUTO_SYNC_INTERVAL_MS);
    await worker.tick();
    expect(github.prs).toHaveLength(2);
    worker.stop();
  });
});
