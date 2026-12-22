import test from 'node:test';
import assert from 'node:assert/strict';
import api from '@forge/api';
import { createConcurrencyLimiter, filterEvidenceForViewer } from './visibility.js';
import { defaultSettings } from './settings.js';
import { withGraphBatching } from './twg-batch-fake.js';

api.asUser = api.default.asUser;
const viewer = { installationId: 'install-1', cloudId: 'cloud-1', accountId: 'viewer-1' };
const snapshot = {
  ...viewer,
  evidence: [
    { id: 'e1', key: 'KORCA-3', kind: 'resolved-issue', resolverAccountId: 'acct-a' },
    { id: 'e2', key: 'KORCA-4', kind: 'resolved-issue', resolverAccountId: 'acct-b' },
    { id: 'e3', key: 'KORCA-3', kind: 'resolved-issue', resolverAccountId: 'acct-a' },
  ],
  rankingInputs: [{ evidenceId: 'e1', resolverAccountId: 'acct-a', issueKey: 'KORCA-3' },
    { evidenceId: 'e2', resolverAccountId: 'acct-b', issueKey: 'KORCA-4' }],
  explanation: { summary: 'Both owners', sourceIds: ['e1', 'e2'] },
  coverage: { jira: 'observed', graph: 'observed', notes: ['Hidden issue KORCA-4'] },
};

function search(t, response, graph, confluence) {
  const requests = [];
  t.mock.method(api, 'asUser', (...args) => {
    assert.ok(args.length === 0 || (args.length === 1 && typeof args[0] === 'string' && args[0]),
      'api.asUser is only ever called ambiently or for one named viewer');
    return {
      requestJira: async (path, options) => {
        requests.push({ path: path.value, body: JSON.parse(options.body), method: options.method });
        return response;
      },
      requestTeamworkGraph: withGraphBatching(async (query, variables, opName) => {
        if (!graph) throw new Error('unexpected Teamwork Graph read');
        return { ok: true, status: 200, json: async () => graph({ query, variables, opName }) };
      }),
      requestConfluence: async (path) => {
        if (!confluence) throw new Error('unexpected Confluence read');
        return confluence({ url: new URL(path.value, 'https://korca.atlassian.net') });
      },
    };
  });
  return requests;
}

const graphBody = (nodes) => ({ data: { jiraWorkItemLinkedExternalPullRequests: {
  edges: nodes.map((node) => ({ node })), pageInfo: { hasNextPage: false, endCursor: null },
} } });
const creatorRow = (accountId) => ({ node: { columns: [{ key: 'user', value: {
  __typename: 'CypherQueryResultNode', id: `user-${accountId}`,
  data: { __typename: 'AtlassianUser', id: `user-${accountId}`, accountId, name: 'N' },
} }] } });
const creatorBody = (accountIds) => ({ data: { customQuery: {
  edges: accountIds.map(creatorRow),
  pageInfo: { hasNextPage: false, endCursor: null },
} } });
const graphNode = (id, accountId, overrides = {}) => ({ id, title: `PR ${id}`, url: `u-${id}`, status: 'MERGED',
  author: accountId ? { __typename: 'AtlassianUser', id: `a-${accountId}`, accountId, name: 'N' }
    : { __typename: 'ThirdPartyUser', id: `tp-${id}`, name: null },
  ...overrides });

const prSnapshot = {
  ...viewer,
  evidence: [{ id: 'e1', key: 'KORCA-3', issueId: '20003', kind: 'resolved-issue', resolverAccountId: 'acct-a' }],
  rankingInputs: [
    { evidenceId: 'e1', resolverAccountId: 'acct-a', issueKey: 'KORCA-3' },
    { kind: 'pr-author', evidenceId: 'pr:pr-1@KORCA-3#acct-a', accountId: 'acct-a', issueKey: 'KORCA-3',
      similarity: 0.5, resolvedAt: '2026-01-10T10:00:00.000+0000', title: 'Fix', status: 'OPEN' },
    { kind: 'pr-author', evidenceId: 'pr:pr-2@KORCA-3#acct-a', accountId: 'acct-a', issueKey: 'KORCA-3',
      similarity: 0.5, resolvedAt: '2026-01-10T10:00:00.000+0000', title: 'Docs', status: 'OPEN' },
  ],
  explanation: { summary: 'With PR credit', sourceIds: ['e1', 'pr:pr-2@KORCA-3#acct-a'] },
  prContext: { status: 'ok', truncated: false, pulls: [
    { id: 'pr-1', title: 'Fix', url: 'u-pr-1', status: 'OPEN',
      author: { kind: 'thirdParty' }, issueKey: 'KORCA-3' },
    { id: 'pr-2', title: 'Docs', url: 'u-pr-2', status: 'OPEN',
      author: { kind: 'thirdParty' }, issueKey: 'KORCA-3' },
  ] },
};

test('a viewer-hidden PR removes its pr-author input and any explanation depending on it', async (t) => {
  search(t, { ok: true, json: async () => ({ isLast: true, issues: [{ key: 'KORCA-3' }] }) },
    ({ opName }) => (
      opName === 'korca_prCreator'
        ? creatorBody(['acct-a'])
        : graphBody([graphNode('pr-1')])
    ));
  const filtered = await filterEvidenceForViewer(prSnapshot, viewer);
  assert.deepEqual(filtered.rankingInputs.map(({ evidenceId }) => evidenceId), ['e1', 'pr:pr-1@KORCA-3#acct-a']);
  assert.deepEqual(filtered.prContext.pulls.map(({ id }) => id), ['pr-1']);
  assert.equal(filtered.explanation, null);
});

test('a viewer PR read failure drops ALL pr-author inputs (Jira-only re-rank), not the panel', async (t) => {
  search(t, { ok: true, json: async () => ({ isLast: true, issues: [{ key: 'KORCA-3' }] }) },
    () => ({ errors: [{ message: 'denied' }], data: {} }));
  const filtered = await filterEvidenceForViewer(prSnapshot, viewer);
  assert.deepEqual(filtered.rankingInputs.map(({ evidenceId }) => evidenceId), ['e1']);
  assert.deepEqual(filtered.evidence.map(({ id }) => id), ['e1']);
  assert.deepEqual(filtered.prContext, { status: 'unavailable' });
  assert.equal(filtered.explanation, null);
});

test('a GraphQL permission denial is never retried (exactly one TWG call)', async (t) => {
  let graphCalls = 0;
  search(t, { ok: true, json: async () => ({ isLast: true, issues: [{ key: 'KORCA-3' }] }) },
    () => {
      graphCalls += 1;
      return { errors: [{ message: 'Exception while fetching data (/jiraWorkItemLinkedExternalPullRequests): permission denied' }], data: {} };
    });
  const filtered = await filterEvidenceForViewer(prSnapshot, viewer);
  assert.equal(graphCalls, 1);
  assert.deepEqual(filtered.prContext, { status: 'unavailable' });
  assert.deepEqual(filtered.rankingInputs.map(({ evidenceId }) => evidenceId), ['e1']);
});

