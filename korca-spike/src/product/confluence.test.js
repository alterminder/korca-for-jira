import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_DOC_PAGES, authorshipFromVersionHistory, buildDocSearchCql, buildPageAuthorshipQuery,
  collectDocEvidence, docEvidenceId, escapeCqlString, findSupersededPageIds, isSuperseded, pageAri,
  parseDocEvidenceId, readPageAuthorship, readPageAuthorshipBatch, readPageDetails, readPageDetailsBulk,
  searchDocPages,
} from './confluence.js';

const cloudId = 'cloud-1';
const issue = { summary: 'Redis reconnect timeout' };

test('doc evidence ids round-trip and malformed ids never parse', () => {
  assert.equal(docEvidenceId('1441960', 'acct-a'), 'doc:1441960#acct-a');
  assert.deepEqual(parseDocEvidenceId('doc:1441960#acct-a'), { pageId: '1441960', accountId: 'acct-a' });
  assert.deepEqual(parseDocEvidenceId('doc:1441960#712020:abc-def'), { pageId: '1441960', accountId: '712020:abc-def' });
  for (const bad of [null, 42, '', 'pr:pr-1@KORCA-3#acct-a', 'doc:', 'doc:1441960', 'doc:#acct-a', 'doc:1441960#']) {
    assert.equal(parseDocEvidenceId(bad), null);
  }
});

test('CQL terms are escaped and OR-joined; an empty term list is rejected', () => {
  assert.equal(escapeCqlString('a"b\\c'), 'a\\"b\\\\c');
  assert.equal(buildDocSearchCql({ terms: ['redis', 'reconnect'] }),
    'type = page AND (text ~ "redis" OR text ~ "reconnect")');
  assert.equal(buildDocSearchCql({ terms: ['say "hi"'] }), 'type = page AND (text ~ "say \\"hi\\"")');
  assert.throws(() => buildDocSearchCql({ terms: [] }), /term/i);
  assert.throws(() => buildDocSearchCql({}), /term/i);
});

test('superseded pages are excluded by title prefix or label, never by accident', () => {
  assert.equal(isSuperseded('[Superseded] Redis runbook'), true);
  assert.equal(isSuperseded('Redis runbook', ['superseded']), true);
  assert.equal(isSuperseded('Redis runbook', [{ name: 'superseded' }]), true);
  assert.equal(isSuperseded('Redis runbook', [{ name: 'runbook' }]), false);
  assert.equal(isSuperseded('Redis runbook'), false);
  assert.equal(isSuperseded(null, null), false);
});

