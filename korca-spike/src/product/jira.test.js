import test from 'node:test';
import assert from 'node:assert/strict';
import api from '@forge/api';
import { similarity } from './rank.js';
import {
  buildSimilarIssuesJql, collectJiraEvidence, collectLabelEvidence, displayNamesFor, evidenceFromHit, extractKeywords, extractResolverEntry,
  filterAssignableAccounts, readIssue, searchWordsForTerms,
} from './jira.js';

api.asUser ||= api.default.asUser;

const DONE_STATUS_IDS = ['31', '41'];

function changelogEntry({ id, created, accountId, from, to }) {
  return {
    id,
    created,
    author: accountId ? { accountId, displayName: `User ${accountId}`, active: true } : undefined,
    items: [
      {
        field: 'status',
        fieldId: 'status',
        from,
        fromString: from === '31' ? 'Done' : 'In Progress',
        to,
        toString: to === '31' ? 'Done' : 'In Progress',
      },
    ],
  };
}

test('keyword extraction lowercases, drops stopwords, numbers and seed tokens, and caps terms', () => {
  assert.deepEqual(
    extractKeywords('[Korca synthetic seed] Redis client reconnect storm after deployment 2'),
    ['redis', 'client', 'reconnect', 'storm', 'deployment'],
  );
  assert.deepEqual(extractKeywords('Payment retries create duplicate ledger lines'), [
    'payment', 'retries', 'create', 'duplicate', 'ledger', 'lines',
  ]);
  assert.deepEqual(
    extractKeywords('alpha 123 beta alpha gamma delta epsilon zeta eta theta'),
    ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta'],
  );
  assert.deepEqual(extractKeywords('The and of seed'), []);
  assert.deepEqual(extractKeywords(''), []);
});

test('done-actor extraction: the last done transition wins over earlier ones', () => {
  const entries = [
    changelogEntry({ id: '1001', created: '2026-01-10T10:00:00.000+0000', accountId: 'acct-first', from: '1', to: '31' }),
    changelogEntry({ id: '1002', created: '2026-01-11T10:00:00.000+0000', accountId: 'acct-other', from: '31', to: '1' }),
  ];
  const isDone = (id) => DONE_STATUS_IDS.includes(String(id));
  assert.deepEqual(extractResolverEntry(entries, isDone), {
    accountId: 'acct-first',
    resolvedAt: '2026-01-10T10:00:00.000+0000',
    entryId: '1001',
  });
});

test('done-actor extraction: reopen then re-done credits the later actor', () => {
  const entries = [
    changelogEntry({ id: '1001', created: '2026-01-10T10:00:00.000+0000', accountId: 'acct-first', from: '1', to: '31' }),
    changelogEntry({ id: '1002', created: '2026-01-11T10:00:00.000+0000', accountId: 'acct-first', from: '31', to: '1' }),
    changelogEntry({ id: '1003', created: '2026-01-12T10:00:00.000+0000', accountId: 'acct-later', from: '1', to: '41' }),
  ];
  const isDone = (id) => DONE_STATUS_IDS.includes(String(id));
  assert.deepEqual(extractResolverEntry(entries, isDone), {
    accountId: 'acct-later',
    resolvedAt: '2026-01-12T10:00:00.000+0000',
    entryId: '1003',
  });
});

test('done-actor extraction: an unidentifiable done actor yields no credit', () => {
  const isDone = (id) => DONE_STATUS_IDS.includes(String(id));
  assert.equal(extractResolverEntry([
    changelogEntry({ id: '1001', created: '2026-01-10T10:00:00.000+0000', accountId: null, from: '1', to: '31' }),
  ], isDone), null);
  assert.equal(extractResolverEntry([
    changelogEntry({ id: '1001', created: '2026-01-10T10:00:00.000+0000', accountId: 'acct-x', from: '1', to: '2' }),
  ], isDone), null);
  assert.equal(extractResolverEntry([], isDone), null);
  const byName = extractResolverEntry([
    changelogEntry({ id: '1001', created: '2026-01-10T10:00:00.000+0000', accountId: 'acct-x', from: '1', to: '2' }),
  ], (id) => String(id) === '2');
  assert.equal(byName.accountId, 'acct-x');
});

