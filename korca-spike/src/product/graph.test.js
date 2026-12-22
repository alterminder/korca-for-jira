import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildIssuePullRequestsBatchQuery, buildIssuePullRequestsQuery, buildPrCreatorBatchQuery,
  buildPrCreatorQuery, collectGraphEvidence,
  graphRequestWithPrUsers, isThirdPartyUserFieldUndefined, issueAri,
  MAX_PR_CONTEXT_ISSUES, MAX_PR_CREATOR_LOOKUPS, normalizeAuthor, parsePrEvidenceId,
  prEvidenceId, PR_CREATOR_QUERY_KEY, readIssuePullRequests, readIssuePullRequestsBatch,
  readPrCreators, readPrCreatorsBatch,
  PR_USER_FRAGMENT,
} from './graph.js';

const CLOUD_ID = 'db611a1d-b15d-4341-9942-2d055642efca';

function fakeClient(respond) {
  const calls = [];
  return {
    calls,
    requestTeamworkGraph: async (query, variables, opName) => {
      calls.push({ query, variables, opName });
      const body = respond({ query, variables, opName, call: calls.length });
      return { ok: body.__httpOk !== false, status: body.__httpOk === false ? 500 : 200, json: async () => body };
    },
  };
}

function prNode(overrides = {}) {
  const id = overrides.id ?? 'pr-1';
  return {
    id, title: 'Fix reconnect', url: `https://github.com/acme/app/pull/${id}`, status: 'OPEN',
    author: { __typename: 'ThirdPartyUser', id: 'ext-1', name: null },
    createdBy: { __typename: 'ThirdPartyUser', id: 'ext-1', name: null },
    ...overrides,
  };
}

function okBody(nodes, { hasNextPage = false } = {}) {
  return {
    data: { jiraWorkItemLinkedExternalPullRequests: {
      edges: nodes.map((node) => ({ node })),
      pageInfo: { hasNextPage, endCursor: hasNextPage ? 'next' : null },
    } },
  };
}

function creatorRow(accountId) {
  return { node: { columns: [{ key: 'user', value: {
    __typename: 'CypherQueryResultNode', id: `user-${accountId}`,
    data: { __typename: 'AtlassianUser', id: `user-${accountId}`, accountId, name: 'N' },
  } }] } };
}

function creatorBody(accountIds, { hasNextPage = false } = {}) {
  return {
    data: { customQuery: {
      edges: accountIds.map(creatorRow),
      pageInfo: { hasNextPage, endCursor: hasNextPage ? 'next' : null },
    } },
  };
}

test('graph: the creator lookup uses the registered korca-pr-creator-v2 key and the proven customQuery shape', () => {
  assert.equal(PR_CREATOR_QUERY_KEY, '9426d89c-92e8-499d-8798-b27c2f14657b');
  const built = buildPrCreatorQuery();
  for (const fragment of [
    '$queryKey: String!, $queryParams: CypherRequestParams',
    'customQuery(queryKey: $queryKey, queryParams: $queryParams, first: 25)',
    'edges { node { columns { key value {',
    '... on CypherQueryResultNode { id data {',
    '... on AtlassianUser { id accountId name }',
    'pageInfo { hasNextPage endCursor }',
  ]) {
    assert.ok(built.includes(fragment), `product creator query drifted from: ${fragment}`);
  }
  assert.equal(built.match(/^\s*query\s+([A-Za-z0-9_]+)/)[1], 'korca_prCreator');
});

test('graph: the curated issue query and operation name retain the fixed API contract', () => {
  const builtIssue = buildIssuePullRequestsQuery(PR_USER_FRAGMENT);
  for (const fragment of [
    'query korca_issuePullRequests($issueAri: ID!)',
    'jiraWorkItemLinkedExternalPullRequests(id: $issueAri, first: 25)',
    'id title url status',
    'pageInfo { hasNextPage endCursor }',
    '... on AtlassianUser { id accountId name }',
    '... on ThirdPartyUser { id name }',
  ]) {
    assert.ok(builtIssue.includes(fragment), `product issue query drifted from: ${fragment}`);
  }
  assert.equal(builtIssue.match(/^\s*query\s+([A-Za-z0-9_]+)/)[1], 'korca_issuePullRequests');
  assert.equal(issueAri(CLOUD_ID, '20003'), `ari:cloud:jira:${CLOUD_ID}:issue/20003`);
});

