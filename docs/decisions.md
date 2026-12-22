# Architecture decisions

This log explains why Korca is built the way it is, what trade-offs it accepts, and when to revisit each decision. Decisions are ordered chronologically by ADR ID.

## ADR-001 to ADR-019: Forge-native architecture

Korca runs entirely on Atlassian Forge (UI Kit, Forge SQL, Forge LLM, async events, scheduled triggers, and Rovo) with no external Neo4j database, external backend, or external LLM egress.

Why:

- Running inside Forge keeps customer data on the Atlassian platform and qualifies the production deployment for **Runs on Atlassian**.
- Teamwork Graph handles native organizational relationships, while Forge SQL stores derived snapshots, index rows, outcomes, and settings.
- A Forge UI Kit frontend avoids building and hosting a separate web stack.

Revisit when a core traversal cannot be expressed with curated queries, persisted Cypher, or native REST APIs, or when Forge SQL limits block production workloads.

## ADR-022: Credit Done-transition actors, not assignees or reporters

Korca gives resolution credit (weight 1.0) only to the Jira account that performed the latest transition to a Done-category status on a similar resolved issue. Current assignees and reporters receive no credit for holding those roles alone.

Why:

- On many teams, the Assignee field names the lead, triager, or on-call engineer who received the ticket rather than the engineer who solved it.
- Crediting the Done-transition actor separates real resolution work from triage assignment.

Revisit when teams adopt workflows where an automation account transitions issues to Done on behalf of human resolvers.

## ADR-023: Re-check evidence visibility as the viewer

Every issue-panel read, Rovo read, displayed **Topics** row, and map modal filters stored evidence through the calling viewer's own Jira, pull-request, and Confluence access, recomputes the pure ranking, and hides any explanation that cites filtered evidence.

Why:

- Background analysis runs as the event actor (`api.asUser(event.atlassianId)` with `asApp()` fallback). Showing a cached ranking or explanation directly would leak restricted issues, pull requests, or runbooks to viewers who cannot access them.
- The ranker is pure and fast to recompute on read.

Amended by ADR-028 for expertise-map aggregates only. Revisit if read-time re-checks exceed Forge resolver latency limits at scale.

## ADR-024: Credit mapped pull-request creators via persisted Cypher

Linked Bitbucket Cloud and GitHub pull requests earn 0.5 weight once per person per evidence issue only when Teamwork Graph maps the creator to an `AtlassianUser.accountId`. Bitbucket Cloud authors map natively to Atlassian accounts, while GitHub authors are expected to map after linking their GitHub account to Atlassian. Credit for GitHub authors has not been verified on a live site. Reviewers and unmapped `ThirdPartyUser` authors earn no credit and appear as context only.

Why:

- Curated per-issue pull-request queries returned authors as `ThirdPartyUser`, and curated user-level pull-request filters were unavailable in-app.
- Registering persisted Cypher query `korca-pr-creator-v2` on the canonical `external_user_created_external_pull_request` edge resolved mapped Atlassian creators reliably without building an unverified manual mapping table or adding external OAuth egress.

Revisit if Atlassian exposes mapped Atlassian creators directly on curated per-issue queries, or if cross-site persisted-query support changes.

## ADR-025: Credit Confluence runbook authorship

Korca searches up to 10 viewer-visible Confluence pages using the same normalized keywords as Jira. Page creators earn 0.3 weight and other contributors earn 0.15 weight, scaled by title similarity and recency. Pages titled `[Superseded]` or labelled `superseded` earn no credit.

Why:

- Engineers who maintain runbooks often hold deep operational knowledge that does not appear in recent Jira transitions.
- Authorship comes from curated Teamwork Graph `confluencePageCreator` and `confluencePageContributors`, falling back per page to Confluence v2 version history.
- If a Confluence read fails at render time, Korca drops all documentation credit and re-ranks from Jira and pull requests so a Confluence outage never breaks the issue panel.

Revisit if documentation authorship proves noisy on production teams or if Teamwork Graph changes its curated page-authorship fields.

## ADR-026: Resolver-only outcome feedback loop

When an issue transitions to Done, Korca compares the Done-transition actor against the stored pre-resolution suggestion and records one row in `product_outcomes`. The panel names only the resolver and their rank in the suggestion, never the other suggested names. The **Suggestion accuracy** card counts only issues that pass the viewer's own bounded Jira visibility check (up to 99 keys).

Why:

- Naming previously suggested candidates from a background snapshot could expose inferences derived from evidence the current viewer cannot see.
- Korca tunes no weights and runs no model training. The resolver's Done transition automatically becomes resolution evidence at weight 1.0 for future similar issues.