test('the similar-issue JQL is bounded and escapes quotes and Lucene reserved characters in terms', () => {
  const jql = buildSimilarIssuesJql({
    projectKey: 'KORCA',
    newKey: 'KORCA-27',
    terms: ['redis', 're"try', 'back\\slash'],
  });
  assert.equal(
    jql,
    'project = KORCA AND statusCategory = Done AND key != KORCA-27'
    + ' AND (summary ~ "redis" OR summary ~ "re\\"try" OR summary ~ "back\\\\\\\\slash")'
    + ' ORDER BY resolutiondate DESC',
  );
  assert.throws(() => buildSimilarIssuesJql({ projectKey: 'KORCA', newKey: 'KORCA-27', terms: [] }), /term/);
});

test('collection sends real words to Jira: family expansion, never stems', async () => {
  const client = jiraClient({ hits: [] });
  await collectJiraEvidence(client, { ...issue, summary: 'Caches CASES Databases BURSTS Policies Status' });
  const search = client.requests.find(({ url }) => url.pathname.endsWith('/search/jql'));
  assert.equal(JSON.parse(search.options.body).jql,
    'project = KORCA AND statusCategory = Done AND key != KORCA-27'
    + ' AND (summary ~ "caches" OR summary ~ "cases"'
    + ' OR summary ~ "databases" OR summary ~ "database" OR summary ~ "db"'
    + ' OR summary ~ "bursts" OR summary ~ "policies"'
    + ' OR summary ~ "status") ORDER BY resolutiondate DESC');
});

const issue = { key: 'KORCA-27', projectKey: 'KORCA', summary: 'Redis reconnect' };
const hit = (key) => ({ key, fields: { summary: 'Redis reconnect' } });
const history = (total, doneEntries = {}) => Array.from({ length: total }, (_, i) => (
  changelogEntry({
    id: String(i), created: '2026-11-17T00:00:00Z', accountId: `acct-${i}`,
    from: '1', to: '2', ...doneEntries[i],
  })
));

function jiraClient({ hits = [hit('KORCA-3')], histories = {}, assignable = [] } = {}) {
  const requests = [];
  let active = 0;
  let maxActive = 0;
  return {
    requests,
    maxActive: () => maxActive,
    async requestJira(path, options) {
      const url = new URL(path.value, 'https://korca.atlassian.net');
      requests.push({ url, options });
      let body;
      if (url.pathname === '/rest/api/3/search/jql') {
        body = { issues: hits, isLast: true };
      } else if (url.pathname === '/rest/api/3/status') {
        body = DONE_STATUS_IDS.map((id) => ({ id, statusCategory: { key: 'done' } }));
      } else if (url.pathname === '/rest/api/3/user/assignable/search') {
        const accountId = url.searchParams.get('accountId');
        body = assignable.includes(accountId) ? [{ accountId }] : [];
      } else if (url.pathname.endsWith('/changelog')) {
        const key = url.pathname.split('/').at(-2);
        const configured = histories[key] || [];
        const startAt = Number(url.searchParams.get('startAt'));
        const entries = typeof configured === 'function' ? configured(startAt) : configured;
        const maxResults = Number(url.searchParams.get('maxResults'));
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setImmediate(resolve));
        active -= 1;
        body = {
          startAt, maxResults, total: entries.length,
          isLast: startAt + maxResults >= entries.length,
          values: entries.slice(startAt, startAt + maxResults),
        };
      } else if (url.pathname === '/rest/api/3/issue/10073') {
        body = { id: '10073', key: issue.key, fields: { summary: issue.summary, project: { key: issue.projectKey } } };
      } else {
        throw new Error(`Unexpected Jira route ${url.pathname}`);
      }
      return { ok: true, json: async () => body };
    },
  };
}

test('collection: the last page re-resolution credits the later actor, not the oldest done move', async () => {
  const client = jiraClient({ histories: {
    'KORCA-3': history(600, { 0: { to: '31', accountId: 'acct-first' }, 599: { to: '41', accountId: 'acct-later' } }),
  } });
  const batch = await collectJiraEvidence(client, issue);
  assert.equal(batch.evidence[0].resolverAccountId, 'acct-later');
  assert.equal(batch.rankingInputs[0].resolverAccountId, 'acct-later');
});

