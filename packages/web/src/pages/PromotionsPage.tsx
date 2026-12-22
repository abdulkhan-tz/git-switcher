import { Skeleton } from '../components/Skeleton';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Group, MatrixSnapshot, PromotionStep } from '@tidy/core';
import { api, type Promotion, type PromotionsView } from '../api';
import { PromotionGrid } from '../components/PromotionGrid';
import { ago, buildGrid } from '../grid';
import { CheckTimer } from '../components/CheckTimer';
import { GroupFilter, applyFilter, useGroupFilter } from '../components/GroupFilter';

const REFRESH_MS = 5000;
/** Re-read shortly after a scheduled check so its results show up without waiting a full refresh. */
const AFTER_CHECK_MS = 800;
const ICON: Record<PromotionStep['status'], string> = { merged: '✓', skipped: '–', open: '●', pending: '·', closed: '✗', failed: '✗' };
const BADGE: Record<Promotion['status'], string> = { running: 'info', done: 'ok', stopped: 'warn', aborted: 'danger', failed: 'danger' };

function StepChain({ steps }: { steps: PromotionStep[] }) {
  return (
    <ol className="chain">
      {steps.map((s) => (
        <li key={`${s.from}-${s.to}`} className={`chain-step ${s.status}`}>
          <span className="mark" aria-hidden>{ICON[s.status]}</span>
          <span className="chain-branches">
            <code>{s.from}</code> → <code>{s.to}</code>
          </span>
          <span className={`badge ${s.status === 'merged' ? 'ok' : s.status === 'open' ? 'warn' : s.status === 'failed' || s.status === 'closed' ? 'danger' : ''}`}>{s.status}</span>
          {s.autoMerge && <span className="badge info">auto-merge</span>}
          {s.pr && (
            <a href={s.pr.url} target="_blank" rel="noreferrer" className={s.status === 'open' ? 'pr-link primary-link' : 'pr-link'}>
              PR #{s.pr.number}{s.status === 'open' ? ' — open to merge ↗' : ' ↗'}
            </a>
          )}
          {s.message && s.status !== 'pending' && <span className="muted small chain-msg">{s.message}</span>}
        </li>
      ))}
    </ol>
  );
}

