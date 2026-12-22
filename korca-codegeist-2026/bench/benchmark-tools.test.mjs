import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdtempSync, rmSync, mkdirSync, copyFileSync, chmodSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const benchmark = JSON.parse(readFileSync(join(here, 'benchmark-v1.json'), 'utf8'));

test('seed dry-run schedules every frozen case without leaking answers into evaluation issues', () => {
  const plan = JSON.parse(execFileSync(process.execPath, [join(here, '../seed/seed-bench.mjs'), '--plan'], { encoding: 'utf8' }));
  assert.equal(plan.history.length, 30);
  assert.equal(new Set(plan.history.map(h => h.label)).size, 30);
  assert.deepEqual(plan.resolve.map(h => `${h.topicId}:${h.index}`), benchmark.resolutionOrder);
  assert.equal(plan.history.filter(h => h.assigneeSlot === h.fixerSlot).length, 15);
  assert.equal(plan.history.filter(h => h.assigneeSlot !== h.fixerSlot).length, 15);
  assert.deepEqual(plan.eval.map(c => c.caseId), benchmark.evaluationOrder);
  assert.equal(new Set(plan.eval.map(c => c.summary)).size, 40);
  for (const row of plan.eval) {
    assert.equal(row.creatorSlot, 'D');
    assert.equal(row.assignee, null);
    assert.deepEqual(row.labels, ['korca-bench-eval', `korca-bench-${row.caseId}`]);
    assert.equal(row.description, undefined);
  }
});

