# Architecture

This document describes the live implementation in [korca-spike/](../korca-spike/) (`manifest.yml`, `src/product/*.js`, and SQL migrations `v001` through `v036`).

## Sources and execution identities

Korca reads three Atlassian sources under ten OAuth scopes declared in [korca-spike/manifest.yml](../korca-spike/manifest.yml). It makes no external network requests.

| Source | Data read | Execution identity | Reason |
|---|---|---|---|
| Jira REST (`/rest/api/3/search/jql`, `/issue/{key}`, `/issue/{key}/changelog`, `/status`, `/user/bulk`, `/user/assignable/search`, `/mypermissions`) | Resolved issues, Done-transition changelog actors, labels, components, assignability, and admin permissions. | `api.asApp()` for background raw-index writes. `api.asUser(viewerAccountId)` for all viewer reads, page re-checks, panel reads, Rovo actions, and admin checks. `api.asUser(event.atlassianId)` with `asApp()` fallback for panel analysis jobs. | Background index maintenance does not authorize viewer output. Every viewer-visible read runs under the calling user's identity. |
| Teamwork Graph (`requestTeamworkGraph`) | Curated `jiraWorkItemLinkedExternalPullRequests` (Bitbucket Cloud pull requests; GitHub uses the same query but author credit is not verified live), persisted Cypher `korca-pr-creator-v2` via `customQuery`, and curated `confluencePageCreator` and `confluencePageContributors`. | Always `api.asUser(accountId)`, using the viewer on interactive reads, the event actor on event jobs, or `last_actor_account_id` on background index rotation. Never `asApp()`. | Forge exposes no `asApp().requestTeamworkGraph` method. Teamwork Graph requires a user token with `allowImpersonation: true` for offline jobs. |
| Confluence REST (`/wiki/rest/api/search`, `/wiki/api/v2/pages`, page version history) | Runbooks matching topic labels or issue keywords, `[Superseded]` and `superseded` exclusions, space filters, and version-history authorship fallback. | Always `api.asUser(accountId)`, following the same user-context rules as Teamwork Graph. | Enforces the viewer's Confluence space and page permissions. Any read failure degrades to zero documentation credit. |

### Persisted Cypher query

Raw `cypherQuery` is unavailable to new Forge apps. Korca uses one registered persisted Cypher query executed through `customQuery`:

- **Name:** `korca-pr-creator-v2`
- **Query key:** `9426d89c-92e8-499d-8798-b27c2f14657b`
- **Parameter:** `prAri` (`ARI`, required)
- **Cypher:**

```cypher
MATCH (user:AtlassianUser)-[:external_user_created_external_pull_request]->(pr:ExternalPullRequest {ari: $prAri})
RETURN user
```

Korca uses the canonical edge `external_user_created_external_pull_request` because the logical edge `atlassian_user_created_pull_requests` returned zero creators in live testing.

## Storage schema

All state lives in tenant-scoped Forge SQL (MySQL), managed by ordered migrations `v001` through `v036` in [korca-spike/src/product/store.js](../korca-spike/src/product/store.js). Every query uses parameterized statements.

### Raw expertise index

These tables hold shared project-scoped write-side state. They never authorize what a viewer sees.

