import test from 'node:test';
import assert from 'node:assert/strict';
import api from '@forge/api';
import sql, { migrationRunner } from '@forge/sql';
import { readPanel, approveAssignment } from './panel.js';
import { analysisJobFrom } from './jobs.js';
import { collectGraphEvidence } from './graph.js';
import { rankCandidates } from './rank.js';
import { explainCandidates } from './explain.js';
import { withGraphBatching } from './twg-batch-fake.js';

api.asUser = api.default.asUser;
sql.prepare = sql.default.prepare;
const viewer = { installationId: 'install-1', cloudId: 'cloud-1', accountId: 'viewer-1' };
const issueId = '10073';
const updated = '2026-11-17T00:00:00.000Z';
const evidence = [
  { id: 'e1', key: 'KORCA-3', issueId: '20003', url: 'https://korca.atlassian.net/browse/KORCA-3', kind: 'resolved-issue', resolverAccountId: 'acct-a' },
  { id: 'e2', key: 'KORCA-4', issueId: '20004', url: 'https://korca.atlassian.net/browse/KORCA-4', kind: 'resolved-issue', resolverAccountId: 'acct-b' },
];
const inputs = evidence.map((item) => ({ evidenceId: item.id, issueKey: item.key,
  resolverAccountId: item.resolverAccountId, similarity: item.id === 'e1' ? 1 : 0.5,
  resolvedAt: updated, matchedTerms: ['redis'] }));
const explanation = { status: 'AVAILABLE', summary: 'Grounded owners', sourceIds: ['e1', 'e2'],
  boundTo: { rankingVersion: 'rank-v5', candidateAccountIds: ['acct-a', 'acct-b'] } };

