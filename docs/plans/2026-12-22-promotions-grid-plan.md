# Promotions grid Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the pick-and-promote form on the Promotions page with a repo × environment grid of commits waiting, with a per-cell Sync.

**Architecture:** A `StageMatrix` in core compares each pipeline step through the existing `GitHubClient` and caches the result in memory; `PromotionWorker` owns it and refreshes rows when promotions move. The server exposes the snapshot; the web derives columns, types and cell states in a pure module and renders a table.

**Tech Stack:** TypeScript, Node 22, vitest, React 19, `gh` CLI.

**Spec:** `docs/specs/2026-12-22-promotions-grid-design.md`

## Global Constraints

- Tidy never merges a PR; Sync only opens or reuses one.
- One running promotion per repo (existing rule) decides whether Sync is allowed.
- No matrix GitHub calls while `promotionChecksEnabled` is false.
- At most 4 concurrent `gh` calls from the matrix; snapshot is stale after 5 minutes.
- No CLI behaviour change; no new dependencies.

## Review Focus

1. A stage branch that does not exist on GitHub: that step shows `?`, the other steps of the row still show counts.
2. Repos with different pipelines (e.g. `master`-only stages): columns are the union, missing stages render blank, never a Sync.
3. A repo removed or its pipeline cleared after a snapshot: its row disappears on the next snapshot, no stale Sync.
4. Two Refresh clicks at once: one pass, not double the `gh` calls.
5. Sync clicked on a repo that started promoting meanwhile: the server's "already has a running promotion" error is shown, nothing else happens.

---

### Task 1: Core — `behindBy`, single-step promotions

**Files:** Modify `packages/core/src/promote/github.ts`, `engine.ts`, `worker.ts`, `packages/core/test/fakeGithub.ts`; Test `packages/core/test/promote.test.ts`

**Interfaces — Produces:**
- `Comparison { aheadBy: number; behindBy: number; subjects: string[] }`
- `createPromotion(repo, opts?: { from?: string; single?: boolean; now?: Date })`
- `PromotionWorker.startPromotion(repoRef, opts?: { from?: string; single?: boolean })`

- [ ] Test: `createPromotion(r, { from: 'qa', single: true })` has exactly the step `qa→stage`; `{ single: true }` without `from` throws `/needs a stage/`.
- [ ] Test: `worker.startPromotion('api', { from: 'develop', single: true })` then merge PR 1 and tick → status `done`, one step.
- [ ] Implement; `FakeGitHub.compare` returns `behindBy` (commits in base not in head); `GhClient.compare` reads `.behind_by`.
- [ ] `pnpm vitest run packages/core` passes; commit.

### Task 2: Core — `StageMatrix`

**Files:** Create `packages/core/src/promote/matrix.ts`; Modify `packages/core/src/index.ts`, `worker.ts`; Test `packages/core/test/matrix.test.ts`

**Interfaces — Produces:**
```ts
export interface MatrixStep { from: string; to: string; ahead: number | null; behind: number | null; error?: string; checkedAt: string | null }
export interface MatrixRow { repoId: string; repoName: string; stages: string[]; steps: MatrixStep[] }
export interface MatrixSnapshot { rows: MatrixRow[]; checkedAt: string | null; refreshing: boolean }
export const MATRIX_STALE_MS = 300_000; export const MATRIX_CONCURRENCY = 4;
export class StageMatrix {
  constructor(opts: { registry: Registry; github: GitHubClient; now?: () => Date });
  snapshot(): MatrixSnapshot;                       // rows follow the registry: only repos with a pipeline, uncompared steps have ahead null
  isStale(): boolean;                               // never checked, or checkedAt older than MATRIX_STALE_MS
  refresh(opts?: { repoIds?: string[] }): Promise<MatrixSnapshot>; // full refreshes share one pass and set checkedAt
}
// PromotionWorker
readonly matrix: StageMatrix;
matrixSnapshot(): MatrixSnapshot;   // returns at once; starts a background refresh when stale and not paused
refreshMatrix(): Promise<MatrixSnapshot>; // PromotionError('checks are off…') when paused
```
The worker refreshes one repo's row (not awaited, not when paused) after every `advance` that changed a step status.

- [ ] Tests: counts per step incl. `behind`; missing branch → that step has `error`, others have counts; cap of 4 in flight (fake with deferred compares); two concurrent `refresh()` → `compare` called once per step; `refresh({repoIds})` touches only that row and leaves `checkedAt`; pipeline cleared → row gone from `snapshot()`; worker: after merge + tick the row's `ahead` drops to 0; paused worker makes no `compare` calls and `refreshMatrix` rejects.
- [ ] Implement; tests pass; commit.

### Task 3: Server routes

**Files:** Modify `packages/server/src/server.ts`; Test `packages/server/test/server.test.ts`

- `GET /api/promotions/matrix` → `worker.matrixSnapshot()`
- `POST /api/promotions/matrix/refresh` → `await worker.refreshMatrix()`
- `POST /api/promotions` body gains `single` (must be boolean when present, else 400); passed to `startPromotion`.

- [ ] Tests for the three; implement; commit.

### Task 4: Web — grid model

**Files:** Create `packages/web/src/grid.ts`; Test `packages/web/test/grid.test.ts`; Modify `packages/web/src/api.ts`

**Interfaces — Produces:**
```ts
export type CellKind = 'blank' | 'loading' | 'synced' | 'syncable' | 'pr' | 'busy' | 'error';
export interface Cell { kind: CellKind; ahead?: number; behind?: number; pr?: { number: number; url: string }; error?: string; to?: string }
export interface GridRow { repoId: string; repoName: string; type: string; cells: Cell[] }
export interface Grid { columns: string[]; rows: GridRow[]; syncable: string[][] } // syncable[i] = repoIds allowed in column i
export function buildGrid(rows: MatrixRow[], promotions: Promotion[], groups: Group[]): Grid;
```
Rules are the table in spec §2. Columns: stages of the longest pipeline, then others in first-seen order. Rows sorted by type then name; type = matching group names joined with `, `. `pr` = a running promotion of that repo has a step with the same `from`/`to` and status `open`. `api.matrix()`, `api.refreshMatrix()`, `api.startPromotions(repoIds, from?, single?)`.

- [ ] Tests: one per cell kind; union columns with a `master`-only repo; `syncable` excludes busy/pr/error cells; sort order.
- [ ] Implement; commit.

### Task 5: Web — page

**Files:** Create `packages/web/src/components/PromotionGrid.tsx`; Modify `packages/web/src/pages/PromotionsPage.tsx`, `packages/web/src/styles.css`

- [ ] `PromotionGrid({ grid, busy, onSync(repoId, from), onSyncAll(columnIndex) })` renders the table of spec §3.
- [ ] Page: drop the pick form; top bar = group filter, Refresh + "compared N min ago", check timer; grid; then "Activity" with the existing cards. Sync all confirms with the count.
- [ ] `pnpm typecheck && pnpm test && pnpm build`; commit.

### Task 6: Verify in the app

- [ ] Run the worktree's server against the real registry, open Promotions, compare three cells with GitHub compare pages. Do not click Sync on real repos.
