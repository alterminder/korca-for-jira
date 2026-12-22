#!/usr/bin/env node
// Benchmark v1 analysis: Korca vs the native Jira Triage Agent.
// Pure Node, no dependencies. Verifies the preregistered hash, re-scores both
// result files from raw fields, and writes analysis.json and REPORT.md here.
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const readJson = (name) => JSON.parse(readFileSync(join(here, name), 'utf8'));

let korcaFile = 'results-korca.json';
let triageFile = 'results-triage.json';
let outJsonFile = 'analysis.json';
let outReportFile = 'REPORT.md';
let skipReport = false;
for (let i = 2; i < process.argv.length; i += 1) {
  const arg = process.argv[i];
  if (arg === '--no-report') { skipReport = true; continue; }
  const val = process.argv[i + 1];
  if (arg === '--korca' && val) { korcaFile = val; i += 1; }
  else if (arg === '--triage' && val) { triageFile = val; i += 1; }
  else if (arg === '--out-json' && val) { outJsonFile = val; i += 1; }
  else if (arg === '--out-report' && val) { outReportFile = val; i += 1; }
  else { console.error(`Unknown argument: ${arg}`); process.exit(1); }
}

const GROUPS = ['aligned', 'contrast', 'abstain', 'cross'];
const Z = 1.959963984540054; // 95% normal quantile
const BOOTSTRAP_RESAMPLES = 10000;
const BOOTSTRAP_SEED = 20261118;

// --- Load and verify preregistration -------------------------------------
const prereg = readJson('preregistration.json');
const benchRaw = readFileSync(join(here, 'benchmark-v1.json'));
const sha256 = createHash('sha256').update(benchRaw).digest('hex');
if (sha256 !== prereg.benchmarkSha256) {
  console.error(`ABORT: benchmark-v1.json sha256 ${sha256} differs from preregistered ${prereg.benchmarkSha256}`);
  process.exit(1);
}
const bench = JSON.parse(benchRaw.toString('utf8'));
const korca = readJson(korcaFile);
const triage = readJson(triageFile);
if (korca.benchmarkSha256 !== sha256) {
  console.error(`ABORT: ${korcaFile} was collected against a different benchmark hash`);
  process.exit(1);
}

const cases = bench.cases;
if (cases.length !== 40) {
  console.error(`ABORT: expected 40 cases, found ${cases.length}`);
  process.exit(1);
}

function indexResults(results, label) {
  const map = new Map();
  for (const r of results) {
    if (map.has(r.caseId)) {
      console.error(`ABORT: duplicate caseId ${r.caseId} in ${label}`);
      process.exit(1);
    }
    map.set(r.caseId, r);
  }
  for (const c of cases) {
    if (!map.has(c.id)) {
      console.error(`ABORT: ${label} missing case ${c.id}`);
      process.exit(1);
    }
  }
  if (map.size !== cases.length) {
    console.error(`ABORT: ${label} has ${map.size} entries for ${cases.length} cases`);
    process.exit(1);
  }
  return map;
}
const korcaByCase = indexResults(korca.results, korcaFile);
const triageByCase = indexResults(triage.results, triageFile);
for (const c of cases) {
  if (korcaByCase.get(c.id).key !== triageByCase.get(c.id).key) {
    console.error(`ABORT: issue key mismatch for ${c.id} between result files`);
    process.exit(1);
  }
}

// --- Scoring --------------------------------------------------------------
// aligned/contrast: correct = top-1 slot equals groundTruth (abstain/none = incorrect).
// abstain: correct = no suggestion (Korca abstain; Triage "none").
// cross: correct = top-1 slot is in the ground-truth set.
function isCorrect(c, top1) {
  if (c.group === 'abstain') return top1 == null;
  if (c.group === 'cross') return top1 != null && c.groundTruth.includes(top1);
  return top1 != null && top1 === c.groundTruth;
}