function fixture(t, options = {}) {
  const actions = new Map();
  const requests = [];
  const prRequests = [];
  const confluenceRequests = [];
  const sqlRequests = [];
  const logs = [];
  const row = { job_key: 'install-1|10073|v1', issue_id: issueId, installation_id: 'install-1', cloud_id: 'cloud-1',
    issue_version: updated, freshness_version: updated, computed_as: 'actor', evidence_json: JSON.stringify(evidence),
    ranking_inputs_json: JSON.stringify(options.inputs || inputs), ranking_version: 'rank-v5', collected_at: updated,
    truncated: 0, explanation_json: JSON.stringify(options.explanation === undefined ? explanation : options.explanation),
    pr_context_json: options.prContext === undefined ? 'null' : JSON.stringify(options.prContext),
    ...options.row };
  const live = { id: issueId, key: 'KORCA-27', fields: { summary: 'Redis reconnect', updated,
    assignee: null, project: { key: 'KORCA' },
    ...(options.statusCategory ? { status: { id: '5', statusCategory: { key: options.statusCategory } } } : {}) } };
  t.mock.method(migrationRunner, 'run', async () => []);
  t.mock.method(console, 'log', (tag, details) => logs.push({ tag, details: JSON.parse(details) }));
  t.mock.method(sql, 'prepare', (statement) => ({ bindParams: (...params) => ({ execute: async () => {
    sqlRequests.push({ statement, params });
    if (statement.includes('FROM product_snapshots') && statement.includes('JOIN product_jobs')) {
      assert.deepEqual(params, [viewer.installationId, viewer.cloudId, issueId]);
      return { rows: options.pending ? [] : [row] };
    }
    if (statement.includes('SELECT job_key, status, updated_at')) return { rows: [] };
    if (statement.includes('FROM korca_settings')) {
      if (options.settingsFailure) throw new Error('SQL unavailable');
      return { rows: options.settingsRow ? [options.settingsRow] : [] };
    }
    if (statement.includes('FROM product_outcomes')) {
      if (options.outcomeFailure) throw new Error('SQL unavailable');
      return { rows: options.outcome ? [options.outcome] : [] };
    }
    if (statement.includes('FROM product_jobs')) {
      assert.deepEqual(params, [viewer.installationId, viewer.cloudId, issueId]);
      return { rows: options.jobStatus ? [{ status: options.jobStatus }] : [] };
    }
    if (statement.includes('INSERT INTO product_assignment_actions')) {
      const [actionId, installationId, cloudId, actorId, requestId, targetIssueId, accountId, priorAssignee] = params;
      const key = `${installationId}|${actorId}|${requestId}`;
      if (!actions.has(key)) actions.set(key, { action_id: actionId, installation_id: installationId, cloud_id: cloudId,
        actor_id: actorId, request_id: requestId, issue_id: targetIssueId, account_id: accountId,
        prior_assignee: priorAssignee, result_json: null });
      return { rows: { affectedRows: 1 } };
    }
    if (statement.startsWith('SELECT') && statement.includes('FROM product_assignment_actions')) {
      const [installationId, cloudId, actorId, requestId] = params;
      const action = actions.get(`${installationId}|${actorId}|${requestId}`);
      return { rows: action?.cloud_id === cloudId ? [action] : [] };
    }
    if (statement.startsWith('UPDATE product_assignment_actions')) {
      if (options.persistenceFailure) throw new Error('SQL unavailable');
      const [json, actionId, installationId, cloudId, actorId] = params;
      const action = [...actions.values()].find((entry) => entry.action_id === actionId
        && entry.installation_id === installationId && entry.cloud_id === cloudId && entry.actor_id === actorId);
      if (action && action.result_json === null) action.result_json = json;
      return { rows: { affectedRows: action ? 1 : 0 } };
    }
    throw new Error(`Unexpected SQL ${statement}`);
  } }) }));
  t.mock.method(api, 'asUser', (...args) => {
    assert.ok(args.length === 0 || (args.length === 1 && typeof args[0] === 'string' && args[0]),
      'api.asUser is only ever called ambiently or for one named viewer');
    return { requestJira: async (path, init = {}) => {
      const url = new URL(path.value, 'https://korca.atlassian.net');
      requests.push({ url, init });
      let body;
      if (url.pathname === `/rest/api/3/issue/${issueId}`) {
        const put = requests.some(({ init: request }) => request.method === 'PUT');
        if (options.noAccess) return { ok: false, status: 404 };
        if (put && options.readbackFailure) throw new Error('readback failed');
        if (options.concurrentEdit && requests.filter(({ url: target }) => target.pathname === url.pathname).length > 1) {
          live.fields.updated = '2026-11-17T00:01:00.000Z';
        }
        body = structuredClone(live);
        if (put && options.mismatch) body.fields.assignee = { accountId: 'someone-else' };
      } else if (url.pathname === '/rest/api/3/search/jql') {
        if (options.searchFailure) return { ok: false, status: 503 };
        body = { isLast: true, issues: (options.visible || ['KORCA-3', 'KORCA-4']).map((key) => ({ key })) };
      } else if (url.pathname === '/rest/api/3/user/assignable/search') {
        const accountId = url.searchParams.get('accountId');
        body = (options.assignable || ['acct-a', 'acct-b']).includes(accountId) ? [{ accountId }] : [];
      } else if (url.pathname === '/rest/api/3/mypermissions') {
        assert.equal(url.searchParams.get('issueId'), issueId);
        assert.equal(url.searchParams.get('permissions'), 'ASSIGN_ISSUES');
        body = { permissions: { ASSIGN_ISSUES: { havePermission: options.permission !== false } } };
      } else if (url.pathname === `/rest/api/3/issue/${issueId}/assignee`) {
        assert.equal(init.method, 'PUT');
        if (options.writeFailure) return { ok: false, status: options.writeFailure };
        if (options.writeTimeout) throw new Error('write timed out');
        live.fields.assignee = { accountId: JSON.parse(init.body).accountId };
        live.fields.updated = '2026-11-17T00:02:00.000Z';
        return { ok: true, status: 204 };
      } else {
        throw new Error(`Unexpected Jira route ${url.pathname}`);
      }
      return { ok: true, json: async () => body };
    },
      requestTeamworkGraph: withGraphBatching(async (query, variables, opName) => {
        prRequests.push({ query, variables, opName });
        if (options.prReadFailure) return { ok: true, json: async () => ({ errors: [{ message: 'denied' }], data: {} }) };
        if (opName === 'korca_pageAuthorship') {
          if (options.docAuthorshipFailure) return { ok: true, json: async () => ({ errors: [{ message: 'denied' }], data: {} }) };
          const pageId = variables.pageAri.split('/').pop();
          const authorship = (options.docAuthorship || {})[pageId] || { creators: [], contributors: [] };
          const connection = (ids) => ({
            edges: ids.map((accountId) => ({ node: { __typename: 'AtlassianUser', id: `user-${accountId}`, accountId, name: 'N' } })),
            pageInfo: { hasNextPage: false, endCursor: null },
          });
          return { ok: true, json: async () => ({ data: {
            confluencePageCreator: connection(authorship.creators),
            confluencePageContributors: connection(authorship.contributors),
          } }) };
        }
        if (opName === 'korca_prCreator') {
          if (options.creatorLookupFailure) return { ok: true, json: async () => ({ errors: [{ message: 'QUERY_NOT_FOUND' }], data: {} }) };
          const creatorIds = (options.viewerCreators || {})[variables.queryParams?.prAri] || [];
          const edges = creatorIds.map((accountId) => ({ node: { columns: [{ key: 'user', value: {
            __typename: 'CypherQueryResultNode', id: `user-${accountId}`,
            data: { __typename: 'AtlassianUser', id: `user-${accountId}`, accountId, name: 'N' },
          } }] } }));
          return { ok: true, json: async () => ({ data: { customQuery: {
            edges,
            pageInfo: { hasNextPage: false, endCursor: null },
          } } }) };
        }
        const keyByAri = {
          [`ari:cloud:jira:${viewer.cloudId}:issue/20003`]: 'KORCA-3',
          [`ari:cloud:jira:${viewer.cloudId}:issue/20004`]: 'KORCA-4',
        };
        const pulls = (options.viewerPulls || {})[keyByAri[variables.issueAri]] || [];
        return { ok: true, json: async () => ({ data: { jiraWorkItemLinkedExternalPullRequests: {
          edges: pulls.map((node) => ({ node })),
          pageInfo: { hasNextPage: false, endCursor: null },
        } } }) };
      }),
      requestConfluence: async (path) => {
        const url = new URL(path.value, 'https://korca.atlassian.net');
        confluenceRequests.push(url);
        if (options.docReadFailure) return { ok: false, status: 503 };
        if (url.pathname === '/wiki/rest/api/search') {
          if (url.searchParams.get('cql').startsWith('type = page AND label = ')) {
            return { ok: true, json: async () => options.docSuperseded ?? { results: [], totalSize: 0, _links: {} } };
          }
          return { ok: true, json: async () => options.docSearch ?? { results: [], totalSize: 0, _links: {} } };
        }
        if (url.pathname === '/wiki/api/v2/pages') {
          const ids = url.searchParams.get('id').split(',');
          const results = ids.map((id) => (options.docDetails || {})[id]).filter(Boolean);
          if (results.length !== ids.length) return { ok: false, status: 404 };
          return { ok: true, json: async () => ({ results, _links: {} }) };
        }
        const pageId = url.pathname.split('/').pop();
        const details = (options.docDetails || {})[pageId];
        if (!details) return { ok: false, status: 404 };
        return { ok: true, json: async () => details };
      },
    };
  });
  return { actions, requests, prRequests, confluenceRequests, sqlRequests, logs, row, live, puts: () => requests.filter(({ init }) => init.method === 'PUT') };
}