test('graph: PR evidence IDs round-trip each PR, issue and creator contribution', () => {
  for (const [prId, issueKey, accountId, expected] of [
    ['pr-1', 'KORCA-3', 'acct-a', 'pr:pr-1@KORCA-3#acct-a'],
    ['pr-1', 'KORCA-3', 'acct-b', 'pr:pr-1@KORCA-3#acct-b'],
    ['ari:cloud:bitbucket::pull-request/repo@branch#7', 'KORCA-4', '123:abc-def',
      'pr:ari:cloud:bitbucket::pull-request/repo@branch#7@KORCA-4#123:abc-def'],
  ]) {
    assert.equal(prEvidenceId(prId, issueKey, accountId), expected);
    assert.deepEqual(parsePrEvidenceId(expected), { prId, issueKey, accountId });
    assert.deepEqual(parsePrEvidenceId(prEvidenceId(prId, issueKey, accountId)), { prId, issueKey, accountId });
  }
  for (const invalid of [null, {}, 'e1', 'pr:pr-1', 'pr:pr-1@KORCA-3',
    'pr:pr-1@KORCA-3#', 'pr:pr-1@#acct-a', 'pr:@KORCA-3#acct-a']) {
    assert.equal(parsePrEvidenceId(invalid), null);
  }
});

test('graph: the request carries the korca_prCreator operation name and the registered query variables', async () => {
  const client = fakeClient(() => creatorBody(['acct-z']));
  const result = await readPrCreators(client, 'pr-1');
  assert.equal(client.calls.length, 1);
  assert.equal(client.calls[0].opName, 'korca_prCreator');
  assert.deepEqual(client.calls[0].variables, {
    queryKey: PR_CREATOR_QUERY_KEY,
    queryParams: { prAri: 'pr-1' },
  });
  assert.deepEqual(result, { creatorAccountIds: ['acct-z'], truncated: false });
});

test('graph: the request carries the korca_issuePullRequests operation name and the issue ARI', async () => {
  const client = fakeClient(() => okBody([prNode()]));
  const { pulls } = await readIssuePullRequests(client, CLOUD_ID, { issueId: '20003', key: 'KORCA-3' });
  assert.equal(client.calls.length, 1);
  assert.equal(client.calls[0].opName, 'korca_issuePullRequests');
  assert.deepEqual(client.calls[0].variables, { issueAri: `ari:cloud:jira:${CLOUD_ID}:issue/20003` });
  assert.equal(pulls.length, 1);
});

test('graph: a co-authored PR credits each distinct creator and ignores unmapped rows', async () => {
  const client = fakeClient(() => ({
    data: { customQuery: {
      edges: [
        { node: { columns: [{ key: 'user', value: { __typename: 'CypherQueryResultNode', id: 'u1', data: { __typename: 'AtlassianUser', id: 'u1', accountId: 'acct-z', name: 'Z' } } }] } },
        { node: { columns: [{ key: 'user', value: { __typename: 'CypherQueryResultNode', id: 'u2', data: { __typename: 'AtlassianUser', id: 'u2', accountId: 'acct-z', name: 'Z' } } }] } },
        { node: { columns: [{ key: 'user', value: { __typename: 'CypherQueryResultNode', id: 'u3', data: { __typename: 'ThirdPartyUser', id: 'ext-1' } } }] } },
        { node: { columns: [{ key: 'other', value: { __typename: 'CypherQueryResultNode', id: 'u4', data: { __typename: 'AtlassianUser', id: 'u4', accountId: 'acct-w', name: 'W' } } }] } },
      ],
      pageInfo: { hasNextPage: false, endCursor: null },
    } },
  }));
  const result = await readPrCreators(client, 'pr-1');
  assert.deepEqual(result.creatorAccountIds, ['acct-z']);
});