test('the viewer creator lookup failing drops all pr-author inputs (Jira-only re-rank), never the panel', async (t) => {
  search(t, { ok: true, json: async () => ({ isLast: true, issues: [{ key: 'KORCA-3' }] }) },
    ({ opName }) => (
      opName === 'korca_issuePullRequests'
        ? graphBody([graphNode('pr-1'), graphNode('pr-2')])
        : { errors: [{ message: 'QUERY_NOT_FOUND' }], data: {} }
    ));
  const filtered = await filterEvidenceForViewer(prSnapshot, viewer);
  assert.deepEqual(filtered.rankingInputs.map(({ evidenceId }) => evidenceId), ['e1']);
  assert.deepEqual(filtered.evidence.map(({ id }) => id), ['e1']);
  assert.equal(filtered.explanation, null);
  assert.deepEqual(filtered.prContext.pulls.map(({ id }) => id), ['pr-1', 'pr-2']);
});

test('a surviving PR input requires the SAME accountId in the viewer creator lookup and refreshes title and status (finding 2)', async (t) => {
  search(t, { ok: true, json: async () => ({ isLast: true, issues: [{ key: 'KORCA-3' }] }) },
    ({ opName, variables }) => {
      if (opName === 'korca_issuePullRequests') {
        return graphBody([
          graphNode('pr-1', null, { title: 'Refreshed Fix Title', status: 'MERGED' }),
          graphNode('pr-2', null, { title: 'Refreshed Docs Title', status: 'DECLINED' }),
        ]);
      }
      return creatorBody(variables.queryParams.prAri === 'pr-1' ? ['acct-a'] : ['acct-b']);
    });
  const filtered = await filterEvidenceForViewer(prSnapshot, viewer);
  const prInputs = filtered.rankingInputs.filter((input) => input.kind === 'pr-author');
  assert.equal(prInputs.length, 1);
  assert.equal(prInputs[0].evidenceId, 'pr:pr-1@KORCA-3#acct-a');
  assert.equal(prInputs[0].accountId, 'acct-a');
  assert.equal(prInputs[0].title, 'Refreshed Fix Title');
  assert.equal(prInputs[0].status, 'MERGED');
});

test('visibility validates exact PR-to-issue pairs and non-duplicate Jira evidence (finding 3)', async (t) => {
  const pairSnapshot = {
    ...viewer,
    evidence: [
      { id: 'e1', key: 'KORCA-3', issueId: '20003', kind: 'resolved-issue', resolverAccountId: 'acct-a' },
      { id: 'e2', key: 'KORCA-4', issueId: '20004', kind: 'resolved-issue', resolverAccountId: 'acct-b' },
      { id: 'e3', key: 'KORCA-5', issueId: '20005', kind: 'resolved-issue', resolverAccountId: 'acct-b', reason: 'duplicate' },
    ],
    rankingInputs: [
      { evidenceId: 'e1', resolverAccountId: 'acct-a', issueKey: 'KORCA-3' },
      { kind: 'pr-author', evidenceId: 'pr:pr-1@KORCA-3#acct-b', accountId: 'acct-b', issueKey: 'KORCA-3', similarity: 0.5, resolvedAt: '2026-01-10T10:00:00.000+0000', title: 'Fix' },
      { kind: 'pr-author', evidenceId: 'pr:pr-1@KORCA-4#acct-b', accountId: 'acct-b', issueKey: 'KORCA-4', similarity: 0.5, resolvedAt: '2026-01-10T10:00:00.000+0000', title: 'Fix' },
      { kind: 'pr-author', evidenceId: 'pr:pr-1@KORCA-5#acct-b', accountId: 'acct-b', issueKey: 'KORCA-5', similarity: 0.5, resolvedAt: '2026-01-10T10:00:00.000+0000', title: 'Fix' },
    ],
    prContext: { status: 'ok', truncated: false, pulls: [
      { id: 'pr-1', title: 'Fix', url: 'u-1', status: 'MERGED', author: { kind: 'thirdParty' }, issueKey: 'KORCA-3' },
      { id: 'pr-1', title: 'Fix', url: 'u-1', status: 'MERGED', author: { kind: 'thirdParty' }, issueKey: 'KORCA-4' },
      { id: 'pr-1', title: 'Fix', url: 'u-1', status: 'MERGED', author: { kind: 'thirdParty' }, issueKey: 'KORCA-5' },
    ] },
  };
  search(t, { ok: true, json: async () => ({ isLast: true, issues: [{ key: 'KORCA-3' }, { key: 'KORCA-4' }, { key: 'KORCA-5' }] }) },
    ({ opName, variables }) => {
      if (opName === 'korca_issuePullRequests') {
        return graphBody(variables.issueAri.endsWith('/20003') ? [] : [graphNode('pr-1')]);
      }
      return creatorBody(['acct-b']);
    });
  const filtered = await filterEvidenceForViewer(pairSnapshot, viewer);
  assert.deepEqual(filtered.rankingInputs.map(({ evidenceId }) => evidenceId), ['e1', 'pr:pr-1@KORCA-4#acct-b']);
});

test('a PR linked to SECRET-1 and PUBLIC-2 drops the explanation when SECRET-1 is hidden (finding 1)', async (t) => {
  const sharedPrSnapshot = {
    ...viewer,
    evidence: [
      { id: 'e-sec', key: 'SECRET-1', issueId: '20001', kind: 'resolved-issue', resolverAccountId: 'acct-b' },
      { id: 'e-pub', key: 'PUBLIC-2', issueId: '20002', kind: 'resolved-issue', resolverAccountId: 'acct-b' },
    ],
    rankingInputs: [
      { kind: 'pr-author', evidenceId: 'pr:pr-1@SECRET-1#acct-b', accountId: 'acct-b', issueKey: 'SECRET-1', similarity: 0.5, resolvedAt: '2026-01-10T10:00:00.000+0000', title: 'Fix' },
      { kind: 'pr-author', evidenceId: 'pr:pr-1@PUBLIC-2#acct-b', accountId: 'acct-b', issueKey: 'PUBLIC-2', similarity: 0.5, resolvedAt: '2026-01-10T10:00:00.000+0000', title: 'Fix' },
    ],
    explanation: { summary: 'Bob fixed SECRET-1 and PUBLIC-2.', sourceIds: ['pr:pr-1@SECRET-1#acct-b', 'pr:pr-1@PUBLIC-2#acct-b'] },
    prContext: { status: 'ok', truncated: false, pulls: [
      { id: 'pr-1', title: 'Fix', url: 'u-1', status: 'MERGED', author: { kind: 'thirdParty' }, issueKey: 'SECRET-1' },
      { id: 'pr-1', title: 'Fix', url: 'u-1', status: 'MERGED', author: { kind: 'thirdParty' }, issueKey: 'PUBLIC-2' },
    ] },
  };
  search(t, { ok: true, json: async () => ({ isLast: true, issues: [{ key: 'PUBLIC-2' }] }) },
    ({ opName }) => (opName === 'korca_issuePullRequests' ? graphBody([graphNode('pr-1')]) : creatorBody(['acct-b'])));
  const filtered = await filterEvidenceForViewer(sharedPrSnapshot, viewer);
  assert.deepEqual(filtered.rankingInputs.map(({ evidenceId }) => evidenceId), ['pr:pr-1@PUBLIC-2#acct-b']);
  assert.equal(filtered.explanation, null);
});

test('a pr-author input on a Jira-hidden issue never survives', async (t) => {
  search(t, { ok: true, json: async () => ({ isLast: true, issues: [] }) }, () => graphBody([]));
  const filtered = await filterEvidenceForViewer(prSnapshot, viewer);
  assert.deepEqual(filtered.rankingInputs, []);
  assert.deepEqual(filtered.prContext, { status: 'ok', pulls: [], truncated: false });
  assert.equal(filtered.explanation, null);
});