test('the authorship query uses the curated connections under the korca_ operation convention', () => {
  const query = buildPageAuthorshipQuery();
  assert.match(query, /^query korca_pageAuthorship\(\$pageAri: ID!\)/);
  assert.match(query, /confluencePageCreator\(id: \$pageAri/);
  assert.match(query, /confluencePageContributors\(id: \$pageAri/);
  assert.equal(pageAri(cloudId, '1441960'), 'ari:cloud:confluence:cloud-1:page/1441960');
});

test('version-history fallback: authorId is the creator, other distinct version authors are contributors', () => {
  const details = {
    authorId: 'acct-a',
    versions: [
      { number: 3, authorId: 'acct-c' },
      { number: 1, authorId: 'acct-a' },
      { number: 2, authorId: 'acct-b' },
      { number: 4, authorId: 'acct-b' },
      { number: 5, authorId: '-1' },
      { number: 6, authorId: 'bad id!' },
    ],
  };
  assert.deepEqual(authorshipFromVersionHistory(details), {
    creatorAccountIds: ['acct-a'], contributorAccountIds: ['acct-b', 'acct-c'],
  });
  assert.deepEqual(authorshipFromVersionHistory({ authorId: null, versions: details.versions }), {
    creatorAccountIds: ['acct-a'], contributorAccountIds: ['acct-b', 'acct-c'],
  });
  assert.deepEqual(authorshipFromVersionHistory({ authorId: null, versions: [] }), {
    creatorAccountIds: [], contributorAccountIds: [],
  });
});

test('an incomplete version window never guesses the creator: editors stay contributors', () => {
  const window = [{ number: 99, authorId: 'acct-x' }, { number: 97, authorId: 'acct-y' }, { number: 98, authorId: 'acct-x' }];
  assert.deepEqual(authorshipFromVersionHistory({ authorId: null, versions: window }), {
    creatorAccountIds: [], contributorAccountIds: ['acct-y', 'acct-x'],
  });
  assert.deepEqual(authorshipFromVersionHistory({ authorId: 'acct-a', versions: window }), {
    creatorAccountIds: ['acct-a'], contributorAccountIds: ['acct-y', 'acct-x'],
  });
  assert.deepEqual(authorshipFromVersionHistory({ authorId: '-1', versions: [{ number: 1, authorId: 'bad id!' }, ...window] }), {
    creatorAccountIds: [], contributorAccountIds: ['acct-y', 'acct-x'],
  });
});

const searchBody = (ids, over = {}) => ({
  results: ids.map((id) => ({ content: { id, title: `Page ${id}` },
    url: `/spaces/KORCADOCS/pages/${id}`, lastModified: '2026-11-01T00:00:00.000Z' })),
  totalSize: ids.length, _links: { base: 'https://korca.atlassian.net/wiki' }, ...over,
});
const detailsBody = (id, over = {}) => ({
  id, title: 'Redis reconnect runbook', authorId: 'acct-a',
  version: { createdAt: '2026-11-17T00:00:00.000Z', number: 3 },
  labels: { results: [] },
  versions: { results: [{ number: 1, authorId: 'acct-a' }, { number: 2, authorId: 'acct-b' }, { number: 3, authorId: 'acct-a' }] },
  _links: { base: 'https://korca.atlassian.net/wiki', webui: `/spaces/KORCADOCS/pages/${id}` },
  ...over,
});

function fakeClient({ search, details = {}, authorship = {}, failAuthorship = false, malformedAuthorship = false, failDetails = [], supersededSearch, failLabelCheck = false } = {}) {
  const calls = { search: [], details: [], graph: [] };
  return {
    calls,
    requestConfluence: async (path) => {
      const url = new URL(path.value, 'https://korca.atlassian.net');
      if (url.pathname === '/wiki/rest/api/search') {
        calls.search.push(url);
        if (url.searchParams.get('cql').startsWith('type = page AND label = ')) {
          if (failLabelCheck) return { ok: false, status: 503 };
          return { ok: true, json: async () => supersededSearch ?? { results: [], totalSize: 0, _links: {} } };
        }
        if (!search) return { ok: false, status: 503 };
        return { ok: true, json: async () => search };
      }
      const pageId = url.pathname.split('/').pop();
      calls.details.push(pageId);
      if (failDetails.includes(pageId) || !details[pageId]) return { ok: false, status: 404 };
      return { ok: true, json: async () => details[pageId] };
    },
    requestTeamworkGraph: async (query, variables, opName) => {
      calls.graph.push({ query, variables, opName });
      const pageId = variables.pageAri.split('/').pop();
      if (malformedAuthorship) return { ok: true, json: async () => ({ data: { confluencePageCreator: { edges: [] } } }) };
      if (failAuthorship || !authorship[pageId]) {
        return { ok: true, json: async () => ({ errors: [{ message: 'denied' }], data: {} }) };
      }
      const connection = (ids) => ({
        edges: ids.map((accountId) => ({ node: { __typename: 'AtlassianUser', id: `u-${accountId}`, accountId, name: 'N' } })),
        pageInfo: { hasNextPage: false, endCursor: null },
      });
      return { ok: true, json: async () => ({ data: {
        confluencePageCreator: connection(authorship[pageId].creators || []),
        confluencePageContributors: connection(authorship[pageId].contributors || []),
      } }) };
    },
  };
}

test('searchDocPages parses one bounded page, builds absolute urls and flags truncation', async () => {
  const client = fakeClient({ search: searchBody(['1441960']) });
  const { pages, truncated } = await searchDocPages(client, ['redis', 'reconnect']);
  assert.deepEqual(pages, [{ pageId: '1441960', title: 'Page 1441960',
    url: 'https://korca.atlassian.net/wiki/spaces/KORCADOCS/pages/1441960', lastModified: '2026-11-01T00:00:00.000Z' }]);
  assert.equal(truncated, false);
  const url = client.calls.search[0];
  assert.equal(url.searchParams.get('limit'), String(MAX_DOC_PAGES));
  assert.equal(url.searchParams.get('cql'), 'type = page AND (text ~ "redis" OR text ~ "reconnect")');
  const more = await searchDocPages(fakeClient({ search: searchBody(['1'], { _links: { base: 'b', next: '/next' } }) }), ['redis']);
  assert.equal(more.truncated, true);
  const bigger = await searchDocPages(fakeClient({ search: searchBody(['1'], { totalSize: 5 }) }), ['redis']);
  assert.equal(bigger.truncated, true);
  await assert.rejects(searchDocPages(fakeClient({}), ['redis']), /503/);
  await assert.rejects(searchDocPages(fakeClient({ search: { results: null } }), ['redis']), /parsed/);
});

test('readPageDetails parses metadata, labels and versions; HTTP and shape errors throw', async () => {
  const client = fakeClient({ details: { 1441960: detailsBody('1441960', { labels: { results: [{ name: 'runbook' }] } }) } });
  const details = await readPageDetails(client, '1441960');
  assert.equal(details.title, 'Redis reconnect runbook');
  assert.equal(details.authorId, 'acct-a');
  assert.equal(details.modifiedAt, '2026-11-17T00:00:00.000Z');
  assert.deepEqual(details.labels, ['runbook']);
  assert.equal(details.url, 'https://korca.atlassian.net/wiki/spaces/KORCADOCS/pages/1441960');
  assert.equal(details.versions.length, 3);
  await assert.rejects(readPageDetails(fakeClient({}), '1441960'), /404/);
  await assert.rejects(readPageDetails(fakeClient({ details: { 1441960: { id: '1441960' } } }), '1441960'), /parsed/);
});

test('readPageAuthorship keeps only valid distinct accountIds and reports truncation', async () => {
  const client = fakeClient({ authorship: { 1441960: { creators: ['acct-a', 'acct-a', '-1', 'bad id!'], contributors: ['acct-b'] } } });
  const authorship = await readPageAuthorship(client, cloudId, '1441960');
  assert.deepEqual(authorship.creatorAccountIds, ['acct-a']);
  assert.deepEqual(authorship.contributorAccountIds, ['acct-b']);
  assert.equal(authorship.truncated, false);
  assert.equal(client.calls.graph[0].opName, 'korca_pageAuthorship');
  assert.equal(client.calls.graph[0].variables.pageAri, 'ari:cloud:confluence:cloud-1:page/1441960');
  await assert.rejects(readPageAuthorship(fakeClient({ failAuthorship: true }), cloudId, '1441960'), /denied/);
  await assert.rejects(readPageAuthorship(fakeClient({ malformedAuthorship: true }), cloudId, '1441960'), /parsed/);
});

test('collectDocEvidence credits the creator once and each other contributor once, with title similarity', async () => {
  const client = fakeClient({
    search: searchBody(['1441960']),
    details: { 1441960: detailsBody('1441960') },
    authorship: { 1441960: { creators: ['acct-a'], contributors: ['acct-a', 'acct-b', 'acct-b'] } },
  });
  const result = await collectDocEvidence(client, cloudId, issue);
  assert.equal(result.pages, 1);
  assert.equal(result.source, 'twg');
  assert.equal(result.reason, null);
  assert.equal(result.truncated, false);
  assert.deepEqual(result.rankingInputs, [
    { kind: 'doc-author', evidenceId: 'doc:1441960#acct-a', accountId: 'acct-a', role: 'creator',
      pageId: '1441960', title: 'Redis reconnect runbook',
      url: 'https://korca.atlassian.net/wiki/spaces/KORCADOCS/pages/1441960',
      similarity: 0.5, modifiedAt: '2026-11-17T00:00:00.000Z' },
    { kind: 'doc-author', evidenceId: 'doc:1441960#acct-b', accountId: 'acct-b', role: 'contributor',
      pageId: '1441960', title: 'Redis reconnect runbook',
      url: 'https://korca.atlassian.net/wiki/spaces/KORCADOCS/pages/1441960',
      similarity: 0.5, modifiedAt: '2026-11-17T00:00:00.000Z' },
  ]);
});

test('collectDocEvidence never reads authorship for superseded pages (title or label)', async () => {
  for (const over of [{ title: '[Superseded] Redis reconnect runbook' }, { labels: { results: [{ name: 'superseded' }] } }]) {
    const client = fakeClient({
      search: searchBody(['1441960']),
      details: { 1441960: detailsBody('1441960', over) },
      authorship: { 1441960: { creators: ['acct-a'], contributors: [] } },
    });
    const result = await collectDocEvidence(client, cloudId, issue);
    assert.deepEqual(result.rankingInputs, []);
    assert.equal(result.pages, 0);
    assert.equal(result.source, null);
    assert.equal(client.calls.graph.length, 0);
  }
});

test('collectDocEvidence falls back to version history when a page TWG read fails, and logs the source', async () => {
  const client = fakeClient({
    search: searchBody(['1441960']),
    details: { 1441960: detailsBody('1441960') },
    failAuthorship: true,
  });
  const result = await collectDocEvidence(client, cloudId, issue);
  assert.equal(result.source, 'version-history');
  assert.match(result.reason, /denied/);
  assert.deepEqual(result.rankingInputs.map(({ accountId, role }) => [accountId, role]),
    [['acct-a', 'creator'], ['acct-b', 'contributor']]);
});

test('collectDocEvidence degrades to no doc credit on search failure and skips unreadable pages', async () => {
  const noSearch = await collectDocEvidence(fakeClient({}), cloudId, issue);
  assert.deepEqual(noSearch.rankingInputs, []);
  assert.equal(noSearch.pages, 0);
  assert.match(noSearch.reason, /503/);
  const client = fakeClient({
    search: searchBody(['1', '2']),
    details: { 2: detailsBody('2') },
    authorship: { 2: { creators: ['acct-a'], contributors: [] } },
    failDetails: ['1'],
  });
  const partial = await collectDocEvidence(client, cloudId, issue);
  assert.equal(partial.pages, 1);
  assert.deepEqual(partial.rankingInputs.map(({ pageId }) => pageId), ['2']);
  assert.match(partial.reason, /404/);
  const noTerms = await collectDocEvidence(fakeClient({}), cloudId, { summary: '' });
  assert.deepEqual(noTerms, { rankingInputs: [], pages: 0, source: null, reason: null, truncated: false });
});

test('a noise page author keeps the true title and low similarity: credit stays transparent', async () => {
  const client = fakeClient({
    search: searchBody(['1474700']),
    details: { 1474700: detailsBody('1474700', { title: 'Redis party planning' }) },
    authorship: { 1474700: { creators: ['acct-noise'], contributors: [] } },
  });
  const result = await collectDocEvidence(client, cloudId, issue);
  assert.equal(result.rankingInputs.length, 1);
  assert.equal(result.rankingInputs[0].title, 'Redis party planning');
  assert.equal(result.rankingInputs[0].similarity, 0.2);
});

test('collectDocEvidence propagates search truncation', async () => {
  const client = fakeClient({
    search: searchBody(['1441960'], { _links: { base: 'https://korca.atlassian.net/wiki', next: '/next' } }),
    details: { 1441960: detailsBody('1441960') },
    authorship: { 1441960: { creators: ['acct-a'], contributors: [] } },
  });
  const result = await collectDocEvidence(client, cloudId, issue);
  assert.equal(result.truncated, true);
});
test('findSupersededPageIds runs one exact bounded CQL batch and refuses incomplete answers', async () => {
  const client = fakeClient({ supersededSearch: searchBody(['1441960']) });
  const ids = await findSupersededPageIds(client, ['1441960', '1474700']);
  assert.deepEqual([...ids], ['1441960']);
  const url = client.calls.search[0];
  assert.equal(url.searchParams.get('cql'), 'type = page AND label = "superseded" AND id in ("1441960", "1474700")');
  assert.equal(url.searchParams.get('limit'), '3');
  assert.deepEqual([...await findSupersededPageIds(client, [])], []);
  await assert.rejects(findSupersededPageIds(fakeClient({ failLabelCheck: true }), ['1441960']), /503/);
  await assert.rejects(findSupersededPageIds(
    fakeClient({ supersededSearch: { ...searchBody([]), _links: { next: '/more' } } }), ['1441960']), /complete/);
  await assert.rejects(findSupersededPageIds(
    fakeClient({ supersededSearch: { ...searchBody([]), totalSize: 9 } }), ['1441960']), /complete/);
});

test('a superseded label beyond the 50-label window is caught by the exact CQL batch', async () => {
  const client = fakeClient({
    search: searchBody(['1441960']),
    details: { 1441960: detailsBody('1441960', { labels: { results: [{ name: 'runbook' }], meta: { hasMore: true } } }) },
    authorship: { 1441960: { creators: ['acct-a'], contributors: [] } },
    supersededSearch: searchBody(['1441960']),
  });
  const result = await collectDocEvidence(client, cloudId, issue);
  assert.deepEqual(result.rankingInputs, []);
  assert.equal(result.pages, 0);
  assert.equal(result.source, null);
  assert.equal(client.calls.graph.length, 0);
  assert.ok(client.calls.search.some((url) => url.searchParams.get('cql')
    === 'type = page AND label = "superseded" AND id in ("1441960")'));
});

test('an unestablished superseded-label status gives no doc credit at all', async () => {
  const failed = await collectDocEvidence(fakeClient({
    search: searchBody(['1441960']),
    details: { 1441960: detailsBody('1441960') },
    authorship: { 1441960: { creators: ['acct-a'], contributors: [] } },
    failLabelCheck: true,
  }), cloudId, issue);
  assert.deepEqual(failed.rankingInputs, []);
  assert.equal(failed.pages, 0);
  assert.match(failed.reason, /503/);
  const truncated = await collectDocEvidence(fakeClient({
    search: searchBody(['1441960']),
    supersededSearch: { ...searchBody([]), _links: { next: '/more' } },
  }), cloudId, issue);
  assert.deepEqual(truncated.rankingInputs, []);
  assert.match(truncated.reason, /complete/);
});

test('a version-97 fallback window credits verified editors only, never a guessed creator', async () => {
  const client = fakeClient({
    search: searchBody(['1441960']),
    details: { 1441960: detailsBody('1441960', {
      authorId: null,
      versions: { results: [{ number: 97, authorId: 'acct-y' }, { number: 98, authorId: 'acct-x' }] },
    }) },
    failAuthorship: true,
  });
  const result = await collectDocEvidence(client, cloudId, issue);
  assert.equal(result.source, 'version-history');
  assert.deepEqual(result.rankingInputs.map(({ accountId, role }) => [accountId, role]),
    [['acct-y', 'contributor'], ['acct-x', 'contributor']]);
});

test('confluence: readPageDetailsBulk reads every page in ONE v2 multi-get and maps metadata', async () => {
  const calls = [];
  const client = { requestConfluence: async (path) => {
    const url = new URL(path.value, 'https://korca.atlassian.net');
    calls.push(url);
    return { ok: true, json: async () => ({
      results: [detailsBody('100'), detailsBody('200')],
      _links: { base: 'https://korca.atlassian.net/wiki' },
    }) };
  } };
  const byId = await readPageDetailsBulk(client, ['100', '200']);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].pathname, '/wiki/api/v2/pages');
  assert.equal(calls[0].searchParams.get('id'), '100,200');
  assert.equal(calls[0].searchParams.get('limit'), '2');
  assert.deepEqual([...byId.keys()], ['100', '200']);
  assert.equal(byId.get('100').title, 'Redis reconnect runbook');
  assert.equal(byId.get('200').url, 'https://korca.atlassian.net/wiki/spaces/KORCADOCS/pages/200');
  assert.equal(byId.get('100').modifiedAt, '2026-11-17T00:00:00.000Z');
});

