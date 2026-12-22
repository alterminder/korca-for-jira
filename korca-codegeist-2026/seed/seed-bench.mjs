#!/usr/bin/env node
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const here = dirname(fileURLToPath(import.meta.url));
const bench = join(here, '../bench');
const root = join(here, '../..');
const exec = promisify(execFile);
const text = readFileSync(join(bench, 'benchmark-v1.json'), 'utf8');
const benchmark = JSON.parse(text);
const benchmarkSha256 = createHash('sha256').update(text).digest('hex');
const preregistration = JSON.parse(readFileSync(join(bench, 'preregistration.json'), 'utf8'));
if (benchmarkSha256 !== preregistration.benchmarkSha256) throw new Error('The frozen benchmark hash changed');
const args = process.argv.slice(2);
if (args.some(a => !['--apply', '--plan'].includes(a))) throw new Error('Usage: seed-bench.mjs [--plan | --apply]');
const history = benchmark.topics.flatMap(t => t.history.map((summary, i) => ({
  topicId: t.id, index: i + 1, summary, label: `korca-bench-${t.id}-${i + 1}`,
  assigneeSlot: t.assigneeSlot, fixerSlot: t.fixerSlot,
})));
const plan = {
  benchmarkSha256,
  history,
  resolve: benchmark.resolutionOrder.map(id => history.find(h => `${h.topicId}:${h.index}` === id)),
  eval: benchmark.evaluationOrder.map(id => {
    const c = benchmark.cases.find(c => c.id === id);
    return { caseId: c.id, summary: c.summary, creatorSlot: 'D', assignee: null, labels: ['korca-bench-eval', `korca-bench-${c.id}`] };
  }),
};
if (plan.resolve.some(h => !h) || new Set(plan.resolve.map(h => h.label)).size !== 30) throw new Error('Invalid resolution order');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const adf = text => ({ type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });
const statePath = join(bench, 'seed-run.json');
let state;
function save() {
  state.updatedAt = new Date().toISOString();
  const body = JSON.stringify(state, null, 2) + '\n';
  writeFileSync(statePath, body);
  writeFileSync(join(here, 'runs', `seed-bench-${state.startedAt.replace(/[:.]/g, '-')}.json`), body);
}