test('collection: history growth from 500 to 502 re-seeks the tail and credits the later actor', async () => {
  const entries = history(502, {
    499: { to: '31', accountId: 'acct-earlier' },
    500: { from: '31', to: '1' },
    501: { to: '41', accountId: 'acct-later' },
  });
  const client = jiraClient({ histories: { 'KORCA-3': (startAt) => startAt === 0 ? entries.slice(0, 500) : entries } });
  const batch = await collectJiraEvidence(client, issue);
  assert.equal(batch.rankingInputs[0]?.resolverAccountId, 'acct-later');
  assert.equal(client.requests.filter(({ url }) => url.pathname.endsWith('/changelog')).length, 3);
});

test('collection: a tail that keeps growing exhausts the budget without resolver credit', async () => {
  let reads = 0;
  const client = jiraClient({ histories: { 'KORCA-3': () => {
    reads += 1;
    return history(498 + reads * 2, { 499: { to: '31', accountId: 'acct-earlier' } });
  } } });
  const batch = await collectJiraEvidence(client, issue);
  assert.deepEqual(batch.rankingInputs, []);
  assert.equal(batch.evidence[0].resolverAccountId, null);
  assert.equal(batch.evidence[0].truncated, true);
  assert.equal(reads, 3);
});

test('collection: only outward duplicate links exclude resolver credit while retaining evidence', async () => {
  const duplicate = { id: '1000', name: 'Duplicate', inward: 'is duplicated by', outward: 'duplicates' };
  const hits = [
    { ...hit('KORCA-3'), fields: { summary: 'Reconnect bursts', issuelinks: [{ type: duplicate, outwardIssue: { key: 'KORCA-4' } }] } },
    { ...hit('KORCA-4'), fields: { summary: 'Reconnect burst', issuelinks: [{ type: duplicate, inwardIssue: { key: 'KORCA-3' } }] } },
    { ...hit('KORCA-5'), fields: { summary: 'Reconnect burst', issuelinks: [{ type: { name: 'Relates', outward: 'relates to' }, outwardIssue: { key: 'KORCA-4' } }] } },
  ];
  const client = jiraClient({ hits, histories: Object.fromEntries(hits.map(({ key }) => [key, history(1, { 0: { to: '31' } })])) });
  const batch = await collectJiraEvidence(client, { ...issue, summary: 'Reconnect bursts' });
  assert.equal(batch.evidence.length, 3);
  assert.equal(batch.evidence[0].reason, 'duplicate');
  assert.deepEqual(batch.rankingInputs.map((entry) => entry.issueKey), ['KORCA-4', 'KORCA-5']);
  assert.ok(batch.rankingInputs.every((entry) => entry.similarity === 1));
  const search = client.requests.find(({ url }) => url.pathname.endsWith('/search/jql'));
  assert.ok(JSON.parse(search.options.body).fields.includes('issuelinks'));
});

test('collection: an unread history gap yields no resolver credit and explicit truncation', async () => {
  const client = jiraClient({ histories: {
    'KORCA-3': history(600, { 0: { to: '31', accountId: 'acct-old' } }),
  } });
  const batch = await collectJiraEvidence(client, issue);
  assert.equal(batch.evidence[0].resolverAccountId, null);
  assert.equal(batch.evidence[0].truncated, true);
  assert.deepEqual(batch.rankingInputs, []);
  assert.equal(batch.truncated, true);
});

test('collection: a complete history can credit an early done move', async () => {
  const client = jiraClient({ histories: {
    'KORCA-3': history(250, { 0: { to: '31', accountId: 'acct-old' } }),
  } });
  const batch = await collectJiraEvidence(client, issue);
  assert.equal(batch.evidence[0].resolverAccountId, 'acct-old');
  assert.equal(batch.truncated, false);
});

test('collection: an anonymous latest done move never falls back to an earlier credited actor', async () => {
  const client = jiraClient({ histories: {
    'KORCA-3': history(600, { 450: { to: '31', accountId: 'acct-earlier' }, 599: { to: '41', accountId: null } }),
  } });
  const batch = await collectJiraEvidence(client, issue);
  assert.equal(batch.evidence[0].resolverAccountId, null);
  assert.deepEqual(batch.rankingInputs, []);
});

