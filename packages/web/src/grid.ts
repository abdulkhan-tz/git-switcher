import type { Group, MatrixRow, Promotion } from '@tidy/core';

/**
 * What one grid cell shows. The cell in stage column S describes the step S → next stage:
 * blank (no such step), loading (not compared yet), synced (nothing waiting), syncable (commits
 * waiting, Sync allowed), pr (its PR is open in a running promotion), busy (commits waiting but
 * the repo is promoting another step), error (comparison failed).
 */
export type CellKind = 'blank' | 'loading' | 'synced' | 'syncable' | 'pr' | 'busy' | 'error';

export interface Cell {
  kind: CellKind;
  /** The stage this cell's step promotes into. */
  to?: string;
  ahead?: number;
  /** Commits the next stage has that this one lacks. */
  behind?: number;
  pr?: { number: number; url: string };
  error?: string;
}

export interface GridRow {
  repoId: string;
  repoName: string;
  /** Group name(s) the repo belongs to. */
  type: string;
  cells: Cell[];
}

export interface Grid {
  columns: string[];
  rows: GridRow[];
  /** Per column: the repos whose cell there can be synced now. */
  syncable: string[][];
}

/** The longest pipeline sets the order; stages it lacks follow in first-seen order. */
function columnsOf(rows: MatrixRow[]): string[] {
  const longest = rows.reduce<string[]>((best, r) => (r.stages.length > best.length ? r.stages : best), []);
  const columns = [...longest];
  for (const r of rows) for (const s of r.stages) if (!columns.includes(s)) columns.push(s);
  return columns;
}

export function buildGrid(rows: MatrixRow[], promotions: Promotion[], groups: Group[]): Grid {
  const columns = columnsOf(rows);
  const running = new Map(promotions.filter((p) => p.status === 'running').map((p) => [p.repoId, p]));

  const gridRows = rows.map((r): GridRow => {
    const active = running.get(r.repoId);
    const cells = columns.map((stage): Cell => {
      const step = r.steps.find((s) => s.from === stage);
      if (!step) return { kind: 'blank' };
      const { to } = step;
      if (step.error) return { kind: 'error', to, error: step.error };
      if (step.ahead === null) return { kind: 'loading', to };
      const behind = step.behind ?? 0;
      const open = active?.steps.find((s) => s.from === step.from && s.to === to && s.status === 'open' && s.pr);
      if (open) return { kind: 'pr', to, ahead: step.ahead, behind, pr: open.pr };
      if (step.ahead === 0) return { kind: 'synced', to, ahead: 0, behind };
      return { kind: active ? 'busy' : 'syncable', to, ahead: step.ahead, behind };
    });
    const type = groups.filter((g) => g.repoIds.includes(r.repoId)).map((g) => g.name).join(', ');
    return { repoId: r.repoId, repoName: r.repoName, type, cells };
  });

  // Ungrouped repos last, otherwise by type then name.
  gridRows.sort((a, b) => Number(!a.type) - Number(!b.type) || a.type.localeCompare(b.type) || a.repoName.localeCompare(b.repoName));
  const syncable = columns.map((_, i) => gridRows.filter((r) => r.cells[i]!.kind === 'syncable').map((r) => r.repoId));
  return { columns, rows: gridRows, syncable };
}

/** "just now", "3 min ago", "2 h ago". */
export function ago(iso: string | null, now: number): string {
  if (!iso) return 'not compared yet';
  const min = Math.floor((now - new Date(iso).getTime()) / 60_000);
  if (min < 1) return 'compared just now';
  return min < 60 ? `compared ${min} min ago` : `compared ${Math.floor(min / 60)} h ago`;
}
