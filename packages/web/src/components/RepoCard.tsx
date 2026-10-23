import { useEffect, useState, type MouseEvent } from 'react';
import type { WorktreeDetails } from '@tidy/core';
import { api, type RepoView, type ServiceView } from '../api';
import { PipelineEditor } from './PipelineEditor';
import { toast } from './Toast';

interface Props {
  repo: RepoView;
  selected: boolean;
  busy: boolean;
  /** Services that run from this repo's folder, so the row can restart them. */
  services: ServiceView[];
  onToggle(): void;
  onSwitch(branch: string): void;
  onChanged(): void;
  onError(message: string): void;
}

export function RepoCard({ repo, selected, busy, services, onToggle, onSwitch, onChanged, onError }: Props) {
  const [worktrees, setWorktrees] = useState<WorktreeDetails[] | null>(null);
  const [editing, setEditing] = useState(false);
  const [editingPipeline, setEditingPipeline] = useState(false);
  const [base, setBase] = useState(repo.base ?? '');
  const [switching, setSwitching] = useState(false);
  const [branches, setBranches] = useState<string[]>([]);
  const [choice, setChoice] = useState('');
  const svcBusy = services.some((x) => x.job);
  const svcNames = services.map((x) => x.name);

  const openSwitch = () => {
    setSwitching(true);
    setChoice(repo.state?.branch ?? ''); // the current branch is the default: switching to it just brings it up to date
    void api.repoBranches(repo.id).then((r) => setBranches(r.branches), (e: Error) => onError(e.message));
  };
  const submitSwitch = () => {
    const b = choice.trim();
    if (!b) return;
    onSwitch(b);
    setSwitching(false);
    setChoice('');
  };
  // Sync before restarting: the same stash → fetch → pull → unstash a branch switch does, on the branch
  // it is already on, then the service starts again on the fresh code. Remembered between visits.
  const [sync, setSync] = useState(() => {
    try {
      return localStorage.getItem('tidy.syncOnRestart') !== '0';
    } catch {
      return true;
    }
  });
  const toggleSync = (v: boolean) => {
    setSync(v);
    try {
      localStorage.setItem('tidy.syncOnRestart', v ? '1' : '0');
    } catch {
      /* not remembered, still works */
    }
  };
  // ...and optionally only when the fetch shows the branch is behind; otherwise the folder is left as it is
  const [onlyIfNeeded, setOnlyIfNeeded] = useState(() => {
    try {
      return localStorage.getItem('tidy.syncOnlyIfNeeded') === '1';
    } catch {
      return false;
    }
  });
  const toggleOnlyIfNeeded = (v: boolean) => {
    setOnlyIfNeeded(v);
    try {
      localStorage.setItem('tidy.syncOnlyIfNeeded', v ? '1' : '0');
    } catch {
      /* not remembered, still works */
    }
  };
  const branch = repo.state?.branch ?? null;
  const willSync = sync && !!branch;
  const restartApp = async () => {
    const dirty = (repo.state?.uncommitted ?? 0) + (repo.state?.untracked ?? 0);
    const what = willSync
      ? `Pull the latest ${branch} into ${repo.path}${onlyIfNeeded ? ' if it is behind' : ''}${dirty ? ` (your ${dirty} uncommitted file${dirty === 1 ? '' : 's'} are stashed and put back)` : ''}, then restart ${svcNames.join(', ')}?`
      : `Restart ${svcNames.join(', ')}? It is stopped (with anything that needs it) and started again from ${repo.path}.`;
    if (!confirm(what)) return;
    try {
      // the service switch stops the service, syncs the folder and starts it again, in that order
      if (willSync) await api.switchServiceBranch(svcNames[0]!, branch!, true, onlyIfNeeded);
      else await api.servicesRestart(svcNames);
      toast(willSync ? `Syncing and restarting ${svcNames.join(', ')}…` : `Restarting ${svcNames.join(', ')}…`);
      onChanged();
    } catch (e) {
      onError((e as Error).message);
    }
  };
  const s = repo.state;
  const others = s ? s.worktrees.length - 1 : 0;

  const loadWorktrees = async () => {
    try {
      setWorktrees((await api.worktrees(repo.id)).filter((w) => !w.isMain));
    } catch (e) {
      onError((e as Error).message);
    }
  };
  const toggleWorktrees = () => (worktrees ? setWorktrees(null) : void loadWorktrees());

  // An open worktree list goes stale after every refresh (a switch may have removed one).
  useEffect(() => {
    if (!worktrees) return;
    if (others === 0) setWorktrees(null);
    else void loadWorktrees();
  }, [repo]);

  const saveBase = async () => {
    try {
      await api.updateRepo(repo.id, { base: base.trim() });
      setEditing(false);
      onChanged();
    } catch (e) {
      onError((e as Error).message);
    }
  };

  const remove = async () => {
    if (!confirm(`Unregister "${repo.name}"? Files on disk are not touched.`)) return;
    try {
      await api.removeRepo(repo.id);
      onChanged();
    } catch (e) {
      onError((e as Error).message);
    }
  };

  const selectable = !busy && !repo.missing;
  // A click anywhere on the card selects it. Controls keep their own behaviour, and the header label
  // already toggles its checkbox, so neither is handled here (that would toggle twice).
  const onCardClick = (e: MouseEvent<HTMLElement>) => {
    if (!selectable) return;
    if ((e.target as HTMLElement).closest('button, a, input, select, textarea, label, summary, details, [role="button"]')) return;
    if (window.getSelection()?.toString()) return; // the user was selecting text to copy
    onToggle();
  };

  return (
    <article className={`repo-row ${selected ? 'selected' : ''} ${repo.missing || repo.error ? 'broken' : ''} ${selectable ? 'selectable' : ''}`} onClick={onCardClick}>
      <div className="row-main">
        <label className="row-name">
          <input type="checkbox" checked={selected} onChange={onToggle} disabled={!selectable} />
          <span className="row-title">
            <span className="repo-name">{repo.name} {busy && <span className="badge info">switching…</span>}</span>
            <span className="path" title={repo.path}>{repo.path}</span>
          </span>
        </label>
        <div className="row-branch">
          {repo.missing ? (
            <span className="badge danger">path missing</span>
          ) : s ? (
            <>
              <span className="branch" title={s.branch ?? ''}>{s.branch ?? '(detached HEAD)'}</span>
              {s.upstream && <span className="muted small">→ {s.upstream}</span>}
            </>
          ) : null}
        </div>
        <div className="badges row-status">
          {s && (
            <>
              {s.uncommitted > 0 && <span className="badge warn">{s.uncommitted} changed</span>}
              {s.untracked > 0 && <span className="badge warn">{s.untracked} untracked</span>}
              {s.ahead > 0 && <span className="badge">↑{s.ahead}</span>}
              {s.behind > 0 && <span className="badge">↓{s.behind}</span>}
              {s.inProgress !== 'none' && <span className="badge danger">{s.inProgress} in progress</span>}
              {s.uncommitted + s.untracked === 0 && s.inProgress === 'none' && <span className="badge ok">clean</span>}
            </>
          )}
        </div>
        <div className="row-meta">
          <button className="link pipeline-line" onClick={() => setEditingPipeline(true)} title="Upstream promotion order">
            {repo.pipeline ? `⇡ ${repo.pipeline.stages.join(' → ')}` : '⇡ set up promotion pipeline'}
          </button>
          <button className="link" onClick={() => setEditing(true)} title="Start point used when a branch has to be created">
            base: {repo.base ?? 'remote default'}
          </button>
        </div>
        <div className="repo-actions">
          <button className="small" disabled={!selectable} onClick={() => (switching ? setSwitching(false) : openSwitch())}>Switch branch</button>
          {services.length > 0 && (
            <>
              <button className="small" disabled={svcBusy} onClick={() => void restartApp()} title={`Restart ${svcNames.join(', ')}`}>
                {svcBusy ? 'Working…' : willSync ? 'Sync & restart' : 'Restart app'}
              </button>
              <label className="sync-check small" title={branch ? `Pull the latest ${branch} before restarting` : 'Detached HEAD: nothing to sync'}>
                <input type="checkbox" checked={sync && !!branch} disabled={!branch || svcBusy} onChange={(e) => toggleSync(e.target.checked)} /> Sync
              </label>
              {sync && !!branch && (
                <label className="sync-check small" title="Skip the stash and pull when the branch is already up to date with its remote">
                  <input type="checkbox" checked={onlyIfNeeded} disabled={svcBusy} onChange={(e) => toggleOnlyIfNeeded(e.target.checked)} /> only if behind
                </label>
              )}
            </>
          )}
          {others > 0 && (
            <button className="link" onClick={toggleWorktrees}>
              {others} worktree{others === 1 ? '' : 's'} {worktrees ? '▴' : '▾'}
            </button>
          )}
          <button className="link danger" onClick={remove} disabled={busy}>remove</button>
        </div>
      </div>

      {switching && (
        <form className="inline-edit switch-inline" onSubmit={(e) => { e.preventDefault(); submitSwitch(); }}>
          <input list={`rb-${repo.id}`} value={choice} onChange={(e) => setChoice(e.target.value)} placeholder="branch to switch to…" aria-label="Branch to switch to" autoFocus style={{ flex: 1, fontFamily: 'var(--mono)' }} />
          <datalist id={`rb-${repo.id}`}>{branches.map((b) => <option key={b} value={b} />)}</datalist>
          <button type="submit" className="primary small" disabled={!choice.trim()}>{choice.trim() === repo.state?.branch ? 'Pull latest' : 'Switch'}</button>
          <button type="button" className="ghost small" onClick={() => setSwitching(false)}>Cancel</button>
        </form>
      )}
      {repo.folded && repo.folded.length > 0 && (
        <div className="notice error small" role="alert">
          {repo.folded.length} checkout(s) on a branch macOS stored with the wrong case
          {repo.folded.some((f) => f.path === repo.path) ? ' (including this one — git may say it has no commits)' : ''}:
          <ul className="folded">
            {repo.folded.map((f) => (
              <li key={f.path}>
                <code>{f.stored}</code> → <code>{f.head}</code>
              </li>
            ))}
          </ul>
          <button
            className="small"
            disabled={busy}
            onClick={async () => {
              try {
                await api.repairCase(repo.id);
                onChanged();
              } catch (e) {
                onError((e as Error).message);
              }
            }}
          >
            Repair
          </button>
        </div>
      )}
      {repo.error && <div className="notice error small">{repo.error}</div>}

      {editingPipeline && (
        <PipelineEditor
          repo={repo}
          onSaved={() => {
            setEditingPipeline(false);
            onChanged();
          }}
          onCancel={() => setEditingPipeline(false)}
          onError={onError}
        />
      )}
      {editing && (
        <span className="inline-edit">
          <input value={base} onChange={(e) => setBase(e.target.value)} placeholder="remote default" aria-label="Base for new branches" />
          <button onClick={saveBase}>Save</button>
          <button className="ghost" onClick={() => setEditing(false)}>Cancel</button>
        </span>
      )}

      {worktrees && (
        <ul className="worktrees">
          {worktrees.map((w) => (
            <li key={w.path}>
              <span className="branch small">{w.branch ?? '(detached)'}</span>
              <span className="path" title={w.path}>{w.path}</span>
              {w.uncommitted + w.untracked > 0 && <span className="badge warn">{w.uncommitted + w.untracked} dirty</span>}
              {w.unpushed > 0 && <span className="badge">{w.unpushed} unpushed</span>}
              {w.locked && <span className="badge">locked</span>}
            </li>
          ))}
        </ul>
      )}
    </article>
  );
}
