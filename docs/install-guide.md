# Install and try Korca

This guide explains how to install Korca on a Jira Cloud test site, connect optional code and documentation sources, and test each feature.

## Prerequisites

Prepare the following before you install Korca:

- A Jira Cloud test site where an administrator can approve app permissions. Teamwork Graph scopes require organization administrator consent. If you are only a site administrator, ask an organization administrator to complete the consent step.
- A Jira project where you can create, read, and assign issues. The candidate you assign must be assignable in that project.
- Resolved issues with similar summaries and a Jira changelog transition to a Done-category status. An empty project can test abstention, but it cannot produce a history-based suggestion.
- Optional code-host and Confluence connections. Without them, Korca ranks from Jira resolution history alone.

## Install the production app

1. Sign in to Atlassian as an administrator who can approve the requested scopes.
2. Open the [Korca installation link][install].
3. Select your Jira Cloud test site and choose **Jira** as the product.
   For Confluence runbook evidence, open the link again and install onto **Confluence** on the same site. Korca calls Confluence only where it is installed.
4. Review the permissions and finish the installation prompts.
5. If Jira prompts for organization administrator consent for Teamwork Graph scopes, have an organization administrator approve them before you continue.
6. Open any issue in Jira.
7. Open the issue **Apps** menu and select **Korca: suggested experts**. The **Expertise map** tab also appears in the project navigation.

Issues created before installation can show **Analysis not started** with an **Analyse this issue** button. Manual analysis is limited to 20 runs per installation per hour.

### Requested scopes

The manifest in [korca-spike/manifest.yml](../korca-spike/manifest.yml) requests these ten scopes:

| Scope | Purpose |
|---|---|
| `read:jira-user` | Read Jira users and verify candidate assignability. |
| `read:jira-work` | Read Jira issues, changelogs, and resolution history. |
| `write:jira-work` | Assign a Jira issue after a user confirms the action. |
| `storage:app` | Store analysis jobs, snapshots, index rows, outcomes, and settings in Forge SQL. |
| `read:graph:issue:jira` | Read Jira issue entities through Teamwork Graph. |
| `read:graph:pull-request:external` | Read linked pull requests through Teamwork Graph. |
| `read:graph:user:atlassian` | Read mapped Atlassian pull-request creators through Teamwork Graph. |
| `search:confluence` | Find Confluence runbooks with a viewer CQL search. |
| `read:page:confluence` | Read Confluence page details and version history. |
| `read:graph:page:confluence` | Read Confluence page creators and contributors through Teamwork Graph. |

The Jira read, Confluence, and Teamwork Graph scopes declare `allowImpersonation: true` for background jobs that run as the event actor and for viewer-scoped reads. The `write:jira-work` and `storage:app` scopes do not use impersonation.

## Enable code evidence (optional)

Connect Bitbucket Cloud to give pull-request authors half-weight credit.

1. Connect **Bitbucket Cloud** to your Jira site and grant repository access.
2. Include the Jira issue key in branch names and pull-request titles, such as `KORCA-3-redis-reconnect`. Link pull requests to resolved historical issues, not only to new issues.
3. Bitbucket Cloud authors use Atlassian accounts, so no extra mapping is needed. GitHub pull requests can appear as linked context through **GitHub for Atlassian**, but credit for GitHub authors has not been verified.
4. Wait for Teamwork Graph ingestion to complete, then create a new issue similar to the resolved history.
5. Open the **Korca: suggested experts** panel, expand an expert card, and check **Pull requests**. Counted pull requests show no extra badge. External or unmapped authors show a **context only** badge.

Korca retrieves linked pull requests with `jiraWorkItemLinkedExternalPullRequests` and resolves mapped creators with the persisted Cypher query `korca-pr-creator-v2`. A mapped creator receives 0.5 weight once per person per evidence issue. Reviewers do not receive credit.

Cross-site availability of the persisted creator query is unverified outside the developer site. If the query fails on your site, pull-request creators receive no credit and linked pull requests appear as context only. Jira resolution ranking continues to work.

## Enable documentation evidence (optional)

Use Confluence on the same Atlassian site to give runbook authors credit.

