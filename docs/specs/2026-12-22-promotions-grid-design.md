# Promotions grid — Design Spec

- **Date:** 2026-12-22
- **Status:** Approved 2026-12-22, implemented on the branch
- **Branch:** `feature/promotions-grid` off `main`

## 1. Purpose

The Promotions page today only knows about promotions someone started: pick repos, press Promote,
read a list of cards. It cannot answer "where does every repo stand across dev, qa, stage and prod?"
without starting something.

Replace the pick-and-promote form with one grid: a row per repo, a column per environment, each
cell showing how many commits are waiting there, with a Sync button where a sync makes sense.

```
Type | Repo        | deploy/dev  | deploy/qa      | deploy/stage | deploy/prod-eks
     |             | Sync all 2  |                |              |
AO   | Userservice | #12 [Sync]  | –              | –            |
AO   | Gateway     | #3  [Sync]  | #7  PR #48 ↗   | –            |
FE   | Frontend    | –           | ?              | –            |
```

### Success criteria

- Opening the page shows, for every repo with a pipeline, the commits waiting in each stage,
  without starting a promotion.
- One click on Sync opens (or reuses) the PR from that stage into the next one, and only that step.
- Tidy still never merges a PR itself (auto-merge stays a per-step pipeline setting).

### Non-goals

- Merging, back-porting or fixing reverse drift. The grid shows it; it does not act on it.
- CLI changes. `git-tidy promote` keeps its behaviour.
- Persisting the comparison between server restarts.

## 2. What a cell means

The cell in stage column **S** for a repo describes the step **S → next stage** of that repo's pipeline.

| State | Cell shows | Action |
|---|---|---|
| S is not in this repo's pipeline | blank | none |
| S is the repo's last stage | blank | none |
| nothing waiting (ahead = 0) | `–` | none |
| n commits waiting, repo has no running promotion | `#n` | **Sync** |
| n commits waiting, this step has an open PR in a running promotion | `#n` + `PR #48 ↗` | none (merge on GitHub) |
| n commits waiting, repo has a running promotion on another step | `#n` | Sync disabled, tooltip "already promoting" |
| comparison failed | `?` with the error as tooltip | none |
| not compared yet | skeleton | none |
| not compared and checks are off | muted `·` with a tooltip saying checks are off | none |

"Allowed" therefore means: commits are waiting **and** the repo has no running promotion (the
existing one-running-promotion-per-repo rule).

Reverse drift (the next stage has commits S lacks, e.g. a hotfix made on qa) is in the cell's
tooltip only. On real repos it is rarely zero, because every merged promotion PR leaves a merge
commit downstream, so a visible marker was noise.

## 3. Layout

- **Type** = the repo's smallest group (so `civi`, not `civi-all`); blank when ungrouped. Rows sort
  by Type, then repo name.
- **Repo** names link to that repo's pull requests page on GitHub (`…/owner/repo/pulls`, new tab).
  The address comes from the local git remote, not from GitHub, with any embedded credentials dropped.
- **Columns** = every stage something is promoted out of, in pipeline order (the longest pipeline
  sets the order; others follow in first-seen order), then one **end column** for the last stages.
  Nothing is promoted out of a last stage, so `prod-eks` and `production` share that column; when
  repos end in different stages each row names its own.
- Column headers drop the prefix every stage shares (`deploy/dev` shows as `dev`); the full name is the tooltip.
- **Column header** carries `Sync all n` when n visible rows have an allowed sync in that column.
  It asks for confirmation naming the count, then starts one single-step promotion per repo.
- The group filter and the check timer stay in the top bar, plus a **Refresh** button and
  "compared 2 min ago".
- The existing promotion cards stay below the grid under **Activity** (Stop / Resume / Delete /
  Clear finished are unchanged). The repo-pick form and "from stage" select are removed; the grid
  replaces them.

## 4. Approaches considered

1. **GitHub compare per step, cached in the server (chosen).** Same call the engine already uses to
   decide whether a step has anything to promote, so the grid and the engine can never disagree.
   Cost: one `gh api compare` per step, about 3 per repo; hence a cache.
2. **Local git (`fetch` + `rev-list --count`).** No API calls, but it fetches in the main checkouts
   on a timer and can disagree with what GitHub will put in the PR. Rejected.
3. **Compare only on click.** Cheapest, but the page would open empty, which defeats the purpose.

## 5. Design

### Core (`packages/core/src/promote`)

- `Comparison` gains `behindBy: number`; `GhClient.compare` reads `.behind_by`.
- `createPromotion(repo, { from, single })`: with `single: true` only the step starting at `from`
  is created. `single` without `from` is a `PromotionError`.
- New `matrix.ts`, class `StageMatrix`:
  - `snapshot()` returns `{ rows, checkedAt, refreshing }`; each row is
    `{ repoId, repoName, stages, steps: [{ from, to, ahead, behind, error?, checkedAt }] }`.
  - `refresh({ repoIds? })` re-compares, at most 4 `gh` calls at a time; overlapping calls share one pass.
    A failed compare records `error` on that step only.
  - Results live in memory. The repo slug is cached per repo path.
- `PromotionWorker` owns a `StageMatrix`, exposes it as `worker.matrix`, and:
  - refreshes all rows when the snapshot is older than 5 minutes and someone asks for it
    (stale-while-revalidate: the old snapshot is returned at once);
  - refreshes one repo's row whenever a step of its promotion changes status (PR opened, merged, skipped).
  - makes no GitHub calls for the matrix while checks are paused, same as promotions.

### Server

- `GET /promotions/matrix` → snapshot (triggers the stale refresh above).
- `POST /promotions/matrix/refresh` → forces a full refresh, returns the snapshot when done.
- `POST /promotions` accepts `single: boolean` alongside `repoIds` and `from`.

### Web

- `PromotionsPage` renders the grid from `matrix` + `promotions` + `repos` + `groups`, polling as today.
- New `PromotionGrid` component holds the table and cell logic of §2; `StepChain` and the cards are kept as is.
- Group names and columns are derived in the web layer; the server returns per-repo stages only.

## 6. Testing

- Core: `createPromotion` single-step; `StageMatrix` with a fake `GitHubClient` (counts, error on one
  step, concurrency cap, shared pass, per-repo refresh after an event).
- Server: the two new routes and `single` on `POST /promotions`.
- Web: cell states of §2 and `Sync all` counting only allowed cells.
- Manual: run the app against the registered repos and compare three cells with GitHub's compare page.

## 7. Left to the builder

Exact CSS, skeleton shape, wording of tooltips and the confirmation.
