# Demo data seeding

This directory holds the synthetic fixtures, seeding scripts, and pre-registered track-record records used to populate a disposable Jira and Confluence test site for Korca.

All seeded history is synthetic and generated through five operator-controlled persona accounts (slots `A` through `E`). Do not run these scripts against a production site.

## Files

Fixtures and records:

- `fixtures.json`: 24 core historical issues (`H01` through `H24`) and 5 evaluation cases (`E01` through `E05`).
- `contrast-fixtures.json`: 9 historical issues where the Jira assignee differs from the Done-transition fixer and pull-request author.
- `confluence-fixtures.json`: 25 Confluence runbooks for space `KORCADOCS`, including noise, cross-topic, and `[Superseded]` pages.
- `runs/track-record-plan.json` and `runs/track-record-results.json`: pre-registered plan and outcomes for the `rank-v4` track-record batch.
- `runs/track-record-plan-v5.json` and `runs/track-record-results-v5.json`: pre-registered plan and outcomes for the `rank-v5` track-record batch (`KORCA-182` through `KORCA-191`).

Scripts (default to dry-run unless `--apply` is passed):

- `seed.mjs`: creates, assigns, comments on, and transitions the core Jira history issues from `fixtures.json` using each persona's API token.
- `seed-plan.mjs`: pure planning helpers shared by the seed scripts.
- `seed-contrast.mjs`: seeds the assignee-differs-from-fixer contrast history from `contrast-fixtures.json`.
- `seed-bench.mjs`: seeds the Benchmark v1 historical and evaluation issues verified against `../bench/preregistration.json`.
- `seed-prs.mjs`: creates linked Bitbucket pull requests authored by each persona slot.
- `seed-confluence.mjs`: seeds the 25 synthetic runbooks into Confluence space `KORCADOCS`.
- `label-topics.mjs`: adds `korca-topic-<slug>` labels to seeded history issues without touching evaluation issues.
- `track-record.mjs`: runs `--phase create` and `--phase resolve` for a pre-registered track-record plan.

## Run unit tests

Run the seed planner unit tests from the repository root:

```sh
node --test korca-codegeist-2026/seed/seed-plan.test.mjs
```

## Run seeding scripts

Each script reads persona credentials from a gitignored `.env.seed` file (defaulting to the `--env` argument) and never logs emails or tokens.

1. Run a dry run first to inspect planned operations:

```sh
node korca-codegeist-2026/seed/seed.mjs --env .env.seed --site https://<your-test-site>.atlassian.net --project KORCA
```

2. Pass `--apply` when you are ready to write to the test site:

```sh
node korca-codegeist-2026/seed/seed.mjs --env .env.seed --site https://<your-test-site>.atlassian.net --project KORCA --apply
```

3. Seed pull requests, Confluence runbooks, and topic labels in the same way:

```sh
node korca-codegeist-2026/seed/seed-prs.mjs --env .env.seed --apply
node korca-codegeist-2026/seed/seed-confluence.mjs
node korca-codegeist-2026/seed/label-topics.mjs --env .env.seed --site https://<your-test-site>.atlassian.net --apply
```