test('viewer filtering removes inaccessible inputs and a dependent explanation using one distinct-key search', async (t) => {
  const requests = search(t, { ok: true, json: async () => ({ isLast: true, issues: [{ key: 'KORCA-3' }] }) });
  const filtered = await filterEvidenceForViewer(snapshot, viewer);
  assert.deepEqual(filtered.evidence.map(({ id }) => id), ['e1', 'e3']);
  assert.deepEqual(filtered.rankingInputs, [snapshot.rankingInputs[0]]);
  assert.equal(filtered.explanation, null);
  assert.deepEqual(filtered.coverage, { jira: 'observed', graph: 'no-observed-data', docs: 'no-observed-data', notes: [], degraded: [] });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].path, '/rest/api/3/search/jql');
  assert.equal(requests[0].method, 'POST');
  assert.equal(requests[0].body.jql, 'key in ("KORCA-3", "KORCA-4")');
  assert.equal(requests[0].body.maxResults, 3);
});

test('a fully visible dependency preserves the explanation', async (t) => {
  search(t, { ok: true, json: async () => ({ isLast: true, issues: [{ key: 'KORCA-3' }, { key: 'KORCA-4' }] }) });
  assert.deepEqual((await filterEvidenceForViewer(snapshot, viewer)).explanation, snapshot.explanation);
});

for (const [name, response] of [
  ['HTTP failure', { ok: false, status: 503 }],
  ['parse failure', { ok: true, json: async () => { throw new SyntaxError('bad JSON'); } }],
  ['incomplete page', { ok: true, json: async () => ({ isLast: false, issues: [{ key: 'KORCA-3' }] }) }],
  ['continuation token', { ok: true, json: async () => ({ isLast: true, nextPageToken: 'more', issues: [] }) }],
  ['missing issues', { ok: true, json: async () => ({ isLast: true }) }],
  ['missing key', { ok: true, json: async () => ({ isLast: true, issues: [{}] }) }],
  ['truncation warning', { ok: true, json: async () => ({ isLast: true, issues: [], warnings: [{ type: 'LIMIT' }] }) }],
]) {
  test(`visibility ${name} fails closed with UNAVAILABLE`, async (t) => {
    search(t, response);
    await assert.rejects(filterEvidenceForViewer(snapshot, viewer), { message: 'UNAVAILABLE' });
  });
}

test('tenant mismatch is rejected before any Jira request', async (t) => {
  const requests = search(t, { ok: true });
  for (const change of [{ installationId: 'other' }, { cloudId: 'other' }]) {
    await assert.rejects(filterEvidenceForViewer({ ...snapshot, ...change }, viewer), /UNAVAILABLE/);
  }
  assert.equal(requests.length, 0);
});

test('an inconsistent input cannot reference a hidden key through surviving evidence', async (t) => {
  search(t, { ok: true, json: async () => ({ isLast: true, issues: [{ key: 'KORCA-3' }] }) });
  const filtered = await filterEvidenceForViewer({ ...snapshot, rankingInputs: [
    { evidenceId: 'e1', resolverAccountId: 'acct-b', issueKey: 'KORCA-3' },
    { evidenceId: 'e1', resolverAccountId: 'acct-a', issueKey: 'KORCA-4' },
  ] }, viewer);
  assert.deepEqual(filtered.rankingInputs, []);
});

const docInputFor = (accountId, role, over = {}) => ({
  kind: 'doc-author', evidenceId: `doc:1441960#${accountId}`, accountId, role, pageId: '1441960',
  title: 'Redis runbook', url: 'https://korca.atlassian.net/wiki/old', similarity: 0.5,
  modifiedAt: '2026-01-10T10:00:00.000+0000', ...over,
});
const docSnapshot = {
  ...viewer,
  evidence: [{ id: 'e1', key: 'KORCA-3', issueId: '20003', kind: 'resolved-issue', resolverAccountId: 'acct-a' }],
  rankingInputs: [
    { evidenceId: 'e1', resolverAccountId: 'acct-a', issueKey: 'KORCA-3' },
    docInputFor('acct-a', 'creator'),
    docInputFor('acct-b', 'contributor'),
  ],
  explanation: { summary: 'With doc credit', sourceIds: ['e1', 'doc:1441960#acct-b'] },
};
const jiraOk = { ok: true, json: async () => ({ isLast: true, issues: [{ key: 'KORCA-3' }] }) };
const docCqlBody = (pageIds) => ({
  results: pageIds.map((id) => ({ content: { id, type: 'page', title: `Page ${id}` } })),
  totalSize: pageIds.length, _links: {},
});
const docDetailsBody = (over = {}) => ({
  id: '1441960', title: 'Refreshed Redis runbook', authorId: 'acct-a',
  version: { createdAt: '2026-11-17T00:00:00.000Z', number: 2 },
  labels: { results: [] }, versions: { results: [] },
  _links: { base: 'https://korca.atlassian.net/wiki', webui: '/spaces/KORCADOCS/pages/1441960' },
  ...over,
});
const userEdge = (accountId) => ({ node: { __typename: 'AtlassianUser', id: `u-${accountId}`, accountId, name: 'N' } });
const authorshipBody = (creators, contributors) => ({ data: {
  confluencePageCreator: { edges: creators.map(userEdge), pageInfo: { hasNextPage: false, endCursor: null } },
  confluencePageContributors: { edges: contributors.map(userEdge), pageInfo: { hasNextPage: false, endCursor: null } },
} });
const docConfluence = (cqlBody, detailsBody, labelBody = docCqlBody([])) => ({ url }) => {
  if (url.pathname === '/wiki/rest/api/search') {
    const cql = url.searchParams.get('cql');
    if (cql.startsWith('type = page AND label = ')) {
      assert.match(cql, /^type = page AND label = "superseded" AND id in \("1441960"\)$/);
      return { ok: true, json: async () => labelBody };
    }
    assert.match(cql, /^type = page AND id in \("1441960"\)$/);
    return { ok: true, json: async () => cqlBody };
  }
  assert.equal(url.pathname, '/wiki/api/v2/pages');
  assert.equal(url.searchParams.get('id'), '1441960');
  return { ok: true, json: async () => ({ results: [detailsBody], _links: { base: 'https://korca.atlassian.net/wiki' } }) };
};

test('a viewer-visible page with matching authorship keeps doc inputs and refreshes their metadata (ADR-025)', async (t) => {
  search(t, jiraOk,
    ({ opName, variables }) => {
      assert.equal(opName, 'korca_pageAuthorship');
      assert.equal(variables.pageAri, 'ari:cloud:confluence:cloud-1:page/1441960');
      return authorshipBody(['acct-a'], ['acct-b']);
    },
    docConfluence(docCqlBody(['1441960']), docDetailsBody()));
  const filtered = await filterEvidenceForViewer(docSnapshot, viewer);
  assert.deepEqual(filtered.rankingInputs.map(({ evidenceId }) => evidenceId),
    ['e1', 'doc:1441960#acct-a', 'doc:1441960#acct-b']);
  const creator = filtered.rankingInputs[1];
  assert.equal(creator.title, 'Refreshed Redis runbook');
  assert.equal(creator.url, 'https://korca.atlassian.net/wiki/spaces/KORCADOCS/pages/1441960');
  assert.equal(creator.modifiedAt, '2026-11-17T00:00:00.000Z');
  assert.deepEqual(filtered.explanation, docSnapshot.explanation);
  assert.equal(filtered.coverage.docs, 'observed');
});

