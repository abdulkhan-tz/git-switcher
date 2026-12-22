import type { Cell, Grid } from '../grid';

interface Props {
  grid: Grid;
  busy: boolean;
  /** Open (or reuse) the PR for the step out of `from`, for one repo. */
  onSync(repoId: string, from: string): void;
  onSyncAll(column: number): void;
}

function Drift({ cell, stage }: { cell: Cell; stage: string }) {
  if (!cell.behind) return null;
  return (
    <span className="pg-drift" title={`${cell.to} has ${cell.behind} commit(s) that ${stage} lacks`}>
      ↩ {cell.behind}
    </span>
  );
}

function GridCell({ cell, stage, repoName, busy, onSync }: { cell: Cell; stage: string; repoName: string; busy: boolean; onSync(): void }) {
  switch (cell.kind) {
    case 'blank':
      return null;
    case 'loading':
      return <span className="skeleton pg-skel" aria-label="Comparing" />;
    case 'error':
      return (
        <span className="badge danger" title={cell.error}>
          ?
        </span>
      );
    case 'synced':
      return (
        <>
          <span className="muted" title={`${cell.to} has everything in ${stage}`}>–</span>
          <Drift cell={cell} stage={stage} />
        </>
      );
    default: {
      const waiting = `${cell.ahead} commit(s) in ${stage} waiting for ${cell.to}`;
      return (
        <>
          <span className="pg-count" title={waiting}>#{cell.ahead}</span>
          {cell.kind === 'pr' && (
            <a href={cell.pr!.url} target="_blank" rel="noreferrer" className="pr-link primary-link" title="Open on GitHub to merge">
              PR #{cell.pr!.number} ↗
            </a>
          )}
          {cell.kind === 'syncable' && (
            <button className="small primary" disabled={busy} onClick={onSync} title={`Open a PR from ${stage} into ${cell.to}`} aria-label={`Sync ${repoName} ${stage} into ${cell.to}`}>
              Sync
            </button>
          )}
          {cell.kind === 'busy' && (
            <button className="small" disabled title="This repo is already promoting another step">
              Sync
            </button>
          )}
          <Drift cell={cell} stage={stage} />
        </>
      );
    }
  }
}

/** Repos down, environments across: commits waiting in each, with a Sync where one is allowed. */
export function PromotionGrid({ grid, busy, onSync, onSyncAll }: Props) {
  return (
    <div className="pg-wrap">
      <table className="pg">
        <thead>
          <tr>
            <th scope="col">Type</th>
            <th scope="col">Repo</th>
            {grid.columns.map((stage, i) => (
              <th scope="col" key={stage}>
                <code>{stage}</code>
                {grid.syncable[i]!.length > 1 && (
                  <button className="small ghost pg-all" disabled={busy} onClick={() => onSyncAll(i)}>
                    Sync all {grid.syncable[i]!.length}
                  </button>
                )}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {grid.rows.map((r) => (
            <tr key={r.repoId}>
              <td className="muted">{r.type}</td>
              <th scope="row" className="repo-name">{r.repoName}</th>
              {r.cells.map((cell, i) => (
                <td key={grid.columns[i]} className={`pg-cell ${cell.kind}`}>
                  <span className="pg-cell-in">
                    <GridCell cell={cell} stage={grid.columns[i]!} repoName={r.repoName} busy={busy} onSync={() => onSync(r.repoId, grid.columns[i]!)} />
                  </span>
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