test('panel shows a binding-matched explanation and visible evidence links with deterministic current candidates', async (t) => {
  const f = fixture(t);
  const panel = await readPanel(viewer, issueId);
  assert.equal(panel.state, 'recommend');
  assert.deepEqual(panel.candidates.map(({ accountId }) => accountId), ['acct-a', 'acct-b']);
  assert.deepEqual(panel.explanation, { summary: explanation.summary, sourceIds: ['e1', 'e2'] });
  assert.deepEqual(panel.candidates[0].evidence, [{ key: 'KORCA-3', webUrl: evidence[0].url }]);
  assert.match(panel.candidates[0].reasons[0], /KORCA-3/);
  assert.deepEqual(f.logs.at(-1), { tag: 'KORCA_PANEL', details: { issueKey: 'KORCA-27', state: 'recommend',
    candidates: ['acct-a', 'acct-b'], explanation: 'shown' } });
});

for (const [name, change] of [
  ['ordered candidate mismatch', { candidateAccountIds: ['acct-b', 'acct-a'] }],
  ['ranking-version change to rank-v3', { rankingVersion: 'rank-v3' }],
  ['ranking-version change to rank-v2', { rankingVersion: 'rank-v2' }],
  ['ranking-version change to rank-v1', { rankingVersion: 'rank-v1' }],
  ['candidate count mismatch', { candidateAccountIds: ['acct-a'] }],
]) {
  test(`panel hides explanation on ${name} and keeps deterministic reasons`, async (t) => {
    fixture(t, { explanation: { ...explanation, boundTo: { ...explanation.boundTo, ...change } } });
    const panel = await readPanel(viewer, issueId);
    assert.equal(panel.explanation, null);
    assert.equal(panel.candidates.length, 2);
    assert.ok(panel.candidates[0].reasons.length > 0);
  });
}

test('panel excludes an unassignable resolver and hides their dependent explanation', async (t) => {
  fixture(t, { assignable: ['acct-b'] });
  const panel = await readPanel(viewer, issueId);
  assert.deepEqual(panel.candidates.map(({ accountId }) => accountId), ['acct-b']);
  assert.equal(panel.explanation, null);
});

test('panel removes hidden evidence from scores, reasons, links, concentration and explanation', async (t) => {
  fixture(t, { visible: ['KORCA-4'] });
  const panel = await readPanel(viewer, issueId);
  assert.deepEqual(panel.candidates.map(({ accountId }) => accountId), ['acct-b']);
  assert.equal(panel.explanation, null);
  assert.equal(panel.concentration.people, 1);
  assert.equal(panel.concentration.topShare, 1);
  assert.equal(panel.singleExpert, true);
  assert.equal(panel.backup, null);
  assert.ok(!JSON.stringify(panel).includes('KORCA-3'));
  assert.ok(!JSON.stringify(panel).includes('acct-a'));
});

test('hiding dominant evidence removes the concentration warning and keeps only a visible backup', async (t) => {
  const extra = [5, 6].map((key) => ({ ...evidence[0], id: `e${key}`, key: `KORCA-${key}`, issueId: `2000${key}` }));
  const options = {
    visible: ['KORCA-3', 'KORCA-4', 'KORCA-5', 'KORCA-6'],
    row: { evidence_json: JSON.stringify([...evidence, ...extra]) },
    inputs: [...inputs, ...extra.map((item) => ({ ...inputs[0], evidenceId: item.id, issueKey: item.key }))],
  };
  fixture(t, options);
  const full = await readPanel(viewer, issueId);
  assert.equal(full.singleExpert, true);
  assert.ok(full.concentration.topShare > 0.8);
  assert.equal(full.backup.accountId, 'acct-b');
  options.visible = ['KORCA-3', 'KORCA-4'];
  const filtered = await readPanel(viewer, issueId);
  assert.equal(filtered.singleExpert, false);
  assert.ok(filtered.concentration.topShare < 0.8);
  assert.equal(filtered.backup.accountId, 'acct-b');
  assert.ok(!JSON.stringify(filtered).includes('KORCA-5'));
  assert.ok(!JSON.stringify(filtered).includes('KORCA-6'));
});

test('a root-timestamp job uses verified snapshot freshness instead of its idempotency version', async (t) => {
  const job = analysisJobFrom({ issue: { id: issueId }, timestamp: '1794873600000' }, {
    installContext: viewer.installationId, cloudId: viewer.cloudId,
  });
  fixture(t, { row: { job_key: job.jobKey, issue_version: job.issueVersion } });
  const panel = await readPanel(viewer, issueId);
  assert.equal(panel.state, 'recommend');
  assert.equal(panel.stale, false);
  assert.equal(panel.freshnessVersion, updated);
  assert.deepEqual(panel.candidates.map(({ accountId }) => accountId), ['acct-a', 'acct-b']);
});

test('T11c an old rank-v4 snapshot is stale with staleReason ranking-version; its explanation stays hidden', async (t) => {
  fixture(t, { row: { ranking_version: 'rank-v4' },
    explanation: { status: 'AVAILABLE', summary: 'Old version explanation', sourceIds: ['e1', 'e2'],
      boundTo: { rankingVersion: 'rank-v4', candidateAccountIds: ['acct-a', 'acct-b'] } } });
  const panel = await readPanel(viewer, issueId);
  assert.equal(panel.stale, true);
  assert.equal(panel.staleReason, 'ranking-version');
  assert.equal(panel.explanation, null);
});

test('T11c an issue edit marks staleReason issue-updated', async (t) => {
  const f = fixture(t, { visible: ['KORCA-4'] });
  f.live.fields.updated = '2026-11-17T00:01:00.000Z';
  const panel = await readPanel(viewer, issueId);
  assert.equal(panel.stale, true);
  assert.equal(panel.staleReason, 'issue-updated');
});

test('a later issue edit renders a stale snapshot with viewer-filtered current candidates', async (t) => {
  const f = fixture(t, { visible: ['KORCA-4'] });
  f.live.fields.updated = '2026-11-17T00:01:00.000Z';
  const panel = await readPanel(viewer, issueId);
  assert.equal(panel.state, 'recommend');
  assert.equal(panel.stale, true);
  assert.equal(panel.freshnessVersion, updated);
  assert.deepEqual(panel.candidates.map(({ accountId }) => accountId), ['acct-b']);
  assert.equal(panel.explanation, null);
  assert.ok(!JSON.stringify(panel).includes('KORCA-3'));
});

