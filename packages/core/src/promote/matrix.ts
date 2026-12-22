import type { Registry, RepoEntry } from '../registry/registry.js';
import { gitMaybe } from '../git/exec.js';
import type { GitHubClient } from './github.js';

/** One pipeline step of one repo: how far `from` is ahead of `to`. */
export interface MatrixStep {
  from: string;
  to: string;
  /** Commits in `from` that `to` lacks; null until compared, or when the comparison failed. */
  ahead: number | null;
  /** Commits in `to` that `from` lacks (reverse drift, e.g. a hotfix made downstream). */
  behind: number | null;
  error?: string;
  checkedAt: string | null;
}

export interface MatrixRow {
  repoId: string;
  repoName: string;
  stages: string[];
  /** Tidy opens this repo's PRs on its own (all steps but the last). */
  keepInSync: boolean;
  /** The repo's page on GitHub, e.g. `https://github.com/acme/api`, when its remote is a GitHub one. */
  url?: string;
  steps: MatrixStep[];
}

export interface MatrixSnapshot {
  rows: MatrixRow[];
  /** When the last full comparison finished. */
  checkedAt: string | null;
  refreshing: boolean;
}

/** A snapshot older than this is refreshed the next time someone asks for it. */
export const MATRIX_STALE_MS = 300_000;
/** Each comparison is a `gh` process; keep a full refresh from spawning one per step at once. */
export const MATRIX_CONCURRENCY = 4;

/**
 * `https://github.com/owner/repo` for a GitHub remote URL in any of its forms (https, scp-like
 * ssh, ssh://), or null. Anything before the host is dropped, so a token embedded in the remote
 * never reaches the page.
 */
export function githubRepoUrl(remote: string): string | null {
  const m = /^(?:https?:\/\/|ssh:\/\/|git:\/\/)?(?:[^@/\s]+@)?github\.com[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(remote.trim());
  return m ? `https://github.com/${m[1]}/${m[2]}` : null;
}

const key = (repoId: string, from: string, to: string) => `${repoId}\0${from}\0${to}`;

/**
 * Commits waiting at every step of every repo's pipeline, compared through GitHub (the same call
 * the promotion engine uses, so the grid and a promotion never disagree) and kept in memory.
 */
export class StageMatrix {
  private readonly registry: Registry;
  private readonly github: GitHubClient;
  private readonly now: () => Date;
  private steps = new Map<string, MatrixStep>();
  private slugs = new Map<string, Promise<string>>();
  /** Repo path → GitHub page (null: not a GitHub remote), read from the local git config, never from GitHub. */
  private urls = new Map<string, string | null>();
  private checkedAt: string | null = null;
  private full: Promise<MatrixSnapshot> | undefined;
  private inFlight = 0;
  private waiting: (() => void)[] = [];

  constructor(opts: { registry: Registry; github: GitHubClient; now?: () => Date }) {
    this.registry = opts.registry;
    this.github = opts.github;
    this.now = opts.now ?? (() => new Date());
  }

  private repos(): RepoEntry[] {
    return this.registry.list().filter((r) => (r.pipeline?.stages.length ?? 0) >= 2);
  }

  /** Rows follow the registry as it is now, so a removed repo or cleared pipeline drops out at once. */
  snapshot(): MatrixSnapshot {
    const rows = this.repos().map((r) => {
      const stages = r.pipeline!.stages;
      const steps = stages.slice(0, -1).map((from, i) => {
        const to = stages[i + 1]!;
        return this.steps.get(key(r.id, from, to)) ?? { from, to, ahead: null, behind: null, checkedAt: null };
      });
      return { repoId: r.id, repoName: r.name, stages: [...stages], keepInSync: r.pipeline!.keepInSync === true, url: this.urls.get(r.path) ?? undefined, steps };
    });
    return { rows, checkedAt: this.checkedAt, refreshing: this.full !== undefined };
  }

  /** Reads each repo's remote URL once, so `snapshot()` rows can link to GitHub. A local git call; works while checks are off. */
  async loadUrls(): Promise<void> {
    await Promise.all(
      this.repos()
        .filter((r) => !this.urls.has(r.path))
        .map(async (r) => {
          const remote = await gitMaybe(r.path, ['remote', 'get-url', r.remote ?? 'origin']).catch(() => null);
          this.urls.set(r.path, remote ? githubRepoUrl(remote) : null);
        }),
    );
  }

  isStale(): boolean {
    return this.checkedAt === null || this.now().getTime() - new Date(this.checkedAt).getTime() > MATRIX_STALE_MS;
  }

  private async limited<T>(fn: () => Promise<T>): Promise<T> {
    if (this.inFlight >= MATRIX_CONCURRENCY) await new Promise<void>((go) => this.waiting.push(go));
    else this.inFlight++;
    try {
      return await fn();
    } finally {
      const next = this.waiting.shift();
      if (next) next(); // hands its slot straight to the next in line
      else this.inFlight--;
    }
  }

  private slug(repo: RepoEntry): Promise<string> {
    let s = this.slugs.get(repo.path);
    if (!s) {
      s = this.github.repoSlug(repo.path);
      this.slugs.set(repo.path, s);
      s.catch(() => this.slugs.delete(repo.path));
    }
    return s;
  }

  private async compareStep(repo: RepoEntry, from: string, to: string): Promise<void> {
    const at = () => this.now().toISOString();
    try {
      const cmp = await this.limited(async () => this.github.compare(await this.slug(repo), to, from));
      this.steps.set(key(repo.id, from, to), { from, to, ahead: cmp.aheadBy, behind: cmp.behindBy ?? 0, checkedAt: at() });
    } catch (e) {
      this.steps.set(key(repo.id, from, to), { from, to, ahead: null, behind: null, error: e instanceof Error ? e.message : String(e), checkedAt: at() });
    }
  }

  private async compareRepos(repos: RepoEntry[]): Promise<void> {
    await Promise.all(repos.flatMap((r) => r.pipeline!.stages.slice(0, -1).map((from, i) => this.compareStep(r, from, r.pipeline!.stages[i + 1]!))));
  }

  /**
   * Re-compares every step, or only the given repos' steps. Never rejects: a failed comparison is
   * recorded on its step. Overlapping full refreshes share one pass.
   */
  refresh(opts: { repoIds?: string[] } = {}): Promise<MatrixSnapshot> {
    if (opts.repoIds) {
      const ids = new Set(opts.repoIds);
      return this.compareRepos(this.repos().filter((r) => ids.has(r.id))).then(() => this.snapshot());
    }
    this.full ??= this.compareRepos(this.repos()).then(() => {
      this.full = undefined;
      this.checkedAt = this.now().toISOString();
      // Forget steps of repos and pipelines that no longer exist.
      const live = new Set(this.repos().flatMap((r) => r.pipeline!.stages.slice(0, -1).map((from, i) => key(r.id, from, r.pipeline!.stages[i + 1]!))));
      for (const k of this.steps.keys()) if (!live.has(k)) this.steps.delete(k);
      return this.snapshot();
    });
    return this.full;
  }
}