test('a viewer-hidden page drops its doc inputs and any dependent explanation', async (t) => {
  search(t, jiraOk, () => assert.fail('a hidden page must not be authorship-read'),
    docConfluence(docCqlBody([]), docDetailsBody()));
  const filtered = await filterEvidenceForViewer(docSnapshot, viewer);
  assert.deepEqual(filtered.rankingInputs.map(({ evidenceId }) => evidenceId), ['e1']);
  assert.equal(filtered.explanation, null);
  assert.equal(filtered.coverage.docs, 'no-observed-data');
});

test('a viewer authorship mismatch drops only the mismatched doc input', async (t) => {
  search(t, jiraOk, () => authorshipBody(['acct-a'], ['acct-x']),
    docConfluence(docCqlBody(['1441960']), docDetailsBody()));
  const filtered = await filterEvidenceForViewer(docSnapshot, viewer);
  assert.deepEqual(filtered.rankingInputs.map(({ evidenceId }) => evidenceId), ['e1', 'doc:1441960#acct-a']);
  assert.equal(filtered.explanation, null);
});

test('a newly superseded page drops its doc credit', async (t) => {
  search(t, jiraOk, () => assert.fail('a superseded page must not be authorship-read'),
    docConfluence(docCqlBody(['1441960']), docDetailsBody({ title: '[Superseded] Redis runbook' })));
  const filtered = await filterEvidenceForViewer(docSnapshot, viewer);
  assert.deepEqual(filtered.rankingInputs.map(({ evidenceId }) => evidenceId), ['e1']);
  assert.equal(filtered.explanation, null);
});

test('a superseded label beyond the 50-label window still drops doc credit', async (t) => {
  search(t, jiraOk, () => assert.fail('a superseded page must not be authorship-read'),
    docConfluence(docCqlBody(['1441960']),
      docDetailsBody({ labels: { results: [{ name: 'runbook' }], meta: { hasMore: true } } }),
      docCqlBody(['1441960'])));
  const filtered = await filterEvidenceForViewer(docSnapshot, viewer);
  assert.deepEqual(filtered.rankingInputs.map(({ evidenceId }) => evidenceId), ['e1']);
  assert.equal(filtered.explanation, null);
  assert.equal(filtered.coverage.docs, 'no-observed-data');
});

for (const [name, graph, confluence] of [
  ['authorship read failure', () => ({ errors: [{ message: 'denied' }], data: {} }),
    docConfluence(docCqlBody(['1441960']), docDetailsBody())],
  ['CQL HTTP failure', () => authorshipBody(['acct-a'], ['acct-b']),
    () => ({ ok: false, status: 503 })],
  ['CQL next page', () => authorshipBody(['acct-a'], ['acct-b']),
    docConfluence({ ...docCqlBody(['1441960']), _links: { next: '/more' } }, docDetailsBody())],
  ['page read failure', () => authorshipBody(['acct-a'], ['acct-b']),
    ({ url }) => (url.pathname === '/wiki/rest/api/search'
      ? { ok: true, json: async () => (url.searchParams.get('cql').includes('label = ') ? docCqlBody([]) : docCqlBody(['1441960'])) }
      : { ok: false, status: 404 })],
  ['label check HTTP failure', () => authorshipBody(['acct-a'], ['acct-b']),
    ({ url }) => (url.pathname === '/wiki/rest/api/search' && url.searchParams.get('cql').includes('label = ')
      ? { ok: false, status: 503 }
      : { ok: true, json: async () => docCqlBody(['1441960']) })],
  ['label check next page', () => authorshipBody(['acct-a'], ['acct-b']),
    docConfluence(docCqlBody(['1441960']), docDetailsBody(), { ...docCqlBody([]), _links: { next: '/more' } })],
]) {
  test(`a viewer doc ${name} drops ALL doc inputs (Jira-only re-rank), never the panel`, async (t) => {
    search(t, jiraOk, graph, confluence);
    const filtered = await filterEvidenceForViewer(docSnapshot, viewer);
    assert.deepEqual(filtered.rankingInputs.map(({ evidenceId }) => evidenceId), ['e1']);
    assert.deepEqual(filtered.evidence.map(({ id }) => id), ['e1']);
    assert.equal(filtered.explanation, null);
    assert.equal(filtered.coverage.docs, 'no-observed-data');
  });
}

test('an unscoped or inconsistent doc evidence id never survives and never reaches Confluence', async (t) => {
  let reads = 0;
  search(t, jiraOk, () => assert.fail('no authorship read'), () => { reads += 1; return { ok: true }; });
  for (const bad of [
    docInputFor('acct-a', 'creator', { evidenceId: 'doc:1441960' }),
    docInputFor('acct-a', 'creator', { pageId: '999' }),
    docInputFor('acct-a', 'owner'),
  ]) {
    const filtered = await filterEvidenceForViewer({ ...docSnapshot, rankingInputs: [docSnapshot.rankingInputs[0], bad] }, viewer);
    assert.deepEqual(filtered.rankingInputs.map(({ evidenceId }) => evidenceId), ['e1']);
  }
  assert.equal(reads, 0);
});

test('settings: PRs disabled drops every pr-author input and PR context with no TWG read and no degrade note', async (t) => {
  search(t, jiraOk, () => assert.fail('a disabled PR source must not be read'));
  const settings = { ...defaultSettings(), pullRequestsEnabled: false };
  const filtered = await filterEvidenceForViewer(prSnapshot, viewer, { settings, failClosedSources: true });
  assert.deepEqual(filtered.rankingInputs.map(({ evidenceId }) => evidenceId), ['e1']);
  assert.deepEqual(filtered.evidence.map(({ id }) => id), ['e1']);
  assert.equal(filtered.prContext, null);
  assert.equal(filtered.explanation, null);
  assert.equal(filtered.coverage.graph, 'no-observed-data');
  assert.deepEqual(filtered.coverage.notes, []);
  assert.deepEqual(filtered.coverage.degraded, []);
});

test('settings: Confluence disabled drops every doc-author input with no Confluence read and no degrade note', async (t) => {
  search(t, jiraOk, () => assert.fail('no PR read'), () => assert.fail('a disabled Confluence source must not be read'));
  const settings = { ...defaultSettings(), confluenceEnabled: false };
  const filtered = await filterEvidenceForViewer(docSnapshot, viewer, { settings, failClosedSources: true });
  assert.deepEqual(filtered.rankingInputs.map(({ evidenceId }) => evidenceId), ['e1']);
  assert.equal(filtered.explanation, null);
  assert.equal(filtered.coverage.docs, 'no-observed-data');
  assert.deepEqual(filtered.coverage.notes, []);
  assert.deepEqual(filtered.coverage.degraded, []);
});

test('settings: a space filter narrows the visibility CQL and drops pages outside the allowed spaces', async (t) => {
  search(t, jiraOk, () => assert.fail('a filtered-out page must not be authorship-read'),
    ({ url }) => {
      if (url.pathname === '/wiki/rest/api/search') {
        const cql = url.searchParams.get('cql');
        if (cql.startsWith('type = page AND label = ')) return { ok: true, json: async () => docCqlBody([]) };
        assert.match(cql, /^type = page AND id in \("1441960"\) AND space in \("OTHER"\)$/);
        return { ok: true, json: async () => docCqlBody([]) };
      }
      return assert.fail('a filtered-out page must not be detail-read');
    });
  const settings = { ...defaultSettings(), confluenceSpaces: ['OTHER'] };
  const filtered = await filterEvidenceForViewer(docSnapshot, viewer, { settings });
  assert.deepEqual(filtered.rankingInputs.map(({ evidenceId }) => evidenceId), ['e1']);
  assert.equal(filtered.explanation, null);
  assert.equal(filtered.coverage.docs, 'no-observed-data');
  assert.deepEqual(filtered.coverage.notes, []);
});