test('graph: PR authors are discriminated as AtlassianUser vs ThirdPartyUser', () => {
  assert.deepEqual(
    normalizeAuthor({ __typename: 'AtlassianUser', id: 'a-1', accountId: 'acct-a', name: 'Alice' }),
    { kind: 'atlassian', accountId: 'acct-a', name: 'Alice' },
  );
  assert.deepEqual(
    normalizeAuthor({ __typename: 'ThirdPartyUser', id: 'ext-1', name: null }),
    { kind: 'thirdParty' },
  );
  assert.equal(normalizeAuthor(null), null);
});

test('graph: a ThirdPartyUser FieldUndefined schema falls back to the AtlassianUser-only fragment', async () => {
  const client = fakeClient(({ call }) => (call === 1
    ? { errors: [{ message: 'FieldUndefined: the field "ThirdPartyUser" is not in the schema' }] }
    : okBody([prNode({ author: { __typename: 'AtlassianUser', id: 'a-1', accountId: 'acct-a', name: 'Alice' } })])));
  const body = await graphRequestWithPrUsers(client, buildIssuePullRequestsQuery, { issueAri: 'ari' });
  assert.equal(client.calls.length, 2);
  assert.ok(client.calls[0].query.includes('ThirdPartyUser'));
  assert.ok(!client.calls[1].query.includes('ThirdPartyUser'));
  assert.ok(isThirdPartyUserFieldUndefined({ errors: [{ message: 'FieldUndefined ThirdPartyUser' }] }));
  assert.ok(!isThirdPartyUserFieldUndefined({ errors: [{ message: 'Something else' }] }));
  assert.ok(body.data);
});

test('graph: a creator lookup credits the creator account even when it is not a resolver (ADR-024)', async () => {
  const client = fakeClient(({ opName, variables }) => {
    if (opName === 'korca_issuePullRequests') {
      return variables.issueAri.endsWith('/20003')
        ? okBody([
          prNode({ id: 'pr-1', title: 'Fix reconnect', url: 'https://github.com/acme/app/pull/1', status: 'OPEN' }),
          prNode({ id: 'pr-2', title: 'Docs', url: 'u2', status: 'MERGED' }),
        ])
        : okBody([]);
    }
    return variables.queryParams.prAri === 'pr-2' ? creatorBody(['acct-z']) : creatorBody([]);
  });
  const result = await collectGraphEvidence(client, CLOUD_ID, [
    { issueId: '20003', key: 'KORCA-3', resolverAccountId: 'acct-a', similarity: 0.6, resolvedAt: '2026-01-10T10:00:00.000+0000' },
    { issueId: '20004', key: 'KORCA-4', resolverAccountId: 'acct-b', similarity: 0.5, resolvedAt: '2026-01-11T10:00:00.000+0000' },
  ]);
  assert.equal(result.prContext.status, 'ok');
  assert.equal(result.prContext.truncated, false);
  assert.equal(result.creatorLookups, 2);
  assert.equal(result.creatorsFound, 1);
  assert.equal(result.mappedAuthors, 1);
  assert.deepEqual(result.prContext.pulls, [
    { id: 'pr-1', title: 'Fix reconnect', url: 'https://github.com/acme/app/pull/1', status: 'OPEN',
      author: { kind: 'thirdParty' }, issueKey: 'KORCA-3' },
    { id: 'pr-2', title: 'Docs', url: 'u2', status: 'MERGED',
      author: { kind: 'thirdParty' }, issueKey: 'KORCA-3' },
  ]);
  assert.deepEqual(result.rankingInputs, [{
    kind: 'pr-author',
    evidenceId: 'pr:pr-2@KORCA-3#acct-z',
    accountId: 'acct-z',
    issueKey: 'KORCA-3',
    similarity: 0.6,
    resolvedAt: '2026-01-10T10:00:00.000+0000',
    title: 'Docs',
    status: 'MERGED',
  }]);
});

test('graph: no creator means no credit even when the issue side shows a mapped author', async () => {
  const mapped = { __typename: 'AtlassianUser', id: 'a-1', accountId: 'acct-a', name: 'Alice' };
  const client = fakeClient(({ opName }) => (
    opName === 'korca_issuePullRequests'
      ? okBody([prNode({ id: 'pr-1' }), prNode({ id: 'pr-2', author: mapped })])
      : creatorBody([])
  ));
  const result = await collectGraphEvidence(client, CLOUD_ID, [{
    issueId: '20003', key: 'KORCA-3', resolverAccountId: 'acct-a',
    similarity: 0.6, resolvedAt: '2026-01-10T10:00:00.000+0000',
  }]);
  assert.deepEqual(result.rankingInputs, []);
  assert.equal(result.mappedAuthors, 0);
  assert.equal(result.creatorsFound, 0);
});

