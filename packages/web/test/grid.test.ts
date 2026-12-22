import { describe, expect, it } from 'vitest';
import type { MatrixRow, MatrixStep, Promotion, PromotionStep } from '@tidy/core';
import { ago, buildGrid } from '../src/grid.js';

const STAGES = ['dev', 'qa', 'stage', 'prod'];
const step = (from: string, to: string, ahead: number | null, extra: Partial<MatrixStep> = {}): MatrixStep => ({ from, to, ahead, behind: ahead === null ? null : 0, checkedAt: 't', ...extra });
const row = (repoId: string, steps: MatrixStep[], stages = STAGES): MatrixRow => ({ repoId, repoName: repoId, stages, keepInSync: false, steps });
const promo = (repoId: string, steps: Partial<PromotionStep>[], status: Promotion['status'] = 'running'): Promotion => ({
  id: 'p1', repoId, repoName: repoId, repoPath: '/x', status, createdAt: 't', updatedAt: 't',
  steps: steps.map((s) => ({ from: 'dev', to: 'qa', status: 'pending', autoMerge: false, updatedAt: 't', ...s })),
});
const api = row('api', [step('dev', 'qa', 12), step('qa', 'stage', 0, { behind: 3 }), step('stage', 'prod', null)]);
const kinds = (g: ReturnType<typeof buildGrid>, repoId: string) => g.rows.find((r) => r.repoId === repoId)!.cells.map((c) => c.kind);