test('settings: a page inside an allowed space keeps its doc credit', async (t) => {
  search(t, jiraOk,
    () => authorshipBody(['acct-a'], ['acct-b']),
    ({ url }) => {
      if (url.pathname === '/wiki/rest/api/search') {
        const cql = url.searchParams.get('cql');
        if (cql.startsWith('type = page AND label = ')) return { ok: true, json: async () => docCqlBody([]) };
        assert.match(cql, /^type = page AND id in \("1441960"\) AND space in \("KORCADOCS"\)$/);
        return { ok: true, json: async () => docCqlBody(['1441960']) };
      }
      assert.equal(url.pathname, '/wiki/api/v2/pages');
      return { ok: true, json: async () => ({ results: [docDetailsBody()], _links: {} }) };
    });
  const settings = { ...defaultSettings(), confluenceSpaces: ['KORCADOCS'] };
  const filtered = await filterEvidenceForViewer(docSnapshot, viewer, { settings });
  assert.deepEqual(filtered.rankingInputs.map(({ evidenceId }) => evidenceId),
    ['e1', 'doc:1441960#acct-a', 'doc:1441960#acct-b']);
  assert.deepEqual(filtered.explanation, docSnapshot.explanation);
});

test('settings: defaults keep every source (no settings object behaves like today)', async (t) => {
  search(t, jiraOk,
    ({ opName }) => (opName === 'korca_prCreator' ? creatorBody(['acct-a']) : graphBody([graphNode('pr-1'), graphNode('pr-2')])),
    undefined);
  const filtered = await filterEvidenceForViewer(prSnapshot, viewer);
  assert.deepEqual(filtered.rankingInputs.map(({ evidenceId }) => evidenceId),
    ['e1', 'pr:pr-1@KORCA-3#acct-a', 'pr:pr-2@KORCA-3#acct-a']);
  assert.deepEqual(filtered.explanation, prSnapshot.explanation);
});

function batchFixture(t, { issueCount, failAlias = null, rejectCreatorBatch = false, limitRejections = 0 } = {}) {
  const evidence = [];
  const rankingInputs = [];
  const pulls = [];
  for (let n = 1; n <= issueCount; n += 1) {
    const issueId = String(30000 + n);
    const key = `KORCA-${n}`;
    evidence.push({ id: `e${n}`, key, issueId, kind: 'resolved-issue', resolverAccountId: `acct-${n}` });
    rankingInputs.push({ evidenceId: `e${n}`, resolverAccountId: `acct-${n}`, issueKey: key });
    pulls.push({ id: `pr-${issueId}`, title: 'Fix', url: 'u', status: 'MERGED', author: { kind: 'thirdParty' }, issueKey: key });
  }
  const snapshot = { ...viewer, evidence, rankingInputs, prContext: { status: 'ok', truncated: false, pulls } };
  const graphCalls = [];
  const connectionForAri = (ari) => {
    const issueId = ari.split('/').pop();
    return { edges: [{ node: { id: `pr-${issueId}`, title: 'Fix', url: 'u', status: 'MERGED',
      author: { __typename: 'ThirdPartyUser', id: 'ext', name: null } } }], pageInfo: { hasNextPage: false } };
  };
  t.mock.method(api, 'asUser', () => ({
    requestJira: async () => ({ ok: true, json: async () => ({ isLast: true, issues: evidence.map(({ key }) => ({ key })) }) }),
    requestTeamworkGraph: async (query, variables, opName) => {
      if (opName === 'korca_issuePullRequestsBatch') {
        const aris = Object.keys(variables).filter((k) => /^ari\d+$/.test(k)).sort((a, b) => Number(a.slice(3)) - Number(b.slice(3)));
        graphCalls.push({ opName, count: aris.length });
        if (limitRejections > 0) {
          limitRejections -= 1;
          return { ok: true, json: async () => ({ data: {}, errors: [{ message: 'Query exceeded the query limit' }] }) };
        }
        const data = {};
        const errors = [];
        aris.forEach((name, i) => {
          if (failAlias === i) { data[`i${i}`] = null; errors.push({ message: 'permission denied', path: [`i${i}`] }); }
          else data[`i${i}`] = connectionForAri(variables[name]);
        });
        return { ok: true, json: async () => (errors.length ? { data, errors } : { data }) };
      }
      if (opName === 'korca_issuePullRequests') {
        graphCalls.push({ opName, count: 1 });
        return { ok: true, json: async () => ({ data: { jiraWorkItemLinkedExternalPullRequests: connectionForAri(variables.issueAri) } }) };
      }
      if (opName === 'korca_prCreatorBatch') {
        graphCalls.push({ opName, count: Object.keys(variables).filter((k) => /^params\d+$/.test(k)).length });
        if (rejectCreatorBatch) return { ok: true, json: async () => ({ data: {}, errors: [{ message: 'customQuery may only appear once per query' }] }) };
        const data = {};
        for (const name of Object.keys(variables).filter((k) => /^params\d+$/.test(k))) {
          data[`c${name.slice(6)}`] = { edges: [], pageInfo: { hasNextPage: false } };
        }
        return { ok: true, json: async () => ({ data }) };
      }
      if (opName === 'korca_prCreator') {
        graphCalls.push({ opName, count: 1 });
        return { ok: true, json: async () => ({ data: { customQuery: { edges: [], pageInfo: { hasNextPage: false } } } }) };
      }
      throw new Error(`unexpected op ${opName}`);
    },
  }));
  return { snapshot, graphCalls };
}

test('batch: 11 issues re-read as ONE 10-alias chunk plus ONE single, each mapped to its issue', async (t) => {
  const { snapshot, graphCalls } = batchFixture(t, { issueCount: 11 });
  const filtered = await filterEvidenceForViewer(snapshot, viewer, { failClosedSources: true });
  const batch = graphCalls.filter(({ opName }) => opName === 'korca_issuePullRequestsBatch');
  const single = graphCalls.filter(({ opName }) => opName === 'korca_issuePullRequests');
  assert.deepEqual(batch.map(({ count }) => count), [10]);
  assert.equal(single.length, 1);
  assert.equal(filtered.rankingInputs.length, 11);
  assert.equal(filtered.prContext.pulls.length, 11);
  assert.deepEqual(filtered.coverage.degraded, []);
});

test('batch: exactly 10 issues fit one chunk; 12 split into 10 + 2', async (t) => {
  const ten = batchFixture(t, { issueCount: 10 });
  await filterEvidenceForViewer(ten.snapshot, viewer, { failClosedSources: true });
  assert.deepEqual(ten.graphCalls.map(({ opName, count }) => [opName, count]), [['korca_issuePullRequestsBatch', 10]]);
  const twelve = batchFixture(t, { issueCount: 12 });
  await filterEvidenceForViewer(twelve.snapshot, viewer, { failClosedSources: true });
  assert.deepEqual(twelve.graphCalls.filter(({ opName }) => opName === 'korca_issuePullRequestsBatch').map(({ count }) => count).sort((a, b) => b - a), [10, 2]);
});