test('graph: reviewers, createdBy-only and unknown PR identities never score (ADR-024)', async () => {
  const alice = { __typename: 'AtlassianUser', id: 'a-1', accountId: 'acct-a', name: 'Alice' };
  const bob = { __typename: 'AtlassianUser', id: 'a-2', accountId: 'acct-b', name: 'Bob' };
  const client = fakeClient(({ opName, variables }) => {
    if (opName === 'korca_issuePullRequests') {
      return okBody([
        prNode({ id: 'pr-1', author: null, createdBy: alice }),
        prNode({ id: 'pr-2', author: bob, reviewers: [alice], requestedReviewers: [alice] }),
        prNode({ id: 'pr-3', author: undefined, createdBy: undefined }),
      ]);
    }
    return variables.queryParams.prAri === 'pr-2' ? creatorBody(['acct-b']) : creatorBody([]);
  });
  const result = await collectGraphEvidence(client, CLOUD_ID, [{
    issueId: '20003', key: 'KORCA-3', resolverAccountId: 'acct-a',
    similarity: 0.6, resolvedAt: '2026-01-10T10:00:00.000+0000',
  }]);
  assert.deepEqual(result.rankingInputs.map(({ evidenceId, accountId }) => [evidenceId, accountId]), [
    ['pr:pr-2@KORCA-3#acct-b', 'acct-b'],
  ]);
  assert.deepEqual(result.prContext.pulls.map(({ id }) => id), ['pr-1', 'pr-2', 'pr-3']);
});

test('graph: all eligible PR supports are stored without pre-filter dedupe so alternate support survives (finding 4)', async () => {
  const client = fakeClient(({ opName, variables }) => {
    if (opName === 'korca_issuePullRequests') {
      return okBody(
        variables.issueAri.endsWith('/20003')
          ? [prNode({ id: 'pr-1' }), prNode({ id: 'pr-2' }), prNode({ id: 'pr-3' })]
          : [prNode({ id: 'pr-4' })],
      );
    }
    return creatorBody({
      'pr-1': ['acct-a'], 'pr-2': ['acct-a'], 'pr-3': ['acct-b'], 'pr-4': ['acct-a'],
    }[variables.queryParams.prAri] || []);
  });
  const result = await collectGraphEvidence(client, CLOUD_ID, [
    { issueId: '20003', key: 'KORCA-3', resolverAccountId: 'acct-a', similarity: 0.6, resolvedAt: '2026-01-10T10:00:00.000+0000' },
    { issueId: '20004', key: 'KORCA-4', resolverAccountId: 'acct-b', similarity: 0.5, resolvedAt: '2026-02-10T10:00:00.000+0000' },
  ]);
  assert.deepEqual(result.rankingInputs.map((input) => [input.evidenceId, input.accountId, input.issueKey]), [
    ['pr:pr-1@KORCA-3#acct-a', 'acct-a', 'KORCA-3'],
    ['pr:pr-2@KORCA-3#acct-a', 'acct-a', 'KORCA-3'],
    ['pr:pr-3@KORCA-3#acct-b', 'acct-b', 'KORCA-3'],
    ['pr:pr-4@KORCA-4#acct-a', 'acct-a', 'KORCA-4'],
  ]);
  assert.equal(result.creatorLookups, 4);
});

test('graph: a PR on an issue that duplicates another issue never scores (ADR-024)', async () => {
  const client = fakeClient(({ opName }) => (
    opName === 'korca_issuePullRequests' ? okBody([prNode()]) : creatorBody(['acct-a'])
  ));
  const result = await collectGraphEvidence(client, CLOUD_ID, [{
    issueId: '20003', key: 'KORCA-3', resolverAccountId: 'acct-a',
    similarity: 0.6, resolvedAt: '2026-01-10T10:00:00.000+0000',
    reason: 'duplicate',
  }]);
  assert.deepEqual(result.rankingInputs, []);
  assert.equal(result.mappedAuthors, 1);
  assert.deepEqual(result.prContext.pulls.map(({ id }) => id), ['pr-1']);
});

