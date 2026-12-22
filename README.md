<h1>
  <img src="docs/images/logo.png" alt="" width="36" align="top">
  Korca
</h1>

Jira records who was assigned. Korca finds who fixed similar problems and maps who knows what across a project.

Korca is an Atlassian Forge app for Jira. It reads evidence from past work: who transitioned similar issues to Done, who authored linked Bitbucket Cloud pull requests, and who wrote or edited Confluence runbooks. A deterministic ranker scores candidates from that evidence. A language model never ranks. It writes the explanation for a finished ranking and maps unlabelled topic names onto an area list.

## What Korca does

### Suggested experts on every issue

Every Jira issue includes a **Korca: suggested experts** panel. A status badge and an explanation appear above a **Suggested experts** accordion styled like the Jira Triage Agent card. Inside the accordion, each expert card shows an avatar, name, score badge, and evidence counts, with the #1 expert expanded by default.

Each expanded card groups evidence under **Linked issues**, **Pull requests** (with uncounted pull requests marked `context only`), and **Runbooks** (`author` or `contributor`). Clicking **Assign** opens **Confirm assignment**, and the backend verifies Jira's assignee after confirmation. The footer bar displays the active sources line, any stale-analysis note, and one action button: **Analyse this issue** or **Refresh suggestions**.

![Korca suggested experts panel on KORCA-164 with expert cards, grouped evidence, and an Assign button](docs/images/issue-panel.png)

When an issue moves to Done, the panel records how the pre-resolution suggestion matched the actual resolver. That resolution then counts as evidence for future similar issues.