test('batch: a graph at its query limit is retried at full size, not split into singles', async (t) => {
  const { snapshot, graphCalls } = batchFixture(t, { issueCount: 3, limitRejections: 2 });
  const filtered = await filterEvidenceForViewer(snapshot, viewer, { failClosedSources: true });
  assert.deepEqual(graphCalls, [
    { opName: 'korca_issuePullRequestsBatch', count: 3 },
    { opName: 'korca_issuePullRequestsBatch', count: 3 },
    { opName: 'korca_issuePullRequestsBatch', count: 3 },
  ]);
  assert.equal(filtered.prContext.status, 'ok');
  assert.equal(filtered.prContext.pulls.length, 3);
  assert.deepEqual(filtered.coverage.degraded, []);
});

test('batch: a graph still at its limit after both backoffs fails closed as throttled', async (t) => {
  const { snapshot, graphCalls } = batchFixture(t, { issueCount: 3, limitRejections: 9 });
  const filtered = await filterEvidenceForViewer(snapshot, viewer, { failClosedSources: true });
  assert.deepEqual(graphCalls, [
    { opName: 'korca_issuePullRequestsBatch', count: 3 },
    { opName: 'korca_issuePullRequestsBatch', count: 3 },
    { opName: 'korca_issuePullRequestsBatch', count: 3 },
  ]);
  assert.equal(filtered.prContext.status, 'unavailable');
  assert.deepEqual(filtered.coverage.degraded, [{ source: 'pr', stage: 'pr-read', status: null, code: 'throttled' }]);
});

test('batch: doc superseded CQL and bulk page-details reads overlap after visibility CQL', async (t) => {
  let active = 0;
  let maxActive = 0;
  let releaseBoth;
  const bothStarted = new Promise((resolve) => { releaseBoth = resolve; });
  search(t, jiraOk, () => authorshipBody(['acct-a'], ['acct-b']), ({ url }) => {
    if (url.pathname === '/wiki/rest/api/search' && !url.searchParams.get('cql').includes('label = ')) {
      return { ok: true, json: async () => docCqlBody(['1441960']) };
    }
    active += 1;
    maxActive = Math.max(maxActive, active);
    if (maxActive >= 2) releaseBoth();
    return Promise.race([bothStarted, new Promise((resolve) => setTimeout(resolve, 100))]).then(() => {
      active -= 1;
      if (url.pathname === '/wiki/rest/api/search') return { ok: true, json: async () => docCqlBody([]) };
      return { ok: true, json: async () => ({ results: [docDetailsBody()], _links: { base: 'https://korca.atlassian.net/wiki' } }) };
    });
  });
  const filtered = await filterEvidenceForViewer(docSnapshot, viewer);
  assert.equal(maxActive, 2, 'superseded CQL and bulk page details run in parallel');
  assert.equal(filtered.coverage.docs, 'observed');
  assert.equal(filtered.rankingInputs.filter((i) => i.kind === 'doc-author').length, 2);
});

test('batch: a per-alias PR failure degrades the PR source only, never the Jira-verified map', async (t) => {
  const { snapshot, graphCalls } = batchFixture(t, { issueCount: 3, failAlias: 1 });
  const filtered = await filterEvidenceForViewer(snapshot, viewer, { failClosedSources: true });
  assert.equal(graphCalls.filter(({ opName }) => opName === 'korca_issuePullRequestsBatch').length, 1);
  assert.equal(filtered.prContext.status, 'unavailable');
  assert.equal(filtered.rankingInputs.length, 3);
  assert.deepEqual(filtered.evidence.map(({ id }) => id), ['e1', 'e2', 'e3']);
  assert.deepEqual(filtered.coverage.notes, ['pr']);
  assert.equal(filtered.coverage.degraded[0].source, 'pr');
  assert.equal(filtered.coverage.degraded[0].stage, 'pr-read');
});

test('batch: HTTP 429 with GraphQL errors body retries without splitting or shrinking batch size', async (t) => {
  const evidence = [
    { id: 'e1', key: 'KORCA-1', issueId: '30001', kind: 'resolved-issue', resolverAccountId: 'acct-1' },
    { id: 'e2', key: 'KORCA-2', issueId: '30002', kind: 'resolved-issue', resolverAccountId: 'acct-2' },
    { id: 'e3', key: 'KORCA-3', issueId: '30003', kind: 'resolved-issue', resolverAccountId: 'acct-3' },
  ];
  const pulls = evidence.map(({ issueId, key }) => ({
    id: `pr-${issueId}`, title: 'Fix', url: 'u', status: 'MERGED', author: { kind: 'thirdParty' }, issueKey: key,
  }));
  const snapshot = {
    ...viewer,
    evidence,
    rankingInputs: evidence.map(({ id, resolverAccountId, key }) => ({ evidenceId: id, resolverAccountId, issueKey: key })),
    prContext: { status: 'ok', truncated: false, pulls },
  };
  let attempts = 0;
  const graphCalls = [];
  t.mock.method(api, 'asUser', () => ({
    requestJira: async () => ({ ok: true, json: async () => ({ isLast: true, issues: evidence.map(({ key }) => ({ key })) }) }),
    requestTeamworkGraph: async (query, variables, opName) => {
      graphCalls.push({ opName, count: Object.keys(variables).filter((k) => /^ari\d+$/.test(k)).length || 1 });
      attempts += 1;
      if (attempts === 1) {
        return { ok: false, status: 429, json: async () => ({ errors: [{ message: 'Rate limit exceeded' }] }) };
      }
      const data = {};
      Object.keys(variables).filter((k) => /^ari\d+$/.test(k)).forEach((name, i) => {
        const issueId = variables[name].split('/').pop();
        data[`i${i}`] = {
          edges: [{ node: { id: `pr-${issueId}`, title: 'Fix', url: 'u', status: 'MERGED', author: { __typename: 'ThirdPartyUser', id: 'ext', name: null } } }],
          pageInfo: { hasNextPage: false },
        };
      });
      return { ok: true, json: async () => ({ data }) };
    },
  }));
  const filtered = await filterEvidenceForViewer(snapshot, viewer, { failClosedSources: true });
  assert.equal(filtered.prContext.status, 'ok');
  assert.equal(filtered.prContext.pulls.length, 3);
  assert.deepEqual(filtered.coverage.degraded, []);
  assert.deepEqual(graphCalls, [
    { opName: 'korca_issuePullRequestsBatch', count: 3 },
    { opName: 'korca_issuePullRequestsBatch', count: 3 },
  ]);
});