test('seeding continues to PR creation when Bitbucket source upload returns an empty HTTP 201', () => {
  const dir = mkdtempSync(join(here, '.test-'));
  try {
    const seedDir = join(dir, 'project/seed');
    const benchDir = join(dir, 'project/bench');
    mkdirSync(join(seedDir, 'runs'), { recursive: true });
    mkdirSync(benchDir);
    copyFileSync(join(here, '../seed/seed-bench.mjs'), join(seedDir, 'seed-bench.mjs'));
    for (const file of ['benchmark-v1.json', 'preregistration.json']) copyFileSync(join(here, file), join(benchDir, file));
    const registration = JSON.parse(readFileSync(join(benchDir, 'preregistration.json'), 'utf8'));
    const history = benchmark.topics.flatMap((t, topicIndex) => t.history.map((summary, i) => ({
      topicId: t.id, index: i + 1, label: `korca-bench-${t.id}-${i + 1}`, summary,
      assigneeSlot: t.assigneeSlot, fixerSlot: t.fixerSlot,
      key: `KORCA-${900 + topicIndex * 3 + i}`, issueId: String(900 + topicIndex * 3 + i), status: 'created',
    })));
    writeFileSync(join(benchDir, 'seed-run.json'), JSON.stringify({ startedAt: '2026-11-18T00:00:00Z', benchmarkSha256: registration.benchmarkSha256,
      history, eval: benchmark.cases.map(c => ({ caseId: c.id })), graph: { status: 'not-started', observations: [], baseline: { A: 0, B: 0, C: 0, D: 0, E: 0 } } }));
    mkdirSync(join(dir, '.local/bin'), { recursive: true });
    const twg = join(dir, '.local/bin/twg');
    writeFileSync(twg, `#!${process.execPath}\nconst fs = require('node:fs');
      const state = JSON.parse(fs.readFileSync(${JSON.stringify(join(benchDir, 'seed-run.json'))}, 'utf8'));
      const args = process.argv.slice(2);
      const slot = args[args.indexOf('--account-id') + 1].slice(-1);
      const pulls = state.history.filter(h => h.fixerSlot === slot).map(h => ({ url: 'https://bitbucket.org/korca/atlassian-repo/pull-requests/' + h.pr, title: h.key + ' Fix', description: 'korca-benchmark-v1' }));
      console.log(JSON.stringify(args.includes('--only-counts') ? { data: { counts: { total: 6, exact: !args.includes('--query') } } } : { data: { pullRequests: pulls }, meta: { hasMore: false } }));
    `);
    chmodSync(twg, 0o700);
    writeFileSync(join(dir, '.env.seed'), [...'ABCDE'].flatMap(s => [`SLOT_${s}=PERSONA_${s}`, `PERSONA_${s}_EMAIL=persona${s}`, `PERSONA_${s}_TOKEN=test`, `PERSONA_${s}_BB_TOKEN=test`]).join('\n'));
    writeFileSync(join(dir, 'transport.mjs'), `
      import { readFileSync } from 'node:fs';
      const history = JSON.parse(readFileSync(new URL('./project/bench/seed-run.json', import.meta.url))).history;
      const json = value => new Response(JSON.stringify(value), { status: 200 });
      globalThis.fetch = async (input, options = {}) => {
        const url = new URL(input);
        const slot = Buffer.from(options.headers.Authorization.slice(6), 'base64').toString().split(':')[0].slice(-1);
        if (url.pathname.endsWith('/myself')) return json({ accountId: 'account-' + slot });
        const key = url.pathname.match(/KORCA-\\d+/)?.[0];
        const row = history.find(h => h.key === key);
        if (row && url.pathname.endsWith('/changelog')) return json({ values: [{ author: { accountId: 'account-' + row.fixerSlot }, created: '2026-11-18T00:00:01Z', items: [{ field: 'status', to: 'done' }] }] });
        if (row) return json({ fields: { assignee: { accountId: 'account-' + row.assigneeSlot }, status: { id: 'done', statusCategory: { key: 'done' } } } });
        if (url.pathname.endsWith('/src')) return new Response('', { status: 201 });
        if (url.pathname.endsWith('/pullrequests') && options.method === 'POST') return json({ id: Number(JSON.parse(options.body).title.match(/KORCA-(\\d+)/)[1]), author: { account_id: 'account-' + slot } });
        if (url.pathname.endsWith('/pullrequests') || url.pathname.endsWith('/refs/branches')) return json({ values: [] });
        throw new Error('Unexpected transport request');
      };
    `);
    execFileSync(process.execPath, ['--import', join(dir, 'transport.mjs'), join(seedDir, 'seed-bench.mjs'), '--apply'], { encoding: 'utf8', env: { ...process.env, HOME: dir }, stdio: ['ignore', 'pipe', 'pipe'] });
    const state = JSON.parse(readFileSync(join(benchDir, 'seed-run.json'), 'utf8'));
    assert.equal(state.status, 'complete');
    assert.equal(state.history.filter(h => h.pr && h.prAuthorVerified).length, 30);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('collector replay scores all cases, distinguishes abstention from failure, and preserves the first rank', () => {
  const dir = mkdtempSync(join(here, '.test-'));
  try {
    const rows = benchmark.cases.map((c, i) => ({ caseId: c.id, key: `KORCA-${900 + i}`, issueId: String(900 + i) }));
    const byId = Object.fromEntries(rows.map(r => [r.caseId, r]));
    const mapping = { 'aaaaaaa1': 'A', 'bbbbbbb2': 'B', 'ccccccc3': 'C', 'ddddddd4': 'D', 'eeeeeee5': 'E' };
    const lines = [];
    const rank = (caseId, status, ids, time = '00:00:01') => lines.push(`INFO 2026-11-18T${time}.000Z invocation KORCA_RANK ${JSON.stringify({ issueKey: byId[caseId].key, status, candidates: ids.map((accountId, i) => ({ accountId, score: 1 - i / 10 })) })}`);
    const explain = caseId => lines.push(`INFO 2026-11-18T00:00:02.000Z invocation KORCA_EXPLAIN ${JSON.stringify({ issueKey: byId[caseId].key, status: 'AVAILABLE' })}`);
    rank('A01', 'recommend', ['aaaaaaa1', 'bbbbbbb2', 'ccccccc3', 'ddddddd4']); explain('A01');
    rank('A01', 'recommend', ['bbbbbbb2'], '00:00:03');
    rank('C01', 'recommend', ['ccccccc3', 'aaaaaaa1']); explain('C01');
    rank('X01', 'ambiguous', ['bbbbbbb2', 'aaaaaaa1']); explain('X01');
    rank('N01', 'abstain', []); explain('N01');
    rank('N02', 'recommend', ['eeeeeee5']); explain('N02');
    rank('A02', 'recommend', ['aaaaaaa1']);
    rank('A03', 'recommend', ['unknown1', 'bbbbbbb2']); explain('A03');
    rank('N05', 'abstain', ['aaaaaaa1']); explain('N05');
    rank('C02', 'recommend', ['aaaaaaa1']);
    lines.push(`INFO 2026-11-18T00:00:02.000Z invocation KORCA_EXPLAIN ${JSON.stringify({ issueKey: byId.C02.key, status: 'EXPLANATION_UNAVAILABLE' })}`);
    lines.push(`INFO 2026-11-18T00:00:04.000Z invocation KORCA_JOB ${JSON.stringify({ issueId: byId.N03.issueId, status: 'failed', error: 'Retry cap exceeded' })}`);
    writeFileSync(join(dir, 'logs.txt'), lines.reverse().join('\n'));
    writeFileSync(join(dir, 'mapping.json'), JSON.stringify(mapping));
    writeFileSync(join(dir, 'run.json'), JSON.stringify({ startedAt: '2026-11-18T00:00:00Z', eval: rows }));
    execFileSync(process.execPath, [join(here, 'collect-korca.mjs'), '--logs', join(dir, 'logs.txt'), '--mapping', join(dir, 'mapping.json'), '--run', join(dir, 'run.json'), '--output', join(dir, 'results.json')], { encoding: 'utf8' });
    const result = JSON.parse(readFileSync(join(dir, 'results.json'), 'utf8'));
    const cases = Object.fromEntries(result.results.map(c => [c.caseId, c]));
    assert.equal(result.results.length, 40);
    assert.deepEqual(cases.A01.korcaTop3Slots, ['A', 'B', 'C']);
    assert.equal(cases.A01.correct, true);
    assert.equal(cases.C01.correct, false);
    assert.equal(cases.X01.correct, true);
    assert.equal(cases.N01.correct, true);
    assert.equal(cases.N02.correct, false);
    assert.equal(cases.N03.korcaStatus, 'failed');
    assert.equal(cases.N03.correct, false);
    assert.equal(cases.N04.korcaStatus, 'missing');
    assert.equal(cases.N04.correct, false);
    assert.equal(cases.A02.correct, true);
    assert.equal(cases.A02.explanationStatus, 'missing');
    assert.equal(cases.A03.korcaTop1Slot, null);
    assert.deepEqual(cases.A03.korcaTop3Slots, [null, 'B']);
    assert.equal(cases.A03.correct, false);
    assert.equal(cases.N05.correct, false);
    assert.equal(cases.C02.correct, true);
    assert.equal(cases.C02.explanationStatus, 'EXPLANATION_UNAVAILABLE');
    assert.deepEqual(result.summary.overall, { correct: 5, total: 40 });
    assert.deepEqual(result.summary.groups.aligned, { correct: 2, total: 10 });
    assert.ok(result.summary.missingOrFailed.some(c => c.caseId === 'N03'));
    assert.ok(result.summary.missingOrFailed.some(c => c.caseId === 'N04'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
