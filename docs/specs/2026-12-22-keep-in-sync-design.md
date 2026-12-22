# Keep in sync — Design Spec

- **Date:** 2026-12-22
- **Version:** 1.1 (2026-12-22: sync at once on switch-on; one PR per waiting step)
- **Status:** Approved (the user handed over the open choice: "take your call")
- **Branch:** `feature/keep-in-sync` off `main`
- **Builds on:** `2026-12-22-promotions-grid-design.md`

## 1. Purpose

On the promotions grid a Sync is a click per cell. For repos that should simply flow (e.g. AO
backend and frontend), the user wants to switch a whole row to **keep in sync**: tidy watches that
repo by itself and syncs whenever commits are waiting. One master pause must stop all of it, so
tidy is not calling GitHub when it is not wanted.

## 2. Behaviour

- Each grid row has a **Keep in sync** switch, saved per repo (`pipeline.keepInSync`).
- While it is on, tidy compares that repo's steps every 5 minutes, window open or not, and when a
  step has commits waiting it opens (or reuses) that step's PR, exactly like pressing Sync.
- **It never syncs into a repo's last stage.** dev→qa and qa→stage are automatic; stage→prod stays
  a manual Sync click. A two-stage pipeline therefore never auto-syncs.
- **It never merges.** A human merges each PR, unless the step already has auto-merge set in the
  repo's pipeline (existing setting, unchanged).
- **Switching a row on syncs it at once** (v1.1): the PRs are opened before the switch returns,
  not on the next 5-minute pass.
- **Every waiting step gets its own PR at the same time** (v1.1), e.g. dev→qa and qa→stage
  together. For this, a repo may have several running promotions as long as they share no step;
  starting one for a step that is already in a running promotion is still refused. On the grid a
  cell is "busy" only when its own step is queued inside a running promotion.
- If a promotion for that step is stopped, failed or aborted, tidy does not open another one: it
  is waiting on a human. Resume or delete it in Activity to let auto-sync continue.
- **Pause for everything:** the existing "Check promotions" switch. While it is off tidy makes no
  GitHub calls at all, so no comparing and no auto-sync. No second switch.
- Cost: only switched-on repos are compared in the background (about 3 `gh` calls per repo per 5
  minutes). Repos with the switch off cost nothing unless the page is open.

### Non-goals

- Auto-merging, or automatic promotion into the last stage.
- A per-repo interval. CLI commands for the switch.

## 3. Approaches considered

1. **Open PRs only, never into the last stage (chosen).** Nothing reaches an environment without a
   human merge, and prod is never proposed by a robot.
2. **Open PRs for every step, prod included.** A standing stage→prod PR invites an accidental merge.
3. **Open and merge.** An unreviewed commit on dev would reach stage by itself.

## 4. Design

- **Core / registry:** `Pipeline.keepInSync?: boolean`. `Registry.setKeepInSync(ref, on)`; a repo
  without a pipeline is a `RegistryError`. `setPipeline` keeps the flag when stages are edited.
- **Core / worker:** `autoSync(): Promise<Promotion[]>` implements §2 using `matrix.refresh({ repoIds })`
  and `startPromotion(repo, { from, single: true })`. `tick()` calls it when this process owns the
  worker lock and `AUTO_SYNC_INTERVAL_MS` (300 000) has passed since the last pass; the first pass
  runs on the first tick. It does nothing while paused.
- **Matrix:** `MatrixRow.keepInSync: boolean`, so the grid needs no extra request.
- **Server:** `PUT /api/repos/:id/keep-in-sync` body `{ on: boolean }` → repo view.
- **Web:** a "Keep in sync" checkbox column after Repo; `GridRow.keepInSync`. Manual Sync buttons
  stay on every allowed cell (no need to wait for the next pass).

## 5. Testing

Core: flag set/cleared/preserved; auto-sync opens the earliest waiting step, skips the last step,
one at a time, moves on after a merge, does not re-open after stop or failure, does nothing when
paused or switched off, and only compares switched-on repos. Server: the route. Web: the row flag.