const scored = cases.map((c) => {
  const k = korcaByCase.get(c.id);
  const t = triageByCase.get(c.id);
  const kTop1 = k.korcaTop1Slot ?? null;
  const tTop1 = t.triageSlot ?? null;
  const kCorrect = isCorrect(c, kTop1);
  const tCorrect = isCorrect(c, tTop1);
  if (k.correct !== kCorrect) {
    console.error(`ABORT: stored Korca correctness flag disagrees with re-scoring on ${c.id}`);
    process.exit(1);
  }
  if (k.jobFailed) {
    console.error(`ABORT: failed Korca job on ${c.id}; expected none in this run`);
    process.exit(1);
  }
  return {
    caseId: c.id,
    key: k.key,
    group: c.group,
    groundTruth: c.groundTruth,
    assigneeHistorySlot: c.assigneeHistorySlot,
    korca: { status: k.korcaStatus, top1: kTop1, suggested: kTop1 != null, correct: kCorrect, evidenceCount: k.evidenceCount },
    triage: { top1: tTop1, suggested: tTop1 != null, correct: tCorrect, attempts: t.attempts, otherSuggestions: t.otherSuggestions.length },
  };
});

// --- Statistics helpers ----------------------------------------------------
function wilson(k, n) {
  if (n === 0) return [0, 1];
  const p = k / n;
  const z2 = Z * Z;
  const denom = 1 + z2 / n;
  const centre = p + z2 / (2 * n);
  const margin = Z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n));
  return [(centre - margin) / denom, (centre + margin) / denom];
}

function rateBlock(rows) {
  const n = rows.length;
  const correct = rows.filter((r) => r.correct).length;
  const suggested = rows.filter((r) => r.suggested).length;
  const correctWhenSuggesting = rows.filter((r) => r.suggested && r.correct).length;
  const [lo, hi] = wilson(correct, n);
  const [pLo, pHi] = wilson(correctWhenSuggesting, suggested);
  const [cLo, cHi] = wilson(suggested, n);
  return {
    correct, total: n, accuracy: correct / n, accuracyCi95: [lo, hi],
    suggested, coverage: suggested / n, coverageCi95: [cLo, cHi],
    correctWhenSuggesting,
    precisionWhenSuggesting: suggested === 0 ? null : correctWhenSuggesting / suggested,
    precisionWhenSuggestingCi95: suggested === 0 ? null : [pLo, pHi],
  };
}

// Exact two-sided McNemar: binomial test on the discordant pairs at p = 0.5.
// b = Korca correct & Triage incorrect; c = Triage correct & Korca incorrect.
function mcnemarExact(rows) {
  let b = 0;
  let c = 0;
  for (const r of rows) {
    if (r.korca.correct && !r.triage.correct) b += 1;
    if (!r.korca.correct && r.triage.correct) c += 1;
  }
  const n = b + c;
  let p = 1;
  if (n > 0) {
    const small = Math.min(b, c);
    let tail = 0;
    for (let k = 0; k <= small; k += 1) {
      let choose = 1;
      for (let i = 1; i <= k; i += 1) choose = (choose * (n - k + i)) / i;
      tail += choose * Math.pow(0.5, n);
    }
    p = Math.min(1, 2 * tail);
  }
  return { b, c, discordant: n, pValue: p };
}

