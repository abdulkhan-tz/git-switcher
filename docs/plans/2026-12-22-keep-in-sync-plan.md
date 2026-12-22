# Keep in sync Implementation Plan

**Goal:** A per-row switch that makes tidy open promotion PRs on its own for that repo.

**Spec:** `docs/specs/2026-12-22-keep-in-sync-design.md`

## Global Constraints

- Never auto-sync into a pipeline's last stage; never merge.
- No GitHub calls while `promotionChecksEnabled` is false.
- Background comparison only for repos with the switch on, every 300 000 ms, only in the lock-owning process.

## Review Focus

1. A failed or stopped auto-opened promotion must not be recreated every pass.
2. Editing a pipeline's stages must not silently switch keep-in-sync off.
3. A second tidy process (CLI) must not run its own auto-sync pass.
4. Tick interval can be 1 s: the pass must be throttled independently of it.
5. Clearing a pipeline removes the switch with it.

## Tasks

1. **Registry flag** — `packages/core/src/promote/types.ts`, `registry/registry.ts`; tests in `core/test/promote.test.ts`.
   `setKeepInSync(ref: string, on: boolean): RepoEntry`.
2. **Auto-sync pass** — `packages/core/src/promote/worker.ts`, `matrix.ts`; tests in `core/test/autosync.test.ts`.
   `export const AUTO_SYNC_INTERVAL_MS = 300_000`; `PromotionWorker.autoSync(): Promise<Promotion[]>`; `MatrixRow.keepInSync`.
3. **Route** — `packages/server/src/server.ts`; test in `server/test/server.test.ts`.
4. **Grid switch** — `packages/web/src/api.ts` (`api.setKeepInSync(id, on)`), `grid.ts`, `components/PromotionGrid.tsx` (`onKeepInSync(repoId, on)`), `pages/PromotionsPage.tsx`, `styles.css`; test in `web/test/grid.test.ts`.
5. **Verify** — `pnpm build && pnpm typecheck && pnpm test`; open the page on a scratch config. Do not switch a real repo on.