test('assignability: all distinct resolvers are checked, including the assignable eleventh', async () => {
  const ids = Array.from({ length: 20 }, (_, i) => `acct-${i + 1}`);
  const client = jiraClient({ assignable: ['acct-11'] });
  assert.deepEqual(await filterAssignableAccounts(client, issue.key, [...ids, ids[0]]), ['acct-11']);
  assert.equal(client.requests.length, 20);
});

test('T11c phrase plurals are explicit entries, not first-word pluralisation', () => {
  assert.deepEqual(extractKeywords('Billing charges apply'), ['payment', 'apply']);
  assert.deepEqual(extractKeywords('Billings charge report'), ['billings', 'charge', 'report']);
  assert.deepEqual(extractKeywords('Requests time out'), ['requests', 'timeout']);
  assert.deepEqual(extractKeywords('Requests times out'), ['requests', 'timeout']);
});

test('T11c truncated ignores dropped zero-score hits', async () => {
  const hits = [
    { key: 'KORCA-41', id: '41', fields: { summary: 'Redis reconnect', resolutiondate: '2026-01-02T00:00:00.000Z' } },
    { key: 'KORCA-42', id: '42', fields: { summary: 'Completely unrelated widget', resolutiondate: '2026-01-03T00:00:00.000Z' } },
  ];
  const client = jiraClient({ hits, histories: { 'KORCA-41': history(1, { 0: { to: '31' } }) } });
  const batch = await collectJiraEvidence(client, issue);
  assert.deepEqual(batch.evidence.map(({ key }) => key), ['KORCA-41']);
  assert.equal(batch.truncated, false);
});

test('T11c truncated stays true when positive hits exceed the 20 cap', async () => {
  const hits = Array.from({ length: 21 }, (_, i) => ({
    key: `KORCA-${300 + i}`, id: String(300 + i),
    fields: { summary: 'Redis reconnect', resolutiondate: '2026-01-02T00:00:00.000Z' },
  }));
  const client = jiraClient({ hits, histories: Object.fromEntries(hits.map(({ key }) => [key, history(1, { 0: { to: '31' } })])) });
  const batch = await collectJiraEvidence(client, issue);
  assert.equal(batch.evidence.length, 20);
  assert.equal(batch.truncated, true);
});

test('T11b phrase folding respects word boundaries', () => {
  assert.deepEqual(extractKeywords('Design input'), ['design', 'input']);
  assert.deepEqual(extractKeywords('Overtime outage'), ['overtime', 'outage']);
  assert.deepEqual(extractKeywords('Assign in'), ['assign']);
  assert.deepEqual(extractKeywords('Requests time out'), ['requests', 'timeout']);
  assert.deepEqual(extractKeywords('time out now'), ['timeout', 'now']);
  assert.deepEqual(extractKeywords('The sign-in flow'), ['auth', 'flow']);
});

test('T11b search expansion covers the whole synonym family, both directions, deduped and capped', () => {
  const auth = searchWordsForTerms(['auth']);
  for (const word of ['auth', 'authentication', 'login', 'sign in']) {
    assert.ok(auth.includes(word), `auth family missing ${word}: ${auth}`);
  }
  const login = searchWordsForTerms(['login']);
  assert.ok(login.includes('auth'), `login must expand to auth: ${login}`);
  const payment = searchWordsForTerms(['payment']);
  for (const word of ['payment', 'checkout', 'billing charge']) {
    assert.ok(payment.includes(word), `payment family missing ${word}: ${payment}`);
  }
  const both = searchWordsForTerms(['auth', 'login', 'authentication']);
  assert.equal(new Set(both).size, both.length);
  assert.ok(both.length <= 12);
  const many = searchWordsForTerms(['payment', 'auth', 'error', 'perf', 'db', 'timeout']);
  assert.ok(many.length <= 24, `too many clauses: ${many.length}`);
});

