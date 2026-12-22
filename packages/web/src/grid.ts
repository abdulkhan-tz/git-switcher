import type { Group, MatrixRow, Promotion } from '@tidy/core';

/**
 * What one grid cell shows. The cell in stage column S describes the step S → next stage:
 * blank (no such step), loading (not compared yet), synced (nothing waiting), syncable (commits
 * waiting, Sync allowed), pr (its PR is open in a running promotion), busy (commits waiting, and
 * the step is queued in a running promotion behind an earlier one), error (comparison failed),
 * unknown (not compared and it will not be: GitHub checks are off).
 */
export type CellKind = 'blank' | 'loading' | 'synced' | 'syncable' | 'pr' | 'busy' | 'error' | 'end' | 'unknown';

export interface Cell {
  kind: CellKind;
  /** The stage this cell's step promotes into. */
  to?: string;
  ahead?: number;
  /** Commits the next stage has that this one lacks. */
  behind?: number;
  pr?: { number: number; url: string };
  error?: string;
  /** `end` cells: the repo's last stage, shown only when repos end in different ones. */
  label?: string;
}

export interface Column {
  /** The stage whose outgoing step this column shows; null for the end column. */
  stage: string | null;
  /** Stage name without the prefix every stage shares (`deploy/dev` → `dev`). */
  label: string;
}

export interface GridRow {
  repoId: string;
  repoName: string;
  /** The repo's most specific group. */
  type: string;
  /** Tidy opens this repo's PRs on its own. */
  keepInSync: boolean;
  /** The repo's pull requests page on GitHub. */
  pullsUrl?: string;
  cells: Cell[];
}

export interface Grid {
  columns: Column[];
  rows: GridRow[];
  /** Per column: the repos whose cell there can be synced now. */
  syncable: string[][];
}

/** Stages something is promoted out of. The longest pipeline sets the order; others follow in first-seen order. */
function sourceStages(rows: MatrixRow[]): string[] {
  const longest = rows.reduce<string[]>((best, r) => (r.stages.length > best.length ? r.stages : best), []);
  const order = [...longest];
  for (const r of rows) for (const s of r.stages) if (!order.includes(s)) order.push(s);
  const sources = new Set(rows.flatMap((r) => r.steps.map((s) => s.from)));
  return order.filter((s) => sources.has(s));
}

/** The `x/` every name starts with, or ''. */
function sharedPrefix(names: string[]): string {
  const first = names[0];
  if (!first || !first.includes('/')) return '';
  const prefix = first.slice(0, first.lastIndexOf('/') + 1);
  return names.every((n) => n.startsWith(prefix) && n.length > prefix.length) ? prefix : '';
}

export function buildGrid(rows: MatrixRow[], promotions: Promotion[], groups: Group[], paused = false): Grid {
  if (rows.length === 0) return { columns: [], rows: [], syncable: [] };
  const stages = sourceStages(rows);
  // Nothing is promoted out of a repo's last stage, so last stages share one end column.
  const ends = [...new Set(rows.map((r) => r.stages[r.stages.length - 1]!))];
  const prefix = sharedPrefix([...stages, ...ends]);
  const short = (s: string) => s.slice(prefix.length);
  const columns: Column[] = [...stages.map((stage) => ({ stage, label: short(stage) })), { stage: null, label: ends.map(short).join(' / ') }];
  const running = promotions.filter((p) => p.status === 'running');
  // Smallest group first: "civi" says more about a repo than "civi-all".
  const bySize = [...groups].sort((a, b) => a.repoIds.length - b.repoIds.length || a.name.localeCompare(b.name));

  const gridRows = rows.map((r): GridRow => {
    const mine = running.filter((p) => p.repoId === r.repoId);
    const cells = columns.map(({ stage }): Cell => {
      if (stage === null) return { kind: 'end', label: ends.length > 1 ? short(r.stages[r.stages.length - 1]!) : undefined };
      const step = r.steps.find((s) => s.from === stage);
      if (!step) return { kind: 'blank' };
      const { to } = step;
      if (step.error) return { kind: 'error', to, error: step.error };
      // While checks are off nothing is on its way, so do not show a loading placeholder.
      if (step.ahead === null) return { kind: paused ? 'unknown' : 'loading', to };
      const behind = step.behind ?? 0;
      // This step inside a running promotion: its PR is open, or it is queued behind an earlier step.
      const inFlight = mine.flatMap((p) => p.steps).filter((s) => s.from === step.from && s.to === to && s.status !== 'merged' && s.status !== 'skipped');
      const open = inFlight.find((s) => s.status === 'open' && s.pr);
      if (open) return { kind: 'pr', to, ahead: step.ahead, behind, pr: open.pr };
      if (step.ahead === 0) return { kind: 'synced', to, ahead: 0, behind };
      return { kind: inFlight.length ? 'busy' : 'syncable', to, ahead: step.ahead, behind };
    });
    const type = bySize.find((g) => g.repoIds.includes(r.repoId))?.name ?? '';
    return { repoId: r.repoId, repoName: r.repoName, type, keepInSync: r.keepInSync, pullsUrl: r.url ? `${r.url}/pulls` : undefined, cells };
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