test('panel reports a latest failed job without a snapshot and refuses assignment', async (t) => {
  const f = fixture(t, { pending: true, jobStatus: 'failed' });
  const panel = await readPanel(viewer, issueId);
  assert.deepEqual(panel, {
    state: 'failed', issueKey: 'KORCA-27', stale: false, candidates: [], explanation: null,
    message: 'Analysis did not complete. No owner was suggested or assigned.',
    sources: 'Sources: Jira · Pull requests · Confluence', autoAnalyseEnabled: true,
  });
  assert.equal(f.actions.size, 0);
  assert.equal((await approveAssignment(viewer, issueId, { accountId: 'acct-a', requestId: 'request-1' })).result, 'denied');
  assert.equal(f.puts().length, 0);
});

for (const [state, options] of [
  ['not-analysed', { pending: true }], ['abstain', { inputs: [] }],
  ...['received', 'pending-evidence', 'ranked'].map((jobStatus) => ['pending', { pending: true, jobStatus }]),
  ['unavailable', { pending: true, jobStatus: 'explained' }],
  ['ambiguous', { inputs: inputs.map((input) => ({ ...input, similarity: 1 })) }],
  ['unavailable', { searchFailure: true }], ['no-access', { noAccess: true }],
  ...[null, '', 'not-a-date', '1794873600000'].map((freshness_version) => ['unavailable', { row: { freshness_version } }]),
]) {
  test(`panel returns ${state} for ${JSON.stringify(options)}`, async (t) => {
    const f = fixture(t, options);
    const panel = await readPanel(viewer, issueId);
    assert.equal(panel.state, state);
    if (options.noAccess) assert.equal(f.sqlRequests.length, 0);
    if (!['recommend', 'ambiguous'].includes(state)) {
      assert.deepEqual(panel.candidates, []);
      assert.equal(panel.explanation, null);
    }
  });
}

test('approval rejects a non-candidate as stale without a mutation and records the outcome', async (t) => {
  const f = fixture(t);
  const result = await approveAssignment(viewer, issueId, { accountId: 'outsider', requestId: 'request-1' });
  assert.equal(result.result, 'stale');
  assert.equal(f.puts().length, 0);
  assert.equal(JSON.parse([...f.actions.values()][0].result_json).result, 'stale');
});

test('approval requires issue-scoped ASSIGN_ISSUES permission', async (t) => {
  const f = fixture(t, { permission: false });
  const result = await approveAssignment(viewer, issueId, { accountId: 'acct-a', requestId: 'request-1' });
  assert.equal(result.result, 'denied');
  assert.equal(f.puts().length, 0);
});

test('a duplicate request returns its recorded result even after the write changes the issue version', async (t) => {
  const f = fixture(t);
  const input = { accountId: 'acct-a', requestId: 'request-1' };
  const result = await approveAssignment(viewer, issueId, input);
  assert.equal(result.result, 'assigned');
  assert.deepEqual(await approveAssignment(viewer, issueId, input), result);
  assert.equal(f.puts().length, 1);
  assert.deepEqual(f.logs.at(-1), { tag: 'KORCA_APPROVE', details: { issueKey: 'KORCA-27', result: 'assigned', target: 'acct-a' } });
});

test('concurrent duplicates cannot both mutate Jira', async (t) => {
  const f = fixture(t);
  const results = await Promise.all([1, 2].map(() => approveAssignment(viewer, issueId, { accountId: 'acct-a', requestId: 'same' })));
  assert.equal(f.puts().length, 1);
  assert.ok(results.every(({ result }) => ['assigned', 'uncertain'].includes(result)));
});

for (const [name, options, result] of [
  ['read-back mismatch', { mismatch: true }, 'uncertain'],
  ['read-back failure', { readbackFailure: true }, 'uncertain'],
  ['ambiguous write timeout', { writeTimeout: true }, 'uncertain'],
  ['result persistence failure', { persistenceFailure: true }, 'uncertain'],
  ['permission revocation at PUT', { writeFailure: 403 }, 'denied'],
]) {
  test(`approval ${name} gives ${result} and never blindly retries`, async (t) => {
    const f = fixture(t, options);
    const input = { accountId: 'acct-a', requestId: 'request-1' };
    assert.equal((await approveAssignment(viewer, issueId, input)).result, result);
    await approveAssignment(viewer, issueId, input);
    assert.equal(f.puts().length, 1);
  });
}

test('a later issue edit does not prevent approval of a still-current candidate', async (t) => {
  const f = fixture(t);
  f.live.fields.updated = '2026-11-17T00:01:00.000Z';
  assert.equal((await approveAssignment(viewer, issueId, { accountId: 'acct-a', requestId: 'request-1' })).result, 'assigned');
  assert.equal(f.puts().length, 1);
});

test('a candidate that loses assignability after display is rejected as stale without PUT', async (t) => {
  const assignable = ['acct-a', 'acct-b'];
  const f = fixture(t, { assignable });
  const panel = await readPanel(viewer, issueId);
  assert.ok(panel.candidates.some(({ accountId }) => accountId === 'acct-a'));
  assignable.splice(0, 1);
  f.live.fields.updated = '2026-11-17T00:01:00.000Z';
  assert.equal((await approveAssignment(viewer, issueId, { accountId: 'acct-a', requestId: 'request-1' })).result, 'stale');
  assert.equal(f.puts().length, 0);
});

test('an unrelated edit between ranking and the final read does not veto a current candidate', async (t) => {
  const f = fixture(t, { concurrentEdit: true });
  assert.equal((await approveAssignment(viewer, issueId, { accountId: 'acct-a', requestId: 'request-1' })).result, 'assigned');
  assert.equal(f.puts().length, 1);
});

