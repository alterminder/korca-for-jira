# Benchmark report

This report summarizes Benchmark v1 on the deployed `rank-v5` ranker against the native Jira Triage Agent on the same pre-registered 40 cases, plus the pre-registered `rank-v5` track-record batch.

## Summary

On the 25 November 2026 same-day rerun over 40 frozen synthetic Jira issues:

- **Korca (`rank-v5`)** matched the ground-truth fixer on **38 of 40 cases (95.0%)**, Wilson 95% CI [83.5%, 98.6%]. This matches the earlier `rank-v4` score (38 of 40).
- **Native Jira Triage Agent** matched on **15 of 40 cases (37.5%)**, Wilson 95% CI [24.2%, 53.0%], up from 14 of 40 (35.0%) on 18 November 2026.
- **Assignee differs from fixer (contrast group):** Korca matched **10 of 10** versus **1 of 10** for the Triage Agent.
- **Precision when suggesting:** Korca was **28 of 28 (100.0%)** versus **5 of 8 (62.5%)** for the Triage Agent.
- **Paired comparison (McNemar exact):** `b = 23`, `c = 0`, `p = 2.38e-7`. Bootstrap 95% CI for the accuracy difference is [42.5, 72.5] percentage points.

These results are mechanism evidence on synthetic data constructed around the signals Korca uses. They are not a claim of production accuracy or general superiority over the Jira Triage Agent, which also suggests issue types, descriptions, labels, and related links that this benchmark does not score.

## Inputs and reproducibility

All benchmark fixtures, raw slot outputs, and analysis scripts live in [korca-codegeist-2026/bench/](../korca-codegeist-2026/bench/):

- [benchmark-v1.json](../korca-codegeist-2026/bench/benchmark-v1.json) holds the 40 frozen cases. Its SHA-256 hash matches [preregistration.json](../korca-codegeist-2026/bench/preregistration.json) (`d1783bcf75054f1917dbfc0b79ba5101a18756e8ffd775cf1aa420e7b73cf913`, frozen 18 November 2026).
- [results-korca-v5.json](../korca-codegeist-2026/bench/results-korca-v5.json) and [results-triage-v5.json](../korca-codegeist-2026/bench/results-triage-v5.json) hold the 25 November 2026 rerun outputs (earlier 18 November outputs are in [results-korca.json](../korca-codegeist-2026/bench/results-korca.json) and [results-triage.json](../korca-codegeist-2026/bench/results-triage.json)).
- [analysis-v5-sameday.json](../korca-codegeist-2026/bench/analysis-v5-sameday.json) holds the machine-readable statistics.

Run this command from the repository root to verify the SHA-256 hash and recompute the same-day statistics:

```sh
node korca-codegeist-2026/bench/analyse.mjs --korca results-korca-v5.json --triage results-triage-v5.json --out-json analysis-v5-sameday.json --no-report
```

Run the benchmark tool unit tests with:

```sh
node --test korca-codegeist-2026/bench/benchmark-tools.test.mjs
```

## Scoring rules

Scoring rules were fixed before any run and apply identically to both tools:

- **`aligned` (10 cases) and `contrast` (10 cases):** correct when the top-1 suggested slot equals `groundTruth`. Abstaining or suggesting no one counts as incorrect.
- **`abstain` (10 cases):** correct when the tool suggests no owner (`abstain` for Korca, `"none"` for Triage Agent).
- **`cross` (10 cases):** correct when the top-1 suggested slot is in the ground-truth set.
- **Assignee coverage:** suggested count divided by 40.
- **Precision when suggesting:** correct suggestions divided by total suggestions.
- **Denominators:** all 40 cases stay in every denominator. Failed or missing jobs count as incorrect. Neither tool had failed or missing jobs.

Personas are identified by slot letters `A` through `E` only.

## Method

- **Korca `rank-v5` rerun (25 November 2026):** All 40 benchmark issues (`KORCA-119` through `KORCA-158`) were re-analysed through the normal `enqueueAnalysisJob` path on the development site with Jira resolutions, pull requests, and Confluence runbooks enabled. All 40 jobs completed with `rankingVersion: "rank-v5"`. No weights, thresholds, synonyms, or benchmark cases were changed before or after seeing results.
- **Triage Agent same-day rerun (25 November 2026):** `bench/run-triage-driver.py` opened each of the 40 issues in Jira, started a fresh **Jira Triage Agent (Recommended)** session, recorded the session card, and clicked **Dismiss**. **Accept** and **Accept all** were never clicked. Post-dismissal spot checks on `KORCA-119` and `KORCA-130` confirmed no issue fields changed. All 40 sessions completed on the first attempt with zero errors.

