import { describe, expect, it } from 'vitest';
import type { MatrixRow, MatrixStep, Promotion, PromotionStep } from '@tidy/core';
import { ago, buildGrid } from '../src/grid.js';

const STAGES = ['dev', 'qa', 'stage', 'prod'];
const step = (from: string, to: string, ahead: number | null, extra: Partial<MatrixStep> = {}): MatrixStep => ({ from, to, ahead, behind: ahead === null ? null : 0, checkedAt: 't', ...extra });
const row = (repoId: string, steps: MatrixStep[], stages = STAGES): MatrixRow => ({ repoId, repoName: repoId, stages, steps });
const promo = (repoId: string, steps: Partial<PromotionStep>[], status: Promotion['status'] = 'running'): Promotion => ({
  id: 'p1', repoId, repoName: repoId, repoPath: '/x', status, createdAt: 't', updatedAt: 't',
  steps: steps.map((s) => ({ from: 'dev', to: 'qa', status: 'pending', autoMerge: false, updatedAt: 't', ...s })),
});
const api = row('api', [step('dev', 'qa', 12), step('qa', 'stage', 0, { behind: 3 }), step('stage', 'prod', null)]);
const kinds = (g: ReturnType<typeof buildGrid>, repoId: string) => g.rows.find((r) => r.repoId === repoId)!.cells.map((c) => c.kind);

describe('buildGrid', () => {
  it('shows commits waiting, in sync, not compared, and nothing for the last stage', () => {
    const g = buildGrid([api], [], []);
    expect(g.columns).toEqual(STAGES);
    expect(kinds(g, 'api')).toEqual(['syncable', 'synced', 'loading', 'blank']);
    expect(g.rows[0]!.cells[0]).toMatchObject({ ahead: 12, to: 'qa' });
    expect(g.rows[0]!.cells[1]).toMatchObject({ ahead: 0, behind: 3 });
    expect(g.syncable).toEqual([['api'], [], [], []]);
  });

  it('a failed comparison is an error cell with no sync', () => {
    const g = buildGrid([row('api', [step('dev', 'qa', null, { error: 'HTTP 404' }), step('qa', 'stage', 2), step('stage', 'prod', 0)])], [], []);
    expect(kinds(g, 'api')).toEqual(['error', 'syncable', 'synced', 'blank']);
    expect(g.rows[0]!.cells[0]!.error).toBe('HTTP 404');
    expect(g.syncable[0]).toEqual([]);
  });

  it('a running promotion shows its open PR and blocks other syncs for that repo only', () => {
    const rows = [row('api', [step('dev', 'qa', 12), step('qa', 'stage', 4), step('stage', 'prod', 0)]), row('web', [step('dev', 'qa', 1), step('qa', 'stage', 0), step('stage', 'prod', 0)])];
    const g = buildGrid(rows, [promo('api', [{ status: 'open', pr: { number: 48, url: 'u' } }])], []);
    expect(kinds(g, 'api')).toEqual(['pr', 'busy', 'synced', 'blank']);
    expect(g.rows[0]!.cells[0]!.pr).toEqual({ number: 48, url: 'u' });
    expect(g.syncable).toEqual([['web'], [], [], []]);
  });

  it('a stopped or finished promotion blocks nothing', () => {
    const g = buildGrid([api], [promo('api', [{ status: 'open', pr: { number: 48, url: 'u' } }], 'stopped')], []);
    expect(kinds(g, 'api')[0]).toBe('syncable');
  });

  it('columns are the union of pipelines; a repo without a stage gets a blank there', () => {
    const ops = row('ops', [step('master', 'prod', 2)], ['master', 'prod']);
    const g = buildGrid([ops, api], [], []);
    expect(g.columns).toEqual(['dev', 'qa', 'stage', 'prod', 'master']);
    expect(kinds(g, 'ops')).toEqual(['blank', 'blank', 'blank', 'blank', 'syncable']);
    expect(g.syncable[4]).toEqual(['ops']);
  });

  it('types come from groups; rows sort by type then name, ungrouped last', () => {
    const rows = ['zeta', 'beta', 'alpha', 'loose'].map((id) => row(id, [step('dev', 'qa', 0)], ['dev', 'qa']));
    const groups = [{ name: 'AO', repoIds: ['zeta', 'alpha'] }, { name: 'FE', repoIds: ['beta', 'alpha'] }];
    const g = buildGrid(rows, [], groups);
    expect(g.rows.map((r) => [r.type, r.repoId])).toEqual([['AO', 'zeta'], ['AO, FE', 'alpha'], ['FE', 'beta'], ['', 'loose']]);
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