test('a malformed live issue timestamp fails closed without candidates or assignment', async (t) => {
  const f = fixture(t);
  f.live.fields.updated = 'not-a-date';
  const panel = await readPanel(viewer, issueId);
  assert.equal(panel.state, 'unavailable');
  assert.deepEqual(panel.candidates, []);
  assert.equal(panel.explanation, null);
  assert.equal((await approveAssignment(viewer, issueId, { accountId: 'acct-a', requestId: 'request-1' })).result, 'denied');
  assert.equal(f.puts().length, 0);
});

test('a request id cannot be reused to select a different target', async (t) => {
  const f = fixture(t);
  await approveAssignment(viewer, issueId, { accountId: 'acct-a', requestId: 'request-1' });
  assert.equal((await approveAssignment(viewer, issueId, { accountId: 'acct-b', requestId: 'request-1' })).result, 'stale');
  assert.equal(f.puts().length, 1);
});

test('invalid approval inputs are denied before network or SQL access', async (t) => {
  const f = fixture(t);
  for (const input of [null, {}, { accountId: '-1', requestId: 'r' }, { accountId: 'acct-a', requestId: '' },
    { accountId: 'acct a', requestId: 'r' }, { accountId: 'acct-a', requestId: 'r'.repeat(129) }]) {
    assert.equal((await approveAssignment(viewer, issueId, input)).result, 'denied');
  }
  assert.equal(f.requests.length, 0);
  assert.equal(f.actions.size, 0);
});

const storedPr = (id, issueKey, author = { kind: 'thirdParty' }) => ({ id, title: `PR ${id}`,
  url: `https://github.com/acme/app/pull/${id}`, status: 'OPEN', author, issueKey });
const viewerNode = (id, author = { __typename: 'ThirdPartyUser', id: 'ext-1', name: null }, title = `PR ${id}`) => ({
  id, title, url: `https://github.com/acme/app/pull/${id}`, status: 'OPEN', author,
});
const prInputFor = (id, accountId, issueKey, title) => ({
  kind: 'pr-author', evidenceId: `pr:${id}@${issueKey}#${accountId}`, accountId, issueKey,
  similarity: 0.5, resolvedAt: updated, title,
});

test('panel marks viewer-visible PRs counted vs context-only under their candidate', async (t) => {
  const f = fixture(t, {
    prContext: { status: 'ok', truncated: false, pulls: [storedPr('pr-1', 'KORCA-3'), storedPr('pr-2', 'KORCA-4')] },
    viewerPulls: {
      'KORCA-3': [viewerNode('pr-1', { __typename: 'AtlassianUser', id: 'a-1', accountId: 'acct-a', name: 'Alice' })],
      'KORCA-4': [viewerNode('pr-2')],
    },
  });
  const panel = await readPanel(viewer, issueId);
  assert.equal(panel.state, 'recommend');
  assert.deepEqual(panel.candidates.map(({ accountId }) => accountId), ['acct-a', 'acct-b']);
  assert.ok(panel.candidates[0].score > panel.candidates[1].score);
  assert.deepEqual(Object.keys(panel.candidates[0]).sort(), ['accountId', 'docs', 'evidence', 'pulls', 'reasons', 'score']);
  assert.deepEqual(panel.candidates[0].pulls.map(({ id }) => id), ['pr-1']);
  assert.deepEqual(panel.candidates[1].pulls.map(({ id }) => id), ['pr-2']);
  assert.deepEqual(panel.candidates[0].pulls[0].author, { kind: 'atlassian', accountId: 'acct-a', name: 'Alice' });
  assert.deepEqual(panel.candidates[0].pulls[0].issueKey, 'KORCA-3');
  assert.deepEqual(panel.candidates.map(({ pulls }) => pulls.map(({ counted }) => counted)), [[false], [false]]);
  assert.deepEqual(f.prRequests.map(({ opName }) => opName), ['korca_issuePullRequests', 'korca_issuePullRequests']);
  assert.equal(panel.explanation.summary, explanation.summary);
});

test('panel scores a mapped PR author at half weight and marks their PR counted (ADR-024)', async (t) => {
  const f = fixture(t, {
    inputs: [...inputs, prInputFor('pr-1', 'acct-b', 'KORCA-3', 'Stale stored title')],
    prContext: { status: 'ok', truncated: false, pulls: [
      storedPr('pr-1', 'KORCA-3'),
      storedPr('pr-2', 'KORCA-3'),
    ] },
    viewerPulls: {
      'KORCA-3': [viewerNode('pr-1', undefined, 'Fix reconnect'), viewerNode('pr-2')],
      'KORCA-4': [],
    },
    viewerCreators: {
      'pr-1': ['acct-b'],
    },
  });
  const panel = await readPanel(viewer, issueId);
  assert.deepEqual(panel.candidates.map(({ accountId }) => accountId), ['acct-a', 'acct-b']);
  const author = panel.candidates.find(({ accountId }) => accountId === 'acct-b');
  assert.deepEqual(author.reasons.sort(), ["authored PR 'Fix reconnect' on KORCA-3", 'resolved KORCA-4 (similar: redis)']);
  assert.deepEqual(author.pulls.map(({ id, counted }) => [id, counted]), [['pr-1', true], ['pr-2', false]]);
  const weight = 0.5 ** (Math.max(0, (Date.now() - Date.parse(updated)) / 86400000) / 180);
  assert.ok(Math.abs(author.score - (0.5 * weight + 0.5 * 0.5 * weight)) < 1e-9);
  assert.deepEqual(
    f.prRequests.filter(({ opName }) => opName === 'korca_issuePullRequests').map(({ variables }) => variables.issueAri),
    ['ari:cloud:jira:cloud-1:issue/20003'],
  );
  assert.deepEqual(
    f.prRequests.filter(({ opName }) => opName === 'korca_prCreator').map(({ variables }) => variables.queryParams.prAri),
    ['pr-1'],
  );
});