test('graph: pagination is bounded to one page per issue and per creator lookup and truncation is reported', async () => {
  const client = fakeClient(({ opName }) => (
    opName === 'korca_issuePullRequests'
      ? okBody([prNode()], { hasNextPage: true })
      : creatorBody(['acct-a'], { hasNextPage: true })
  ));
  const result = await collectGraphEvidence(client, CLOUD_ID, [{
    issueId: '20003', key: 'KORCA-3', resolverAccountId: 'acct-a',
  }]);
  assert.equal(client.calls.length, 2);
  assert.equal(result.prContext.status, 'ok');
  assert.equal(result.prContext.truncated, true);
});

test('graph: creator lookups are bounded to at most 10 distinct PR IDs per job', async () => {
  const client = fakeClient(({ opName, variables }) => {
    if (opName === 'korca_issuePullRequests') {
      const i = Number(variables.issueAri.split('/').pop()) - 20000;
      return okBody([prNode({ id: `pr-${i}-a` }), prNode({ id: `pr-${i}-b` }), prNode({ id: `pr-${i}-c` })]);
    }
    return creatorBody(['acct-z']);
  });
  const evidence = Array.from({ length: 7 }, (_, i) => ({
    issueId: `200${String(i).padStart(2, '0')}`,
    key: `KORCA-${i}`,
  }));
  evidence.push({ issueId: '20000', key: 'KORCA-0' });
  const result = await collectGraphEvidence(client, CLOUD_ID, evidence);
  const issueCalls = client.calls.filter(({ opName }) => opName === 'korca_issuePullRequests');
  const creatorCalls = client.calls.filter(({ opName }) => opName === 'korca_prCreator');
  assert.equal(issueCalls.length, MAX_PR_CONTEXT_ISSUES);
  assert.equal(creatorCalls.length, MAX_PR_CREATOR_LOOKUPS);
  assert.equal(new Set(issueCalls.map(({ variables }) => variables.issueAri)).size, MAX_PR_CONTEXT_ISSUES);
  assert.equal(new Set(creatorCalls.map(({ variables }) => variables.queryParams.prAri)).size, MAX_PR_CREATOR_LOOKUPS);
  assert.equal(result.creatorLookups, MAX_PR_CREATOR_LOOKUPS);
  assert.equal(result.rankingInputs.length, MAX_PR_CREATOR_LOOKUPS);
});

for (const [name, body] of [
  ['QUERY_NOT_FOUND', { errors: [{ message: 'QUERY_NOT_FOUND: 7654900f-1e9d-44e6-9df9-bbdd68f35a4b' }], data: {} }],
  ['GraphQL error', { errors: [{ message: 'permission denied' }], data: {} }],
  ['HTTP error', { __httpOk: false, errors: [{ message: 'boom' }] }],
  ['unparseable response', { data: {} }],
]) {
  test(`graph: a creator lookup ${name} degrades to no PR credit without failing the job`, async () => {
    const client = fakeClient(({ opName }) => (opName === 'korca_issuePullRequests' ? okBody([prNode()]) : body));
    const result = await collectGraphEvidence(client, CLOUD_ID, [{
      issueId: '20003', key: 'KORCA-3',
      similarity: 0.6, resolvedAt: '2026-01-10T10:00:00.000+0000',
    }]);
    assert.equal(result.prContext.status, 'ok');
    assert.deepEqual(result.prContext.pulls.map(({ id }) => id), ['pr-1']);
    assert.deepEqual(result.rankingInputs, []);
    assert.equal(result.mappedAuthors, 0);
    assert.equal(result.creatorsFound, 0);
    assert.ok(result.reason);
  });
}

