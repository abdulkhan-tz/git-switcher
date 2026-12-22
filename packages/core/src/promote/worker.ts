import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { configDir } from '../paths.js';
import { Registry } from '../registry/registry.js';
import { SettingsStore } from '../settings.js';
import { advance, createPromotion, PromotionError, resumed } from './engine.js';
import { GhClient, type GitHubClient } from './github.js';
import { StageMatrix, type MatrixSnapshot } from './matrix.js';
import { PromotionStore } from './store.js';
import { stepKey, type Promotion, type PromotionEvent } from './types.js';

export interface WorkerOptions {
  store?: PromotionStore;
  registry?: Registry;
  github?: GitHubClient;
  settings?: SettingsStore;
  /** Fixed poll interval (tests, --poll). Otherwise read from settings before every wait. */
  intervalMs?: number;
  lockFile?: string;
  now?: () => Date;
}

export interface WorkerStatus {
  /** This process is the one polling. */
  polling: boolean;
  /** Checks are switched off in settings; no GitHub calls are made. */
  paused: boolean;
  /** PID of the polling process, if any is alive. */
  holder: number | null;
  intervalMs: number;
  /** ISO time of the next scheduled check, as published by the polling process. */
  nextCheckAt: string | null;
  lastCheckAt: string | null;
  checking: boolean;
}

interface LockInfo {
  pid: number;
  paused?: boolean;
  intervalMs?: number;
  nextCheckAt?: string | null;
  lastCheckAt?: string | null;
}

/** How often repos in keep-in-sync mode are compared and synced; independent of the (1–60 s) check interval. */
export const AUTO_SYNC_INTERVAL_MS = 300_000;

/** While paused, how often the polling process re-reads settings to notice it was switched back on. */
const PAUSED_RECHECK_MS = 3000;

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Drives running promotions. Any process may start/stop/resume promotions (they go through the
 * shared store); only the process holding the lock polls them, and it publishes its schedule in
 * the lock file so every dashboard can show a countdown.
 */
export class PromotionWorker {
  readonly store: PromotionStore;
  readonly registry: Registry;
  readonly github: GitHubClient;
  readonly settings: SettingsStore;
  /** Commits waiting per pipeline step, for the promotions grid. */
  readonly matrix: StageMatrix;
  private readonly fixedIntervalMs: number | undefined;
  private readonly lockFile: string;
  private readonly now: () => Date;
  private timer: NodeJS.Timeout | undefined;
  private ticking: Promise<void> | undefined;
  private advancing = new Map<string, Promise<Promotion>>();
  private owner = false;
  private nextCheckAt: string | null = null;
  private lastCheckAt: string | null = null;
  private lastAutoSyncAt: number | null = null;
  private listeners = new Set<(e: PromotionEvent) => void>();
  private releaseOnExit = () => this.releaseLock();

  constructor(opts: WorkerOptions = {}) {
    this.store = opts.store ?? new PromotionStore();
    this.registry = opts.registry ?? new Registry();
    this.github = opts.github ?? new GhClient();
    this.settings = opts.settings ?? new SettingsStore();
    this.fixedIntervalMs = opts.intervalMs;
    this.lockFile = opts.lockFile ?? join(configDir(), 'worker.lock');
    this.now = opts.now ?? (() => new Date());
    this.matrix = new StageMatrix({ registry: this.registry, github: this.github, now: this.now });
  }

  get paused(): boolean {
    return !this.settings.load().promotionChecksEnabled;
  }

  get intervalMs(): number {
    return this.fixedIntervalMs ?? this.settings.load().promotionIntervalSec * 1000;
  }