test('partial creator visibility hides a co-authored PR explanation without changing candidate order or Alice credit', async (t) => {
  t.mock.method(Date, 'now', () => Date.parse(updated));
  const resolvedEvidence = [{ ...evidence[1], similarity: 0.5, resolvedAt: updated }];
  const viewerCreators = { 'pr-1': ['acct-b', 'acct-a'] };
  const f = fixture(t, {
    inputs: [inputs[1]],
    row: { evidence_json: JSON.stringify(resolvedEvidence) },
    visible: ['KORCA-4'],
    viewerPulls: { 'KORCA-4': [viewerNode('pr-1', undefined, 'Shared fix')] },
    viewerCreators,
  });
  const graph = await collectGraphEvidence(api.asUser(), viewer.cloudId, resolvedEvidence);
  const rankingInputs = [inputs[1], ...graph.rankingInputs];
  const rankResult = rankCandidates({ rankingInputs, assignableAccountIds: ['acct-a', 'acct-b'], now: Date.now() });
  const generated = await explainCandidates({
    renewLease: async () => true,
    issue: { summary: 'Redis reconnect' }, rankResult, evidence: resolvedEvidence, rankingInputs,
    listFn: async () => ({ models: [{ model: 'claude-haiku-4-5', status: 'active' }] }),
    chatFn: async ({ messages }) => {
      const data = JSON.parse(messages[1].content.replace(/^<UNTRUSTED_DATA>\n|\n<\/UNTRUSTED_DATA>$/g, ''));
      return { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({
        summary: 'Bob resolved KORCA-4 and co-created Shared fix with Alice.',
        sourceIds: [...data.evidence, ...data.pulls].map(({ id }) => id),
      }) } }] };
    },
  });
  assert.equal(generated.status, 'AVAILABLE', generated.reason);
  f.row.pr_context_json = JSON.stringify(graph.prContext);
  f.row.ranking_inputs_json = JSON.stringify(rankingInputs);
  f.row.explanation_json = JSON.stringify(generated);
  const before = await readPanel(viewer, issueId);
  assert.deepEqual(before.candidates.map(({ accountId }) => accountId), ['acct-b', 'acct-a']);
  assert.equal(before.explanation.summary, generated.summary);
  assert.equal(before.candidates[0].score, 0.75);
  assert.equal(before.candidates[1].score, 0.25);

  viewerCreators['pr-1'] = ['acct-a'];
  const after = await readPanel(viewer, issueId);
  assert.equal(after.explanation, null);
  assert.equal(after.state, 'recommend');
  assert.deepEqual(after.candidates.map(({ accountId }) => accountId), ['acct-b', 'acct-a']);
  assert.equal(after.candidates[0].score, 0.5);
  assert.deepEqual(after.candidates[0].reasons, ['resolved KORCA-4 (similar: redis)']);
  assert.deepEqual(after.candidates[1], before.candidates[1]);
  assert.deepEqual(after.candidates[1].reasons, ["authored PR 'Shared fix' on KORCA-4"]);
  assert.deepEqual(after.candidates.map(({ pulls }) => pulls.map(({ counted }) => counted)), [[false], [true]]);
  assert.deepEqual(generated.sourceIds, ['e2', 'pr:pr-1@KORCA-4#acct-a', 'pr:pr-1@KORCA-4#acct-b']);
  assert.equal(f.logs.at(-1).details.explanation, 'hidden');
});

test('panel falls back to alternate stored PR support when the first PR on the same issue is hidden to the viewer (finding 4)', async (t) => {
  fixture(t, {
    inputs: [
      ...inputs,
      prInputFor('pr-1', 'acct-b', 'KORCA-3', 'Hidden PR'),
      prInputFor('pr-2', 'acct-b', 'KORCA-3', 'Visible fallback PR'),
    ],
    prContext: { status: 'ok', truncated: false, pulls: [
      storedPr('pr-1', 'KORCA-3'),
      storedPr('pr-2', 'KORCA-3'),
    ] },
    viewerPulls: {
      'KORCA-3': [viewerNode('pr-2', undefined, 'Visible fallback PR')],
    },
    viewerCreators: {
      'pr-2': ['acct-b'],
    },
  });
  const panel = await readPanel(viewer, issueId);
  const author = panel.candidates.find(({ accountId }) => accountId === 'acct-b');
  assert.deepEqual(author.reasons.sort(), ["authored PR 'Visible fallback PR' on KORCA-3", 'resolved KORCA-4 (similar: redis)']);
  assert.deepEqual(author.pulls.map(({ id, counted }) => [id, counted]), [['pr-2', true]]);
});

test('panel drops a stored PR the viewer read does not return and a PR whose Jira issue was removed', async (t) => {
  const f = fixture(t, {
    prContext: { status: 'ok', truncated: false, pulls: [storedPr('pr-1', 'KORCA-3'), storedPr('pr-2', 'KORCA-4')] },
    visible: ['KORCA-4'],
    viewerPulls: { 'KORCA-4': [viewerNode('pr-9'), viewerNode('pr-2-not-stored')] },
  });
  const panel = await readPanel(viewer, issueId);
  assert.deepEqual(panel.candidates.map(({ accountId }) => accountId), ['acct-b']);
  const serialised = JSON.stringify(panel);
  assert.ok(!serialised.includes('pr-1'));
  assert.ok(!serialised.includes('pr-2'));
  assert.ok(!serialised.includes('pr-9'));
  assert.deepEqual(panel.candidates[0].pulls, []);
  assert.deepEqual(f.prRequests.map(({ variables }) => variables.issueAri), ['ari:cloud:jira:cloud-1:issue/20004']);
});

test('panel fails closed for PRs only: a viewer PR read failure leaves a Jira-only ranking', async (t) => {
  const f = fixture(t, {
    inputs: [...inputs, prInputFor('pr-1', 'acct-b', 'KORCA-3', 'Fix reconnect')],
    prContext: { status: 'ok', truncated: false, pulls: [storedPr('pr-1', 'KORCA-3', { kind: 'atlassian', accountId: 'acct-b' })] },
    prReadFailure: true,
  });
  const panel = await readPanel(viewer, issueId);
  assert.equal(panel.state, 'recommend');
  assert.deepEqual(panel.candidates.map(({ accountId }) => accountId), ['acct-a', 'acct-b']);
  assert.ok(panel.candidates.every(({ pulls }) => pulls.length === 0));
  assert.ok(!JSON.stringify(panel).includes('github.com'));
  assert.ok(!JSON.stringify(panel.candidates).includes('authored PR'));
  assert.equal(panel.explanation.summary, explanation.summary);
  assert.ok(f.prRequests.length > 0);
});

