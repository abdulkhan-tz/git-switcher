import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { githubRepoUrl, MATRIX_CONCURRENCY, PromotionStore, PromotionWorker, Registry, SettingsStore, StageMatrix, createPromotion, type Comparison } from '../src/index.js';
import { makeFixture } from './fixture.js';
import { FakeGitHub } from './fakeGithub.js';

const STAGES = ['develop', 'qa', 'stage', 'main'];
const base = { main: ['a'], stage: ['a'], qa: ['a', 'hotfix'], develop: ['a', 'b', 'c'] };

async function setup(branches: Record<string, string[]> = base) {
  const dir = mkdtempSync(join(tmpdir(), 'git-tidy-matrix-'));
  const registry = new Registry(join(dir, 'repos.json'));
  const api = await registry.add(makeFixture().work, { name: 'api' });
  registry.setPipeline('api', { stages: STAGES });
  const github = new FakeGitHub(branches);
  const settings = new SettingsStore(join(dir, 'settings.json'));
  const worker = new PromotionWorker({ store: new PromotionStore(join(dir, 'promotions.json')), registry, github, settings, lockFile: join(dir, 'worker.lock'), intervalMs: 3_600_000 });
  return { dir, registry, api, github, worker, matrix: new StageMatrix({ registry, github }) };
}

const compares = (g: FakeGitHub) => g.calls.filter((c) => c === 'compare').length;
const flush = () => new Promise((r) => setTimeout(r, 20));

describe('single-step promotion', () => {
  it('creates only the step out of --from, and needs a stage', async () => {
    const { registry } = await setup();
    const r = registry.find('api')!;
    expect(createPromotion(r, { from: 'qa', single: true }).steps.map((s) => `${s.from}→${s.to}`)).toEqual(['qa→stage']);
    expect(() => createPromotion(r, { single: true })).toThrow(/needs a stage/);
    expect(() => createPromotion(r, { from: 'main', single: true })).toThrow(/last stage/);
  });

  it('is done once its one PR is merged', async () => {
    const { worker, github } = await setup();
    const p = await worker.startPromotion('api', { from: 'develop', single: true });
    expect(p.steps.map((s) => s.status)).toEqual(['open']);
    github.merge(1);
    await worker.tick();
    expect(worker.store.get(p.id)!.status).toBe('done');
    expect(github.prs).toHaveLength(1);
  });
});

describe('stage matrix', () => {
  it('starts uncompared, then reports commits waiting and reverse drift per step', async () => {
    const { matrix } = await setup();
    expect(matrix.isStale()).toBe(true);
    expect(matrix.snapshot().rows[0]!.steps.map((s) => s.ahead)).toEqual([null, null, null]);
    const snap = await matrix.refresh();
    expect(snap.rows[0]).toMatchObject({ repoName: 'api', stages: STAGES });
    expect(snap.rows[0]!.steps.map((s) => [s.from, s.to, s.ahead, s.behind])).toEqual([
      ['develop', 'qa', 2, 1],
      ['qa', 'stage', 1, 0],
      ['stage', 'main', 0, 0],
    ]);
    expect(snap.checkedAt).not.toBeNull();
    expect(snap.refreshing).toBe(false);
    expect(matrix.isStale()).toBe(false);
  });

  it('a missing branch fails only the steps that touch it', async () => {
    const { matrix } = await setup({ main: ['a'], qa: ['a'], develop: ['a', 'b'] });
    const steps = (await matrix.refresh()).rows[0]!.steps;
    expect(steps[0]).toMatchObject({ ahead: 1 });
    expect(steps[1]!.ahead).toBeNull();
    expect(steps[1]!.error).toMatch(/stage not found/);
    expect(steps[2]!.error).toMatch(/stage not found/);
  });

  it('overlapping full refreshes share one pass', async () => {
    const { matrix, github } = await setup();
    const [a, b] = await Promise.all([matrix.refresh(), matrix.refresh()]);
    expect(a).toBe(b);
    expect(compares(github)).toBe(3);
    expect(github.calls.filter((c) => c === 'repoSlug')).toHaveLength(1);
  });

  it(`runs at most ${MATRIX_CONCURRENCY} comparisons at a time`, async () => {
    const { registry, github, matrix } = await setup();
    for (const name of ['web', 'docs']) {
      await registry.add(makeFixture().work, { name });
      registry.setPipeline(name, { stages: STAGES });
    }
    let now = 0;
    let peak = 0;
    const real = github.compare.bind(github);
    github.compare = async (...args): Promise<Comparison> => {
      peak = Math.max(peak, ++now);
      await new Promise((r) => setTimeout(r, 5));
      now--;
      return real(...args);
    };
    await matrix.refresh();
    expect(compares(github)).toBe(9);
    expect(peak).toBe(MATRIX_CONCURRENCY);
  });

  it('refreshes one repo without touching the others or the full-check time', async () => {
    const { registry, github, matrix } = await setup();
    const web = await registry.add(makeFixture().work, { name: 'web' });
    registry.setPipeline('web', { stages: ['develop', 'main'] });
    const snap = await matrix.refresh({ repoIds: [web.id] });
    expect(compares(github)).toBe(1);
    expect(snap.checkedAt).toBeNull();
    expect(snap.rows.find((r) => r.repoName === 'api')!.steps[0]!.ahead).toBeNull();
    expect(snap.rows.find((r) => r.repoName === 'web')!.steps[0]!.ahead).toBe(2);
  });

  it('drops a repo whose pipeline was cleared', async () => {
    const { registry, matrix } = await setup();
    await matrix.refresh();
    registry.setPipeline('api', null);
    expect(matrix.snapshot().rows).toEqual([]);
  });
});