  on(listener: (e: PromotionEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit = (e: PromotionEvent) => {
    for (const l of this.listeners) l(e);
  };

  get isOwner(): boolean {
    return this.owner;
  }

  private readLock(): LockInfo | null {
    if (!existsSync(this.lockFile)) return null;
    const raw = readFileSync(this.lockFile, 'utf8').trim();
    try {
      const info = raw.startsWith('{') ? (JSON.parse(raw) as LockInfo) : { pid: Number(raw) };
      return Number.isInteger(info.pid) && info.pid > 0 && pidAlive(info.pid) ? info : null;
    } catch {
      return null;
    }
  }

  /** Who holds the lock: this process, another live PID, or nobody. */
  lockHolder(): number | null {
    return this.readLock()?.pid ?? null;
  }

  private writeLock(): void {
    mkdirSync(dirname(this.lockFile), { recursive: true });
    const info: LockInfo = { pid: process.pid, paused: this.paused, intervalMs: this.intervalMs, nextCheckAt: this.nextCheckAt, lastCheckAt: this.lastCheckAt };
    writeFileSync(this.lockFile, JSON.stringify(info));
  }

  private acquireLock(): boolean {
    const holder = this.lockHolder();
    if (holder !== null && holder !== process.pid) return false;
    this.writeLock();
    return true;
  }

  private releaseLock(): void {
    try {
      if (this.readLock()?.pid === process.pid) unlinkSync(this.lockFile);
    } catch {
      /* best effort */
    }
  }

  /** Starts polling if no other live process is. Returns whether this process now owns the worker. */
  start(): boolean {
    if (this.owner) return true;
    this.owner = this.acquireLock();
    if (!this.owner) return false;
    process.once('exit', this.releaseOnExit);
    if (this.paused) this.schedule();
    else void this.tick().then(() => this.schedule());
    return true;
  }

  /** (Re)arms the timer for one interval from now and publishes when that is. */
  private schedule(): void {
    if (!this.owner) return;
    if (this.timer) clearTimeout(this.timer);
    // Paused: no GitHub calls, only a cheap look at settings now and then so switching checks back
    // on (from any git-tidy process) takes effect within seconds.
    const paused = this.paused;
    const ms = paused ? PAUSED_RECHECK_MS : this.intervalMs;
    this.nextCheckAt = paused ? null : new Date(this.now().getTime() + ms).toISOString();
    this.writeLock();
    this.timer = setTimeout(() => {
      // Hand over gracefully if another process took the lock.
      if (!this.acquireLock()) return this.stop();
      if (this.paused) return this.schedule();
      if (paused) this.schedule(); // just switched back on: start a full interval, not an instant check
      else void this.tick().then(() => this.schedule());
    }, ms);
    this.timer.unref?.();
  }

  /** Switches GitHub checks on or off for every git-tidy process. */
  setChecksEnabled(enabled: boolean): boolean {
    this.settings.update({ promotionChecksEnabled: enabled });
    this.schedule();
    return enabled;
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (this.owner) this.releaseLock();
    this.owner = false;
    this.nextCheckAt = null;
    process.off('exit', this.releaseOnExit);
  }

  /** Advances every running promotion once. Overlapping calls share one pass. */
  tick(): Promise<void> {
    if (this.ticking) return this.ticking;
    const pass = async () => {
      for (const p of this.store.list().filter((x) => x.status === 'running')) await this.advanceAndSave(p);
      // Only the polling process auto-syncs, so a CLI run beside the app never doubles the work.
      const at = this.now().getTime();
      if (this.owner && (this.lastAutoSyncAt === null || at - this.lastAutoSyncAt >= AUTO_SYNC_INTERVAL_MS)) {
        this.lastAutoSyncAt = at;
        await this.autoSync().catch(() => {}); // a bad pass must not stop the polling loop
      }
    };
    // Clear in .finally (always async): clearing inside `pass` would run before this assignment
    // when there is nothing to do, leaving a settled promise that turns every later tick into a no-op.
    this.ticking = pass().finally(() => {
      this.ticking = undefined;
      this.lastCheckAt = this.now().toISOString();
      if (this.owner) this.writeLock();
    });
    return this.ticking;
  }

  /** Checks right away and, when polling, restarts the countdown. */
  async checkNow(): Promise<void> {
    await this.tick();
    this.schedule();
  }

  /** Saves a new interval (1–60 s); the polling process picks it up at once. */
  setIntervalSec(sec: number): number {
    const saved = this.settings.update({ promotionIntervalSec: sec }).promotionIntervalSec;
    this.schedule();
    return saved;
  }

  status(): WorkerStatus {
    const lock = this.readLock();
    return {
      polling: this.owner,
      paused: this.paused,
      holder: lock?.pid ?? null,
      intervalMs: this.owner ? this.intervalMs : (lock?.intervalMs ?? this.intervalMs),
      nextCheckAt: this.owner ? this.nextCheckAt : (lock?.nextCheckAt ?? null),
      lastCheckAt: this.owner ? this.lastCheckAt : (lock?.lastCheckAt ?? null),
      checking: this.ticking !== undefined,
    };
  }

  /** One advance per promotion at a time: a second caller (tick vs. start/resume) joins it, so the same PR is never created twice. */
  private advanceAndSave(p: Promotion): Promise<Promotion> {
    const running = this.advancing.get(p.id);
    if (running) return running;
    const run = this.doAdvanceAndSave(p).finally(() => this.advancing.delete(p.id));
    this.advancing.set(p.id, run);
    return run;
  }

  private async doAdvanceAndSave(p: Promotion): Promise<Promotion> {
    const next = await advance(p, this.github, this.emit, this.now);
    // A stop (or delete) written by another process while we were talking to GitHub wins.
    const latest = this.store.get(p.id);
    if (!latest) return next;
    if (latest.status === 'stopped' && next.status === 'running') next.status = 'stopped';
    this.store.put(next);
    this.emit({ type: 'updated', promotion: next });
    // A step moved (PR opened, merged, skipped): that repo's grid row is out of date.
    if (!this.paused && next.steps.some((s, i) => s.status !== p.steps[i]?.status)) void this.matrix.refresh({ repoIds: [next.repoId] });
    return next;
  }

  /**
   * For every repo in keep-in-sync mode (or only the given ones): compares its steps and opens a PR
   * for each one with commits waiting, as single-step promotions. Never the step into the last
   * stage (that stays a human's click), and never while checks are off.
   */
  async autoSync(opts: { repoIds?: string[] } = {}): Promise<Promotion[]> {
    if (this.paused) return [];
    const only = opts.repoIds && new Set(opts.repoIds);
    const repos = this.registry.list().filter((r) => r.pipeline?.keepInSync && r.pipeline.stages.length > 2 && (!only || only.has(r.id)));
    if (repos.length === 0) return [];
    const snap = await this.matrix.refresh({ repoIds: repos.map((r) => r.id) });
    const started: Promotion[] = [];
    for (const repo of repos) {
      const waiting = (snap.rows.find((r) => r.repoId === repo.id)?.steps.slice(0, -1) ?? []).filter((s) => (s.ahead ?? 0) > 0);
      for (const step of waiting) {
        // Already being promoted, or a stopped, failed or aborted attempt is waiting on a human: do not pile another on top.
        const taken = this.store.list().some((p) => p.repoId === repo.id && p.status !== 'done' && p.steps.some((s) => s.from === step.from && s.to === step.to));
        if (taken) continue;
        try {
          started.push(await this.startPromotion(repo.id, { from: step.from, single: true }));
        } catch (e) {
          if (!(e instanceof PromotionError)) throw e;
        }
      }
    }
    return started;
  }

  /** The grid's current numbers, at once; a stale snapshot starts a refresh in the background. */
  async matrixSnapshot(): Promise<MatrixSnapshot> {
    if (!this.paused && this.matrix.isStale()) void this.matrix.refresh();
    await this.matrix.loadUrls();
    return this.matrix.snapshot();
  }

  /** Re-compares every step now. */
  async refreshMatrix(): Promise<MatrixSnapshot> {
    if (this.paused) throw new PromotionError('GitHub checks are off; switch them on to compare environments');
    await this.matrix.loadUrls();
    return this.matrix.refresh();
  }

  /** Creates a promotion and takes it as far as it can go right away (usually: opens the first PR). */
  async startPromotion(repoRef: string, opts: { from?: string; single?: boolean } = {}): Promise<Promotion> {
    const repo = this.registry.find(repoRef);
    if (!repo) throw new PromotionError(`no registered repo "${repoRef}"`);
    const p = createPromotion(repo, { from: opts.from, single: opts.single, now: this.now() });
    // Two promotions may run for one repo as long as they share no step (e.g. dev→qa and qa→stage, each its own PR).
    const wanted = new Set(p.steps.map((s) => stepKey(s.from, s.to)));
    const active = this.store.list().find((x) => x.repoId === repo.id && x.status === 'running' && x.steps.some((s) => wanted.has(stepKey(s.from, s.to))));
    if (active) throw new PromotionError(`${repo.name} already has a running promotion (${active.id}) for ${[...wanted].join(', ')}; stop it first`);
    this.store.put(p);
    return this.advanceAndSave(p);
  }

  stopPromotion(id: string): Promotion {
    const p = this.store.get(id);
    if (!p) throw new PromotionError(`no promotion "${id}"`);
    if (p.status !== 'running') return p;
    p.status = 'stopped';
    p.updatedAt = this.now().toISOString();
    this.store.put(p);
    this.emit({ type: 'updated', promotion: p });
    return p;
  }

  async resumePromotion(id: string): Promise<Promotion> {
    const p = this.store.get(id);
    if (!p) throw new PromotionError(`no promotion "${id}"`);
    if (p.status === 'done') throw new PromotionError(`promotion ${p.id} is already done`);
    const next = resumed(p);
    this.store.put(next);
    return this.advanceAndSave(next);
  }

  /** Removes a finished promotion from the list. Its PRs on GitHub are not touched. */
  deletePromotion(id: string): Promotion {
    const p = this.store.get(id);
    if (!p) throw new PromotionError(`no promotion "${id}"`);
    if (p.status === 'running') throw new PromotionError(`promotion ${p.id} is running; stop it before deleting it`);
    this.store.remove(p.id);
    return p;
  }

  /** Removes every promotion that is not running. Returns how many were removed. */
  clearFinished(): number {
    const finished = this.store.list().filter((p) => p.status !== 'running');
    for (const p of finished) this.store.remove(p.id);
    return finished.length;
  }
}