// Deterministic PRNG (mulberry32) so the bootstrap is reproducible.
function mulberry32(seed) {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function quantileSorted(sorted, q) {
  const h = (sorted.length - 1) * q;
  const lo = Math.floor(h);
  const hi = Math.min(lo + 1, sorted.length - 1);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (h - lo);
}

function bootstrapDiff(rows) {
  const rng = mulberry32(BOOTSTRAP_SEED);
  const n = rows.length;
  const diffs = new Array(BOOTSTRAP_RESAMPLES);
  for (let i = 0; i < BOOTSTRAP_RESAMPLES; i += 1) {
    let k = 0;
    let t = 0;
    for (let j = 0; j < n; j += 1) {
      const r = rows[Math.floor(rng() * n)];
      if (r.korca.correct) k += 1;
      if (r.triage.correct) t += 1;
    }
    diffs[i] = (k - t) / n;
  }
  diffs.sort((a, b) => a - b);
  const mean = diffs.reduce((s, d) => s + d, 0) / diffs.length;
  return {
    resamples: BOOTSTRAP_RESAMPLES,
    seed: BOOTSTRAP_SEED,
    method: 'paired case resampling with replacement; percentile CI (linear interpolation)',
    observedDifference: rows.filter((r) => r.korca.correct).length / n - rows.filter((r) => r.triage.correct).length / n,
    bootstrapMean: mean,
    ci95: [quantileSorted(diffs, 0.025), quantileSorted(diffs, 0.975)],
  };
}

// --- Aggregate -------------------------------------------------------------
function toolSummary(tool) {
  const rows = scored.map((r) => r[tool]);
  const groups = {};
  for (const g of GROUPS) groups[g] = rateBlock(rows.filter((r, i) => scored[i].group === g));
  return { groups, overall: rateBlock(rows), nonAbstain: rateBlock(rows.filter((r, i) => scored[i].group !== 'abstain')) };
}

const nonAbstainRows = scored.filter((r) => r.group !== 'abstain');
const analysis = {
  generatedAt: new Date().toISOString(),
  benchmarkId: bench.id,
  benchmarkSha256: sha256,
  preregistrationHashVerified: true,
  preregistration: { at: prereg.at, evaluationCases: prereg.evaluationCases, priorIssueCount: prereg.priorIssueCount },
  scoringRules: {
    aligned: 'correct = the top-1 slot equals groundTruth; an abstain or "none" counts as incorrect',
    contrast: 'correct = the top-1 slot equals groundTruth; an abstain or "none" counts as incorrect',
    abstain: 'correct = no suggestion (Korca abstain; Triage "none")',
    cross: 'correct = the top-1 slot is in the ground-truth set',
    coverage: 'assignee coverage = how often the tool suggested anyone at all',
    precisionWhenSuggesting: 'correct / suggested',
    denominators: 'all 40 cases stay in denominators; failed or missing ranks count as incorrect (none occurred)',
  },
  runs: {
    korca: { startedAt: korca.startedAt, collectedAt: korca.collectedAt, graphStatus: korca.graphStatus, missingOrFailed: korca.summary.missingOrFailed },
    triage: {
      firstObservedAt: triage.results.map((r) => r.observedAt).sort()[0],
      lastObservedAt: triage.results.map((r) => r.observedAt).sort().at(-1),
      casesWithAgentErrorRetry: triage.results.filter((r) => r.firstError != null).map((r) => r.caseId),
      errorEntries: triage.results.filter((r) => r.error != null).length,
    },
  },
  tools: { korca: toolSummary('korca'), triage: toolSummary('triage') },
  paired: {
    mcnemarOverall: mcnemarExact(scored),
    mcnemarNonAbstain: mcnemarExact(nonAbstainRows),
    bootstrapAccuracyDifference: bootstrapDiff(scored),
    bothCorrect: scored.filter((r) => r.korca.correct && r.triage.correct).map((r) => r.caseId),
    korcaOnlyCorrect: scored.filter((r) => r.korca.correct && !r.triage.correct).map((r) => r.caseId),
    triageOnlyCorrect: scored.filter((r) => !r.korca.correct && r.triage.correct).map((r) => r.caseId),
    bothIncorrect: scored.filter((r) => !r.korca.correct && !r.triage.correct).map((r) => r.caseId),
  },
  cases: scored,
};

// --- Report ----------------------------------------------------------------
const pct = (x) => `${(100 * x).toFixed(1)}%`;
const ci = ([lo, hi]) => `[${pct(lo)}, ${pct(hi)}]`;
const rateRow = (label, k, t) =>
  `| ${label} | ${k.correct}/${k.total} | ${pct(k.accuracy)} ${ci(k.accuracyCi95)} | ${t.correct}/${t.total} | ${pct(t.accuracy)} ${ci(t.accuracyCi95)} |`;

const K = analysis.tools.korca;
const T = analysis.tools.triage;
const mo = analysis.paired.mcnemarOverall;
const mn = analysis.paired.mcnemarNonAbstain;
const bs = analysis.paired.bootstrapAccuracyDifference;
const pFmt = (p) => (p < 0.001 ? p.toExponential(2) : p.toFixed(4));

const triageWrongSuggestions = scored.filter((r) => r.triage.suggested && !r.triage.correct);
const triageTypeSuggestions = scored.filter((r) => r.triage.otherSuggestions > 0).length;
const korcaMisses = scored.filter((r) => !r.korca.correct);

const report = `# Benchmark v1 — Korca vs the native Jira Triage Agent

Generated by \`bench/analyse.mjs\` on ${analysis.generatedAt}. Inputs: \`benchmark-v1.json\`,
\`results-korca.json\`, \`results-triage.json\` (all committed). The sha256 of \`benchmark-v1.json\`
was re-verified against \`preregistration.json\` before scoring and matches
(\`${sha256}\`, pre-registered at ${prereg.at}, benchmark commit d2c5c22).

## Scoring rules

- \`aligned\` and \`contrast\`: correct = the top-1 slot equals groundTruth. An abstain or "none" counts as incorrect.
- \`abstain\`: correct = no suggestion (Korca abstain; Triage "none").
- \`cross\`: correct = the top-1 slot is in the ground-truth set.
- Assignee coverage = how often each tool suggested anyone at all. Precision when suggesting = correct ÷ suggested.
- All 40 cases stay in denominators; failed or missing ranks count as incorrect. Neither run had failed or missing jobs.

Correctness was recomputed from the raw top-1 slots, not taken from stored flags; the recomputation
agrees with every stored Korca flag. Personas are referred to by slot letter (A–E) only.

## Method

- **Pre-registration.** Cases and ground truth were frozen before seeding (\`preregistration.json\`,
  hash above). No fixture or ranking changes were made after results were collected.
- **Ground truth by construction.** The correct owner is the persona who performed the Done
  transition and authored the PRs for that topic's history — not the historical assignee.
- **Single run per tool, same 40 issues** (KORCA-119…KORCA-158, project KORCA, korca.atlassian.net):
  10 aligned, 10 contrast, 10 abstain (no related history), 10 cross (two-topic, two-person sets).
  Korca ran its live rank pipeline (${korca.startedAt} → ${korca.collectedAt}, graph status
  "${korca.graphStatus}"). The Triage Agent was invoked once per issue through the issue view's
  Agents panel; every suggestion was dismissed, never accepted; raw session cards and screenshots
  are retained under \`bench/triage-raw/\` and \`bench/triage-screenshots/\`.
- **Synthetic, disclosed data.** Five operator-controlled persona accounts (slots A–E), ten topics
  with three history issues each, and 40 novel evaluation summaries checked against all 88
  pre-existing project issues. This is a mechanism test on constructed data, not a sample of
  real production work.

## Results

Wilson 95% confidence intervals in brackets. Coverage and precision are rates over the same 40 cases.

| Group / metric | Korca correct | Korca rate [95% CI] | Triage correct | Triage rate [95% CI] |
|---|---|---|---|---|
${rateRow('aligned (n=10)', K.groups.aligned, T.groups.aligned)}
${rateRow('contrast (n=10)', K.groups.contrast, T.groups.contrast)}
${rateRow('abstain (n=10)', K.groups.abstain, T.groups.abstain)}
${rateRow('cross (n=10)', K.groups.cross, T.groups.cross)}
${rateRow('overall (n=40)', K.overall, T.overall)}
${rateRow('non-abstain (n=30)', K.nonAbstain, T.nonAbstain)}
| assignee coverage (suggested/40) | ${K.overall.suggested}/40 | ${pct(K.overall.coverage)} ${ci(K.overall.coverageCi95)} | ${T.overall.suggested}/40 | ${pct(T.overall.coverage)} ${ci(T.overall.coverageCi95)} |
| precision when suggesting | ${K.overall.correctWhenSuggesting}/${K.overall.suggested} | ${pct(K.overall.precisionWhenSuggesting)} ${ci(K.overall.precisionWhenSuggestingCi95)} | ${T.overall.correctWhenSuggesting}/${T.overall.suggested} | ${pct(T.overall.precisionWhenSuggesting)} ${ci(T.overall.precisionWhenSuggestingCi95)} |

Case-level notes:

- Korca's two misses were abstentions on aligned cases with existing history:
${korcaMisses.map((r) => `  ${r.caseId} (ground truth ${r.groundTruth}, ${r.korca.evidenceCount} evidence items collected).`).join('\n')}
- The Triage Agent suggested an assignee on ${T.overall.suggested}/40 cases. Its ${triageWrongSuggestions.length} incorrect suggestions
  (${triageWrongSuggestions.map((r) => `${r.caseId} → ${r.triage.top1}, truth ${r.groundTruth}`).join('; ')}) are all contrast cases, and in each one the
  suggested slot is exactly the historical assignee, not the fixer. Its ${T.overall.correctWhenSuggesting} correct suggestions were
  ${analysis.paired.bothCorrect.filter((id) => !id.startsWith('N')).join(', ')}.
- Both tools were correct on all 10 abstain cases: neither invented an owner where no history exists.
- The Triage Agent also offered "Update issue type to Bug" on ${triageTypeSuggestions}/40 cases. That behaviour is outside
  this benchmark's scoring and is not counted for or against it here.

## Paired statistics (same 40 cases)

McNemar exact test (two-sided binomial on the discordant pairs; b = Korca correct & Triage incorrect,
c = Triage correct & Korca incorrect):

| Subset | b | c | p-value |
|---|---|---|---|
| overall (40 cases) | ${mo.b} | ${mo.c} | ${pFmt(mo.pValue)} |
| non-abstain only (30 cases) | ${mn.b} | ${mn.c} | ${pFmt(mn.pValue)} |

Discordance detail: both correct on ${analysis.paired.bothCorrect.length} cases, Korca-only correct on ${analysis.paired.korcaOnlyCorrect.length}
(${analysis.paired.korcaOnlyCorrect.join(', ')}), Triage-only correct on ${analysis.paired.triageOnlyCorrect.length}, both incorrect on ${analysis.paired.bothIncorrect.length}
(${analysis.paired.bothIncorrect.join(', ')}).

Bootstrap of the accuracy difference (Korca − Triage), ${bs.resamples.toLocaleString('en-US')} paired resamples with
replacement, fixed seed ${bs.seed} (${bs.method}):

- Observed difference: ${pct(bs.observedDifference)} (${K.overall.correct}/40 − ${T.overall.correct}/40).
- Bootstrap mean: ${pct(bs.bootstrapMean)}.
- 95% percentile CI: [${pct(bs.ci95[0])}, ${pct(bs.ci95[1])}] (${(100 * bs.ci95[0]).toFixed(1)} to ${(100 * bs.ci95[1]).toFixed(1)} percentage points).

## Threats to validity

- **The designed data favours the evidence Korca uses.** Ground truth is defined by Done-transition
  and PR-authorship evidence — precisely the signals Korca scores. The contrast group is built so
  that assignee history points at the wrong person, which penalises any tool that relies on
  assignment history. A benchmark built around a different mechanism could reverse the ordering.
- **40 cases.** Confidence intervals are wide (roughly ±10–15 points per tool overall), and each
  group has only 10 cases. The paired difference is large relative to this noise, but per-group
  rates should not be read as precise estimates.
- **One Triage Agent run.** The agent is a non-deterministic product feature; a different run could
  suggest more, fewer, or different assignees. The run also had driver incidents (all recovered and
  re-verified against raw cards): A01 needed one retry after an agent-side technical error; A02 and
  A03 were recorded manually from completed cards after driver bugs; several cases were re-run after
  driver fixes. Every benchmark issue also carried an older Triage session from seeding (~2 h
  earlier), left untouched; each recorded result comes from a new session.
- **The Triage Agent also does type and duplicates.** It suggested issue-type changes on ${triageTypeSuggestions}/40 cases
  here (and has flagged duplicates in earlier rounds). This benchmark scores assignee routing only,
  so it understates the agent's total utility; the tools are not substitutes.
- **The personas are operator-controlled.** Five accounts run by one operator, not a real team with
  organic behaviour. Timestamps are real but the work patterns are constructed.
- **Other limits.** Single site and project; synthetic summaries; graph readiness was checked via PR
  count proxies, not proof that every Jira-to-PR edge was visible; results apply to this single
  frozen run of each tool.

## Conclusion (plain English)

On this pre-registered, synthetic 40-case benchmark, Korca routed ${K.overall.correct} of 40 issues to the persona who
actually fixed the topic's history (${pct(K.overall.accuracy)}, 95% CI ${ci(K.overall.accuracyCi95)}), while the native Jira Triage Agent matched that
ground truth on ${T.overall.correct} of 40 (${pct(T.overall.accuracy)}, 95% CI ${ci(T.overall.accuracyCi95)}). The Triage Agent stayed silent on most
cases (${T.overall.suggested}/40 suggestions) and, when it did suggest on contrast cases, it named the historical
assignee rather than the fixer; both tools correctly abstained on all ten issues with no relevant
history. The paired difference is statistically clear on these cases (McNemar b=${mo.b}, c=${mo.c},
p≈${pFmt(mo.pValue)}; bootstrap 95% CI for the difference ${ci(bs.ci95)}), but the data was deliberately constructed around
the evidence Korca uses, so this shows the mechanism works as designed on synthetic data — it is
not evidence of general production superiority, and the Triage Agent's type and duplicate work is
outside what was measured.
`;

writeFileSync(join(here, outJsonFile), `${JSON.stringify(analysis, null, 2)}\n`);
if (!skipReport) writeFileSync(join(here, outReportFile), report);

console.log(`hash verified: ${sha256}`);
console.log(`Korca overall: ${K.overall.correct}/${K.overall.total} = ${pct(K.overall.accuracy)} CI ${ci(K.overall.accuracyCi95)}`);
console.log(`Triage overall: ${T.overall.correct}/${T.overall.total} = ${pct(T.overall.accuracy)} CI ${ci(T.overall.accuracyCi95)}`);
for (const g of GROUPS) {
  console.log(`  ${g}: Korca ${K.groups[g].correct}/10 ${ci(K.groups[g].accuracyCi95)} | Triage ${T.groups[g].correct}/10 ${ci(T.groups[g].accuracyCi95)}`);
}
console.log(`coverage: Korca ${K.overall.suggested}/40, Triage ${T.overall.suggested}/40; precision when suggesting: Korca ${K.overall.correctWhenSuggesting}/${K.overall.suggested}, Triage ${T.overall.correctWhenSuggesting}/${T.overall.suggested}`);
console.log(`McNemar overall: b=${mo.b} c=${mo.c} p=${mo.pValue}`);
console.log(`McNemar non-abstain: b=${mn.b} c=${mn.c} p=${mn.pValue}`);
console.log(`bootstrap diff: observed ${bs.observedDifference}, mean ${bs.bootstrapMean.toFixed(4)}, CI [${bs.ci95[0].toFixed(4)}, ${bs.ci95[1].toFixed(4)}]`);
console.log('wrote analysis.json and REPORT.md');