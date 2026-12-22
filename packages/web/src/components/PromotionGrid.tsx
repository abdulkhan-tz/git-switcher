import type { Cell, Grid } from '../grid';

interface Props {
  grid: Grid;
  busy: boolean;
  /** Open (or reuse) the PR for the step out of `from`, for one repo. */
  onSync(repoId: string, from: string): void;
  onSyncAll(column: number): void;
  onKeepInSync(repoId: string, on: boolean): void;
}

/** Reverse drift is tooltip-only: merged promotion PRs leave merge commits downstream, so it is rarely zero. */
const drift = (cell: Cell, stage: string) => (cell.behind ? ` · ${cell.to} has ${cell.behind} commit(s) ${stage} lacks` : '');

function GridCell({ cell, stage, repoName, busy, onSync }: { cell: Cell; stage: string; repoName: string; busy: boolean; onSync(): void }) {
  switch (cell.kind) {
    case 'blank':
      return null;
    case 'end':
      return cell.label ? <span className="muted small">{cell.label}</span> : null;
    case 'loading':
      return <span className="skeleton pg-skel" aria-label="Comparing" />;
    case 'unknown':
      return (
        <span className="muted" title={`Not compared: GitHub checks are off. Switch "Check promotions" on to compare ${stage} with ${cell.to}.`}>
          ·
        </span>
      );
    case 'error':
      return (
        <span className="badge danger" title={cell.error}>
          ?
        </span>
      );
    case 'synced':
      return (
        <>
          <span className="muted" title={`${cell.to} has everything in ${stage}${drift(cell, stage)}`}>–</span>
        </>
      );
    default: {
      const waiting = `${cell.ahead} commit(s) in ${stage} waiting for ${cell.to}${drift(cell, stage)}`;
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
            <button className="small" disabled title="Queued: a running promotion opens this PR once its earlier step is merged">
              Sync
            </button>
          )}
        </>
      );
    }
  }
}

/** Repos down, environments across: commits waiting in each, with a Sync where one is allowed. */
export function PromotionGrid({ grid, busy, onSync, onSyncAll, onKeepInSync }: Props) {
  return (
    <div className="pg-wrap">
      <table className="pg">
        <thead>
          <tr>
            <th scope="col">Type</th>
            <th scope="col">Repo</th>
            <th scope="col" title="Tidy opens a PR for every step with commits waiting, except the last one, as soon as you switch this on and whenever new commits arrive. You still merge.">
              Keep in sync
            </th>
            {grid.columns.map((col, i) => (
              <th scope="col" key={col.stage ?? '(end)'} title={col.stage ?? undefined}>
                <code>{col.label}</code>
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
              <th scope="row" className="repo-name">
                {r.pullsUrl ? (
                  <a href={r.pullsUrl} target="_blank" rel="noreferrer" className="pg-repo" title={`Open ${r.repoName}'s pull requests on GitHub`}>
                    {r.repoName}
                  </a>
                ) : (
                  r.repoName
                )}
              </th>
              <td>
                <label className="pg-keep">
                  <input type="checkbox" checked={r.keepInSync} disabled={busy} onChange={(e) => onKeepInSync(r.repoId, e.target.checked)} aria-label={`Keep ${r.repoName} in sync`} />
                  {r.keepInSync && <span className="badge info">auto</span>}
                </label>
              </td>
              {r.cells.map((cell, i) => (
                <td key={grid.columns[i]!.stage ?? '(end)'} className={`pg-cell ${cell.kind}`}>
                  <span className="pg-cell-in">
                    <GridCell cell={cell} stage={grid.columns[i]!.stage ?? ''} repoName={r.repoName} busy={busy} onSync={() => onSync(r.repoId, grid.columns[i]!.stage!)} />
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