1. Install Korca onto Confluence on the same site, as well as Jira (see step 3 of [Install the production app](#install-the-production-app)). Without the Confluence installation, Korca gives no documentation credit.
2. Create or choose Confluence spaces that the viewer can read.
3. Publish runbooks whose titles describe the same topics as your resolved Jira issues.
4. Mark outdated runbooks with a `[Superseded]` title prefix or the `superseded` label so Korca excludes them from credit.

Korca searches up to 10 pages per query with a viewer CQL search. A page creator earns 0.3 weight and each other contributor earns 0.15 weight, scaled by title similarity and recency. Authorship comes from Teamwork Graph `confluencePageCreator` and `confluencePageContributors`, with a per-page fallback to Confluence v2 version history. If a Confluence read fails at render time, Korca drops all documentation credit and re-ranks from Jira and pull requests.

## Get a suggestion

1. Choose a project with resolved issues that you can read. Verify that each resolved issue has a real transition to a Done-category status in its Jira history.
2. If your test project is empty, create at least two synthetic issues with similar summaries and move them to Done with an assignable test account. Changing only the Assignee field creates no resolution evidence.
3. Click **Create** in Jira, select the project, enter a summary similar to the resolved issues, and click **Create**. Do not put a person's name in the summary.
4. Open the new issue and select **Korca: suggested experts**.
5. Wait for background analysis to finish. The panel polls for up to one minute. If the panel still shows **Analysis pending**, click **Refresh suggestions** in the footer bar. If an issue predates installation or changed after analysis, click **Analyse this issue**.
6. Review the explanation above the **Suggested experts** accordion. Expand expert cards to inspect **Linked issues**, **Pull requests**, and **Runbooks**.
7. Check below the accordion for a knowledge-concentration warning. The warning appears when one person holds all credited evidence or when the leader holds at least 80% of it. It names a possible backup or states **No backup with evidence**.

If the language model explanation fails, the panel still displays the ranked experts and grouped evidence without an explanation paragraph.

## Approve an assignment

1. Expand the card for the expert you want to assign.
2. Click **Assign**.
3. Review the account name in **Confirm assignment**. Click **Confirm and assign** to proceed, or click **Cancel** to make no change.
4. Wait for **Assignment verified**, then refresh Jira to see the updated **Assignee** field.
5. If the panel shows **Assignment denied** or **Suggestion changed**, review your permissions or click **Refresh suggestions** before trying again.
6. If the panel shows **Assignment uncertain**, check the Jira **Assignee** field manually before retrying. Korca does not repeat an uncertain write automatically.

When the issue is later moved to Done, the panel adds an outcome line that names only the resolver and their rank in Korca's pre-resolution suggestion. The resolution then counts as evidence for future similar issues.

## Ask Rovo

1. Open **Rovo Chat** and select **Korca owner finder**.
2. To get a suggestion for a specific issue, ask: `Who should own KORCA-47? Show the evidence.` Replace `KORCA-47` with your issue key. This invokes the read-only `suggest-owner-action`.
3. To search experts by topic without an issue key, ask: `Who knows about webhook signatures?` This invokes the read-only `find-experts-action`.

Both actions re-check evidence as the asking user and never modify Jira. Use the issue panel to assign an issue.

## Open the expertise map

1. Label resolved issues in your project with `korca-topic-<name>` so Korca can group them into topics.
2. Open the **Expertise map** tab in your Jira project.
3. On first open, wait while Korca builds the project index automatically. If the build finds no labelled resolved issues, the page shows **No topics yet**. If a build fails after automatic retries, click **Build the map now** to restart it (at most once per project per hour).
4. Wait for **Checking your access** to finish. Korca builds a per-viewer checked snapshot valid for 1 hour. If you already have an expired snapshot up to 24 hours old, Korca displays it labelled **Checked for you at \<time\> · refreshing...** while the background refresh runs.
5. Review the four summary cards at the top of the page: **Suggestion accuracy**, **Fragile topics**, **Key person**, and **Riskiest area**.
6. Use the **Topics** view to search, filter by area, toggle **Needs attention only**, sort, and page through 10 or 20 rows. Click **View** on any topic to inspect grouped evidence.
7. Switch to the **Areas** view to inspect the **Riskiest areas** chart and per-area table. Click an area name to open **Topics** filtered to that area.
8. Switch to the **People** view to inspect departure exposure badges. Click **Impact** on a person to open the four-column impact table (**Topic**, **Their rank**, **Risk after**, and **Backup**), sorted by worst remaining risk first.
9. Click **Check again** at any time to re-run your viewer access check immediately.

Page-wide summary cards, search counts, and **People** and **Areas** rollups read from your per-viewer checked snapshot. After a permission change, those aggregates can lag by up to 1 hour, or up to 24 hours during a labelled background refresh, until the refresh completes or you click **Check again**. Every row shown on the current **Topics** page, the topic details modal, and the **Impact** modal is re-checked live as you on every read.

## Configure Korca settings

Only Jira administrators with the `ADMINISTER` permission can read or change Korca settings.

1. Open **Jira settings** > **Apps** > **Korca settings**, or click the settings button on the **Expertise map** page.
2. Toggle **Pull requests** or **Confluence runbooks** off to exclude those sources at read time across the issue panel, expertise map, and Rovo. Jira resolutions always remain enabled.
3. Restrict Confluence runbooks to specific spaces by selecting spaces from the space picker or entering comma-separated space keys. Leave the field empty to search all viewer-visible spaces.
4. Toggle **Auto-analyse new issues** off to stop automatic background analysis on new issues. Users can still click **Analyse this issue** manually.
5. Edit **Expertise areas** with up to 30 comma-separated area names. Leave the field empty to use the eight defaults: `Backend`, `Frontend`, `Infrastructure`, `Data`, `Security`, `Quality`, `Support`, and `Integrations`. `Other` is reserved.
6. Click **Save**.

If Korca cannot read the settings row, it fails closed to Jira-only evidence with auto-analysis disabled and displays a notice on the panel, map, and Rovo.

## Test abstention

1. Create a new issue about a topic with no similar resolved history, or use an empty project.
2. Open **Korca: suggested experts** and wait for analysis to complete.
3. Verify that the panel shows the **No suggestion** badge and the **No suggested owner** message with no **Assign** button.

Korca makes no language model call when it abstains. The Rovo `find-experts-action` also abstains when no visible credited evidence exists.

## Known limitations

- **Resolution proxy.** Resolution credit goes to the Jira account that performed the transition to Done. A reporter or current assignee receives no credit for holding that role alone.
- **Cross-site persisted query.** The persisted Cypher query `korca-pr-creator-v2` was registered on the developer site and has not been verified on other installations. If it does not resolve, Korca degrades to Jira and Confluence evidence without breaking the panel.
- **Aggregate lag on the expertise map.** Summary cards and rollups can reflect revoked access for up to 1 hour, or up to 24 hours during a visibly labelled refresh, unless you click **Check again**. Displayed **Topics** rows and modals always re-check live.
- **Edited issues.** Editing an issue does not trigger automatic re-analysis. The panel displays a stale-analysis notice in the footer bar and offers **Analyse this issue**.
- **Scale benchmarks.** Live verification covers a 20-topic seeded project. The 1,000-topic scale tests are designed and unit-tested, but not yet measured on a 1,000-topic live tenant.

[install]: https://developer.atlassian.com/console/install/af3addca-8fb3-4494-bedb-8e18ac50f571?signature=AYABeF3N4CNg6wQv5Gp3EPak7ugAAAADAAdhd3Mta21zAEthcm46YXdzOmttczp1cy13ZXN0LTI6NzA5NTg3ODM1MjQzOmtleS83MDVlZDY3MC1mNTdjLTQxYjUtOWY5Yi1lM2YyZGNjMTQ2ZTcAuAECAQB4CxqLTo9l4lqXuFjNim1xJM%2Bp%2F3TVP9xHS2BrU5DRRucBbLb5dlVjDY8onxd441Yj1QAAAH4wfAYJKoZIhvcNAQcGoG8wbQIBADBoBgkqhkiG9w0BBwEwHgYJYIZIAWUDBAEuMBEEDGZRigUoTBvDCUbptQIBEIA7oDvmEZyP15pYuNd1MiMB0X04C%2BaXN4wq%2BpkVlkiLTcX2OA5tUoQ2zjAzKq6r7JFqEDiyhWg%2FdeLleswAB2F3cy1rbXMAS2Fybjphd3M6a21zOmV1LXdlc3QtMTo3MDk1ODc4MzUyNDM6a2V5LzQ2MzBjZTZiLTAwYzMtNGRlMi04NzdiLTYyN2UyMDYwZTVjYwC4AQICAHi9bVMAkme4qVQX1fQHo6ePw3H40A7cGfz7yrmSfBWMXgGkfvuMFneQRM0sXymrFWHoAAAAfjB8BgkqhkiG9w0BBwagbzBtAgEAMGgGCSqGSIb3DQEHATAeBglghkgBZQMEAS4wEQQM9LvZ8Hw4%2B6Gx0dyVAgEQgDuLQglQ6d%2F%2BCqDoJUVDFGlhwP9VNLj8XFxp%2BJGrgfWMyYIqFYXo6yZK1dPhjZiBT6nGvlujkN6JVW8GWgAHYXdzLWttcwBLYXJuOmF3czprbXM6dXMtZWFzdC0xOjcwOTU4NzgzNTI0MzprZXkvNmMxMjBiYTAtNGNkNS00OTg1LWI4MmUtNDBhMDQ5NTJjYzU3ALgBAgIAeDYASx0XCjkny4iLV6vz%2BKtEGSGT6kdt0QRpkn6D%2FlVEAUHBlOtwXCmWtVi9OLwYBiMAAAB%2BMHwGCSqGSIb3DQEHBqBvMG0CAQAwaAYJKoZIhvcNAQcBMB4GCWCGSAFlAwQBLjARBAykMVXWKRFqmLhGEP8CARCAO%2Bu7pFpplw1Fp%2BVKCrdlx%2FzS77QxiqMVtDEoLzu%2BAQIubqr3TsVXVqnBkiDipkC6W4NOzI0ENZiiSUmrAgAAAAAMAAAQAAAAAAAAAAAAAAAAAD9iPOFLy8c5g8ZECUNSS2T%2F%2F%2F%2F%2FAAAAAQAAAAAAAAAAAAAAAQAAADIHw76S%2BQBIPKKjhDj5IEUXWXhEqUAk1vdBkU7iUZKk%2FMUvHJoSZrwOdmgdYSpR4guStfJFDtuERvXjaDu1dt8d1G4%3D&product=jira&product=confluence