describe('repo links', () => {
  it('reads owner/repo from every GitHub remote form and drops embedded credentials', () => {
    const want = 'https://github.com/acme/api';
    for (const remote of ['https://github.com/acme/api.git', 'https://github.com/acme/api', 'https://user:ghp_secret@github.com/acme/api.git', 'git@github.com:acme/api.git', 'ssh://git@github.com/acme/api', 'https://github.com/acme/api/\n']) {
      expect(githubRepoUrl(remote)).toBe(want);
    }
    expect(githubRepoUrl('https://github.com/acme/my.repo-1.git')).toBe('https://github.com/acme/my.repo-1');
    for (const remote of ['/tmp/local/origin.git', 'https://gitlab.com/acme/api.git', 'https://github.com/acme', 'https://evil.example/github.com/acme/api', '']) {
      expect(githubRepoUrl(remote)).toBeNull();
    }
  });

  it('rows carry the GitHub page once loaded, without any GitHub call; a non-GitHub remote has none', async () => {
    const { registry, matrix, github, api } = await setup();
    const web = await registry.add(makeFixture().work, { name: 'web' });
    registry.setPipeline('web', { stages: STAGES });
    execFileSync('git', ['remote', 'set-url', 'origin', 'https://someone:ghp_secret@github.com/acme/api.git'], { cwd: api.path });
    expect(matrix.snapshot().rows[0]!.url).toBeUndefined();
    await matrix.loadUrls();
    const rows = matrix.snapshot().rows;
    expect(rows.find((r) => r.repoId === api.id)!.url).toBe('https://github.com/acme/api');
    expect(rows.find((r) => r.repoId === web.id)!.url).toBeUndefined();
    expect(JSON.stringify(rows)).not.toContain('ghp_secret');
    expect(github.calls).toEqual([]);
  });
});

describe('worker and matrix', () => {
  it('a stale snapshot is returned at once and refreshed in the background', async () => {
    const { worker, github } = await setup();
    const real = github.compare.bind(github);
    github.compare = async (...args): Promise<Comparison> => (await new Promise((r) => setTimeout(r, 300)), real(...args)); // GitHub is slower than a local git call
    const first = await worker.matrixSnapshot();
    expect(first.refreshing).toBe(true);
    expect(first.rows[0]!.steps[0]!.ahead).toBeNull();
    await worker.matrix.refresh();
    expect((await worker.matrixSnapshot())).toMatchObject({ refreshing: false });
    expect((await worker.matrixSnapshot()).rows[0]!.steps[0]!.ahead).toBe(2);
  });

  it("re-compares a repo's row when its promotion moves", async () => {
    const { worker, github } = await setup();
    await worker.refreshMatrix();
    await worker.startPromotion('api', { from: 'develop', single: true });
    github.merge(1);
    await worker.tick();
    await flush();
    expect(worker.matrix.snapshot().rows[0]!.steps[0]!.ahead).toBe(0);
  });

  it('makes no comparisons while checks are off', async () => {
    const { worker, github } = await setup();
    worker.setChecksEnabled(false);
    expect((await worker.matrixSnapshot()).refreshing).toBe(false);
    await expect(worker.refreshMatrix()).rejects.toThrow(/checks are off/);
    await flush();
    expect(github.calls).toEqual([]);
  });
});