test('confluence: a bulk read missing a requested page, a next link, or HTTP failure throws (never guesses)', async () => {
  const missing = { requestConfluence: async () => ({ ok: true, json: async () => ({ results: [detailsBody('100')], _links: {} }) }) };
  await assert.rejects(readPageDetailsBulk(missing, ['100', '200']), /incomplete/);
  const next = { requestConfluence: async () => ({ ok: true, json: async () => ({ results: [detailsBody('100'), detailsBody('200')], _links: { next: '/more' } }) }) };
  await assert.rejects(readPageDetailsBulk(next, ['100', '200']), /parsed/);
  const http = { requestConfluence: async () => ({ ok: false, status: 503 }) };
  await assert.rejects(readPageDetailsBulk(http, ['100']), /503/);
  assert.deepEqual(await readPageDetailsBulk({ requestConfluence: async () => assert.fail('no read') }, []), new Map());
});

test('confluence: the authorship batch aliases creator and contributors per page and maps them back', async () => {
  const calls = [];
  const client = { requestTeamworkGraph: async (query, variables, opName) => {
    calls.push({ query, variables, opName });
    const conn = (ids) => ({ edges: ids.map((accountId) => ({ node: { accountId } })), pageInfo: { hasNextPage: false } });
    return { ok: true, json: async () => ({ data: {
      c0: conn(['acct-a']), t0: conn(['acct-b']),
      c1: conn(['acct-c']), t1: conn(['acct-d', 'acct-e']),
    } }) };
  } };
  const results = await readPageAuthorshipBatch(client, cloudId, ['100', '200']);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].opName, 'korca_pageAuthorshipBatch');
  assert.equal(calls[0].variables.pageAri0, pageAri(cloudId, '100'));
  assert.equal(calls[0].variables.pageAri1, pageAri(cloudId, '200'));
  assert.deepEqual(results[0], { creatorAccountIds: ['acct-a'], contributorAccountIds: ['acct-b'], truncated: false });
  assert.deepEqual(results[1].contributorAccountIds, ['acct-d', 'acct-e']);
});