Revisit if teams need per-person suggestion analytics, which would require a separate viewer-safety design.

## ADR-027: Read-time admin settings that fail closed

Jira administrators with the `ADMINISTER` permission configure evidence sources (pull requests and Confluence runbooks), Confluence space filters, auto-analysis, and the expertise-map area list on the **Korca settings** page. Jira resolutions stay enabled.

Why:

- Read-time enforcement drops disabled sources immediately across the panel, expertise map, and Rovo without rescanning stored data.
- Re-checking `ADMINISTER` on every read and save prevents unauthorized access.
- If Korca cannot read the settings row, it fails closed to Jira-only evidence with auto-analysis off and shows a notice, rather than leaking disabled sources.

Revisit if organizations require per-project settings rather than one installation-wide row.

## ADR-028: Scale the expertise map with a raw index and per-viewer snapshots

The expertise map separates background data collection from viewer authorization so it can scale toward 1,000 topics and tens of thousands of issues without hitting Forge's 25 s resolver ceiling or installation-wide SQL limits.

### Raw index and three-tier updates

A shared, project-scoped raw index collects Jira topics, Done membership, and evidence references as `asApp()` and from user-context rotation. It never authorizes what a viewer sees.

Index maintenance uses three tiers with no new OAuth scopes:

1. **Jira issue events** (`created`, `updated` with a narrow changelog filter and `ignoreSelf: true`, and `deleted` with `ignoreSelf: true`) apply changes within seconds.
2. **An hourly incremental sweep** queries `updated >= "-<N>m"` across all statuses with a 5-minute overlap to catch missed events.
3. **A rare full sweep** runs on first open, on app install or upgrade (up to 20 projects), on admin **Rebuild index** (once per hour), or every 7 days to reconcile cascading changes and downtime gaps.

All raw-index writers for a project serialize on one advisory lease and reserve capacity through a shared per-installation SQL admission ledger (`55000` ms/min execution and `120` DML/s ceilings).

### Per-viewer checked snapshot and stale-while-refreshing trade-off

When a viewer opens the map, a background job (`viewerChecks.js`, 300 s timeout, shared Teamwork Graph concurrency 5) re-verifies indexed evidence as that viewer and stores only passing IDs for 1 hour (`CHECK_TTL_MS`).

- **Aggregates** (summary cards, totals, search counts, sort order, charts, and **People** and **Areas** rollups) read from that viewer's snapshot.
- **Stale-while-refreshing:** an expired snapshot up to 24 hours old (`CHECK_STALE_MAX_MS`) is served immediately labelled **Checked for you at \<time\> · refreshing...** while a deduplicated refresh runs, unless a revocation fence invalidates it.
- **Displayed evidence:** every row on the visible **Topics** page, the topic details modal, and the **Impact** modal is re-checked live as the viewer on that read. A failing row is removed with no placeholder and records a revocation fence.

Accepted trade-off: after a viewer loses access to an off-page item, aggregate numbers and rollups can reflect it for up to 1 hour, or up to 24 hours while a labelled refresh runs, until the refresh completes or the viewer clicks **Check again**. Displayed evidence rows and links never lag.

### Viewer-invariant areas

Topic areas derive per viewer from checked evidence only: checked `korca-area-*` label majority, then checked component majority (keeping unmatched local names), then a bounded one-name LLM mapping onto the admin area list cached by `(topic_name, area_list_hash)` with `Other` fallback. Changing hidden issues or hidden topics cannot change a viewer's areas.

Revisit ADR-028 if 1,000-topic live measurements show that per-viewer refreshes overrun installation SQL budgets or if review requires zero aggregate lag on permission revocation.

## Rank-v5 amendment: Similarity-first retrieval and deterministic normalization

`rank-v5` keeps the `rank-v4` weights, 180-day recency half-life, abstention rules, and viewer re-checks, while fixing two retrieval limits observed in testing:

- **Similarity-first retrieval.** Fetching the 20 most recent Done matches could push the most similar historical issue out of the window on busy topics. `rank-v5` fetches up to 100 Done candidates in one Jira call, drops zero-similarity matches before reading changelogs, and keeps the top 20 by Jaccard similarity.
- **Deterministic normalization.** `rank-v5` applies the Porter stemmer (`stemmer` 2.0.1) and a small reviewable synonym map in [korca-spike/src/product/synonyms.js](../korca-spike/src/product/synonyms.js), while expanding Jira and Confluence search clauses with real words only.

Revisit if keyword matching misses too many valid historical issues in production teams and justifies evaluating semantic retrieval.