test('T11d searchWordsForTerms orders original, canonical, single-word variants then phrases, and drops phrase plurals from search', () => {
  const paymentsFailing = searchWordsForTerms(extractKeywords('Payments failing'));
  assert.ok(paymentsFailing.includes('checkout'), `Payments failing must send checkout: ${paymentsFailing}`);
  assert.ok(!paymentsFailing.includes('billing charges'), `phrase plural must not be sent: ${paymentsFailing}`);
  const authenticatedUsers = searchWordsForTerms(extractKeywords('Authenticated users'));
  assert.ok(authenticatedUsers.includes('login'), `Authenticated users must send login: ${authenticatedUsers}`);
  assert.ok(searchWordsForTerms(['slowed']).includes('performance'));
  assert.ok(searchWordsForTerms(['failings']).includes('error'));
  assert.deepEqual(searchWordsForTerms(['performing']), ['performing']);
  const timingOutWords = searchWordsForTerms(extractKeywords('Checkout request timing out'));
  assert.ok(timingOutWords.includes('timeout'), `timing out must search timeout: ${timingOutWords}`);
  assert.ok(timingOutWords.includes('timing out'), `timeout family must search timing out: ${timingOutWords}`);
  const timingOutJql = buildSimilarIssuesJql({
    projectKey: 'KORCA', newKey: 'KORCA-1', terms: extractKeywords('Checkout request timing out'),
  });
  assert.ok(timingOutJql.includes('summary ~ "timeout"'), timingOutJql);
  const many = searchWordsForTerms(['payments', 'authenticated', 'failing', 'performance', 'databases', 'timeouts', 'redis']);
  assert.ok(many.length <= 24, `total clauses must stay <=24: ${many.length}`);
  const reserved = /[+\-&|!(){}[\]^~*?:\\/]/;
  for (const word of [...paymentsFailing, ...authenticatedUsers, ...many]) {
    assert.ok(!reserved.test(word), `Lucene reserved char in search word: ${word}`);
  }
});

test('T11b no generated JQL/CQL clause sends an unescaped Lucene reserved character', async () => {
  const client = jiraClient({ hits: [] });
  await collectJiraEvidence(client, { ...issue, summary: 'The sign-in flow fails after login' });
  const search = client.requests.find(({ url }) => url.pathname.endsWith('/search/jql'));
  const jql = JSON.parse(search.options.body).jql;
  assert.ok(!jql.includes('sign-in'), `hyphen leaked into JQL: ${jql}`);
  assert.ok(jql.includes('sign in'), jql);
  const reserved = /[+\-&|!(){}[\]^~*?:\\/]/;
  for (const m of jql.matchAll(/summary ~ "((?:[^"\\]|\\.)*)"/g)) {
    const unescaped = m[1].replace(/\\./g, '');
    assert.ok(!reserved.test(unescaped), `reserved char in clause: ${m[1]}`);
  }
  const { buildDocSearchCql } = await import('./confluence.js');
  const cql = buildDocSearchCql({ terms: extractKeywords('The sign-in flow fails after login') });
  assert.ok(!cql.includes('sign-in'), `hyphen leaked into CQL: ${cql}`);
  for (const m of cql.matchAll(/text ~ "((?:[^"\\]|\\.)*)"/g)) {
    const unescaped = m[1].replace(/\\./g, '');
    assert.ok(!reserved.test(unescaped), `reserved char in CQL clause: ${m[1]}`);
  }
});

test('T11b matchedTerms compares normalised terms but shows the original words', async () => {
  const client = jiraClient({
    hits: [{ key: 'KORCA-40', id: '40', fields: { summary: 'Payment timeout spans Redis retry budgets', resolutiondate: '2026-01-01T00:00:00.000Z' } }],
    histories: { 'KORCA-40': history(1, { 0: { to: '31', accountId: 'acct-x' } }) },
  });
  const batch = await collectJiraEvidence(client, { ...issue, summary: 'Payment requests time out during Redis retry bursts' });
  const matched = batch.rankingInputs[0].matchedTerms;
  assert.ok(matched.includes('timeout'), `matched: ${matched}`);
  assert.ok(matched.includes('payment') && matched.includes('redis') && matched.includes('retry'));
  assert.ok(matched.every((t) => t.length >= 3));
});

