#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '../..');
const exec = promisify(execFile);
const options = { run: join(here, 'seed-run.json'), output: join(here, 'results-korca.json'), 'wait-minutes': '15' };
for (let i = 2; i < process.argv.length; i += 2) {
  const name = process.argv[i].replace(/^--/, '');
  if (!['run', 'output', 'evidence', 'logs', 'mapping', 'wait-minutes'].includes(name) || !process.argv[i + 1]) {
    throw new Error('Usage: collect-korca.mjs [--run file] [--output file] [--evidence file] [--logs file --mapping file] [--wait-minutes 0..15]');
  }
  options[name] = process.argv[i + 1];
}
const waitMinutes = Number(options['wait-minutes']);
if (!Number.isFinite(waitMinutes) || waitMinutes < 0 || waitMinutes > 15) throw new Error('Wait must be between zero and fifteen minutes');
const benchmarkText = readFileSync(join(here, 'benchmark-v1.json'), 'utf8');
const benchmark = JSON.parse(benchmarkText);
const benchmarkSha256 = createHash('sha256').update(benchmarkText).digest('hex');
const run = JSON.parse(readFileSync(options.run, 'utf8'));
if (run.benchmarkSha256 && run.benchmarkSha256 !== benchmarkSha256) throw new Error('Benchmark differs from the seeded run');
const byCase = Object.fromEntries(run.eval.map(r => [r.caseId, r]));
const keyById = Object.fromEntries(run.eval.map(r => [r.issueId, r.key]));
const keys = new Set(run.eval.map(r => r.key));
const records = new Map();
const readErrors = [];
const startedAt = new Date().toISOString();
const evidencePath = options.evidence ? resolve(options.evidence) : join(dirname(resolve(options.output)), 'korca-log-evidence.json');
const mappingPath = join(dirname(resolve(options.output)), 'account-prefix-slots.json');

async function loadMapping() {
  if (options.mapping) return JSON.parse(readFileSync(options.mapping, 'utf8'));
  const env = Object.fromEntries(readFileSync(join(root, '.env.seed'), 'utf8').split('\n')
    .filter(l => /^[A-Z_]+=/.test(l)).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).trim()]));
  const mapping = {};
  for (const slot of 'ABCDE') {
    const name = env[`SLOT_${slot}`];
    const email = env[`${name}_EMAIL`];
    const token = env[`${name}_TOKEN`];
    if (!email || !token) throw new Error(`Missing Jira credentials for slot ${slot}`);
    const res = await fetch(benchmark.site + '/rest/api/3/myself', { signal: AbortSignal.timeout(30000), headers: {
      Authorization: 'Basic ' + Buffer.from(`${email}:${token}`).toString('base64'), Accept: 'application/json',
    } });
    if (!res.ok) throw new Error(`Identity lookup failed for slot ${slot}: HTTP ${res.status}`);
    const accountId = (await res.json()).accountId;
    const prefix = accountId.slice(0, 8);
    if (mapping[prefix]) throw new Error(`Account-prefix collision between slots ${mapping[prefix]} and ${slot}; attribution is ambiguous`);
    mapping[prefix] = slot;
  }
  writeFileSync(mappingPath, JSON.stringify(mapping, null, 2) + '\n');
  return mapping;
}

function ingest(raw) {
  for (const line of raw.split('\n')) {
    const match = line.match(/\b(KORCA_RANK|KORCA_EXPLAIN|KORCA_JOB)\s+(\{.*\})\s*$/);
    if (!match) continue;
    let data;
    try { data = JSON.parse(match[2]); } catch { continue; }
    const issueKey = data.issueKey || keyById[data.issueId];
    if (!keys.has(issueKey)) continue;
    const timestamp = line.match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/)?.[0] || null;
    const record = { tag: match[1], issueKey, timestamp, status: data.status };
    if (match[1] === 'KORCA_RANK') {
      if (!Array.isArray(data.candidates)) continue;
      record.candidates = data.candidates.map(c => ({ accountId: String(c.accountId).slice(0, 8), score: c.score }));
      if (Number.isInteger(data.evidenceCount)) record.evidenceCount = data.evidenceCount;
      if (typeof data.truncated === 'boolean') record.truncated = data.truncated;
    }
    if (match[1] === 'KORCA_EXPLAIN') {
      for (const name of ['tokens', 'latencyMs', 'finishReason', 'reason']) {
        if (typeof data[name] === 'number' || (typeof data[name] === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(data[name]))) record[name] = data[name];
      }
      if (data.citations && typeof data.citations === 'object') {
        record.citations = Object.fromEntries(Object.entries(data.citations).filter(([, value]) => Number.isFinite(value)));
      }
    }
    records.set(JSON.stringify(record), record);
  }
}

