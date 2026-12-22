# Korca Forge app

This directory contains the Atlassian Forge application for Korca: the issue panel, expertise map project page, admin settings page, Rovo agent, event triggers, scheduled sweep, and async queue consumers.

For the product overview and benchmark summary, read the [repository README](../README.md). For storage tables, indexing lifecycles, and budgets, read [Architecture](../docs/architecture.md).

## Manifest modules

All modules are declared in [manifest.yml](manifest.yml) on runtime `nodejs24.x` (256 MB, `arm64`):

| Module type | Key | Purpose |
|---|---|---|
| `jira:issuePanel` | `korca-owner-issue-panel` | **Korca: suggested experts** issue panel (`owner-panel`). |
| `jira:projectPage` | `korca-expertise-map` | **Expertise map** project page with **Topics**, **Areas**, and **People** views (`expertise-map`). |
| `jira:adminPage` | `korca-admin-settings` | **Korca settings** under Jira admin settings (`admin-settings`). |
| `trigger` | `issue-created-trigger` | Runs `onIssueCreated` on `avi:jira:created:issue` to index topic labels and queue analysis. |
| `trigger` | `issue-resolved-trigger` | Runs `onIssueResolved` on Done-category `avi:jira:updated:issue` transitions for outcomes and indexing. |
| `trigger` | `issue-index-updated-trigger` | Runs `onIssueIndexUpdated` on filtered `avi:jira:updated:issue` events (`ignoreSelf: true`) for index sync. |
| `trigger` | `issue-deleted-trigger` | Runs `onIssueDeleted` on `avi:jira:deleted:issue` (`ignoreSelf: true`) to remove deleted issues from the index. |
| `trigger` | `app-lifecycle-trigger` | Runs `onAppLifecycle` on install and upgrade events to queue capped first builds for projects with Done issues. |
| `scheduledTrigger` | `expertise-index-tick` | Runs `onHourlyIndexTick` hourly to queue incremental sweeps and weekly full sweeps. |
| `rovo:agent` | `korca-owner-agent` | **Korca owner finder** read-only Rovo agent. |
| `action` | `suggest-owner-action` | Runs `rovoSuggestOwner` to return viewer-filtered owner suggestions for an issue key. |
| `action` | `find-experts-action` | Runs `rovoFindExperts` to return topic experts with no issue key. |
| `consumer` | `analysis-job-consumer` | Runs `consumeAnalysisJob` on `analysis-queue` (120 s timeout). |
| `consumer` | `expertise-scan-consumer` | Runs `consumeExpertiseScan` on `expertise-queue` for index passes, index events, and viewer checks (300 s timeout). |
| `sql` | `main-sql` | Tenant-scoped Forge SQL (MySQL). |
| `llm` | `main-llm` | Forge LLM (Claude). |

Eleven Forge functions back these modules: `resolver`, `onIssueCreated`, `onIssueResolved`, `onIssueIndexUpdated`, `onIssueDeleted`, `onHourlyIndexTick`, `onAppLifecycle`, `rovoSuggestOwner`, `rovoFindExperts`, `consumeAnalysisJob`, and `consumeExpertiseScan`.

## Source layout

### Frontend (`src/frontend/`)

UI Kit (`@forge/react`) entry points and shared components:

- `OwnerPanel.jsx`: issue panel with status badge, explanation, collapsible expert cards, confirmation modal, outcome line, and footer actions.
- `ExpertiseMap.jsx`: project page with four summary cards, **Topics**, **Areas**, and **People** views, **Impact** modal, settings popup, and **Check again**.
- `EvidenceGroups.jsx`: shared grouped-evidence component used by the issue panel and topic details modal.
- `AdminSettings.jsx`: Jira administrator settings page.
- `SettingControls.jsx`: shared toggle controls imported by both `AdminSettings.jsx` and `ExpertiseMap.jsx`.

### Entry points (`src/`)

- `index.js`: Forge handler exports referenced by `manifest.yml`.
- `resolvers/index.js`: UI Kit resolvers for the issue panel, expertise map, modals, index builds, and admin settings.
- `validation.mjs`: runtime schema and citation validator for LLM explanations (`validation.test.mjs`).

### Backend (`src/product/`)

Core modules (each logic module has a matching `.test.js` suite):

- `rank.js`: pure deterministic ranker (`rank-v5`), Jaccard similarity over normalized terms, 180-day recency half-life, and concentration calculations.
- `synonyms.js`: reviewable synonym table (up to 40 entries) and phrase folds used by normalization and search expansion.
- `jira.js`: Jira REST similarity-first search (fetch up to 100 Done candidates, keep top 20), Done-transition changelog parsing, and assignability checks.
- `graph.js`: Teamwork Graph curated pull-request queries, persisted Cypher `korca-pr-creator-v2` via `customQuery`, and aliased GraphQL batching.
- `confluence.js`: viewer CQL runbook search, `[Superseded]` exclusion, Teamwork Graph page authorship, and Confluence v2 version-history fallback.
- `visibility.js`: viewer-scoped re-checks (`filterEvidenceForViewer`) and batched Teamwork Graph and Confluence reads.
- `links.js`: URL validation (`parseWebUrl`) and safe Jira browse link construction.
- `panel.js`: issue-panel read, manual analysis trigger, and verified assignment logic.
- `explain.js`: bounded Forge LLM explanation generator bound to an already-computed ranking.
- `expertise.js`: expertise-map reads over per-viewer checked snapshots, server-side search, sorting, paging, live page re-checks, and modals.
- `expertiseIndex.js`: raw project index writers, generation-based reconciliation, incremental and weekly sweeps, event sync, and automatic first builds.
- `viewerChecks.js`: per-viewer check passes, staged writes, atomic publication, revocation fences, and page re-check budgets.
- `areas.js` and `llmAreas.js`: per-viewer area derivation from checked labels and components plus bounded one-name LLM mapping onto the admin area list.
- `sqlAdmission.js`: installation-wide SQL execution-time and DML admission ledger, advisory leases, and backoff.
- `summary.js`: pure helpers for summary cards, table ordering, and **People** departure exposure.
- `outcomes.js`: Done-transition outcome detection and comparison against stored pre-resolution suggestions.
- `rovo.js`: read-only, viewer-filtered Rovo actions.
- `handlers.js` and `jobs.js`: trusted-actor event handling, job keys, bounded retries, and queue consumers.
- `settings.js` and `adminSettings.js`: installation settings model and `ADMINISTER`-gated resolvers.
- `store.js`: Forge SQL persistence and ordered migrations (`v001` through `v036`).
- `index-sqlite-fake.js`, `recheck-fake.js`, `twg-batch-fake.js`, and `index-migration-fixture.js`: test-only fakes for SQLite query execution, viewer re-checks, batched Teamwork Graph calls, and migration ordering.

## Local checks

Run these commands from `korca-spike/` with Node.js 24 selected:

```sh
node --test src/validation.test.mjs src/product/*.test.js
npm run lint
forge lint
git diff --check
```

`node --test src/validation.test.mjs src/product/*.test.js` runs **827 unit tests**.

For Forge CLI installation and authentication, see [Set up Forge](https://developer.atlassian.com/platform/forge/set-up-forge/). Local checks do not deploy the app or exercise Jira and Rovo on a live site.