test('confluence: a per-alias authorship error fails only that page', async () => {
  const client = { requestTeamworkGraph: async () => ({ ok: true, json: async () => ({
    data: { c0: { edges: [{ node: { accountId: 'acct-a' } }], pageInfo: { hasNextPage: false } },
      t0: { edges: [], pageInfo: { hasNextPage: false } }, c1: null, t1: null },
    errors: [{ message: 'denied', path: ['c1'] }],
  }) }) };
  const results = await readPageAuthorshipBatch(client, cloudId, ['100', '200']);
  assert.deepEqual(results[0].creatorAccountIds, ['acct-a']);
  assert.match(results[1].error.message, /GraphQL error/);
});

test('T8f: collectTopicDocEvidence retries authorship on rate-limit/complexity errors with back-off, never on denials', async () => {
  const base = fakeClient({
    search: searchBody(['1441960']),
    details: { 1441960: detailsBody('1441960') },
    authorship: { 1441960: { creators: ['acct-a'], contributors: [] } },
  });
  const topicSearch = base.requestConfluence;
  base.requestConfluence = async (path) => {
    const url = new URL(path.value, 'https://korca.atlassian.net');
    if (url.searchParams.get('cql') === 'type = page AND label = "korca-topic-redis"') {
      return { ok: true, json: async () => searchBody(['1441960']) };
    }
    return topicSearch(path);
  };
  let failures = 2;
  const client = {
    ...base,
    requestTeamworkGraph: async (query, variables, opName) => {
      if (failures > 0) {
        failures -= 1;
        return { ok: true, json: async () => ({ errors: [{ message: 'Rate limit exceeded for query complexity' }], data: {} }) };
      }
      return base.requestTeamworkGraph(query, variables, opName);
    },
  };
  const { collectTopicDocEvidence } = await import('./confluence.js');
  const result = await collectTopicDocEvidence(client, cloudId, 'redis');
  assert.equal(result.source, 'twg', 'load-ceiling failures are retried, not fallen back to version history');
  assert.equal(result.reason, null);
  assert.deepEqual(result.rankingInputs.map((i) => i.accountId), ['acct-a']);

  const denied = fakeClient({
    search: searchBody(['1441960']),
    details: { 1441960: detailsBody('1441960') },
    failAuthorship: true,
  });
  const deniedSearch = denied.requestConfluence;
  denied.requestConfluence = async (path) => {
    const url = new URL(path.value, 'https://korca.atlassian.net');
    if (url.searchParams.get('cql') === 'type = page AND label = "korca-topic-redis"') {
      return { ok: true, json: async () => searchBody(['1441960']) };
    }
    return deniedSearch(path);
  };
  const before = denied.calls.graph.length;
  const fallback = await collectTopicDocEvidence(denied, cloudId, 'redis');
  assert.equal(fallback.source, 'version-history');
  assert.equal(denied.calls.graph.length - before, 1, 'a denial is decided once, never retried');
});