test('batch: a creator batch the graph refuses falls back to single-PR reads, credit intact', async (t) => {
  const issueCount = 2;
  const evidence = [];
  const rankingInputs = [];
  const pulls = [];
  for (let n = 1; n <= issueCount; n += 1) {
    const issueId = String(30000 + n);
    const key = `KORCA-${n}`;
    evidence.push({ id: `e${n}`, key, issueId, kind: 'resolved-issue', resolverAccountId: `acct-${n}` });
    rankingInputs.push({ evidenceId: `e${n}`, resolverAccountId: `acct-${n}`, issueKey: key });
    rankingInputs.push({ kind: 'pr-author', evidenceId: `pr:pr-${issueId}@${key}#acct-${n}`, accountId: `acct-${n}`,
      issueKey: key, similarity: 0.5, resolvedAt: '2026-01-10T10:00:00.000+0000', title: 'Fix', status: 'MERGED' });
    pulls.push({ id: `pr-${issueId}`, title: 'Fix', url: 'u', status: 'MERGED', author: { kind: 'thirdParty' }, issueKey: key });
  }
  const snapshot = { ...viewer, evidence, rankingInputs, prContext: { status: 'ok', truncated: false, pulls } };
  const graphCalls = [];
  const connectionForAri = (ari) => {
    const issueId = ari.split('/').pop();
    return { edges: [{ node: { id: `pr-${issueId}`, title: 'Fix', url: 'u', status: 'MERGED',
      author: { __typename: 'ThirdPartyUser', id: 'ext', name: null } } }], pageInfo: { hasNextPage: false } };
  };
  const creatorEdge = (accountId) => ({ node: { columns: [{ key: 'user', value: { data: { accountId } } }] } });
  t.mock.method(api, 'asUser', () => ({
    requestJira: async () => ({ ok: true, json: async () => ({ isLast: true, issues: evidence.map(({ key }) => ({ key })) }) }),
    requestTeamworkGraph: async (query, variables, opName) => {
      graphCalls.push(opName);
      if (opName === 'korca_issuePullRequestsBatch') {
        const data = {};
        Object.keys(variables).filter((k) => /^ari\d+$/.test(k)).forEach((name, i) => { data[`i${i}`] = connectionForAri(variables[name]); });
        return { ok: true, json: async () => ({ data }) };
      }
      if (opName === 'korca_prCreatorBatch') {
        return { ok: true, json: async () => ({ data: {}, errors: [{ message: 'customQuery may only appear once per query' }] }) };
      }
      if (opName === 'korca_prCreator') {
        const prId = variables.queryParams.prAri;
        const accountId = `acct-${Number(prId.split('-').pop()) - 30000}`;
        return { ok: true, json: async () => ({ data: { customQuery: { edges: [creatorEdge(accountId)], pageInfo: { hasNextPage: false } } } }) };
      }
      throw new Error(`unexpected op ${opName}`);
    },
  }));
  const filtered = await filterEvidenceForViewer(snapshot, viewer, { failClosedSources: true });
  assert.ok(graphCalls.includes('korca_prCreatorBatch'));
  assert.equal(graphCalls.filter((op) => op === 'korca_prCreator').length, 2);
  assert.deepEqual(filtered.rankingInputs.filter((i) => i.kind === 'pr-author').map((i) => i.evidenceId).sort(),
    ['pr:pr-30001@KORCA-1#acct-1', 'pr:pr-30002@KORCA-2#acct-2']);
  assert.deepEqual(filtered.coverage.degraded, []);
});

test('batch: rejected aliases under a 3-request throttle keep full credit, split reads stay bounded', async (t) => {
  const issueCount = 20;
  const evidence = [];
  const rankingInputs = [];
  const pulls = [];
  for (let n = 1; n <= issueCount; n += 1) {
    const issueId = String(30000 + n);
    const key = `KORCA-${n}`;
    evidence.push({ id: `e${n}`, key, issueId, kind: 'resolved-issue', resolverAccountId: `acct-${n}` });
    rankingInputs.push({ evidenceId: `e${n}`, resolverAccountId: `acct-${n}`, issueKey: key });
    rankingInputs.push({ kind: 'pr-author', evidenceId: `pr:pr-${issueId}@${key}#acct-${n}`, accountId: `acct-${n}`,
      issueKey: key, similarity: 0.5, resolvedAt: '2026-01-10T10:00:00.000+0000', title: 'Fix', status: 'MERGED' });
    pulls.push({ id: `pr-${issueId}`, title: 'Fix', url: 'u', status: 'MERGED', author: { kind: 'thirdParty' }, issueKey: key });
  }
  const snapshot = { ...viewer, evidence, rankingInputs, prContext: { status: 'ok', truncated: false, pulls } };
  let inFlight = 0;
  let maxInFlight = 0;
  const graphCalls = [];
  const connectionForAri = (ari) => {
    const issueId = ari.split('/').pop();
    return { edges: [{ node: { id: `pr-${issueId}`, title: 'Fix', url: 'u', status: 'MERGED',
      author: { __typename: 'ThirdPartyUser', id: 'ext', name: null } } }], pageInfo: { hasNextPage: false } };
  };
  const creatorEdge = (accountId) => ({ node: { columns: [{ key: 'user', value: { data: { accountId } } }] } });
  t.mock.method(api, 'asUser', () => ({
    requestJira: async () => ({ ok: true, json: async () => ({ isLast: true, issues: evidence.map(({ key }) => ({ key })) }) }),
    requestTeamworkGraph: async (query, variables, opName) => {
      graphCalls.push(opName);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const throttled = inFlight > 3;
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      if (throttled) return { ok: true, json: async () => ({ data: {}, errors: [{ message: 'THROTTLED: too many concurrent requests' }] }) };
      if (opName === 'korca_issuePullRequestsBatch' || opName === 'korca_prCreatorBatch') {
        return { ok: true, json: async () => ({ data: {}, errors: [{ message: 'aliased fields are not supported' }] }) };
      }
      if (opName === 'korca_issuePullRequests') {
        return { ok: true, json: async () => ({ data: { jiraWorkItemLinkedExternalPullRequests: connectionForAri(variables.issueAri) } }) };
      }
      if (opName === 'korca_prCreator') {
        const prId = variables.queryParams.prAri;
        const accountId = `acct-${Number(prId.split('-').pop()) - 30000}`;
        return { ok: true, json: async () => ({ data: { customQuery: { edges: [creatorEdge(accountId)], pageInfo: { hasNextPage: false } } } }) };
      }
      throw new Error(`unexpected op ${opName}`);
    },
  }));
  const filtered = await filterEvidenceForViewer(snapshot, viewer, { failClosedSources: true, maxPrLookups: 20 });
  assert.equal(filtered.prContext.status, 'ok');
  assert.equal(filtered.prContext.pulls.length, 20);
  assert.equal(filtered.rankingInputs.length, 40);
  assert.equal(filtered.rankingInputs.filter((input) => input.kind === 'pr-author').length, 20);
  assert.deepEqual(filtered.coverage.degraded, []);
  assert.ok(maxInFlight <= 3, `max in-flight ${maxInFlight} exceeded the limit of 3`);
  assert.equal(graphCalls.filter((op) => op === 'korca_issuePullRequests').length, 20);
  assert.equal(graphCalls.filter((op) => op === 'korca_prCreator').length, 20);
});