test('T11b zero-similarity candidates are dropped before any changelog read', async () => {
  const hits = [
    { key: 'KORCA-41', id: '41', fields: { summary: 'Redis reconnect', resolutiondate: '2026-01-02T00:00:00.000Z' } },
    { key: 'KORCA-42', id: '42', fields: { summary: 'Completely unrelated widget', resolutiondate: '2026-01-03T00:00:00.000Z' } },
  ];
  const client = jiraClient({ hits, histories: { 'KORCA-41': history(1, { 0: { to: '31' } }), 'KORCA-42': history(1, { 0: { to: '31' } }) } });
  const batch = await collectJiraEvidence(client, issue);
  assert.deepEqual(batch.evidence.map(({ key }) => key), ['KORCA-41']);
  const readKeys = client.requests.filter(({ url }) => url.pathname.endsWith('/changelog'))
    .map(({ url }) => url.pathname.split('/').at(-2));
  assert.deepEqual(readKeys, ['KORCA-41']);
});

test('T11b ranking version is rank-v5', async () => {
  const { RANKING_VERSION } = await import('./rank.js');
  assert.equal(RANKING_VERSION, 'rank-v5');
});

test('T11 retrieval: an older high-similarity match beats 25 newer low-similarity matches', async () => {
  const day = (n) => `2026-01-${String(n).padStart(2, '0')}T00:00:00.000Z`;
  const recent = Array.from({ length: 25 }, (_, i) => ({
    key: `KORCA-${200 + i}`, id: String(200 + i),
    fields: { summary: `Redis dashboard polish ${i}`, resolutiondate: day(26 - (i % 25)) },
  }));
  const older = { key: 'KORCA-21', id: '21', fields: { summary: 'Payment timeout spans API and Redis retry budgets', resolutiondate: day(1) } };
  const hits = [...recent, older];
  const client = jiraClient({
    hits,
    histories: Object.fromEntries(hits.map(({ key }) => [key, history(1, { 0: { to: '31', accountId: `acct-${key}` } })])),
  });
  const batch = await collectJiraEvidence(client, { ...issue, summary: 'Payment requests time out during Redis retry bursts' });
  const search = client.requests.find(({ url }) => url.pathname.endsWith('/search/jql'));
  assert.equal(JSON.parse(search.options.body).maxResults, 100);
  assert.equal(batch.evidence.length, 20);
  assert.equal(batch.evidence[0].key, 'KORCA-21');
  assert.equal(batch.truncated, true);
  const readKeys = new Set(client.requests.filter(({ url }) => url.pathname.endsWith('/changelog'))
    .map(({ url }) => url.pathname.split('/').at(-2)));
  assert.equal(readKeys.size, 20);
  assert.ok(readKeys.has('KORCA-21'));
  assert.ok(!readKeys.has('KORCA-224'), 'the lowest-similarity newest hit is dropped before any changelog read');
});

test('T11 retrieval: similarity ties break by resolution date, then key', async () => {
  const mk = (key, date) => ({ key, id: key, fields: { summary: 'Redis reconnect', resolutiondate: date } });
  const hits = [
    mk('KORCA-9', '2026-01-01T00:00:00.000Z'),
    mk('KORCA-7', '2026-01-03T00:00:00.000Z'),
    mk('KORCA-8', '2026-01-03T00:00:00.000Z'),
  ];
  const client = jiraClient({ hits, histories: Object.fromEntries(hits.map(({ key }) => [key, history(1, { 0: { to: '31' } })])) });
  const batch = await collectJiraEvidence(client, issue);
  assert.deepEqual(batch.evidence.map(({ key }) => key), ['KORCA-7', 'KORCA-8', 'KORCA-9']);
});

test('T11: "time out"/"timeout"/"timed out" and retry variants score as one term', async () => {
  const client = jiraClient({ hits: [] });
  await collectJiraEvidence(client, { ...issue, summary: 'Payment requests time out during Redis retry bursts' });
  const search = client.requests.find(({ url }) => url.pathname.endsWith('/search/jql'));
  const jql = JSON.parse(search.options.body).jql;
  assert.ok(jql.includes('summary ~ "time out"'), jql);
  assert.ok(jql.includes('summary ~ "timeout"'), jql);
  assert.ok(jql.includes('summary ~ "retry"'), jql);
  const target = 'Payment requests time out during Redis retry bursts';
  const close = 'Payment timeout spans API and Redis retry budgets';
  const noise = 'Redis cluster failover drill';
  const score = (summary) => similarity(extractKeywords(target), extractKeywords(summary));
  assert.ok(score(close) > score(noise), `${score(close)} vs ${score(noise)}`);
  assert.ok(score('Requests timed out during retries') > 0);
});