export function PromotionsPage() {
  const [data, setData] = useState<PromotionsView | null>(null);
  const [matrix, setMatrix] = useState<MatrixSnapshot | null>(null);
  const [groups, setGroups] = useState<Group[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(Date.now());

  const refresh = useCallback(async () => {
    try {
      const [p, m, g] = await Promise.all([api.promotions(), api.matrix(), api.groups()]);
      setData(p);
      setMatrix(m);
      setGroups(g);
      setNow(Date.now());
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    void refresh();
    const t = setInterval(() => void refresh(), REFRESH_MS);
    return () => clearInterval(t);
  }, [refresh]);

  const nextCheckAt = data?.worker.nextCheckAt;
  useEffect(() => {
    if (!nextCheckAt) return;
    const wait = new Date(nextCheckAt).getTime() - Date.now() + AFTER_CHECK_MS;
    const t = setTimeout(() => void refresh(), Math.max(AFTER_CHECK_MS, wait));
    return () => clearTimeout(t);
  }, [nextCheckAt, refresh]);

  const [filter, setFilter] = useGroupFilter('promotions');
  const options = groups.map((g) => ({ name: g.name, keys: g.repoIds }));
  const allRows = matrix?.rows ?? [];
  const paused = data?.worker.paused ?? false;
  const grid = useMemo(
    () => buildGrid(applyFilter(matrix?.rows ?? [], (r) => r.repoId, groups.map((g) => ({ name: g.name, keys: g.repoIds })), filter), data?.promotions ?? [], groups, paused),
    [matrix, data, groups, filter, paused],
  );

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
      await refresh();
    }
  };

  /** One PR per repo, for the step out of `from` only. */
  const sync = (repoIds: string[], from: string) =>
    act(async () => {
      const r = await api.startPromotions(repoIds, from, true);
      if (r.errors.length) setError(r.errors.map((x) => `${x.repo}: ${x.error}`).join('; '));
    });

  const syncAll = (column: number) => {
    const ids = grid.syncable[column]!;
    const stage = grid.columns[column]!.stage!;
    if (confirm(`Open a promotion PR out of ${stage} for ${ids.length} repos? Nothing is merged; you merge each PR on GitHub.`)) void sync(ids, stage);
  };

  return (
    <div className="page">
      <section className="switchbar">
        <div className="section-head">
          <GroupFilter options={options.filter((o) => o.keys.some((k) => allRows.some((r) => r.repoId === k)))} value={filter} onChange={setFilter} total={allRows.length} />
          <span className="spacer" />
          <span className="muted small">{paused ? 'GitHub checks are off: nothing is compared or kept in sync' : matrix?.refreshing ? 'comparing…' : ago(matrix?.checkedAt ?? null, now)}</span>
          <button className="small" disabled={busy || paused || !matrix || matrix.refreshing} onClick={() => void act(async () => setMatrix(await api.refreshMatrix()))} title="Compare every environment again">
            Refresh
          </button>
        </div>
        {data && <CheckTimer worker={data.worker} onChanged={() => void refresh()} onError={setError} />}
      </section>

      {error && (
        <div className="notice error" role="alert">
          {error} <button className="link" onClick={() => setError(null)}>dismiss</button>
        </div>
      )}

      {!matrix ? (
        <Skeleton rows={4} />
      ) : allRows.length === 0 ? (
        <div className="empty">
          <p>No repo has a pipeline yet.</p>
          <p className="muted">Set one on a repo's card in Repos, e.g. <code>deploy/dev → deploy/qa → deploy/stage</code>.</p>
        </div>
      ) : (
        <PromotionGrid grid={grid} busy={busy} onSync={(repoId, from) => void sync([repoId], from)} onSyncAll={syncAll} onKeepInSync={(repoId, on) => void act(() => api.setKeepInSync(repoId, on))} />
      )}

      <div className="section-head">
        <h2>Activity</h2>
        <span className="spacer" />
        {(data?.promotions ?? []).some((p) => p.status !== 'running') && (
          <button className="ghost small" disabled={busy} onClick={() => confirm('Delete every finished, stopped, failed or aborted promotion? PRs on GitHub are not touched.') && void act(() => api.clearFinishedPromotions())}>
            Clear finished
          </button>
        )}
      </div>
      {!data ? (
        <Skeleton rows={3} />
      ) : data.promotions.length === 0 ? (
        <p className="muted">Nothing in flight. Press Sync on a cell above, or run <code>git-tidy promote &lt;repo&gt;</code>.</p>
      ) : (
        <div className="promotions">
          {data.promotions.filter((p) => !options.some((o) => o.name === filter) || options.find((o) => o.name === filter)!.keys.includes(p.repoId)).map((p) => (
            <article key={p.id} className={`card promotion ${p.status}`}>
              <header className="row">
                <span className="repo-name">{p.repoName}</span>
                <span className={`badge ${BADGE[p.status]}`}>{p.status}</span>
                <span className="muted small">{p.id} · {new Date(p.createdAt).toLocaleString()}</span>
                <span className="spacer" />
                {p.status === 'running' && <button className="small" onClick={() => void act(() => api.stopPromotion(p.id))} disabled={busy}>Stop</button>}
                {(p.status === 'stopped' || p.status === 'failed' || p.status === 'aborted') && (
                  <button className="small primary" onClick={() => void act(() => api.resumePromotion(p.id))} disabled={busy}>Resume</button>
                )}
                {p.status !== 'running' && (
                  <button className="small ghost" onClick={() => void act(() => api.deletePromotion(p.id))} disabled={busy} title="Remove from this list (PRs on GitHub are untouched)" aria-label={`Delete promotion ${p.id}`}>
                    Delete
                  </button>
                )}
              </header>
              <StepChain steps={p.steps} />
              {p.error && p.status !== 'running' && <div className="recovery">{p.error}</div>}
            </article>
          ))}
        </div>
      )}
    </div>
  );
}