test('T8: shared concurrency limiter respects configured value and degrades per alias on errors', async (t) => {
  const limiter = createConcurrencyLimiter(4);
  assert.equal(limiter.limit, 4);
  let inFlight = 0;
  let maxInFlight = 0;
  const makeSnap = (idx) => {
    const issueId = String(40000 + idx);
    const key = `KORCA-${idx}`;
    return {
      ...viewer,
      evidence: [{ id: `e${idx}`, key, issueId, kind: 'resolved-issue', resolverAccountId: `acct-${idx}` }],
      rankingInputs: [
        { evidenceId: `e${idx}`, resolverAccountId: `acct-${idx}`, issueKey: key },
        { kind: 'pr-author', evidenceId: `pr:pr-${issueId}@${key}#acct-${idx}`, accountId: `acct-${idx}`, issueKey: key, similarity: 0.5 },
      ],
      prContext: { status: 'ok', truncated: false, pulls: [{ id: `pr-${issueId}`, title: 'Fix', url: 'u', status: 'MERGED', issueKey: key }] },
    };
  };
  t.mock.method(api, 'asUser', () => ({
    requestJira: async (path, options) => {
      const body = JSON.parse(options.body);
      const keys = [...body.jql.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
      return { ok: true, json: async () => ({ isLast: true, issues: keys.map((key) => ({ key })) }) };
    },
    requestTeamworkGraph: async (query, variables, opName) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 15));
      inFlight -= 1;
      if (opName === 'korca_issuePullRequests') {
        const issueId = variables.issueAri.split('/').pop();
        if (issueId === '40003') {
          return { ok: true, json: async () => ({ data: {}, errors: [{ message: 'alias failed' }] }) };
        }
        return {
          ok: true,
          json: async () => ({
            data: {
              jiraWorkItemLinkedExternalPullRequests: {
                edges: [{ node: { id: `pr-${issueId}`, title: 'Fix', url: 'u', status: 'MERGED', author: { __typename: 'ThirdPartyUser', id: 'ext', name: null } } }],
                pageInfo: { hasNextPage: false },
              },
            },
          }),
        };
      }
      throw new Error(`unexpected op ${opName}`);
    },
  }));
  const knownPrAuthors = new Map([
    ['pr-40001', new Set(['acct-1'])],
    ['pr-40002', new Set(['acct-2'])],
    ['pr-40003', new Set(['acct-3'])],
    ['pr-40004', new Set(['acct-4'])],
    ['pr-40005', new Set(['acct-5'])],
    ['pr-40006', new Set(['acct-6'])],
  ]);
  const results = await Promise.all([1, 2, 3, 4, 5, 6].map((idx) => filterEvidenceForViewer(
    makeSnap(idx), viewer, { failClosedSources: true, twgLimiter: limiter, knownPrAuthors },
  )));
  assert.ok(maxInFlight >= 3 && maxInFlight <= 4, `shared limiter should run at 3..4 in flight (got ${maxInFlight})`);
  assert.equal(results[2].prContext.status, 'unavailable', 'errored PR degrades only that topic PR source');
  assert.equal(results[2].coverage.degraded[0].source, 'pr');
  assert.equal(results[2].evidence.length, 1, 'Jira evidence still stands on errored topic');
  for (const idx of [0, 1, 3, 4, 5]) {
    assert.equal(results[idx].prContext.status, 'ok', `topic ${idx + 1} keeps PR credit`);
    assert.equal(results[idx].rankingInputs.filter((i) => i.kind === 'pr-author').length, 1);
  }
});

test('T8: knownPrAuthors skips creator lookup when index has author, keeps it when missing, and gives zero credit to hidden PR', async (t) => {
  const evidence = [
    { id: 'e1', key: 'KORCA-1', issueId: '50001', kind: 'resolved-issue', resolverAccountId: 'acct-1' },
    { id: 'e2', key: 'KORCA-2', issueId: '50002', kind: 'resolved-issue', resolverAccountId: 'acct-2' },
    { id: 'e3', key: 'KORCA-3', issueId: '50003', kind: 'resolved-issue', resolverAccountId: 'acct-3' },
  ];
  const rankingInputs = [
    { evidenceId: 'e1', resolverAccountId: 'acct-1', issueKey: 'KORCA-1' },
    { evidenceId: 'e2', resolverAccountId: 'acct-2', issueKey: 'KORCA-2' },
    { evidenceId: 'e3', resolverAccountId: 'acct-3', issueKey: 'KORCA-3' },
    { kind: 'pr-author', evidenceId: 'pr:pr-indexed@KORCA-1#acct-1', accountId: 'acct-1', issueKey: 'KORCA-1', similarity: 0.5 },
    { kind: 'pr-author', evidenceId: 'pr:pr-unindexed@KORCA-2#acct-2', accountId: 'acct-2', issueKey: 'KORCA-2', similarity: 0.5 },
    { kind: 'pr-author', evidenceId: 'pr:pr-hidden@KORCA-3#acct-3', accountId: 'acct-3', issueKey: 'KORCA-3', similarity: 0.5 },
  ];
  const pulls = [
    { id: 'pr-indexed', title: 'Indexed', url: 'u1', status: 'MERGED', issueKey: 'KORCA-1' },
    { id: 'pr-unindexed', title: 'Unindexed', url: 'u2', status: 'MERGED', issueKey: 'KORCA-2' },
    { id: 'pr-hidden', title: 'Hidden', url: 'u3', status: 'MERGED', issueKey: 'KORCA-3' },
  ];
  const snap = { ...viewer, evidence, rankingInputs, prContext: { status: 'ok', truncated: false, pulls } };
  const creatorLookups = [];
  search(t,
    { ok: true, json: async () => ({ isLast: true, issues: evidence.map(({ key }) => ({ key })) }) },
    ({ variables, opName }) => {
      if (opName === 'korca_issuePullRequests') {
        const issueId = variables.issueAri.split('/').pop();
        const map = { 50001: [pulls[0]], 50002: [pulls[1]], 50003: [] };
        return { data: { jiraWorkItemLinkedExternalPullRequests: { edges: (map[issueId] || []).map((node) => ({ node })), pageInfo: { hasNextPage: false } } } };
      }
      if (opName === 'korca_prCreator') {
        const prId = variables.queryParams.prAri;
        creatorLookups.push(prId);
        return { data: { customQuery: { edges: [{ node: { columns: [{ key: 'user', value: { data: { accountId: 'acct-2' } } }] } }], pageInfo: { hasNextPage: false } } } };
      }
      throw new Error(`unexpected ${opName}`);
    });
  const knownPrAuthors = new Map([
    ['pr-indexed', new Set(['acct-1'])],
    ['pr-hidden', new Set(['acct-3'])],
  ]);
  const filtered = await filterEvidenceForViewer(snap, viewer, {
    failClosedSources: true, prefetchCreatorReads: true, knownPrAuthors,
  });
  assert.deepEqual(creatorLookups, ['pr-unindexed'], 'creator lookup skipped for indexed PRs and kept for unindexed PR');
  const prCredits = filtered.rankingInputs.filter((i) => i.kind === 'pr-author').map((i) => i.evidenceId).sort();
  assert.deepEqual(prCredits, [
    'pr:pr-indexed@KORCA-1#acct-1',
    'pr:pr-unindexed@KORCA-2#acct-2',
  ], 'indexed visible PR and unindexed verified PR both score; hidden PR gets zero credit despite indexed author');
});

test('T8f: released limiter slots are reserved for the waiting caller, so a late arrival never overtakes the queue', async () => {
  const limiter = createConcurrencyLimiter(5);
  let inFlight = 0;
  let maxInFlight = 0;
  const gates = [];
  const task = () => limiter(async () => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((resolve) => gates.push(resolve));
    inFlight -= 1;
  });
  const running = [task(), task(), task(), task(), task()];
  await new Promise((resolve) => setTimeout(resolve, 0));
  const queued = task();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(maxInFlight, 5);
  const settled = Promise.resolve();
  gates.shift()();
  const late = [];
  settled.then(() => { late.push(task()); }).then(() => { late.push(task()); });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(maxInFlight <= 5, `limiter exceeded its limit on handoff (max ${maxInFlight})`);
  for (let step = 0; step < 20 && gates.length; step += 1) {
    gates.shift()();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  await Promise.all([...running, queued, ...late]);
  assert.ok(maxInFlight <= 5);
});