function build(mapping, polls) {
  const sorted = [...records.values()].sort((a, b) => (a.timestamp || '').localeCompare(b.timestamp || ''));
  const results = benchmark.cases.map(c => {
    const seeded = byCase[c.id];
    const matching = sorted.filter(r => r.issueKey === seeded?.key);
    const rank = matching.find(r => r.tag === 'KORCA_RANK');
    const explain = matching.find(r => r.tag === 'KORCA_EXPLAIN');
    const failed = matching.some(r => r.tag === 'KORCA_JOB' && r.status === 'failed');
    const top3 = (rank?.candidates || []).slice(0, 3).map(candidate => mapping[candidate.accountId] || null);
    const status = rank?.status || (failed ? 'failed' : 'missing');
    const unmappedPrefixes = (rank?.candidates || []).filter(candidate => !mapping[candidate.accountId]).map(candidate => candidate.accountId);
    let correct = false;
    if (rank && !failed) {
      correct = c.groundTruth === 'abstain'
        ? status === 'abstain' && rank.candidates.length === 0
        : ['recommend', 'ambiguous'].includes(status) && (Array.isArray(c.groundTruth) ? c.groundTruth : [c.groundTruth]).includes(top3[0]);
    }
    return {
      caseId: c.id, key: seeded?.key || null, group: c.group, groundTruth: c.groundTruth,
      korcaStatus: status, korcaTop1Slot: top3[0] || null, korcaTop3Slots: top3, correct,
      explanationStatus: explain?.status || 'missing', jobFailed: failed,
      rankAt: rank?.timestamp || null, explanationAt: explain?.timestamp || null,
      rankCount: matching.filter(r => r.tag === 'KORCA_RANK').length,
      ...(rank ? { candidates: rank.candidates.map(p => ({ slot: mapping[p.accountId] || null, score: p.score })), evidenceCount: rank.evidenceCount ?? null, truncated: rank.truncated ?? null } : {}),
      ...(unmappedPrefixes.length ? { unmappedPrefixes } : {}),
    };
  });
  const count = rows => ({ correct: rows.filter(r => r.correct).length, total: rows.length });
  return {
    benchmarkId: benchmark.id, benchmarkSha256, mode: options.logs ? 'replay' : 'live',
    startedAt, collectedAt: new Date().toISOString(), runPath: resolve(options.run), polls,
    graphStatus: run.graph?.status || 'unknown', evidencePath, logReadErrors: readErrors,
    summary: {
      groups: Object.fromEntries(['aligned', 'contrast', 'abstain', 'cross'].map(group => [group, count(results.filter(r => r.group === group))])),
      overall: count(results),
      missingOrFailed: results.filter(r => ['missing', 'failed'].includes(r.korcaStatus) || r.jobFailed).map(({ caseId, key, korcaStatus, jobFailed }) => ({ caseId, key, korcaStatus, jobFailed })),
      missingExplanations: results.filter(r => r.explanationStatus === 'missing').map(({ caseId, key }) => ({ caseId, key })),
      unavailableExplanations: results.filter(r => !['missing', 'AVAILABLE', 'NOT_NEEDED'].includes(r.explanationStatus)).map(({ caseId, key, explanationStatus }) => ({ caseId, key, explanationStatus })),
    },
    results,
  };
}

async function main() {
  const mapping = await loadMapping();
  if (new Set(Object.values(mapping)).size !== 5 || Object.keys(mapping).length !== 5 || Object.values(mapping).some(s => !/^[A-E]$/.test(s))) {
    throw new Error('Mapping must identify exactly five distinct slots');
  }
  const deadline = Date.now() + waitMinutes * 60000;
  let polls = 0;
  let result;
  const times = run.eval.map(r => Date.parse(r.createdAt)).filter(Number.isFinite);
  const since = times.length ? new Date(Math.min(...times) - 60000).toISOString() : run.startedAt;
  do {
    polls++;
    if (options.logs) ingest(readFileSync(options.logs, 'utf8'));
    else {
      try {
        const output = await exec('forge', ['logs', '-e', 'development', '--since', since, '-n', '2000'], {
          cwd: join(root, 'korca-spike'), timeout: Math.min(60000, Math.max(1000, deadline - Date.now())), maxBuffer: 16 * 1024 * 1024,
        });
        ingest(output.stdout);
      } catch (error) {
        const failure = { at: new Date().toISOString(), exitCode: Number.isInteger(error.code) ? error.code : null, timedOut: Boolean(error.killed) };
        readErrors.push(failure);
        console.error('Forge log read failed:', JSON.stringify(failure));
      }
    }
    result = build(mapping, polls);
    writeFileSync(options.output, JSON.stringify(result, null, 2) + '\n');
    writeFileSync(evidencePath, JSON.stringify([...records.values()], null, 2) + '\n');
    console.log(`Collected ${result.results.filter(r => r.rankCount > 0).length}/40 ranks; ${40 - result.summary.missingExplanations.length}/40 explanations`);
    if (options.logs || (result.summary.missingOrFailed.length === 0 && result.summary.missingExplanations.length === 0) || Date.now() >= deadline) break;
    await new Promise(resolve => setTimeout(resolve, Math.min(20000, Math.max(0, deadline - Date.now()))));
  } while (Date.now() <= deadline);
  for (const [group, value] of Object.entries(result.summary.groups)) console.log(`${group}: ${value.correct}/${value.total}`);
  console.log(`Overall: ${result.summary.overall.correct}/${result.summary.overall.total}`);
  console.log(`Missing or failed: ${JSON.stringify(result.summary.missingOrFailed)}`);
}

main().catch(error => {
  console.error(`Collection failed: ${error.message}`);
  process.exitCode = 1;
});
