import test from 'node:test';
import assert from 'node:assert/strict';
import api from '@forge/api';
import sql, { migrationRunner } from '@forge/sql';
import { Queue } from '@forge/events';
import { readPanel } from './panel.js';
import { rovoSuggestOwner } from './rovo.js';
import * as rovo from './rovo.js';
import { forgetSiteUrlsForTests } from './jira.js';
import { PR_CREATOR_QUERY_KEY } from './graph.js';
import { withGraphBatching } from './twg-batch-fake.js';

function expertFixture(t, options = {}) {
  const requests = [];
  const graphRequests = [];
  const confluenceRequests = [];
  const sqlRequests = [];
  const enqueue = t.mock.method(Queue.prototype, 'push', async () => assert.fail('Topic search must not enqueue analysis'));
  t.mock.method(migrationRunner, 'run', async () => []);
  t.mock.method(sql, 'prepare', (statement) => ({ bindParams: (...params) => ({ execute: async () => {
    if (statement.includes('FROM korca_settings')) {
      if (options.settingsFailure) throw new Error('SQL unavailable');
      return { rows: options.settingsRow ? [options.settingsRow] : [] };
    }
    sqlRequests.push({ statement, params });
    assert.match(statement, /INSERT INTO product_analysis_budget/);
    assert.equal(params[0], viewer.installationId);
    return { rows: { affectedRows: options.limit ? 0 : 1 } };
  } }) }));
  t.mock.method(api, 'asApp', () => assert.fail('Expert search must use the viewer'));
  t.mock.method(api, 'asUser', (...args) => {
    assert.ok(args.length === 0 || (args.length === 1 && typeof args[0] === 'string' && args[0]),
      'api.asUser is only ever called ambiently or for one named viewer');
    return {
      requestJira: async (path, init = {}) => {
        const url = new URL(path.value, 'https://korca.atlassian.net');
        requests.push({ url, init });
        let body;
        if (url.pathname === '/rest/api/3/search/jql') {
          const query = JSON.parse(init.body);
          if (query.jql.startsWith('key in')) {
            body = { isLast: true, issues: options.hidden ? [] : [{ key: 'KORCA-3' }, ...(options.secondResolution ? [{ key: 'KORCA-4' }] : [])] };
          } else {
            assert.equal(query.jql, 'statusCategory = Done AND (summary ~ "webhook" OR summary ~ "signatures") ORDER BY resolutiondate DESC');
            assert.equal(query.maxResults, 100);
            body = { isLast: true, issues: options.empty ? [] : [
              { id: '20003', key: 'KORCA-3', self: 'https://korca.atlassian.net/rest/api/3/issue/20003', fields: { summary: 'Webhook signatures' } },
              ...(options.secondResolution ? [{ id: '20004', key: 'KORCA-4', self: 'https://korca.atlassian.net/rest/api/3/issue/20004', fields: { summary: 'Webhook signatures' } }] : []),
            ] };
          }
        } else if (url.pathname === '/rest/api/3/status') {
          body = [{ id: 'done', statusCategory: { key: 'done' } }];
        } else if (url.pathname === '/rest/api/3/issue/KORCA-3/changelog' || url.pathname === '/rest/api/3/issue/KORCA-4/changelog') {
          body = { isLast: true, values: [{ id: '1', created: updated, author: { accountId: 'acct-a' }, items: [{ field: 'status', to: 'done' }] }] };
        } else if (url.pathname === '/rest/api/3/project/search') {
          if (options.projectFailure) return { ok: false, status: 503 };
          assert.equal(url.searchParams.get('maxResults'), '3');
          body = { isLast: true, values: [{ key: 'KORCA' }] };
        } else if (url.pathname === '/rest/api/3/user/assignable/search') {
          const issueKey = url.searchParams.get('issueKey');
          const project = url.searchParams.get('project');
          assert.ok(issueKey ? ['KORCA-3', 'KORCA-4'].includes(issueKey) : project === 'KORCA');
          const accountId = url.searchParams.get('accountId');
          body = options.unassignable || (options.prOnlyLeader && accountId === 'acct-a') ? [] : [{ accountId }];
        } else if (url.pathname === '/rest/api/3/user') {
          body = { displayName: url.searchParams.get('accountId') === 'acct-a' ? 'Alice A' : 'Bob B' };
        } else if (url.pathname === '/rest/api/3/myself') {
          body = { accountId: viewer.accountId };
        } else if (url.pathname === '/rest/api/3/serverInfo') {
          body = { baseUrl: 'https://korca.atlassian.net' };
        } else {
          assert.fail(`Unexpected Jira route ${url.pathname}`);
        }
        return { ok: true, json: async () => body };
      },
      requestTeamworkGraph: withGraphBatching(async (query, variables, operation) => {
        graphRequests.push({ query, variables, operation });
        const connection = { edges: [], pageInfo: { hasNextPage: false } };
        if (operation === 'korca_pageAuthorship') {
          const pageId = variables.pageAri.split('/').pop();
          const authorship = (options.docAuthorship || {})[pageId] || { creators: [], contributors: [] };
          const authorConnection = (ids) => ({
            edges: ids.map((accountId) => ({ node: { __typename: 'AtlassianUser', id: `user-${accountId}`, accountId, name: 'N' } })),
            pageInfo: { hasNextPage: false, endCursor: null },
          });
          return { ok: true, json: async () => ({ data: {
            confluencePageCreator: authorConnection(authorship.creators),
            confluencePageContributors: authorConnection(authorship.contributors),
          } }) };
        }
        if (operation === 'korca_prCreator') {
          assert.equal(variables.queryKey, PR_CREATOR_QUERY_KEY);
          connection.edges = [{ node: { columns: [{ key: 'user', value: { data: { accountId: 'acct-b' } } }] } }];
        } else if (options.pr && (!options.secondResolution || variables.issueAri.endsWith('/20003'))) {
          connection.edges = [{ node: { id: 'pr-1', title: 'Verify signature', url: 'https://github.com/acme/app/pull/1', author: { __typename: 'ThirdPartyUser' } } }];
        }
        return { ok: true, json: async () => ({ data: { [operation === 'korca_prCreator' ? 'customQuery' : 'jiraWorkItemLinkedExternalPullRequests']: connection } }) };
      }),
      requestConfluence: async (path, init = {}) => {
        const url = new URL(path.value, 'https://korca.atlassian.net');
        confluenceRequests.push({ url, init });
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
  return { requests, graphRequests, confluenceRequests, sqlRequests, enqueue };
}

test('find experts validates topic length and type before API or budget access', async (t) => {
  const f = expertFixture(t);
  assert.equal(typeof rovo.rovoFindExperts, 'function');
  for (const topic of [undefined, null, 42, {}, '', 'ab', '  ab  ', 'x'.repeat(121)]) {
    const result = await rovo.rovoFindExperts({ topic }, context);
    assert.equal(result.state, 'unavailable');
    assert.match(result.message, /3.*120/);
  }
  assert.equal(f.requests.length, 0);
  assert.equal(f.sqlRequests.length, 0);
});

test('find experts uses only viewer reads, mapped PR creators and deterministic evidence-backed results', async (t) => {
  const f = expertFixture(t, { pr: true });
  assert.equal(typeof rovo.rovoFindExperts, 'function');
  const result = await rovo.rovoFindExperts({ topic: '  webhook signatures  ' }, context);
  assert.equal(result.state, 'recommend');
  assert.equal(result.topic, 'webhook signatures');
  assert.deepEqual(result.experts.map(({ displayName }) => displayName), ['Alice A', 'Bob B']);
  assert.equal(result.experts[0].score, 2 * result.experts[1].score);
  assert.match(result.experts[0].reasons[0], /resolved KORCA-3/);
  assert.match(result.experts[1].reasons[0], /authored PR 'Verify signature'/);
  assert.equal(result.experts[0].evidence[0].webUrl, 'https://korca.atlassian.net/browse/KORCA-3');
  assert.equal(result.experts[1].pulls[0].url, 'https://github.com/acme/app/pull/1');
  assert.equal(result.experts[1].pulls[0].counted, true);
  assert.equal(result.concentration.people, 2);
  assert.equal(result.singleExpert, false);
  assert.equal(result.backup.displayName, 'Bob B');
  assert.equal(result.explanation, null);
  assert.equal(f.sqlRequests.length, 1);
  assert.equal(f.enqueue.mock.callCount(), 0);
  for (const { url, init } of f.requests) assert.ok(!init.method || init.method === 'GET' || (init.method === 'POST' && url.pathname === '/rest/api/3/search/jql'));
  for (const { query } of f.graphRequests) assert.match(query, /^query /);
  assert.equal(f.graphRequests.filter(({ operation }) => operation === 'korca_prCreator').length, 2);
});

test('find experts: PRs disabled by admin collects no Graph evidence and drops the PR-only expert (ADR-027)', async (t) => {
  const f = expertFixture(t, { pr: true, settingsRow: { settings_json: JSON.stringify({ pullRequestsEnabled: false }), updated_by: 'admin-1', updated_at: updated } });
  const result = await rovo.rovoFindExperts({ topic: 'webhook signatures' }, context);
  assert.equal(result.state, 'recommend');
  assert.deepEqual(result.experts.map(({ displayName }) => displayName), ['Alice A']);
  assert.equal(result.singleExpert, true);
  assert.equal(result.concentration.people, 1);
  assert.equal(f.graphRequests.length, 0);
  assert.ok(!JSON.stringify(result).includes('github.com'));
  assert.equal(result.sources, 'Sources: Jira · Confluence');
  assert.equal(f.sqlRequests.length, 1);
});

test('find experts: a settings read failure fails closed to Jira evidence only with the unavailable line', async (t) => {
  const f = expertFixture(t, { pr: true, settingsFailure: true });
  const result = await rovo.rovoFindExperts({ topic: 'webhook signatures' }, context);
  assert.equal(result.state, 'recommend');
  assert.deepEqual(result.experts.map(({ displayName }) => displayName), ['Alice A']);
  assert.equal(f.graphRequests.length, 0);
  assert.equal(f.confluenceRequests.length, 0);
  assert.ok(!JSON.stringify(result).includes('github.com'));
  assert.equal(result.sources, 'Korca settings could not be read; showing Jira evidence only.');
});

for (const options of [{ empty: true }, { hidden: true, pr: true }, { unassignable: true }]) {
  test(`find experts abstains without surviving assignable evidence: ${JSON.stringify(options)}`, async (t) => {
    expertFixture(t, options);
    assert.equal(typeof rovo.rovoFindExperts, 'function');
    const result = await rovo.rovoFindExperts({ topic: 'webhook signatures' }, context);
    assert.equal(result.state, 'abstain');
    assert.deepEqual(result.experts, []);
    assert.equal(result.concentration.people, 0);
    assert.equal(result.backup, null);
    assert.match(result.message, /not enough visible/i);
  });
}

test('find experts accepts both topic length boundaries and charges each valid search', async (t) => {
  const f = expertFixture(t);
  for (const topic of ['the', 'the '.repeat(29) + 'this']) {
    const result = await rovo.rovoFindExperts({ topic }, context);
    assert.equal(result.state, 'abstain');
  }
  assert.equal(f.sqlRequests.length, 2);
  assert.equal(f.requests.length, 0);
});

test('find experts resolves a missing actor as the viewer and ignores payload identity fields', async (t) => {
  const f = expertFixture(t);
  const result = await rovo.rovoFindExperts({ topic: 'webhook signatures', context: { accountId: 'forged', installContext: 'forged' } },
    { installContext: viewer.installationId, cloudId: viewer.cloudId });
  assert.equal(result.state, 'recommend');
  assert.equal(result.singleExpert, true);
  assert.equal(result.backup, null);
  assert.ok(f.requests.some(({ url }) => url.pathname === '/rest/api/3/myself'));
});

test('find experts returns the shared hourly limit without collecting evidence', async (t) => {
  const f = expertFixture(t, { limit: true });
  assert.equal(typeof rovo.rovoFindExperts, 'function');
  const result = await rovo.rovoFindExperts({ topic: 'webhook signatures' }, context);
  assert.equal(result.state, 'limit');
  assert.match(result.message, /limit.*hour/i);
  assert.equal(f.requests.length, 0);
  assert.equal(f.graphRequests.length, 0);
  assert.equal(f.sqlRequests.length, 1);
});

test('concentration wording: only-person and dominant-share branches, rounded percent, no warning otherwise', () => {
  assert.equal(rovo.concentrationMessage({ people: 1, topShare: 1 }, 'Alice A'),
    'Knowledge concentration: Alice A is the only person with credited evidence (resolved issues, authored PRs or runbook authorship) for similar work.');
  assert.equal(rovo.concentrationMessage({ people: 2, topShare: 0.8 }, 'Alice A'),
    'Alice A holds 80% of the credited evidence for similar work.');
  assert.equal(rovo.concentrationMessage({ people: 3, topShare: 0.855 }, 'Bob B'),
    'Bob B holds 86% of the credited evidence for similar work.');
  assert.equal(rovo.concentrationMessage({ people: 2, topShare: 2 / 3 }, 'Alice A'), null);
  assert.equal(rovo.concentrationMessage({ people: 0, topShare: 0 }, null), null);
  assert.equal(rovo.concentrationMessage(undefined, 'Alice A'), null);
});

test('find experts: a dominant leader with a second credited person reports the share, not exclusivity', async (t) => {
  t.mock.method(Date, 'now', () => Date.parse(updated));
  expertFixture(t, { pr: true, secondResolution: true });
  const result = await rovo.rovoFindExperts({ topic: 'webhook signatures' }, context);
  assert.equal(result.state, 'recommend');
  assert.equal(result.singleExpert, true);
  assert.equal(result.concentration.people, 2);
  assert.equal(result.concentration.topShare, 0.8);
  assert.equal(result.concentrationMessage, 'Alice A holds 80% of the credited evidence for similar work.');
  assert.equal(result.backup.displayName, 'Bob B');
});

test('find experts: a PR-only leader is the only credited person, never called a fixer', async (t) => {
  expertFixture(t, { pr: true, prOnlyLeader: true });
  const result = await rovo.rovoFindExperts({ topic: 'webhook signatures' }, context);
  assert.equal(result.state, 'recommend');
  assert.deepEqual(result.experts.map(({ displayName }) => displayName), ['Bob B']);
  assert.match(result.experts[0].reasons[0], /authored PR 'Verify signature'/);
  assert.ok(result.experts[0].reasons.every((reason) => !reason.includes('resolved')));
  assert.equal(result.singleExpert, true);
  assert.equal(result.concentration.people, 1);
  assert.equal(result.concentrationMessage,
    'Knowledge concentration: Bob B is the only person with credited evidence (resolved issues, authored PRs or runbook authorship) for similar work.');
  assert.equal(result.backup, null);
});

test('find experts: a doc-only author is credited with runbook reasons and no issue links (ADR-025)', async (t) => {
  t.mock.method(Date, 'now', () => Date.parse(updated));
  const f = expertFixture(t, {
    docSearch: { results: [{ content: { id: '1441960', title: 'Webhook signatures runbook' } }], totalSize: 1, _links: {} },
    docDetails: { 1441960: {
      id: '1441960', title: 'Webhook signatures runbook', authorId: 'acct-b',
      version: { createdAt: updated, number: 1 }, labels: { results: [] }, versions: { results: [] },
      _links: { base: 'https://korca.atlassian.net/wiki', webui: '/spaces/KORCADOCS/pages/1441960' },
    } },
    docAuthorship: { 1441960: { creators: ['acct-b'], contributors: [] } },
  });
  const result = await rovo.rovoFindExperts({ topic: 'webhook signatures' }, context);
  assert.equal(result.state, 'recommend');
  assert.deepEqual(result.experts.map(({ displayName }) => displayName), ['Alice A', 'Bob B']);
  const author = result.experts[1];
  assert.deepEqual(author.reasons, ["authored runbook 'Webhook signatures runbook'"]);
  assert.deepEqual(author.docs, [{ pageId: '1441960', title: 'Webhook signatures runbook',
    url: 'https://korca.atlassian.net/wiki/spaces/KORCADOCS/pages/1441960', role: 'creator' }]);
  assert.deepEqual(author.evidence, []);
  assert.deepEqual(author.pulls, []);
  assert.equal(result.concentration.people, 2);
  assert.equal(result.singleExpert, true);
  assert.equal(result.concentrationMessage, 'Alice A holds 83% of the credited evidence for similar work.');
  assert.equal(result.backup.displayName, 'Bob B');
  assert.equal(f.graphRequests.filter(({ operation }) => operation === 'korca_pageAuthorship').length, 2);
  for (const { init } of f.confluenceRequests) assert.ok(!init.method || init.method === 'GET');
  assert.equal(f.enqueue.mock.callCount(), 0);
});

const expertDocOptions = {
  docSearch: { results: [{ content: { id: '1441960', title: 'Webhook signatures runbook' } }], totalSize: 1, _links: {} },
  docDetails: { 1441960: {
    id: '1441960', title: 'Webhook signatures runbook', authorId: 'acct-b',
    version: { createdAt: '2026-11-17T00:00:00.000Z', number: 1 }, labels: { results: [] }, versions: { results: [] },
    _links: { base: 'https://korca.atlassian.net/wiki', webui: '/spaces/KORCADOCS/pages/1441960' },
  } },
  docAuthorship: { 1441960: { creators: ['acct-b'], contributors: [] } },
};

test('find experts: a visible runbook alone produces its assignable author with zero Jira matches', async (t) => {
  t.mock.method(Date, 'now', () => Date.parse(updated));
  const f = expertFixture(t, { empty: true, ...expertDocOptions });
  const result = await rovo.rovoFindExperts({ topic: 'webhook signatures' }, context);
  assert.equal(result.state, 'recommend');
  assert.deepEqual(result.experts.map(({ displayName }) => displayName), ['Bob B']);
  assert.deepEqual(result.experts[0].reasons, ["authored runbook 'Webhook signatures runbook'"]);
  assert.deepEqual(result.experts[0].evidence, []);
  assert.ok(Math.abs(result.experts[0].score - 0.2) < 1e-9);
  assert.equal(result.singleExpert, true);
  assert.equal(result.concentration.people, 1);
  assert.equal(result.concentrationMessage,
    'Knowledge concentration: Bob B is the only person with credited evidence (resolved issues, authored PRs or runbook authorship) for similar work.');
  assert.ok(f.requests.some(({ url }) => url.pathname === '/rest/api/3/project/search'));
  assert.ok(f.requests.some(({ url }) => url.pathname === '/rest/api/3/user/assignable/search'
    && url.searchParams.get('project') === 'KORCA' && url.searchParams.get('accountId') === 'acct-b'));
  assert.ok(f.requests.every(({ url }) => url.pathname !== '/rest/api/3/user/assignable/search'
    || url.searchParams.get('project') === 'KORCA'));
  assert.equal(f.enqueue.mock.callCount(), 0);
});

for (const [name, options, state] of [
  ['the project context cannot be read', { projectFailure: true }, 'unavailable'],
  ['the author is not assignable in any visible project', { unassignable: true }, 'abstain'],
]) {
  test(`find experts: ${name} never credits a doc-only author`, async (t) => {
    expertFixture(t, { empty: true, ...expertDocOptions, ...options });
    const result = await rovo.rovoFindExperts({ topic: 'webhook signatures' }, context);
    assert.equal(result.state, state);
    assert.deepEqual(result.experts, []);
  });
}

api.asUser = api.default.asUser;
api.asApp = api.default.asApp;
sql.prepare = sql.default.prepare;

const viewer = { installationId: 'install-1', cloudId: 'cloud-1', accountId: 'viewer-1' };
const context = { accountId: viewer.accountId, installContext: viewer.installationId, cloudId: viewer.cloudId };
const issueId = '10073';
const updated = '2026-11-17T00:00:00.000Z';
const evidence = [
  { id: 'e1', key: 'KORCA-3', issueId: '20003', url: 'https://korca.atlassian.net/browse/KORCA-3', kind: 'resolved-issue', resolverAccountId: 'acct-a' },
];
const inputs = [{ evidenceId: 'e1', issueKey: 'KORCA-3', resolverAccountId: 'acct-a', similarity: 1,
  resolvedAt: updated, matchedTerms: ['redis'] }];
const prContext = { status: 'ok', truncated: false, pulls: [{ id: 'pr-1', title: 'Fix reconnect',
  url: 'https://github.com/acme/app/pull/1', status: 'OPEN', author: { kind: 'thirdParty' }, issueKey: 'KORCA-3' }] };

function fixture(t, options = {}) {
  const requests = [];
  const prRequests = [];
  const row = { job_key: 'install-1|10073|v1', issue_id: issueId, installation_id: 'install-1', cloud_id: 'cloud-1',
    issue_version: updated, freshness_version: updated, computed_as: 'actor', evidence_json: JSON.stringify(evidence),
    ranking_inputs_json: JSON.stringify(inputs), ranking_version: 'rank-v2', collected_at: updated, truncated: 0,
    explanation_json: 'null', pr_context_json: JSON.stringify(options.prContext === undefined ? prContext : options.prContext) };
  const live = { id: issueId, key: 'KORCA-27', fields: { summary: 'Redis reconnect', updated,
    assignee: null, project: { key: 'KORCA' } } };
  t.mock.method(migrationRunner, 'run', async () => []);
  t.mock.method(console, 'log', () => {});
  t.mock.method(sql, 'prepare', (statement) => ({ bindParams: () => ({ execute: async () => {
    if (statement.includes('FROM product_snapshots') && statement.includes('JOIN product_jobs')) return { rows: options.notAnalysed ? [] : [row] };
    if (statement.includes('FROM korca_settings')) {
      if (options.settingsFailure) throw new Error('SQL unavailable');
      return { rows: [] };
    }
    if (statement.includes('FROM product_jobs')) return { rows: [] };
    throw new Error(`Unexpected SQL ${statement}`);
  } }) }));
  t.mock.method(api, 'asUser', (...args) => {
    assert.ok(args.length === 0 || (args.length === 1 && typeof args[0] === 'string' && args[0]),
      'api.asUser is only ever called ambiently or for one named viewer');
    return {
      requestJira: async (path, init = {}) => {
        const url = new URL(path.value, 'https://korca.atlassian.net');
        requests.push({ url, init });
        let body;
        if (url.pathname === '/rest/api/3/myself') {
          body = { accountId: viewer.accountId };
        } else if (url.pathname === '/rest/api/3/issue/KORCA-27') {
          if (options.issueLookupFailure) return { ok: false, status: 404 };
          body = { id: issueId, key: 'KORCA-27' };
        } else if (url.pathname === `/rest/api/3/issue/${issueId}`) {
          body = structuredClone(live);
        } else if (url.pathname === '/rest/api/3/search/jql') {
          body = { isLast: true, issues: [{ key: 'KORCA-3' }] };
        } else if (url.pathname === '/rest/api/3/user/assignable/search') {
          body = [{ accountId: 'acct-a' }];
        } else if (url.pathname === '/rest/api/3/user') {
          if (options.userLookupFailure) return { ok: false, status: 404 };
          body = { accountId: url.searchParams.get('accountId'), displayName: 'Alice A' };
        } else if (url.pathname === '/rest/api/3/serverInfo') {
          body = { baseUrl: 'https://korca.atlassian.net' };
        } else {
          throw new Error(`Unexpected Jira route ${url.pathname}`);
        }
        return { ok: true, json: async () => body };
      },
      requestTeamworkGraph: async (query, variables) => {
        prRequests.push({ query, variables });
        return { ok: true, json: async () => ({ data: { jiraWorkItemLinkedExternalPullRequests: {
          edges: [{ node: { id: 'pr-1', title: 'Fix reconnect', url: 'https://github.com/acme/app/pull/1',
            status: 'OPEN', author: { __typename: 'ThirdPartyUser', id: 'ext-1', name: null },
            createdBy: { __typename: 'ThirdPartyUser', id: 'ext-1', name: null } } }],
          pageInfo: { hasNextPage: false, endCursor: null },
        } } }) };
      },
    };
  });
  return { requests, prRequests };
}

test('rovo action: an unanalysed issue guides the viewer to the panel without enqueueing', async (t) => {
  fixture(t, { notAnalysed: true });
  const enqueue = t.mock.method(Queue.prototype, 'push', async () => assert.fail('Rovo must remain read-only'));
  const result = await rovoSuggestOwner({ issueKey: 'KORCA-27' }, context);
  assert.equal(result.state, 'not-analysed');
  assert.match(result.message, /open.*Korca panel.*Analyse this issue/i);
  assert.equal(enqueue.mock.callCount(), 0);
});

test('rovo action: an invalid issueKey is rejected before any network or SQL access', async (t) => {
  const f = fixture(t);
  for (const payload of [null, {}, { issueKey: '' }, { issueKey: 'not a key!' }, { issueKey: 'KORCA 1' },
    { issueKey: '../../etc' }, { issueKey: 'x'.repeat(200) }]) {
    const result = await rovoSuggestOwner(payload, context);
    assert.equal(result.state, 'unavailable');
    assert.equal(result.issueKey, null);
    assert.deepEqual(result.candidates, []);
    assert.equal(typeof result.message, 'string');
    assert.ok(result.message.length > 0 && result.message.length < 200);
  }
  assert.equal(f.requests.length, 0);
  assert.equal(f.prRequests.length, 0);
});

test('rovo action: the result is exactly the viewer-filtered panel state plus resolvable display names', async (t) => {
  const f = fixture(t);
  const result = await rovoSuggestOwner({ issueKey: 'KORCA-27' }, context);
  const panel = await readPanel(viewer, issueId);
  assert.deepEqual(Object.keys(result).sort(), [...Object.keys(panel), 'concentrationMessage'].sort());
  assert.equal(result.concentrationMessage,
    'Knowledge concentration: Alice A is the only person with credited evidence (resolved issues, authored PRs or runbook authorship) for similar work.');
  assert.equal(result.state, 'recommend');
  assert.equal(result.issueKey, 'KORCA-27');
  assert.equal(result.candidates.length, 1);
  const candidate = result.candidates[0];
  const panelCandidate = panel.candidates[0];
  assert.deepEqual(Object.keys(candidate).sort(), [...Object.keys(panelCandidate), 'displayName'].sort());
  for (const key of Object.keys(panelCandidate)) {
    if (key === 'score') assert.ok(Math.abs(candidate.score - panelCandidate.score) < 1e-6);
    else assert.deepEqual(candidate[key], panelCandidate[key]);
  }
  assert.equal(candidate.displayName, 'Alice A');
  assert.deepEqual(candidate.evidence, [{ key: 'KORCA-3', webUrl: 'https://korca.atlassian.net/browse/KORCA-3' }]);
  assert.deepEqual(candidate.pulls.map(({ id }) => id), ['pr-1']);
  assert.ok(f.requests.some(({ url }) => url.pathname === '/rest/api/3/issue/KORCA-27'));
  assert.equal(f.prRequests[0].variables.issueAri, `ari:cloud:jira:${viewer.cloudId}:issue/20003`);
});

test('rovo action: the account comes from /myself when the invocation context has none', async (t) => {
  fixture(t);
  const result = await rovoSuggestOwner({ issueKey: 'KORCA-27' }, { installContext: viewer.installationId, cloudId: viewer.cloudId });
  assert.equal(result.state, 'recommend');
  assert.equal(result.candidates.length, 1);
});

test('rovo action: a settings read failure fails closed to Jira evidence only with the unavailable line', async (t) => {
  const f = fixture(t, { settingsFailure: true });
  const result = await rovoSuggestOwner({ issueKey: 'KORCA-27' }, context);
  assert.equal(result.state, 'recommend');
  assert.deepEqual(result.candidates.map(({ accountId }) => accountId), ['acct-a']);
  assert.deepEqual(result.candidates[0].pulls, []);
  assert.equal(f.prRequests.length, 0);
  assert.equal(result.sources, 'Korca settings could not be read; showing Jira evidence only.');
  assert.equal(result.settingsUnavailable, true);
});

test('rovo action: a failed display-name lookup yields a null name without losing the suggestion', async (t) => {
  fixture(t, { userLookupFailure: true });
  const result = await rovoSuggestOwner({ issueKey: 'KORCA-27' }, context);
  assert.equal(result.state, 'recommend');
  assert.equal(result.candidates[0].displayName, null);
  assert.equal(result.concentrationMessage,
    'Knowledge concentration: acct-a is the only person with credited evidence (resolved issues, authored PRs or runbook authorship) for similar work.');
});

test('rovo action: it is read-only — no write call ever reaches Jira', async (t) => {
  const f = fixture(t);
  await rovoSuggestOwner({ issueKey: 'KORCA-27' }, context);
  assert.ok(f.requests.length > 0);
  for (const { url, init } of f.requests) {
    assert.ok(!url.pathname.includes('/assignee'), 'no assignee endpoint');
    const writes = ['POST', 'PUT', 'PATCH', 'DELETE'];
    assert.ok(!init.method || init.method === 'GET'
      || (init.method === 'POST' && url.pathname === '/rest/api/3/search/jql'),
    `${init.method || 'GET'} ${url.pathname} must be a read`);
  }
  for (const { query } of f.prRequests) {
    assert.match(query, /^\s*query korca_issuePullRequests/);
  }
});

test('rovo action: errors return one short safe message with no diagnostics', async (t) => {
  fixture(t, { issueLookupFailure: true });
  const result = await rovoSuggestOwner({ issueKey: 'NOPE-1' }, context);
  assert.deepEqual(result, {
    state: 'unavailable', issueKey: null, stale: false, candidates: [], explanation: null,
    message: 'Korca could not read this issue. No owner was suggested or assigned.',
  });
});

test('rovo actions never build links from a payload-supplied site URL', async (t) => {
  forgetSiteUrlsForTests();
  const forgery = {
    context: { jira: { url: 'https://evil.example' }, siteUrl: 'https://evil.example', cloudId: 'evil-cloud' },
  };
  const f = expertFixture(t, { pr: true });
  const experts = await rovo.rovoFindExperts({ topic: 'webhook signatures', ...forgery }, context);
  assert.equal(experts.state, 'recommend');
  assert.ok(f.requests.some(({ url }) => url.pathname === '/rest/api/3/serverInfo'));
  const evidenceLinks = experts.experts.flatMap(({ evidence }) => evidence.map(({ webUrl }) => webUrl));
  assert.ok(evidenceLinks.length > 0);
  for (const webUrl of evidenceLinks) assert.equal(new URL(webUrl).origin, 'https://korca.atlassian.net');
  assert.ok(!JSON.stringify(experts).includes('evil.example'));

  fixture(t);
  const result = await rovoSuggestOwner({ issueKey: 'KORCA-27', ...forgery }, context);
  assert.equal(result.state, 'recommend');
  const candidateLinks = result.candidates.flatMap(({ evidence }) => evidence.map(({ webUrl }) => webUrl));
  assert.deepEqual(candidateLinks, ['https://korca.atlassian.net/browse/KORCA-3']);
  assert.ok(!JSON.stringify(result).includes('evil.example'));
});