test('collection: 20 hits bound a full job to 83 Jira requests and four concurrent changelog reads', async () => {
  const hits = Array.from({ length: 20 }, (_, i) => hit(`KORCA-${i + 100}`));
  const ids = hits.map((_, i) => `acct-${i}`);
  const client = jiraClient({
    hits,
    histories: Object.fromEntries(hits.map(({ key }, i) => [key, history(700, { 500: { to: '31', accountId: ids[i] } })])),
    assignable: ids,
  });
  const target = await readIssue(client, '10073');
  const batch = await collectJiraEvidence(client, target);
  const accounts = await filterAssignableAccounts(client, target.key, batch.rankingInputs.map((input) => input.resolverAccountId));
  assert.equal(batch.evidence.length, 20);
  assert.equal(accounts.length, 20);
  assert.equal(client.requests.length, 83);
  const search = client.requests.find(({ url }) => url.pathname.endsWith('/search/jql'));
  assert.equal(JSON.parse(search.options.body).maxResults, 100);
  assert.equal(client.maxActive(), 4);
});

test('collection: overfull search responses cap evidence at 20 and report truncation', async () => {
  const client = jiraClient({ hits: Array.from({ length: 21 }, (_, i) => hit(`KORCA-${i + 100}`)) });
  const batch = await collectJiraEvidence(client, issue);
  assert.equal(batch.evidence.length, 20);
  assert.equal(batch.truncated, true);
});

function bulkNamesClient(t, { pageSize = 50, failChunkFirstId = null } = {}) {
  const requests = [];
  t.mock.method(api, 'asUser', () => ({
    requestJira: async (path) => {
      const url = new URL(path.value, 'https://korca.atlassian.net');
      assert.equal(url.pathname, '/rest/api/3/user/bulk');
      const accountIds = url.searchParams.getAll('accountId');
      const startAt = Number(url.searchParams.get('startAt') || 0);
      const maxResults = Number(url.searchParams.get('maxResults'));
      requests.push({ accountIds, startAt, maxResults });
      if (failChunkFirstId !== null && accountIds[0] === failChunkFirstId) return { ok: false, status: 503 };
      const page = accountIds.slice(startAt, startAt + Math.min(maxResults, pageSize));
      return { ok: true, json: async () => ({
        values: page.map((accountId) => ({ accountId, displayName: `Name ${accountId}` })),
        startAt, total: accountIds.length,
        isLast: startAt + page.length >= accountIds.length,
      }) };
    },
  }));
  return requests;
}

test('bulk names: more accounts than one page are chunked and every name resolves', async (t) => {
  const ids = Array.from({ length: 120 }, (_, i) => `acct-${i + 1}`);
  const requests = bulkNamesClient(t);
  const names = await displayNamesFor([...ids, ids[0]]);
  assert.equal(names.size, 120);
  for (const id of ids) assert.equal(names.get(id), `Name ${id}`);
  assert.deepEqual(requests.map(({ accountIds }) => accountIds.length), [50, 50, 20]);
  assert.ok(requests.every(({ maxResults, startAt }) => maxResults === 50 && startAt === 0));
});

test('bulk names: a server page smaller than the chunk is followed to isLast', async (t) => {
  const ids = Array.from({ length: 60 }, (_, i) => `acct-${i + 1}`);
  const requests = bulkNamesClient(t, { pageSize: 10 });
  const names = await displayNamesFor(ids);
  for (const id of ids) assert.equal(names.get(id), `Name ${id}`);
  assert.equal(requests.length, 5 + 1);
  assert.ok(requests.every(({ accountIds }) => accountIds.length <= 50));
});