| Table | Row meaning | Writers | Never stores |
|---|---|---|---|
| `expertise_topics` (`v017`) | One topic label (`korca-topic-*`, or non-generic fallback label) in a project, with `computed_as`, `source`, and `seen_generation`. | Event writers, incremental sweep, and full sweep. | Viewer counts, rankings, or permissions. |
| `expertise_evidence` (`v018`) | One raw evidence reference for a `(topic_key, evidence_id)` pair: `resolved-issue`, `pr-author`, or `doc-author`, stamped with `computed_as`, `source`, `issue_updated_at`, and `seen_generation`. | Event writers, incremental sweep, full sweep, and additive user-context discovery. | Ranked candidate lists, explanations, or visibility flags. |
| `expertise_index_issues` (`v024`, `v029`) | Counted Done membership: one row per Done issue key in a project with `created_day`, `issue_updated_at`, `input_version` (`2`), and `seen_generation`. | Event writers, incremental sweep, and full sweep. | Open issues or per-viewer data. |
| `expertise_index_tombstones` (`v033`, `v034`) | Per-issue deletion fence `(installation_id, project_key, issue_key, deleted_generation, deleted_at, pending_cleanup)` that stops an older in-flight sweep from restoring a deleted or reopened issue and queues pending cleanup if lease retries exhaust. | `removeIndexIssue`, `recordIndexTombstone`, and `recordPendingRemoval`. | Viewer data or evidence payloads. |
| `expertise_areas` (`v019`) | Shared name-to-area cache mapping `(installation_id, topic_name, area_list_hash)` to an area name plus `computed_as`. | Map read path after bounded one-name LLM calls. | Evidence IDs, issue keys, counts, viewer IDs, or local label and component assignments. |
| `expertise_index_state` (`v020`, `v030` to `v032`, `v035`, `v036`) | Per-project metadata: monotonic `generation`, full-sweep cursor, source-rotation cursors, `last_actor_account_id`, sweep watermarks, `incremental_cursor_json`, `last_auto_build_at`, and `last_failure_code`. | Event bumps, incremental sweep, full sweep, and admin rebuilds. | Viewer state or evidence payloads. |
| `expertise_sql_admission` (`v023`) | Installation-wide SQL budget ledger (`slot_key = ''`) and advisory lease rows (`index-pass`, `rebuild`, and `viewer-check`). | `sqlAdmission.js`. | Domain evidence or user content. |

### Per-viewer checked snapshot

These tables store verified evidence for one viewer in one project. Rows are never shared across viewers.

| Table | Row meaning | Writers | Never stores |
|---|---|---|---|
| `expertise_checks` (`v021`, `v025`, `v026a`) | One evidence item verified for one viewer in one `run_id`, with `input_json`, `component`, `issue_created_at`, `checked_at`, and `stage` (`staging` or `published`). | `viewerChecks.js` consumer as `api.asUser(viewerAccountId)`. | Cross-viewer rows, final rankings, or LLM explanations. |
| `expertise_check_runs` (`v022`) | State of one viewer check pass (`pending`, `done`, or `failed`), its `stage_key` deduplication lock, `cursor_json`, `partial` flag, and 1-hour `expires_at`. | Resolver (`reserveCheckRun`) and `viewerChecks.js` consumer. | Raw index rows or another viewer's state. |
| `expertise_check_invalidations` (`v027`) | Revocation fence `(viewer, project, topic_key, evidence_id, revision)` recorded when a live page or modal re-check finds an item no longer visible. | Map read path (`recordCheckedRevocations`). | Another viewer's access state. |
| `expertise_names` (`v028`) | Display names resolved as that viewer during a check pass (up to 500 per run) for **People** search and sorting. | `viewerChecks.js` consumer. | Shared cross-viewer directory entries. |

### Issue panel, outcomes, and settings

These tables serve the issue panel, Rovo actions, outcome loop, and admin settings independently of the raw expertise index:

- `product_jobs`, `product_snapshots`, `product_explanations`, `product_assignment_actions`, and `product_analysis_budget` (`v002` through `v014`) store per-issue analysis jobs, evidence snapshots, single-attempt LLM explanations, verified assignment actions, and the 20-per-hour manual analysis budget.
- `product_outcomes` (`v015`) stores one row per `(installation_id, issue_id, changelog_id)` recording how the Done-transition actor compared to the pre-resolution suggestion. The audit columns `suggested_top1` and `suggested_top3_json` are never selected for viewer display.
- `korca_settings` (`v016`) stores one row per installation for evidence-source toggles, Confluence space filters, the auto-analysis toggle, and the admin area list.

## Ranking and retrieval

The pure ranker in [korca-spike/src/product/rank.js](../korca-spike/src/product/rank.js) (`RANKING_VERSION = 'rank-v5'`) computes deterministic ordering scores from four evidence types:

| Evidence type | Base weight |
|---|---|
| Resolved a similar issue (Done-transition actor) | 1.0 |
| Authored a linked Bitbucket Cloud pull request (mapped Atlassian creator) | 0.5 |
| Created a Confluence runbook | 0.3 |
| Contributed to a Confluence runbook | 0.15 |

Each weight is multiplied by term Jaccard similarity and a 180-day recency half-life. Ties break by Atlassian account ID. If no qualifying evidence survives viewer filtering, Korca abstains.

Similarity-first retrieval works as follows:

1. Korca fetches up to 100 Done candidates in the same project in one Jira search, excluding the current issue.
2. Each candidate is scored with normalized Jaccard `similarity()`. Zero-similarity hits are dropped before any changelog read.
3. Korca keeps the top 20 candidates by similarity, breaking ties by recency and issue key, and reads changelogs only for that kept set.
4. Term normalization lowercases text, strips punctuation, applies the Porter stemmer (`stemmer` 2.0.1), and maps stems through a reviewable synonym table of up to 40 entries in [korca-spike/src/product/synonyms.js](../korca-spike/src/product/synonyms.js).
5. JQL and CQL search clauses expand each term across its synonym family using real words (never stems), capped at 4 words per term and 24 clauses total, with Lucene reserved characters escaped.

This retrieval is deterministic keyword matching, not vector or semantic search. Forge LLM never ranks candidates. It writes the explanation for a ranking that has already been computed and maps unlabelled topic names onto the fixed area list.

Snapshots created under `rank-v4` render as stale with `staleReason: 'ranking-version'`, hide their old explanations, and allow manual re-analysis even when the issue itself has not changed.

## Write paths

Six write paths keep the raw index, snapshots, and outcomes current:

1. **Jira issue events (primary index path).** Four triggers handle live updates with no additional OAuth scopes:
	- `issue-created-trigger` (`onIssueCreated`) indexes topic labels without Done membership and enqueues issue-panel analysis when auto-analysis is on.
	- `issue-resolved-trigger` (`onIssueResolved`) runs on Done-category status transitions, records the outcome row, and enqueues an `index-event` job on `expertise-queue`.
	- `issue-index-updated-trigger` (`onIssueIndexUpdated`) runs with `ignoreSelf: true` on changelog changes to `status`, `labels`, `Component`, `components`, `project`, `Key`, `key`, or `summary`. It syncs updated topics and evidence, deletes stale rows, and records deletion tombstones when an issue leaves Done or moves out of the project.
	- `issue-deleted-trigger` (`onIssueDeleted`) runs with `ignoreSelf: true` and removes all index rows for the deleted issue while recording a tombstone.
2. **Automatic first build.** Opening an unindexed project's **Expertise map** enqueues a first full sweep automatically, gated to at most one auto-build start per project per hour (`last_auto_build_at`). Installing or upgrading the app (`app-lifecycle-trigger`) also queues automatic builds for up to 20 projects that contain Done issues. While building, the page shows **Building the expertise map...** with no raw issue count so secured issues cannot leak.
3. **Hourly incremental sweep.** The scheduled trigger `expertise-index-tick` (`onHourlyIndexTick`) runs hourly and queues one `index-run` per indexed project. When a full sweep completed within the last 7 days, `runIndexPass` runs `mode: 'incremental'` over `project = <KEY> AND updated >= "-<N>m" ORDER BY updated ASC, key ASC` across all statuses, with a 5-minute overlap and a persisted `(updated, key)` and `tokenJql` cursor. Unchanged Done issues are skipped.
4. **Weekly or admin full sweep.** A generation-based full sweep runs on first install, on admin **Rebuild index** (at most once per hour per installation), or when 7 days have passed since `last_full_sweep_at`. It walks all Done issues in a fresh monotonic `generation` and deletes unseen rows only if the same generation reaches terminal pagination.
5. **User-context pull-request and runbook discovery.** Pull-request and Confluence rows enter the raw index through three user-context paths: additive discovery during viewer checks, admin rebuilds (up to 40 doc topics and 200 pull-request issues), and hourly source rotation (up to 4 doc topics and 50 pull-request issues using `last_actor_account_id`).
6. **Issue-panel analysis and outcomes.** `analysis-queue` (`consumeAnalysisJob`, 120 s timeout) builds `product_snapshots` and `product_explanations` independently of the expertise index. `onIssueResolved` records `product_outcomes` from the stored snapshot under current `korca_settings`.

## Read paths and viewer safety

Every read path enforces viewer permissions before returning evidence:

- **Issue panel and Rovo actions.** At render time, `visibility.js` re-checks stored Jira issue keys, linked pull requests, and Confluence runbooks as the calling viewer, drops hidden inputs, recomputes the pure ranking, and hides any explanation that cites filtered evidence.
- **Expertise map viewer snapshot.** Opening the map with no snapshot or one older than 1 hour (`CHECK_TTL_MS`), or clicking **Check again**, queues a deduplicated `viewer-check` job on `expertise-queue` (300 s timeout). The consumer re-verifies indexed Jira keys, linked pull requests, and Confluence runbooks as `api.asUser(viewerAccountId)` under current settings. All Teamwork Graph calls share one concurrency limiter (`VIEWER_CHECK_TWG_CONCURRENCY = 5`). Creator lookups are skipped when the raw index already stores the mapped author, because the viewer's own pull-request read still proves visibility. Passing items write to `staging`, prune against `expertise_check_invalidations`, and publish in one atomic status update.
- **Stale-while-refreshing window.** If a viewer opens the map with an expired snapshot that is at most 24 hours old (`CHECK_STALE_MAX_MS`) and has no newer revocation fence, Korca serves it immediately labelled **Checked for you at \<time\> · refreshing...** while the background refresh runs, then replaces it in place. Older, missing, or revocation-fenced snapshots show **Checking your access...**.
- **Live page and modal re-checks.** Summary cards, totals, search, sorting, charts, and **People** and **Areas** rollups come from the viewer's checked snapshot. Every row shown on the current **Topics** page, the topic details modal, and the **Impact** modal is re-checked live as the viewer on that read. A failing item is removed with no placeholder, recorded in `expertise_check_invalidations`, and triggers a refresh.

Per-page re-check budgets (`recheckBudgetsFor`) scale with the selected page size:

- **10 rows (default):** at most 1 Jira `key in` call (99 keys), 2 doc CQL and bulk calls (20 pages), 50 pull-request creator lookups, 1 `/user/bulk` call (50 accounts), and 1 track-record JQL call (99 keys).
- **20 rows:** at most 2 Jira `key in` calls (198 keys), 4 doc CQL and bulk calls (40 pages), 100 pull-request creator lookups, 2 `/user/bulk` calls (100 accounts), and 1 track-record JQL call (99 keys).

## Areas

Area assignment runs per viewer over that viewer's checked `resolved-issue` rows (`areas.js` and `llmAreas.js`) so hidden issues cannot alter a viewer's areas:

1. **Checked `korca-area-*` label majority.** Each checked issue votes once per distinct normalized label suffix, with alphabetical tie-breaking.
2. **Checked component majority.** If no checked issue has a `korca-area-*` label, the most common component across checked issues wins. Names matching an admin or default area adopt that list's spelling. Unmatched local names keep their own spelling.
3. **Shared name-to-area cache.** Topics with neither a checked label nor a checked component look up `(installation_id, lower(topic_name), sha256(area_list))` in `expertise_areas`. Changing the admin area list changes the hash and invalidates prior cached entries immediately.
4. **Bounded one-name LLM pass.** Uncached topic names call Forge LLM one name at a time (`AREA_LLM_MAX_NAMES = 12`, `AREA_LLM_BUDGET_MS = 6000` ms, concurrency 3, 24 max completion tokens). Only exact list matches or `OTHER` are cached. Failed or late calls fall back to `Other` without caching.

## Budgets, admission, and failure safety

- **Shared SQL admission.** Forge caps SQL execution time at 62.5 seconds per minute and DML at 150 statements per second per installation across all concurrent invocations. `sqlAdmission.js` reserves capacity in `expertise_sql_admission` before statements run (`55000` ms/min and `120` DML/s ceilings) and settles elapsed time afterward.
- **Per-project writer lease.** All raw-index writers for a project serialize on one advisory lease (`330` s TTL, renewed every `60` s with revision fencing). Refused events defer for `15` s up to `12` retries before falling back to the hourly incremental sweep. Exhausted delete or move-out events record a `pending_cleanup = 1` tombstone that the next sweep drains.
- **Per-run caps and backoff.** Index passes stop at 20 pages, 2,000 issues, 400 SQL statements, or a pre-write estimate of 30,000 rows, queueing a continuation with their cursor. Viewer checks stop at 2,000 keys, 400 pull-request lookups, 200 doc pages, 400 statements, 500 names, and 10 continuations inside the 300 s consumer timeout. SQL rate-limit errors re-queue with exponential backoff (60 s to 900 s).
- **Fail-closed degradation.** An unreadable `korca_settings` row falls back to Jira-only evidence with auto-analysis off. A Teamwork Graph or Confluence failure drops only that source's credit for the read and never deletes index rows or falls back to `asApp()`. A failed core Jira visibility check hides unverified rows.

## Data flow