test('owner resolvers ignore payload issue and identity fields in favor of trusted platform context', async (t) => {
  const { handler } = await import('../resolvers/index.js');
  const f = fixture(t);
  const context = { cloudId: viewer.cloudId, extension: { issue: { id: issueId } } };
  const runtime = { installContext: viewer.installationId, principal: { accountId: viewer.accountId } };
  const spoofed = { issueId: '99999', installationId: 'other', cloudId: 'other', viewerAccountId: 'other' };
  const panel = await handler({ call: { functionKey: 'readOwnerPanel', payload: spoofed }, context }, runtime);
  assert.equal(panel.issueKey, 'KORCA-27');
  const result = await handler({ call: { functionKey: 'approveOwner', payload: { ...spoofed,
    accountId: 'acct-a', requestId: 'request-1' } }, context }, runtime);
  assert.equal(result.result, 'assigned');
  assert.ok(f.requests.every(({ url }) => !url.pathname.includes('99999')));
});

const docInputFor = (accountId, role, over = {}) => ({
  kind: 'doc-author', evidenceId: `doc:1441960#${accountId}`, accountId, role, pageId: '1441960',
  title: 'Stored Redis runbook', url: 'https://korca.atlassian.net/wiki/stale', similarity: 0.5,
  modifiedAt: updated, ...over,
});
const docDetailsBody = {
  id: '1441960', title: 'Redis reconnect runbook', authorId: 'acct-b',
  version: { createdAt: updated, number: 2 }, labels: { results: [] }, versions: { results: [] },
  _links: { base: 'https://korca.atlassian.net/wiki', webui: '/spaces/KORCADOCS/pages/1441960' },
};
const docSearchBody = { results: [{ content: { id: '1441960', title: 'Redis reconnect runbook' } }], totalSize: 1, _links: {} };
const docExplanation = { status: 'AVAILABLE', summary: 'Docs grounded',
  sourceIds: ['e1', 'e2', 'doc:1441960#acct-b'],
  boundTo: { rankingVersion: 'rank-v5', candidateAccountIds: ['acct-a', 'acct-b'] } };

test('panel lists viewer-visible runbook authorship under its candidate and keeps the doc-bound explanation', async (t) => {
  const f = fixture(t, {
    inputs: [...inputs, docInputFor('acct-b', 'creator')],
    explanation: docExplanation,
    docSearch: docSearchBody,
    docDetails: { 1441960: docDetailsBody },
    docAuthorship: { 1441960: { creators: ['acct-b'], contributors: [] } },
  });
  const panel = await readPanel(viewer, issueId);
  assert.equal(panel.state, 'recommend');
  assert.deepEqual(panel.candidates.map(({ accountId }) => accountId), ['acct-a', 'acct-b']);
  const author = panel.candidates.find(({ accountId }) => accountId === 'acct-b');
  assert.deepEqual(author.docs, [{ pageId: '1441960', title: 'Redis reconnect runbook',
    url: 'https://korca.atlassian.net/wiki/spaces/KORCADOCS/pages/1441960', role: 'creator' }]);
  assert.deepEqual(panel.candidates[0].docs, []);
  assert.ok(author.reasons.includes("authored runbook 'Redis reconnect runbook'"));
  assert.equal(panel.explanation.summary, 'Docs grounded');
  assert.deepEqual(panel.explanation.sourceIds, ['e1', 'e2', 'doc:1441960#acct-b']);
  assert.ok(f.confluenceRequests.some((url) => url.pathname === '/wiki/rest/api/search'
    && url.searchParams.get('cql').includes('id in ("1441960")')));
  assert.ok(f.prRequests.some(({ opName, variables }) => opName === 'korca_pageAuthorship'
    && variables.pageAri === 'ari:cloud:confluence:cloud-1:page/1441960'));
});

test('a viewer-hidden runbook drops doc credit and its dependent explanation but keeps Jira candidates', async (t) => {
  const f = fixture(t, {
    inputs: [...inputs, docInputFor('acct-b', 'creator')],
    explanation: docExplanation,
    docSearch: { results: [], totalSize: 0, _links: {} },
  });
  const panel = await readPanel(viewer, issueId);
  assert.equal(panel.state, 'recommend');
  assert.deepEqual(panel.candidates.map(({ accountId }) => accountId), ['acct-a', 'acct-b']);
  assert.ok(panel.candidates.every(({ docs }) => docs.length === 0));
  assert.ok(!JSON.stringify(panel.candidates).includes('runbook'));
  assert.equal(panel.explanation, null);
  assert.ok(f.prRequests.every(({ opName }) => opName !== 'korca_pageAuthorship'));
});

test('panel fails closed for docs only: a viewer Confluence read failure leaves a Jira-only ranking', async (t) => {
  const f = fixture(t, {
    inputs: [...inputs, docInputFor('acct-b', 'creator')],
    explanation: docExplanation,
    docReadFailure: true,
  });
  const panel = await readPanel(viewer, issueId);
  assert.equal(panel.state, 'recommend');
  assert.deepEqual(panel.candidates.map(({ accountId }) => accountId), ['acct-a', 'acct-b']);
  assert.ok(panel.candidates.every(({ docs }) => docs.length === 0));
  assert.equal(panel.explanation, null);
  assert.ok(f.confluenceRequests.length > 0);
});