for (const [name, body] of [
  ['HTTP error', { __httpOk: false, errors: [{ message: 'boom' }] }],
  ['GraphQL errors', { errors: [{ message: 'permission denied' }], data: {} }],
  ['unparseable response', { data: {} }],
]) {
  test(`graph: a ${name} on the issue read degrades to prContext unavailable without failing the job`, async () => {
    const client = fakeClient(() => body);
    const result = await collectGraphEvidence(client, CLOUD_ID, [{ issueId: '20003', key: 'KORCA-3' }]);
    assert.deepEqual(result, { prContext: { status: 'unavailable' }, rankingInputs: [], reason: result.reason });
  });
}

test('graph: a thrown transport error degrades to prContext unavailable', async () => {
  const client = { requestTeamworkGraph: async () => { throw new Error('network down'); } };
  const result = await collectGraphEvidence(client, CLOUD_ID, [{ issueId: '20003', key: 'KORCA-3' }]);
  assert.deepEqual(result, { prContext: { status: 'unavailable' }, rankingInputs: [], reason: result.reason });
});

test('graph: creator accountIds that would break the evidence ID (# or @) are rejected', async () => {
  const client = fakeClient(() => ({ data: { customQuery: { edges: [
    { node: { columns: [{ key: 'user', value: { data: { accountId: 'alice#dept' } } }] } },
    { node: { columns: [{ key: 'user', value: { data: { accountId: 'bob@x' } } }] } },
    { node: { columns: [{ key: 'user', value: { data: { accountId: '712020:ok-1' } } }] } },
  ] } } }));
  const creators = await readPrCreators(client, 'ari:cloud:graph::pull-request/x/1');
  assert.deepEqual(creators.creatorAccountIds, ['712020:ok-1']);
});

test('graph: the batch issue query aliases one curated field per issue with its own ARI variable', () => {
  const built = buildIssuePullRequestsBatchQuery(2, PR_USER_FRAGMENT);
  assert.equal(built.match(/^\s*query\s+([A-Za-z0-9_]+)/)[1], 'korca_issuePullRequestsBatch');
  for (const fragment of [
    '$ari0: ID!, $ari1: ID!',
    'i0: jiraWorkItemLinkedExternalPullRequests(id: $ari0, first: 25)',
    'i1: jiraWorkItemLinkedExternalPullRequests(id: $ari1, first: 25)',
    '... on ThirdPartyUser { id name }',
  ]) {
    assert.ok(built.includes(fragment), `batch issue query drifted from: ${fragment}`);
  }
});

test('graph: batch issue reads map each alias back to its issue in ONE request', async () => {
  const client = fakeClient(({ variables }) => {
    assert.deepEqual(Object.keys(variables).sort(), ['ari0', 'ari1']);
    return { data: {
      i0: { edges: [{ node: prNode({ id: 'pr-a' }) }], pageInfo: { hasNextPage: true, endCursor: 'x' } },
      i1: { edges: [{ node: prNode({ id: 'pr-b' }) }, { node: prNode({ id: 'pr-c' }) }], pageInfo: { hasNextPage: false } },
    } };
  });
  const results = await readIssuePullRequestsBatch(client, CLOUD_ID, [
    { issueId: '20003', key: 'KORCA-3' }, { issueId: '20004', key: 'KORCA-4' },
  ]);
  assert.equal(client.calls.length, 1);
  assert.equal(client.calls[0].variables.ari0, issueAri(CLOUD_ID, '20003'));
  assert.equal(client.calls[0].variables.ari1, issueAri(CLOUD_ID, '20004'));
  assert.deepEqual(results[0].pulls.map(({ id, issueKey }) => [id, issueKey]), [['pr-a', 'KORCA-3']]);
  assert.equal(results[0].truncated, true);
  assert.deepEqual(results[1].pulls.map(({ id, issueKey }) => [id, issueKey]), [['pr-b', 'KORCA-4'], ['pr-c', 'KORCA-4']]);
  assert.equal(results[1].truncated, false);
});