test('bulk names: a failed chunk leaves only its own names null', async (t) => {
  const ids = Array.from({ length: 120 }, (_, i) => `acct-${i + 1}`);
  bulkNamesClient(t, { failChunkFirstId: 'acct-51' });
  const names = await displayNamesFor(ids);
  assert.equal(names.size, 120);
  for (const id of ids) {
    const n = Number(id.slice('acct-'.length));
    assert.equal(names.get(id), n > 50 && n <= 100 ? null : `Name ${id}`);
  }
});

test('bulk names: no accounts means no request', async (t) => {
  const requests = bulkNamesClient(t);
  assert.equal((await displayNamesFor([])).size, 0);
  assert.equal((await displayNamesFor(null)).size, 0);
  assert.equal(requests.length, 0);
});

const GATEWAY_SELF = 'https://api.atlassian.com/ex/jira/cloud-1/rest/api/3/issue/10073';
const SITE = 'https://korca.atlassian.net';

test('links: evidence rows never carry a gateway URL from a proxied self', () => {
  const hit = { key: 'KORCA-3', id: '10073', self: GATEWAY_SELF, fields: { summary: 'Redis reconnect' } };
  const resolver = { accountId: 'acct-a', resolvedAt: '2026-11-17T00:00:00Z', entryId: '9' };
  const options = { similarity: 1, matchedTerms: ['redis'], historyTruncated: false };
  assert.equal(evidenceFromHit(hit, resolver, options).evidence.url, null);
  assert.equal(
    evidenceFromHit(hit, resolver, { ...options, siteUrl: SITE }).evidence.url,
    `${SITE}/browse/KORCA-3`,
  );
});

test('links: readIssue links the issue on the site, not on the gateway', async () => {
  const client = {
    requestJira: async () => ({
      ok: true,
      json: async () => ({ id: '10073', key: 'KORCA-27', self: GATEWAY_SELF, fields: { summary: 'Redis reconnect' } }),
    }),
  };
  assert.equal((await readIssue(client, '10073')).url, null);
  assert.equal((await readIssue(client, '10073', SITE)).url, `${SITE}/browse/KORCA-27`);
});

test('links: collected evidence carries the site link for every hit', async () => {
  const client = jiraClient({ hits: [hit('KORCA-3'), hit('KORCA-4')] });
  const batch = await collectJiraEvidence(client, issue, SITE);
  assert.deepEqual(batch.evidence.map((item) => item.url), [`${SITE}/browse/KORCA-3`, `${SITE}/browse/KORCA-4`]);
  const bare = await collectJiraEvidence(client, issue);
  assert.deepEqual(bare.evidence.map((item) => item.url), [null, null]);
});

test('areas: evidenceFromHit freezes korca-area-* labels (prefix stripped, case-folded) and component names', () => {
  const resolver = { accountId: 'acct-a', resolvedAt: '2026-11-17T00:00:00Z', entryId: '9' };
  const options = { similarity: 1, matchedTerms: ['redis'], historyTruncated: false };
  const rich = {
    key: 'KORCA-9', id: '10009',
    fields: {
      summary: 'Redis', labels: ['korca-topic-redis', 'Korca-Area-Security', 'korca-area-', 'korca-area-data'],
      components: [{ name: ' api ' }, { name: '' }, { nope: true }, { name: 'x'.repeat(80) }],
    },
  };
  const { evidence } = evidenceFromHit(rich, resolver, options);
  assert.deepEqual(evidence.areaLabels, ['Security', 'data'], 'prefix stripped case-folded; the bare prefix drops');
  assert.deepEqual(evidence.components, ['api', 'x'.repeat(64)], 'trimmed, non-strings dropped, capped at 64');
  const bare = evidenceFromHit(hit('KORCA-3'), resolver, options).evidence;
  assert.equal('areaLabels' in bare, false, 'absent inputs stay absent, never empty arrays');
  assert.equal('components' in bare, false);
});

test('areas: the topic-label search asks for components and labels so the frozen inputs exist', async () => {
  const client = jiraClient({ hits: [] });
  await collectLabelEvidence(client, { projectKey: 'KORCA', label: 'korca-topic-redis' });
  const search = client.requests.find(({ url }) => url.pathname.endsWith('/search/jql'));
  assert.deepEqual(JSON.parse(search.options.body).fields,
    ['summary', 'resolutiondate', 'issuelinks', 'components', 'labels']);
});