test('panel: a resolved issue shows the resolver outcome and never the stored suggestions', async (t) => {
  fixture(t, {
    statusCategory: 'done',
    outcome: { resolver_account_id: 'acct-b', resolver_rank: 2, match_top1: 0, match_top3: 1, resolved_at: updated },
  });
  const panel = await readPanel(viewer, issueId);
  assert.equal(panel.state, 'recommend');
  assert.deepEqual(panel.outcome, {
    resolverAccountId: 'acct-b', resolverRank: 2, matchTop1: false, matchTop3: true, resolvedAt: updated,
  });
  assert.deepEqual(Object.keys(panel.outcome).sort(),
    ['matchTop1', 'matchTop3', 'resolvedAt', 'resolverAccountId', 'resolverRank']);
});

test('panel: an open issue never reads an outcome row', async (t) => {
  const f = fixture(t, {
    outcome: { resolver_account_id: 'acct-b', resolver_rank: 2, match_top1: 0, match_top3: 1, resolved_at: updated },
  });
  const panel = await readPanel(viewer, issueId);
  assert.equal(panel.outcome, undefined);
  assert.ok(f.sqlRequests.every(({ statement }) => !statement.includes('product_outcomes')));
});

test('panel: a failed outcome lookup hides the line, never the panel', async (t) => {
  fixture(t, { statusCategory: 'done', outcomeFailure: true });
  const panel = await readPanel(viewer, issueId);
  assert.equal(panel.state, 'recommend');
  assert.equal(panel.outcome, undefined);
  assert.equal(panel.candidates.length, 2);
});

const settingsRow = (settings) => ({ settings_json: JSON.stringify(settings), updated_by: 'admin-1', updated_at: updated });

test('panel: PRs disabled by admin drops PR inputs and context with no Graph read and no degrade note', async (t) => {
  const f = fixture(t, {
    inputs: [...inputs, prInputFor('pr-1', 'acct-b', 'KORCA-3', 'Fix reconnect')],
    prContext: { status: 'ok', truncated: false, pulls: [storedPr('pr-1', 'KORCA-3', { kind: 'atlassian', accountId: 'acct-b' })] },
    settingsRow: settingsRow({ pullRequestsEnabled: false }),
  });
  const panel = await readPanel(viewer, issueId);
  assert.equal(panel.state, 'recommend');
  assert.deepEqual(panel.candidates.map(({ accountId }) => accountId), ['acct-a', 'acct-b']);
  assert.ok(panel.candidates.every(({ pulls }) => pulls.length === 0));
  assert.ok(!JSON.stringify(panel).includes('github.com'));
  assert.ok(!JSON.stringify(panel.candidates).includes('authored PR'));
  assert.equal(f.prRequests.length, 0);
  assert.equal(panel.sources, 'Sources: Jira · Confluence');
  assert.equal(panel.autoAnalyseEnabled, true);
});

test('panel: Confluence disabled by admin drops doc inputs and the doc-bound explanation with no Confluence read', async (t) => {
  const f = fixture(t, {
    inputs: [...inputs, docInputFor('acct-b', 'creator')],
    explanation: docExplanation,
    docSearch: docSearchBody,
    docDetails: { 1441960: docDetailsBody },
    docAuthorship: { 1441960: { creators: ['acct-b'], contributors: [] } },
    settingsRow: settingsRow({ confluenceEnabled: false }),
  });
  const panel = await readPanel(viewer, issueId);
  assert.equal(panel.state, 'recommend');
  assert.deepEqual(panel.candidates.map(({ accountId }) => accountId), ['acct-a', 'acct-b']);
  assert.ok(panel.candidates.every(({ docs }) => !docs || docs.length === 0));
  assert.equal(f.confluenceRequests.length, 0);
  assert.equal(panel.explanation, null);
  assert.equal(panel.sources, 'Sources: Jira · Pull requests');
});

test('panel: a Confluence space filter narrows the visibility CQL and drops out-of-space runbooks', async (t) => {
  const f = fixture(t, {
    inputs: [...inputs, docInputFor('acct-b', 'creator')],
    explanation: docExplanation,
    docSearch: { results: [], totalSize: 0, _links: {} },
    settingsRow: settingsRow({ confluenceSpaces: ['OTHER'] }),
  });
  const panel = await readPanel(viewer, issueId);
  assert.equal(panel.explanation, null);
  assert.ok(panel.candidates.every(({ docs }) => !docs || docs.length === 0));
  const search = f.confluenceRequests.find((url) => url.pathname === '/wiki/rest/api/search'
    && url.searchParams.get('cql').startsWith('type = page AND id in'));
  assert.match(search.searchParams.get('cql'), /AND space in \("OTHER"\)$/);
  assert.equal(panel.sources, 'Sources: Jira · Pull requests · Confluence (OTHER)');
});

test('panel: auto-analyse off surfaces the flag while keeping the default sources line', async (t) => {
  fixture(t, { settingsRow: settingsRow({ autoAnalyseEnabled: false }) });
  const panel = await readPanel(viewer, issueId);
  assert.equal(panel.autoAnalyseEnabled, false);
  assert.equal(panel.sources, 'Sources: Jira · Pull requests · Confluence');
});

test('panel: a settings read failure fails closed to Jira evidence only with the unavailable line', async (t) => {
  const f = fixture(t, {
    inputs: [...inputs, prInputFor('pr-1', 'acct-b', 'KORCA-3', 'Fix reconnect'), docInputFor('acct-b', 'creator')],
    prContext: { status: 'ok', truncated: false, pulls: [storedPr('pr-1', 'KORCA-3', { kind: 'atlassian', accountId: 'acct-b' })] },
    settingsFailure: true,
  });
  const panel = await readPanel(viewer, issueId);
  assert.equal(panel.state, 'recommend');
  assert.deepEqual(panel.candidates.map(({ accountId }) => accountId), ['acct-a', 'acct-b']);
  assert.ok(panel.candidates.every(({ pulls, docs }) => pulls.length === 0 && (!docs || docs.length === 0)));
  assert.equal(f.prRequests.length, 0);
  assert.equal(f.confluenceRequests.length, 0);
  assert.equal(panel.sources, 'Korca settings could not be read; showing Jira evidence only.');
  assert.equal(panel.autoAnalyseEnabled, false);
  assert.equal(panel.settingsUnavailable, true);
});