## Results

Wilson 95% confidence intervals appear in brackets.

| Group or metric | Korca `rank-v4` (18 Nov) | Korca `rank-v5` (25 Nov) | Triage Agent (18 Nov) | Triage Agent (25 Nov) |
|---|---|---|---|---|
| `aligned` (n=10) | 8/10, 80.0% [49.0%, 94.3%] | 8/10, 80.0% [49.0%, 94.3%] | 3/10, 30.0% [10.8%, 60.3%] | 2/10, 20.0% [5.7%, 51.0%] |
| `contrast` (n=10) | 10/10, 100.0% [72.2%, 100.0%] | 10/10, 100.0% [72.2%, 100.0%] | 0/10, 0.0% [0.0%, 27.8%] | 1/10, 10.0% [1.8%, 40.4%] |
| `abstain` (n=10) | 10/10, 100.0% [72.2%, 100.0%] | 10/10, 100.0% [72.2%, 100.0%] | 10/10, 100.0% [72.2%, 100.0%] | 10/10, 100.0% [72.2%, 100.0%] |
| `cross` (n=10) | 10/10, 100.0% [72.2%, 100.0%] | 10/10, 100.0% [72.2%, 100.0%] | 1/10, 10.0% [1.8%, 40.4%] | 2/10, 20.0% [5.7%, 51.0%] |
| Overall (n=40) | 38/40, 95.0% [83.5%, 98.6%] | 38/40, 95.0% [83.5%, 98.6%] | 14/40, 35.0% [22.1%, 50.5%] | 15/40, 37.5% [24.2%, 53.0%] |
| Non-abstain (n=30) | 28/30, 93.3% [78.7%, 98.2%] | 28/30, 93.3% [78.7%, 98.2%] | 4/30, 13.3% [5.3%, 29.7%] | 5/30, 16.7% [7.3%, 33.6%] |
| Assignee coverage | 28/40, 70.0% [54.6%, 81.9%] | 28/40, 70.0% [54.6%, 81.9%] | 7/40, 17.5% [8.7%, 31.9%] | 8/40, 20.0% [10.5%, 34.8%] |
| Precision when suggesting | 28/28, 100.0% [87.9%, 100.0%] | 28/28, 100.0% [87.9%, 100.0%] | 4/7, 57.1% [25.0%, 84.2%] | 5/8, 62.5% [30.6%, 86.3%] |

### Paired statistics (same-day 25 November comparison)

The two-sided exact McNemar test counts discordant pairs (`b` is Korca correct and Triage incorrect, `c` is Triage correct and Korca incorrect):

| Subset | `b` | `c` | `p`-value |
|---|---|---|---|
| Overall (40 cases) | 23 | 0 | `2.38e-7` |
| Non-abstain only (30 cases) | 23 | 0 | `2.38e-7` |

Both tools were correct on 15 cases (`A01`, `A09`, `C03`, `N01` through `N10`, `X04`, and `X08`). Korca alone was correct on 23 cases. Triage alone was correct on 0 cases. Both tools missed `A03` and `A05`.

A 10,000-resample paired bootstrap (seed `20261118`) for the accuracy difference (Korca `rank-v5` minus Triage 25 Nov) gave an observed difference of 57.5 percentage points, a bootstrap mean of 57.6 percentage points, and a 95% percentile CI of [42.5, 72.5] percentage points.

Against the 18 November Triage baseline, McNemar exact was `b = 24`, `c = 0`, `p = 1.19e-7`, and the bootstrap 95% CI was [45.0, 75.0] percentage points.

## Case-level analysis

### Korca changes from `rank-v4` to `rank-v5`

- **Correctness changes:** 0 of 40.
- **Top-1 slot changes:** 1 of 40, on `cross` case `X05` (`KORCA-136`, ground truth `E` or `A`). `rank-v4` ranked `A` first (`ambiguous`, `[A, E]`). `rank-v5` ranked `E` first (`ambiguous`, `[E, A, C]`) after later history and runbook `CF23` added evidence for `E`. Both slots are in the ground-truth set.
- **Unchanged misses (2 of 40):**
	- `A03` (`KORCA-128`, ground truth `B`): `extractKeywords` takes the first 6 non-stopword terms (`animated`, `gif`, `becomes`, `single`, `frozen`, `frame`), dropping `image` and `transcoding`. Zero Jira hits returned, and all 3 runbook hits fell below `minSimilarity = 0.2`.
	- `A05` (`KORCA-135`, ground truth `C`): `routing` Porter-stems to `rout` while `router` stays `router`, leaving only `mail` matched (`similarity = 1/11 = 0.0909 < 0.2`), so Korca abstained.