describe('buildGrid', () => {
  it('shows commits waiting, in sync, not compared, and nothing for the last stage', () => {
    const g = buildGrid([api], [], []);
    expect(g.columns).toEqual([{ stage: 'dev', label: 'dev' }, { stage: 'qa', label: 'qa' }, { stage: 'stage', label: 'stage' }, { stage: null, label: 'prod' }]);
    expect(kinds(g, 'api')).toEqual(['syncable', 'synced', 'loading', 'end']);
    expect(g.rows[0]!.cells[3]!.label).toBeUndefined();
    expect(g.rows[0]!.cells[0]).toMatchObject({ ahead: 12, to: 'qa' });
    expect(g.rows[0]!.cells[1]).toMatchObject({ ahead: 0, behind: 3 });
    expect(g.syncable).toEqual([['api'], [], [], []]);
  });

  it('a failed comparison is an error cell with no sync', () => {
    const g = buildGrid([row('api', [step('dev', 'qa', null, { error: 'HTTP 404' }), step('qa', 'stage', 2), step('stage', 'prod', 0)])], [], []);
    expect(kinds(g, 'api')).toEqual(['error', 'syncable', 'synced', 'end']);
    expect(g.rows[0]!.cells[0]!.error).toBe('HTTP 404');
    expect(g.syncable[0]).toEqual([]);
  });

  it('a running promotion shows its open PR; its queued steps are busy; other steps and repos stay syncable', () => {
    const rows = [row('api', [step('dev', 'qa', 12), step('qa', 'stage', 4), step('stage', 'prod', 3)]), row('web', [step('dev', 'qa', 1), step('qa', 'stage', 0), step('stage', 'prod', 0)])];
    const chain = promo('api', [{ status: 'open', pr: { number: 48, url: 'u' } }, { from: 'qa', to: 'stage' }]);
    const g = buildGrid(rows, [chain], []);
    expect(kinds(g, 'api')).toEqual(['pr', 'busy', 'syncable', 'end']);
    expect(g.rows[0]!.cells[0]!.pr).toEqual({ number: 48, url: 'u' });
    expect(g.syncable).toEqual([['web'], [], ['api'], []]);
  });

  it('two single-step promotions of one repo each show their own PR', () => {
    const rows = [row('api', [step('dev', 'qa', 12), step('qa', 'stage', 4), step('stage', 'prod', 0)])];
    const a = promo('api', [{ status: 'open', pr: { number: 1, url: 'a' } }]);
    const b = { ...promo('api', [{ from: 'qa', to: 'stage', status: 'open', pr: { number: 2, url: 'b' } }]), id: 'p2' };
    expect(buildGrid(rows, [a, b], []).rows[0]!.cells.map((c) => c.pr?.number)).toEqual([1, 2, undefined, undefined]);
  });

  it('a stopped or finished promotion blocks nothing', () => {
    const g = buildGrid([api], [promo('api', [{ status: 'open', pr: { number: 48, url: 'u' } }], 'stopped')], []);
    expect(kinds(g, 'api')[0]).toBe('syncable');
  });

  it('different last stages share one end column that names each repo\'s destination', () => {
    const d = (n: string) => `deploy/${n}`;
    const recon = row('recon', [step(d('dev'), d('qa'), 1), step(d('qa'), d('prod-eks'), 0)], [d('dev'), d('qa'), d('prod-eks')]);
    const efiling = row('efiling', [step(d('dev'), d('qa'), 0), step(d('qa'), d('production'), 2)], [d('dev'), d('qa'), d('production')]);
    const g = buildGrid([recon, efiling], [], []);
    expect(g.columns).toEqual([{ stage: 'deploy/dev', label: 'dev' }, { stage: 'deploy/qa', label: 'qa' }, { stage: null, label: 'prod-eks / production' }]);
    expect(g.rows.map((r) => [r.repoId, r.cells[2]])).toEqual([['efiling', { kind: 'end', label: 'production' }], ['recon', { kind: 'end', label: 'prod-eks' }]]);
    expect(g.syncable).toEqual([['recon'], ['efiling'], []]);
  });

  it('a repo with its own stages gets its own column and blanks elsewhere; no shared prefix, no shortening', () => {
    const ops = row('ops', [step('deploy/master', 'deploy/live', 2)], ['deploy/master', 'deploy/live']);
    const g = buildGrid([ops, api], [], []);
    expect(g.columns.map((c) => c.label)).toEqual(['dev', 'qa', 'stage', 'deploy/master', 'deploy/live / prod']);
    expect(kinds(g, 'ops')).toEqual(['blank', 'blank', 'blank', 'syncable', 'end']);
    expect(g.syncable[3]).toEqual(['ops']);
  });

  it('a stage that ends one pipeline but continues another stays a normal column', () => {
    const short = row('short', [step('dev', 'qa', 1)], ['dev', 'qa']);
    const g = buildGrid([api, short], [], []);
    expect(kinds(g, 'short')).toEqual(['syncable', 'blank', 'blank', 'end']);
    expect(g.rows.find((r) => r.repoId === 'short')!.cells[3]!.label).toBe('qa');
  });

  it('type is the smallest group; rows sort by type then name, ungrouped last', () => {
    const rows = ['zeta', 'beta', 'alpha', 'loose'].map((id) => row(id, [step('dev', 'qa', 0)], ['dev', 'qa']));
    const groups = [{ name: 'all', repoIds: ['zeta', 'alpha', 'beta'] }, { name: 'AO', repoIds: ['zeta', 'alpha'] }, { name: 'FE', repoIds: ['beta'] }];
    const g = buildGrid(rows, [], groups);
    expect(g.rows.map((r) => [r.type, r.repoId])).toEqual([['AO', 'alpha'], ['AO', 'zeta'], ['FE', 'beta'], ['', 'loose']]);
  });

  it('carries the keep-in-sync flag onto the row', () => {
    expect(buildGrid([{ ...api, keepInSync: true }], [], []).rows[0]!.keepInSync).toBe(true);
    expect(buildGrid([api], [], []).rows[0]!.keepInSync).toBe(false);
  });

  it('while checks are off, uncompared cells are unknown rather than loading; compared ones keep their numbers', () => {
    const g = buildGrid([api], [], [], true);
    expect(kinds(g, 'api')).toEqual(['syncable', 'synced', 'unknown', 'end']);
    expect(g.syncable).toEqual([['api'], [], [], []]);
  });

  it('links a repo to its pull requests page when its GitHub page is known', () => {
    expect(buildGrid([{ ...api, url: 'https://github.com/acme/api' }], [], []).rows[0]!.pullsUrl).toBe('https://github.com/acme/api/pulls');
    expect(buildGrid([api], [], []).rows[0]!.pullsUrl).toBeUndefined();
  });

  it('no rows: no columns', () => {
    expect(buildGrid([], [], [])).toEqual({ columns: [], rows: [], syncable: [] });
  });
});

describe('ago', () => {
  it('words the age of the comparison', () => {
    const now = Date.parse('2026-12-22T10:00:00Z');
    expect(ago(null, now)).toBe('not compared yet');
    expect(ago('2026-12-22T09:59:40Z', now)).toBe('compared just now');
    expect(ago('2026-12-22T09:57:00Z', now)).toBe('compared 3 min ago');
    expect(ago('2026-12-22T07:30:00Z', now)).toBe('compared 2 h ago');
  });
});