![Outcome line on a resolved issue showing that Korca's #1 suggestion matched the resolver](docs/images/outcome-line.png)

### Concentration warning and backup

The panel warns you when one person holds all credited evidence or when the leader holds at least 80% of it. It also names a possible backup or states **No backup with evidence**.

On the expertise map's **People** view, each person shows `single expert`, `top expert`, and `backup` badges alongside departure exposure. Opening **Impact** displays a four-column table (**Topic**, **Their rank**, **Risk after**, and **Backup**) sorted by worst remaining risk first.

![People view with the Impact modal showing topics with and without a backup](docs/images/people-what-if.png)

### Rovo: Korca owner finder

The **Korca owner finder** Rovo agent exposes two read-only actions:

- `suggest-owner-action` accepts a Jira issue key and returns the ranked suggestion, evidence links, and track record.
- `find-experts-action` accepts a topic name with no issue key and returns up to three experts with evidence.

Both actions re-check evidence against the asking user's permissions and never assign issues.

### Expertise map

The **Expertise map** project page provides three views (**Topics**, **Areas**, and **People**) over each viewer's checked evidence. Four summary cards appear above the views:

- **Suggestion accuracy** shows the top-1 match rate over viewer-visible resolved issues (91% on seeded demo data, with #1 matching 21 of 23 issues and top 3 matching 22 of 23).
- **Fragile topics** counts topics with evidence that are single-expert or concentrated, plus how many had 3 or more new issues in 30 days.
- **Key person** identifies the person with the most single-expert topics and how many topics they back up.
- **Riskiest area** identifies the area with the highest number of at-risk topics.

The **Topics** view supports server-side search, area filtering, **Needs attention only**, sorting (**Most urgent**, **Topic A-Z**, **Fewest people**, and **Most active (30 d)**), and paging at 10 or 20 rows.

![Expertise map Topics view with summary cards, ranked experts, risk badges, and the area filter](docs/images/expertise-map.png)

The **Areas** view displays the **Riskiest areas** chart above a per-area table. Clicking an area opens **Topics** filtered to that area.

![Areas view with the Riskiest areas chart and per-area rollup](docs/images/areas.png)

### Admin settings

Jira administrators with the `ADMINISTER` permission can open **Korca settings** under Jira admin settings or from the settings button on the expertise map. Administrators can toggle pull requests and Confluence runbooks, enable or disable auto-analysis on new issues, restrict Confluence to specific spaces, and edit the expertise-map area list. Leaving the area list empty uses eight defaults: `Backend`, `Frontend`, `Infrastructure`, `Data`, `Security`, `Quality`, `Support`, and `Integrations`. Permissions are re-checked on every read and save.

![Korca admin settings page with evidence-source toggles, auto-analysis, and a Confluence space filter](docs/images/settings.png)

## How it works

Korca scores candidates (`rank-v5`) from four evidence types, each multiplied by normalized Jaccard term similarity and a 180-day recency half-life:

| Evidence | Weight |
|---|---|
| Resolved a similar issue (Done-transition actor) | 1.0 |
| Authored a linked Bitbucket Cloud pull request (mapped Atlassian creator) | 0.5 |
| Created a Confluence runbook | 0.3 |
| Contributed to a Confluence runbook | 0.15 |

The ranker is deterministic. Identical inputs produce identical order, ties break by account ID, and Korca abstains when no evidence survives filtering. Similarity-first retrieval fetches up to 100 Done candidates in one search, drops zero-similarity matches before reading changelogs, and keeps the top 20 by similarity using Porter stemming and a reviewable synonym list.

Every evidence read on the issue panel, Rovo, displayed **Topics** rows, and map modals is re-checked as the calling viewer. Hidden evidence is removed, the ranking is recomputed, and any explanation citing hidden evidence is hidden.

The expertise map separates background indexing from viewer authorization. Narrowly filtered Jira issue events, an hourly incremental sweep, and a weekly full sweep maintain a raw project index in Forge SQL. When a viewer opens the map, a background pass re-checks indexed items as that viewer and writes a 1-hour per-viewer checked snapshot for summary cards, search, sorting, charts, and rollups. An expired snapshot up to 24 hours old can render labelled **refreshing...** while a background refresh runs. Displayed rows and modals always re-check live as the viewer.

Pull-request authorship (from connected Bitbucket Cloud repositories) and Confluence authorship come from Teamwork Graph using curated queries plus one persisted Cypher query (`korca-pr-creator-v2`) executed through `customQuery`. Bitbucket Cloud authors map to Atlassian accounts natively. GitHub pull requests go through the same Teamwork Graph query and have appeared as linked context in testing, but credit for GitHub authors has not been verified on a live site. The demo and the benchmark use Bitbucket only. For the full storage schema, triggers, budgets, and timings, read [Architecture](docs/architecture.md). For design rationale and accepted trade-offs, read [Architecture decisions](docs/decisions.md).

## Benchmark results

On a pre-registered 40-case synthetic benchmark against the native Jira Triage Agent (both re-run on 25 November 2026), Korca (`rank-v5`) matched the ground-truth fixer on **38 of 40 cases (95.0%)**, 95% CI [83.5%, 98.6%], identical to `rank-v4`. The native Jira Triage Agent matched **15 of 40 cases (37.5%)**, 95% CI [24.2%, 53.0%], up from 35.0% on 18 November.

- On contrast cases where the historical assignee differed from the fixer, Korca matched **10 of 10** versus **1 of 10** for the Triage Agent.
- Precision when suggesting was **28 of 28** for Korca versus **5 of 8** for the Triage Agent.
- Exact McNemar test: `b = 23`, `c = 0`, `p = 2.38e-7`.

This benchmark is a mechanism test on synthetic data built around Korca's signals with operator-controlled personas and a single run per tool. It does not score the Triage Agent's issue-type, description, label, or duplicate suggestions, and it is not a production accuracy claim. On a separate pre-registered 10-issue `rank-v5` track-record batch, Korca's #1 suggestion matched the fixer on **10 of 10** issues (combined map card: **91%**, 21 of 23 top-1, 22 of 23 top-3). Read the full methodology, statistics, and threats to validity in [Benchmark report](docs/benchmark.md).

## Built with

Korca runs on the Atlassian platform with no external network egress:

- **Atlassian Forge** for UI Kit (`@forge/react`), Forge SQL (MySQL), Forge LLM (Claude), async queues, triggers, and Rovo.
- **Teamwork Graph** for curated pull-request queries (ingested from Bitbucket Cloud), Confluence authorship queries, and one persisted Cypher query.
- **Jira and Confluence REST APIs** for changelogs, assignability, permissions, pages, and version history.
- **Node.js 24** (`nodejs24.x`) runtime, qualifying for **Runs on Atlassian**.

## Install and try

[**Install Korca**][install] on a Jira Cloud site you administer. Install it on Jira first, then open the same link again and install it on Confluence on the same site, so that Korca can read runbooks.

Follow the [Install guide](docs/install-guide.md) to install Korca and test each feature. Installing Teamwork Graph scopes requires organization administrator consent.

## Repository layout

- [korca-spike/](korca-spike/): Forge app manifest, UI Kit frontend, backend modules, and unit tests. The folder keeps its initial feasibility name.
- [docs/](docs/): [Install guide](docs/install-guide.md), [Architecture](docs/architecture.md), [Architecture decisions](docs/decisions.md), [Benchmark report](docs/benchmark.md), and product screenshots in [docs/images/](docs/images/).
- [korca-codegeist-2026/bench/](korca-codegeist-2026/bench/): pre-registered benchmark fixtures, result files, and the analysis script.
- [korca-codegeist-2026/seed/](korca-codegeist-2026/seed/): synthetic demo fixtures, seeding scripts, and pre-registered track-record records.

## Local development

Install Node.js 24 (matching the Forge runtime) and the Forge CLI, then run the checks from `korca-spike/`:

```sh
cd korca-spike
npm install
node --test src/validation.test.mjs src/product/*.test.js
npm run lint
forge lint
forge deploy
```

The test command above runs **827 unit tests** covering ranking, viewer safety, GraphQL batching, the outcome loop, admin settings, raw indexing, per-viewer snapshots, and areas. Run the benchmark and seed planner tests (**11 tests**) from the repository root:

```sh
node --test korca-codegeist-2026/bench/benchmark-tools.test.mjs korca-codegeist-2026/seed/seed-plan.test.mjs
```

## About this repository

Korca for Jira was built for the Atlassian Codegeist 2026 hackathon. Work on the Forge app started on 16 November 2026. This repository is a clean export of the private development repository, published on 22 December 2026.

Two test accounts have been given fictional display names (Devon Jefferson and Daisy J) in the screenshots and in the benchmark result files. No scores, answers or issue data were changed.

## License

[MIT](LICENSE).

[install]: https://developer.atlassian.com/console/install/af3addca-8fb3-4494-bedb-8e18ac50f571?signature=AYABeF3N4CNg6wQv5Gp3EPak7ugAAAADAAdhd3Mta21zAEthcm46YXdzOmttczp1cy13ZXN0LTI6NzA5NTg3ODM1MjQzOmtleS83MDVlZDY3MC1mNTdjLTQxYjUtOWY5Yi1lM2YyZGNjMTQ2ZTcAuAECAQB4CxqLTo9l4lqXuFjNim1xJM%2Bp%2F3TVP9xHS2BrU5DRRucBbLb5dlVjDY8onxd441Yj1QAAAH4wfAYJKoZIhvcNAQcGoG8wbQIBADBoBgkqhkiG9w0BBwEwHgYJYIZIAWUDBAEuMBEEDGZRigUoTBvDCUbptQIBEIA7oDvmEZyP15pYuNd1MiMB0X04C%2BaXN4wq%2BpkVlkiLTcX2OA5tUoQ2zjAzKq6r7JFqEDiyhWg%2FdeLleswAB2F3cy1rbXMAS2Fybjphd3M6a21zOmV1LXdlc3QtMTo3MDk1ODc4MzUyNDM6a2V5LzQ2MzBjZTZiLTAwYzMtNGRlMi04NzdiLTYyN2UyMDYwZTVjYwC4AQICAHi9bVMAkme4qVQX1fQHo6ePw3H40A7cGfz7yrmSfBWMXgGkfvuMFneQRM0sXymrFWHoAAAAfjB8BgkqhkiG9w0BBwagbzBtAgEAMGgGCSqGSIb3DQEHATAeBglghkgBZQMEAS4wEQQM9LvZ8Hw4%2B6Gx0dyVAgEQgDuLQglQ6d%2F%2BCqDoJUVDFGlhwP9VNLj8XFxp%2BJGrgfWMyYIqFYXo6yZK1dPhjZiBT6nGvlujkN6JVW8GWgAHYXdzLWttcwBLYXJuOmF3czprbXM6dXMtZWFzdC0xOjcwOTU4NzgzNTI0MzprZXkvNmMxMjBiYTAtNGNkNS00OTg1LWI4MmUtNDBhMDQ5NTJjYzU3ALgBAgIAeDYASx0XCjkny4iLV6vz%2BKtEGSGT6kdt0QRpkn6D%2FlVEAUHBlOtwXCmWtVi9OLwYBiMAAAB%2BMHwGCSqGSIb3DQEHBqBvMG0CAQAwaAYJKoZIhvcNAQcBMB4GCWCGSAFlAwQBLjARBAykMVXWKRFqmLhGEP8CARCAO%2Bu7pFpplw1Fp%2BVKCrdlx%2FzS77QxiqMVtDEoLzu%2BAQIubqr3TsVXVqnBkiDipkC6W4NOzI0ENZiiSUmrAgAAAAAMAAAQAAAAAAAAAAAAAAAAAD9iPOFLy8c5g8ZECUNSS2T%2F%2F%2F%2F%2FAAAAAQAAAAAAAAAAAAAAAQAAADIHw76S%2BQBIPKKjhDj5IEUXWXhEqUAk1vdBkU7iUZKk%2FMUvHJoSZrwOdmgdYSpR4guStfJFDtuERvXjaDu1dt8d1G4%3D&product=jira&product=confluence