### Triage Agent changes from 18 November to 25 November

Triage changed its assignee suggestion on 7 of 40 cases for a net gain of 1 correct case (14 of 40 to 15 of 40):

| Case | Key | Group | Ground truth | Historical assignee | Triage 18 Nov | Triage 25 Nov | Observation |
|---|---|---|---|---|---|---|---|
| `A01` | `KORCA-119` | `aligned` | A | A | none (miss) | A (correct) | Also offered Bug and description. |
| `A04` | `KORCA-134` | `aligned` | B | B | B (correct) | none (miss) | Offered description only. |
| `A10` | `KORCA-158` | `aligned` | E | E | E (correct) | none (miss) | Offered Bug and description. |
| `C03` | `KORCA-130` | `contrast` | B | D | none (miss) | B (correct) | Linked `KORCA-185`, created on 25 Nov in the track-record batch and assigned directly to B. |
| `C07` | `KORCA-144` | `contrast` | D | A | A (miss) | none (miss) | Offered description, label, and Bug. |
| `X07` | `KORCA-146` | `cross` | B, D | B, A | none (miss) | A (miss) | Linked contrast history `KORCA-114` and named historical assignee A instead of fixer D. |
| `X08` | `KORCA-147` | `cross` | C, E | C, B | none (miss) | C (correct) | Linked aligned history `KORCA-97` fixed by and assigned to C. |

Outside assignee routing (unscored), the 25 November Triage run suggested updating the description on 39 of 40 cases, changing issue type to Bug on 37 of 40 cases, adding `korca-topic-*` labels on 6 of 40 cases, and linking related work items on 4 of 40 cases.

## Pre-registered track record on `rank-v5`

A pre-registered batch of 10 new issues (`TR11` through `TR20`, two per slot across 10 seeded topics) was committed to [track-record-plan-v5.json](../korca-codegeist-2026/seed/runs/track-record-plan-v5.json) before any issue was created. Each fixer came from the seeded fixtures, never from a Korca suggestion.

1. `seed/track-record.mjs` created `KORCA-182` through `KORCA-191`. All 10 auto-analysed cleanly under `rank-v5` with `status: "recommend"`.
2. Each issue was moved to Done by its pre-registered fixer persona at 30-second intervals. All 10 emitted `KORCA_OUTCOME` with `recorded: true`.
3. On the 10 `rank-v5` issues, Korca's #1 suggestion matched the fixer on **10 of 10** and its top 3 matched on **10 of 10**.
4. Combining the earlier 19 November `rank-v4` batch (11 of 13 top-1, 12 of 13 top-3) and the 25 November `rank-v5` batch, the **Suggestion accuracy** card on the expertise map reads **91%** (21 of 23 top-1, 22 of 23 top-3).

Raw records are in [track-record-results-v5.json](../korca-codegeist-2026/seed/runs/track-record-results-v5.json) and [track-record-results.json](../korca-codegeist-2026/seed/runs/track-record-results.json).

## Threats to validity

- **Constructed synthetic data.** The 40 benchmark cases and 10 track-record issues were designed around the signals Korca uses (Done transitions, mapped pull requests, and Confluence runbooks) with strong single-fixer topics.
- **Operator-controlled personas.** Five persona accounts generated the seeded history rather than an independent engineering team.
- **Single run per tool.** Both 25 November runs are single runs over 40 issues.
- **Corpus growth between 18 November and 25 November.** After the 18 November `rank-v4` run, 25 Confluence runbooks and additional resolved issues (including track-record batches) were added to project `KORCA`.
- **Same-day ordering favored Triage on `C03`.** The 25 November Triage rerun ran after the track-record batch created `KORCA-185` (assigned directly to slot B), which Triage linked to answer `C03`. Korca `rank-v5` ran before that batch.
- **Teamwork Graph burst throttling.** Queuing 40 re-analyses in 30 seconds caused Teamwork Graph pull-request reads to return `graph-unavailable` on 19 of 40 jobs and Confluence authorship to fall back to version history on 24 of 40 jobs. Both misses (`A03` and `A05`) had `pr.status: "ok"`, so throttling changed no correctness score.
- **Unscored Triage Agent capabilities.** This benchmark scores only owner routing and abstention. It does not score the Triage Agent's issue-type, description, label, or related-issue suggestions.