```mermaid
flowchart TD
	subgraph Sources["Atlassian sources"]
		J["Jira REST (issues, changelogs, labels, components)"]
		G["Teamwork Graph (linked PRs, korca-pr-creator-v2, page authors)"]
		C["Confluence REST (CQL runbooks, v2 pages, versions)"]
	end

	subgraph Writers["Background writers (shared SQL admission)"]
		E["Jira events: created, Done, updated-filter, deleted"]
		I["Hourly incremental sweep (updated >= -Nm + tokenJql)"]
		F["Full sweep (install, Rebuild, or every 7 days)"]
		P["Panel analysis and outcome loop"]
	end

	subgraph SQL["Forge SQL (MySQL, v001-v036)"]
		RI["Raw index: expertise_topics, expertise_evidence, expertise_index_issues, tombstones, state"]
		AC["Shared cache: expertise_areas (name to area only)"]
		AD["Admission: expertise_sql_admission (leases and ledger)"]
		PS["Panel and config: product_jobs, product_snapshots, product_outcomes, korca_settings"]
		VC["Per-viewer snapshot (1 h fresh): expertise_checks, check_runs, invalidations, names"]
	end

	subgraph Readers["Viewer-scoped reads (api.asUser)"]
		CK["Viewer check consumer (300 s, additive PR and doc discovery)"]
		MAP["Expertise map (snapshot aggregates and live page or modal re-check)"]
		PNL["Issue panel and Rovo actions (live viewer re-check and rank-v5)"]
	end

	J -->|"asApp"| E
	J -->|"asApp"| I
	J -->|"asApp"| F
	G -->|"asUser"| E
	G -->|"asUser"| I
	G -->|"asUser"| F
	G -->|"asUser"| CK
	G -->|"asUser"| P
	C -->|"asUser"| E
	C -->|"asUser"| I
	C -->|"asUser"| F
	C -->|"asUser"| CK
	C -->|"asUser"| P
	J -->|"asUser or asApp"| P
	E --> RI
	I --> RI
	F --> RI
	E -.->|"lease and budget"| AD
	I -.->|"lease and budget"| AD
	F -.->|"lease and budget"| AD
	CK -.->|"lease and budget"| AD
	P --> PS
	RI -->|"asUser re-check"| CK
	CK -->|"staging to published"| VC
	CK -->|"additive PR and doc"| RI
	VC --> MAP
	AC --> MAP
	PS --> MAP
	J -->|"live re-check"| MAP
	G -->|"live re-check"| MAP
	C -->|"live re-check"| MAP
	PS --> PNL
	J -->|"live filter"| PNL
	G -->|"live filter"| PNL
	C -->|"live filter"| PNL
```

## Measured timings

These timings were recorded on the seeded development project (20 topics, 75 to 76 Done issues, 65 pull requests, and 26 runbook references). They are observed measurements, not latency guarantees.

| Operation | Measured on seeded dev project | Budget or ceiling |
|---|---|---|
| Event update (Done, relabel, reopen, or delete) | 2.9 to 8.5 s from trigger to SQL index (1 issue read) | 25 s trigger enqueue, 300 s consumer |
| Hourly full sweep (pre-incremental baseline) | 29.6 s (76 issues read, 99 SQL statements) | 20 pages, 2,000 issues, 400 statements |
| Hourly incremental sweep | 14.3 s (0 changed Jira issues, 13 SQL statements, 25 PR and 4 doc rotations) | 20 pages, 2,000 issues, 400 statements |
| Background viewer check (`VIEWER_CHECK_TWG_CONCURRENCY = 5`) | 22.5 s (down from 51.6 to 57.5 s at concurrency 2, 0 throttles) | 300 s consumer, 2,000 keys, 400 PRs, 200 pages |
| Map first paint: **Topics** (10 rows, default) | 3.1 to 5.4 s warm, 6.1 to 7.3 s cold, 0 degrades | 8 s target inside 25 s resolver |
| Map first paint: **Topics** (20 rows) | 7.1 to 7.7 s warm, 8.9 s cold, 0 degrades | 8 s target inside 25 s resolver |
| Map first paint: **People** and **Areas** | **People** 0.9 s warm. **Areas** 0.8 to 0.9 s warm, 3.8 to 4.7 s cold | 25 s resolver, 6 s area-LLM budget |

Not yet measured on a live tenant: 1,000-topic scale benchmarks (multi-pass viewer checks and SQL admission contention under concurrent load) and a restricted-persona browser session (covered by unit tests and REST query checks).