async function apply() {
  state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : {
    startedAt: new Date().toISOString(), benchmarkSha256, site: benchmark.site, project: benchmark.project,
    history: [], eval: [], graph: { baseline: {}, observations: [], status: 'not-started' }, status: 'running',
  };
  if (state.benchmarkSha256 !== benchmarkSha256) throw new Error('Run belongs to a different benchmark');
  save();
  const env = Object.fromEntries(readFileSync(join(root, '.env.seed'), 'utf8').split('\n')
    .filter(l => /^[A-Z_]+=/.test(l)).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).trim()]));
  const people = {};
  for (const slot of 'ABCDE') {
    const name = env[`SLOT_${slot}`];
    const email = env[`${name}_EMAIL`];
    const token = env[`${name}_TOKEN`];
    const bbToken = env[`${name}_BB_TOKEN`] || (env.BITBUCKET_EMAIL === email ? env.BITBUCKET_TOKEN : null);
    if (!name || !email || !token || !bbToken) throw new Error(`Missing credentials for slot ${slot}`);
    people[slot] = {
      jira: 'Basic ' + Buffer.from(`${email}:${token}`).toString('base64'),
      bb: 'Basic ' + Buffer.from(`${email}:${bbToken}`).toString('base64'),
    };
  }
  async function request(auth, url, options = {}) {
    for (let attempt = 0; attempt < 5; attempt++) {
      const res = await fetch(url, { ...options, signal: AbortSignal.timeout(45000), headers: {
        Authorization: auth, Accept: 'application/json', ...(options.body && !(options.body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}),
      } });
      if (res.status === 429 && attempt < 4) {
        await sleep(Math.min(60000, Math.max(1000, Number(res.headers.get('retry-after') || 5) * 1000)));
        continue;
      }
      if (!res.ok) throw new Error(`${options.method || 'GET'} ${new URL(url).pathname} HTTP ${res.status}`);
      return res.status === 204 || options.body instanceof FormData ? {} : res.json();
    }
  }
  const jira = (slot, path, options) => request(people[slot].jira, benchmark.site + path, options);
  const bb = (slot, path, options) => request(people[slot].bb, 'https://api.bitbucket.org/2.0/repositories/korca/atlassian-repo' + path, options);
  for (const slot of 'ABCDE') {
    people[slot].accountId = (await jira(slot, '/rest/api/3/myself')).accountId;
    console.log(`Slot ${slot}: authenticated`);
  }
  async function counts(slot, query) {
    const cmd = ['pull-requests', 'query', '--site', benchmark.site, '--account-id', people[slot].accountId,
      '--role', 'author', '--state', 'all', '-o', 'json', '--output-summary', 'none'];
    cmd.push(...(query ? ['--hydrate', 'summary', '--limit', '100'] : ['--only-counts']));
    let output;
    try {
      output = await exec(join(process.env.HOME, '.local/bin/twg'), cmd, {
        timeout: 45000, maxBuffer: 2 * 1024 * 1024, env: { ...process.env, TWG_AGENT_DEFAULTS: '1' },
      });
    } catch (error) {
      throw new Error(`TWG count query failed for slot ${slot} (exit ${Number.isInteger(error.code) ? error.code : 'unavailable'})`);
    }
    const result = JSON.parse(output.stdout);
    if (query) {
      if (result.error || result.meta?.partial || !Array.isArray(result.data?.pullRequests)) throw new Error(`TWG PR listing is incomplete for slot ${slot}`);
      const expected = state.history.filter(h => h.fixerSlot === slot);
      const visible = expected.filter(h => result.data.pullRequests.some(p =>
        p.url === `https://bitbucket.org/korca/atlassian-repo/pull-requests/${h.pr}` && p.title?.startsWith(`${h.key} `)));
      state.graph.benchmarkCountMethod = 'Exact seeded PR URLs and Jira-key titles matched against hydrated author-scoped graph records; text-filtered only-counts is not exact';
      state.graph.visiblePrs ||= {};
      state.graph.visiblePrs[slot] = visible.map(h => ({ key: h.key, pr: h.pr }));
      return visible.length;
    }
    if (result.error || result.meta?.partial || result.data?.counts?.exact !== true || !Number.isFinite(result.data?.counts?.total)) {
      throw new Error(`TWG count query is incomplete for slot ${slot}`);
    }
    return result.data.counts.total;
  }
  for (const slot of 'ABCDE') {
    if (state.graph.baseline[slot] !== undefined) continue;
    state.graph.baseline[slot] = await counts(slot);
    console.log(`Baseline PR count ${slot}: ${state.graph.baseline[slot]}`);
    save();
  }
  async function find(label) {
    const found = await jira('D', '/rest/api/3/search/jql', { method: 'POST', body: JSON.stringify({
      jql: `project = ${benchmark.project} AND labels = "${label}"`, fields: ['summary', 'status', 'assignee'], maxResults: 2,
    }) });
    if (found.issues.length > 1) throw new Error(`Multiple issues use ${label}`);
    return found.issues[0];
  }
  let lastCreatedAt = 0;
  async function create(slot, fields) {
    await sleep(Math.max(0, 5000 - (Date.now() - lastCreatedAt)));
    const issue = await jira(slot, '/rest/api/3/issue', { method: 'POST', body: JSON.stringify({ fields: {
      project: { key: benchmark.project }, issuetype: { name: 'Task' }, ...fields,
    } }) });
    lastCreatedAt = Date.now();
    return issue;
  }
  for (const h of plan.history) {
    let row = state.history.find(r => r.label === h.label);
    if (row?.key) continue;
    const existing = await find(h.label);
    if (existing && existing.fields.summary !== h.summary) throw new Error(`Existing summary differs for ${h.label}`);
    const issue = existing || await create(h.assigneeSlot, {
      summary: h.summary,
      description: adf('Synthetic benchmark history in a fictional service. The resolution records a simulated fix, not production expertise.'),
      labels: ['korca-synthetic-seed', 'korca-bench-history', h.label],
      assignee: { accountId: people[h.assigneeSlot].accountId },
    });
    row = { ...h, key: issue.key, issueId: issue.id, createdAt: new Date().toISOString(), reused: Boolean(existing), status: 'created' };
    state.history.push(row);
    save();
    console.log(`History ${h.topicId}:${h.index} ${row.key}`);
  }
  for (const h of plan.resolve) {
    const row = state.history.find(r => r.label === h.label);
    const detail = await jira('D', `/rest/api/3/issue/${row.key}?fields=assignee,status`);
    if (detail.fields.assignee?.accountId !== people[h.assigneeSlot].accountId) throw new Error(`Unexpected assignee on ${row.key}`);
    if (detail.fields.status.statusCategory.key !== 'done') {
      const comments = await jira('D', `/rest/api/3/issue/${row.key}/comment?maxResults=100`);
      const marker = `Benchmark resolution ${h.label}`;
      if (!comments.comments.some(c => JSON.stringify(c.body).includes(marker))) {
        await jira(h.fixerSlot, `/rest/api/3/issue/${row.key}/comment`, { method: 'POST', body: JSON.stringify({
          body: adf(`${marker}: reproduced the reported behavior and verified the correction in the fictional service.`),
        }) });
      }
      const transitions = await jira(h.fixerSlot, `/rest/api/3/issue/${row.key}/transitions`);
      const done = transitions.transitions.find(t => t.to.statusCategory.key === 'done');
      if (!done) throw new Error(`No Done transition for ${row.key}`);
      await jira(h.fixerSlot, `/rest/api/3/issue/${row.key}/transitions`, { method: 'POST', body: JSON.stringify({ transition: { id: done.id } }) });
      row.doneAt = new Date().toISOString();
      row.doneStatusId = done.to.id;
      save();
    }
    const changelog = await jira('D', `/rest/api/3/issue/${row.key}/changelog?maxResults=100`);
    const fresh = await jira('D', `/rest/api/3/issue/${row.key}?fields=assignee,status`);
    const transition = changelog.values.find(c => c.author?.accountId === people[h.fixerSlot].accountId
      && c.items.some(i => i.field === 'status' && i.to === fresh.fields.status.id));
    if (!transition || fresh.fields.status.statusCategory.key !== 'done') throw new Error(`Fixer Done transition not verified for ${row.key}`);
    row.doneActorVerified = true;
    row.doneAt = transition.created;
    const branch = `${row.key}-bench-${h.topicId}-${h.index}`;
    const found = await bb(h.fixerSlot, `/pullrequests?q=${encodeURIComponent(`source.branch.name="${branch}"`)}&state=OPEN&state=MERGED&state=DECLINED&state=SUPERSEDED`);
    if (found.values.length > 1) throw new Error(`Multiple PRs for ${row.key}`);
    let pr = found.values[0];
    if (!pr) {
      const branches = await bb(h.fixerSlot, `/refs/branches?q=${encodeURIComponent(`name="${branch}"`)}`);
      if (!branches.values.length) {
        const form = new FormData();
        form.append('message', `${row.key} benchmark evidence: ${h.summary}`);
        form.append('branch', branch);
        form.append('parents', 'main');
        form.append(`seed-evidence/bench-${h.topicId}-${h.index}.txt`, `${row.key}: ${h.summary}\nSynthetic benchmark evidence only; no production change.\n`);
        await bb(h.fixerSlot, '/src', { method: 'POST', body: form });
      }
      pr = await bb(h.fixerSlot, '/pullrequests', { method: 'POST', body: JSON.stringify({
        title: `${row.key} Fix: ${h.summary}`,
        description: `korca-benchmark-v1: synthetic resolution evidence for ${row.key}. Not a production change.`,
        source: { branch: { name: branch } }, destination: { branch: { name: 'main' } },
      }) });
      row.prCreated = true;
    }
    if (!pr.id || pr.author?.account_id !== people[h.fixerSlot].accountId) throw new Error(`PR author verification failed for ${row.key}`);
    Object.assign(row, { pr: pr.id, branch, prAuthorVerified: true, status: 'done' });
    save();
    console.log(`Resolved ${row.key}: assignee ${h.assigneeSlot}, fixer ${h.fixerSlot}, PR ${pr.id}`);
  }
  if (state.graph.status !== 'ready') {
    state.graph.startedAt ||= new Date().toISOString();
    const deadline = Date.parse(state.graph.startedAt) + 10 * 60 * 1000;
    do {
      const observation = { at: new Date().toISOString(), slots: {} };
      for (const slot of 'ABCDE') {
        const total = await counts(slot);
        const benchmarkCount = await counts(slot, benchmark.id);
        const newCount = state.history.filter(h => h.fixerSlot === slot && h.prCreated).length;
        observation.slots[slot] = { total, benchmarkCount, expectedBenchmarkCount: 6, minimumTotal: state.graph.baseline[slot] + newCount };
        console.log(`Graph ${slot}: benchmark ${benchmarkCount}/6; total ${total}`);
      }
      state.graph.observations.push(observation);
      const ready = Object.values(observation.slots).every(s => s.benchmarkCount >= s.expectedBenchmarkCount && s.total >= s.minimumTotal);
      state.graph.status = ready ? 'ready' : Date.now() >= deadline ? 'timeout' : 'waiting';
      save();
      if (state.graph.status !== 'waiting') break;
      await sleep(Math.min(30000, Math.max(0, deadline - Date.now())));
    } while (Date.now() <= deadline);
    if (state.graph.status === 'waiting') state.graph.status = 'timeout';
    state.graph.finishedAt = new Date().toISOString();
    save();
  }
  for (const c of plan.eval) {
    if (state.eval.some(r => r.caseId === c.caseId)) continue;
    const existing = await find(`korca-bench-${c.caseId}`);
    if (existing && existing.fields.summary !== c.summary) throw new Error(`Existing evaluation differs for ${c.caseId}`);
    const issue = existing || await create('D', { summary: c.summary, labels: c.labels, assignee: null });
    state.eval.push({ caseId: c.caseId, key: issue.key, issueId: issue.id, createdAt: new Date().toISOString(), reused: Boolean(existing) });
    save();
    console.log(`Eval ${c.caseId} ${issue.key}`);
  }
  state.status = 'complete';
  state.finishedAt = new Date().toISOString();
  save();
  console.log(`Seed complete: ${state.history.length} histories, ${state.eval.length} evals; graph ${state.graph.status}`);
}

if (!args.includes('--apply')) console.log(JSON.stringify(plan, null, 2));
else apply().catch(error => {
  if (state) { state.status = 'failed'; state.error = error.message; save(); }
  console.error(`Benchmark seed failed: ${error.message}`);
  process.exitCode = 1;
});
