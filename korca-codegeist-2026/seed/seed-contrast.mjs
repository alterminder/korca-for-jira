// Seed contrast topics (contrast-fixtures.json): each historical issue is created and
// ASSIGNED to the busy-assignee persona, but the expert persona posts the fix comment,
// performs the Done transition and opens the Bitbucket PR. The assignee field is left
// unchanged on purpose. Idempotent via labels. Never prints tokens or emails.
// Usage: node seed-contrast.mjs [--apply] [--eval]   (--eval also creates C01-C03)
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const apply = process.argv.includes('--apply');
const withEval = process.argv.includes('--eval');
const SITE = 'https://korca.atlassian.net';
const BB = 'https://api.bitbucket.org/2.0/repositories/korca/atlassian-repo';
const env = Object.fromEntries(readFileSync('.env.seed', 'utf8').split('\n')
  .filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).trim()]));
const basic = (email, token) => 'Basic ' + Buffer.from(`${email}:${token}`).toString('base64');
const persona = (slot) => {
  const name = env[`SLOT_${slot}`];
  return {
    jira: basic(env[`${name}_EMAIL`], env[`${name}_TOKEN`]),
    bb: basic(env[`${name}_EMAIL`], env[`${name}_BB_TOKEN`] || (env.BITBUCKET_EMAIL === env[`${name}_EMAIL`] ? env.BITBUCKET_TOKEN : '')),
  };
};
const accountIds = {};
async function jira(auth, path, options = {}) {
  const res = await fetch(SITE + path, { ...options, headers: { Authorization: auth, Accept: 'application/json', 'Content-Type': 'application/json', ...(options.headers || {}) } });
  if (!res.ok && res.status !== 204) throw new Error(`${options.method || 'GET'} ${path.split('?')[0]} -> ${res.status}`);
  return res.status === 204 ? {} : res.json();
}
async function accountId(slot) {
  if (!accountIds[slot]) accountIds[slot] = (await jira(persona(slot).jira, '/rest/api/3/myself')).accountId;
  return accountIds[slot];
}
const adf = (text) => ({ type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });

async function seedIssue(topic, summary, index) {
  const label = `korca-contrast-${topic.id}-${index}`;
  const assigneeSlot = topic.assignee_slot;
  const expert = persona(topic.expert_slot);
  const found = await jira(expert.jira, '/rest/api/3/search/jql', { method: 'POST', body: JSON.stringify({ jql: `project = KORCA AND labels = "${label}"`, fields: ['status'], maxResults: 2 }) });
  let key = found.issues?.[0]?.key;
  if (!apply) return { label, key: key || null, status: 'planned' };
  if (!key) {
    key = (await jira(persona(assigneeSlot).jira, '/rest/api/3/issue', { method: 'POST', body: JSON.stringify({ fields: {
      project: { key: 'KORCA' }, issuetype: { name: 'Task' }, summary: `[Korca synthetic contrast] ${summary}`,
      description: adf(`Synthetic contrast fixture ${topic.id}-${index}: assigned to slot ${assigneeSlot}, fixed by slot ${topic.expert_slot}.`),
      labels: ['korca-synthetic-seed', 'korca-contrast', label],
      assignee: { accountId: await accountId(assigneeSlot) },
    } }) })).key;
  }
  const issue = await jira(expert.jira, `/rest/api/3/issue/${key}?fields=status`);
  if (issue.fields.status.statusCategory.key !== 'done') {
    await jira(expert.jira, `/rest/api/3/issue/${key}/comment`, { method: 'POST', body: JSON.stringify({ body: adf(`Synthetic fix by slot ${topic.expert_slot} for ${topic.id}-${index}; assignee left as slot ${assigneeSlot}.`) }) });
    const transitions = await jira(expert.jira, `/rest/api/3/issue/${key}/transitions`);
    const done = transitions.transitions.find((t) => t.to.statusCategory.key === 'done');
    await jira(expert.jira, `/rest/api/3/issue/${key}/transitions`, { method: 'POST', body: JSON.stringify({ transition: { id: done.id } }) });
  }
  // Bitbucket PR by the expert, linked by the issue key in the branch name.
  const branch = `${key}-fix-${topic.topic}-${index}`;
  const existing = await (await fetch(`${BB}/pullrequests?q=${encodeURIComponent(`source.branch.name="${branch}"`)}&state=OPEN&state=MERGED`, { headers: { Authorization: expert.bb } })).json();
  let pr = existing.values?.[0]?.id;
  if (!pr) {
    const form = new FormData();
    form.append('message', `${key} fix: synthetic contrast evidence`);
    form.append('branch', branch);
    form.append('parents', 'main');
    form.append(`seed-evidence/contrast-${topic.id.toLowerCase()}-${index}.md`, `# ${key} ${summary}\n\nSynthetic contrast evidence (${topic.id}). Not a production change.\n`);
    const commit = await fetch(`${BB}/src`, { method: 'POST', headers: { Authorization: expert.bb }, body: form });
    if (!commit.ok) throw new Error(`bitbucket commit ${commit.status}`);
    const res = await fetch(`${BB}/pullrequests`, { method: 'POST', headers: { Authorization: expert.bb, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: `${key} Fix: ${summary}`, source: { branch: { name: branch } }, destination: { branch: { name: 'main' } } }) });
    pr = (await res.json()).id;
  }
  return { label, key, pr, assigneeSlot, expertSlot: topic.expert_slot, status: 'done' };
}

const fixtures = JSON.parse(readFileSync(join(here, 'contrast-fixtures.json'), 'utf8'));
const results = { at: new Date().toISOString(), history: [], eval: [] };
for (const topic of fixtures.topics) {
  for (const [i, summary] of topic.history.entries()) {
    const row = await seedIssue(topic, summary, i + 1);
    results.history.push({ topic: topic.id, ...row });
    console.log(topic.id, i + 1, row.key, row.status, row.pr ?? '');
  }
}
if (apply && withEval) {
  for (const topic of fixtures.topics) {
    const c = topic.eval_case;
    const created = await jira(persona('D').jira, '/rest/api/3/issue', { method: 'POST', body: JSON.stringify({ fields: {
      project: { key: 'KORCA' }, issuetype: { name: 'Task' }, summary: c.summary, labels: ['korca-eval-contrast', `korca-eval-${c.id}`],
    } }) });
    results.eval.push({ id: c.id, key: created.key, expectedTop1: c.expected_top1, assigneeHistoryPointsTo: c.assignee_history_points_to });
    console.log('eval', c.id, created.key);
  }
}
if (apply) writeFileSync(join(here, 'runs', `seed-contrast-${results.at.replace(/[:.]/g, '-')}.json`), JSON.stringify(results, null, 2));