test('graph: a per-alias GraphQL error fails only that issue; a pathless error fails the chunk', async () => {
  const client = fakeClient(() => ({
    data: { i0: { edges: [{ node: prNode() }], pageInfo: { hasNextPage: false } }, i1: null },
    errors: [{ message: 'permission denied', path: ['i1', 'edges'] }],
  }));
  const results = await readIssuePullRequestsBatch(client, CLOUD_ID, [
    { issueId: '20003', key: 'KORCA-3' }, { issueId: '20004', key: 'KORCA-4' },
  ]);
  assert.deepEqual(results[0].pulls.map(({ id }) => id), ['pr-1']);
  assert.match(results[1].error.message, /GraphQL error/);
  const pathless = fakeClient(() => ({ data: {}, errors: [{ message: 'query too complex' }] }));
  await assert.rejects(() => readIssuePullRequestsBatch(pathless, CLOUD_ID, [
    { issueId: '20003', key: 'KORCA-3' }, { issueId: '20004', key: 'KORCA-4' },
  ]), /GraphQL error/);
});

test('graph: a missing alias connection is a per-issue parse failure, not a silent empty page', async () => {
  const client = fakeClient(() => ({ data: { i0: { edges: [], pageInfo: { hasNextPage: false } } } }));
  const results = await readIssuePullRequestsBatch(client, CLOUD_ID, [
    { issueId: '20003', key: 'KORCA-3' }, { issueId: '20004', key: 'KORCA-4' },
  ]);
  assert.deepEqual(results[0].pulls, []);
  assert.match(results[1].error.message, /could not be parsed/);
});

test('graph: the batch creator query aliases one customQuery per PR and maps creators back', async () => {
  const built = buildPrCreatorBatchQuery(2);
  assert.equal(built.match(/^\s*query\s+([A-Za-z0-9_]+)/)[1], 'korca_prCreatorBatch');
  assert.ok(built.includes('$queryKey: String!, $params0: CypherRequestParams, $params1: CypherRequestParams'));
  assert.ok(built.includes('c0: customQuery(queryKey: $queryKey, queryParams: $params0, first: 25)'));
  assert.ok(built.includes('c1: customQuery(queryKey: $queryKey, queryParams: $params1, first: 25)'));
  const client = fakeClient(({ variables }) => {
    assert.equal(variables.queryKey, PR_CREATOR_QUERY_KEY);
    assert.deepEqual(variables.params0, { prAri: 'pr-a' });
    assert.deepEqual(variables.params1, { prAri: 'pr-b' });
    return { data: {
      c0: { edges: [creatorRow('acct-a')], pageInfo: { hasNextPage: false } },
      c1: { edges: [creatorRow('acct-b'), creatorRow('acct-c')], pageInfo: { hasNextPage: true, endCursor: 'x' } },
    } };
  });
  const results = await readPrCreatorsBatch(client, ['pr-a', 'pr-b']);
  assert.equal(client.calls.length, 1);
  assert.deepEqual(results[0], { creatorAccountIds: ['acct-a'], truncated: false });
  assert.deepEqual(results[1], { creatorAccountIds: ['acct-b', 'acct-c'], truncated: true });
});

test('graph: a per-alias creator error fails only that PR', async () => {
  const client = fakeClient(() => ({
    data: { c0: { edges: [creatorRow('acct-a')], pageInfo: { hasNextPage: false } }, c1: null },
    errors: [{ message: 'QUERY_NOT_FOUND', path: ['c1'] }],
  }));
  const results = await readPrCreatorsBatch(client, ['pr-a', 'pr-b']);
  assert.deepEqual(results[0].creatorAccountIds, ['acct-a']);
  assert.match(results[1].error.message, /QUERY_NOT_FOUND/);
});

test('graph: the batch issue read keeps the ThirdPartyUser fragment fallback', async () => {
  const client = fakeClient(({ query, call }) => (call === 1 && query.includes('ThirdPartyUser')
    ? { errors: [{ message: 'FieldUndefined: ThirdPartyUser' }], data: {} }
    : { data: {
      i0: { edges: [{ node: prNode() }], pageInfo: { hasNextPage: false } },
      i1: { edges: [], pageInfo: { hasNextPage: false } },
    } }));
  const results = await readIssuePullRequestsBatch(client, CLOUD_ID, [
    { issueId: '20003', key: 'KORCA-3' }, { issueId: '20004', key: 'KORCA-4' },
  ]);
  assert.equal(client.calls.length, 2);
  assert.ok(!client.calls[1].query.includes('ThirdPartyUser'));
  assert.deepEqual(results[0].pulls.map(({ id }) => id), ['pr-1']);
});
