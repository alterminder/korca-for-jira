import test from 'node:test';
import assert from 'node:assert/strict';
import api from '@forge/api';
import { Queue } from '@forge/events';
import * as store from './store.js';
import { defaultSettings } from './settings.js';
import {
  FULL_SWEEP_INTERVAL_MS,
  INDEX_CONTINUATION_DELAY_S, INDEX_CURSOR_TTL_MS, INDEX_MAX_PAGES_PER_RUN, INDEX_MAX_ROWS_PER_RUN, INDEX_PAGE_SIZE,
  REBUILD_LIMIT_MESSAGE, FORBIDDEN_MESSAGE,
  buildIndexDiscoveryJql, consumeIndexEvent, consumeIndexRun, enqueueIndexResolution, enqueueIndexRun,
  indexBackoffSeconds,
  indexCreatedIssueFromEvent, indexCreatedIssueFromTrigger, indexResolutionFromEvent,
  indexEventBody, indexRunBody, indexTopicsForLabels, parseIndexEventBody, parseIndexRunBody,
  rebuildExpertiseIndex, runIndexPass, runScheduledIndexTick,
} from './expertiseIndex.js';
import {
  INDEX_LEASE_CLASS, SQL_LEASE_RENEW_MS, claimSqlLease, indexLeaseSlot,
} from './sqlAdmission.js';
import { consumeExpertiseScan } from './expertise.js';
import { withGraphBatching } from './twg-batch-fake.js';
import { countRows, fakeIndexSql, resetRecording, selectAll } from './index-sqlite-fake.js';

const INSTALLATION = 'install-1';
const CLOUD = 'cloud-1';
const PROJECT = 'KORCA';
const ACTOR = 'acct-a';
const DONE_ID = '31';
const IN_PROGRESS_ID = '21';
const CREATED_AT = '2026-10-05T08:00:00.000Z';
const RESOLVED_AT = '2026-11-20T08:00:00.000Z';
const T0 = Date.parse('2026-11-21T10:00:00.000Z');

const jiraOnly = { ...defaultSettings(), pullRequestsEnabled: false, confluenceEnabled: false };
const topicKeyOf = (label) => store.indexTopicKey({ installationId: INSTALLATION, projectKey: PROJECT, label });

const clock = (start = T0, step = 60) => {
  let at = start;
  const now = () => { const value = at; at += step; return value; };
  now.jump = (ms) => { at += ms; };
  return now;
};

const issueKey = (index) => `${PROJECT}-${String(index).padStart(4, '0')}`;

const bucketsOf = (db, fromDay = '2026-09-01') =>
  store.loadIndexCounters({ installationId: INSTALLATION, projectKey: PROJECT, fromDay });
const membershipKeys = (db) => selectAll(db, 'expertise_index_issues').map((row) => row.issue_key).sort();

const statements = (db, pattern) => db.__calls.statements.filter((text) => pattern.test(text)).length;
const writesTo = (db, table) => statements(db, new RegExp(`^(INSERT INTO|UPDATE|DELETE FROM) ${table}\\b`));
const allWrites = (db) => statements(db, /^(INSERT INTO|UPDATE|DELETE FROM)/);
const readsFrom = (db, table) => statements(db, new RegExp(`^SELECT[\\s\\S]* FROM ${table}\\b`));
const ledgerOf = async () => store.readAdmissionLedger({ installationId: INSTALLATION });

const fillTheWindow = async (at) => {
  await store.ensureAdmissionSlot({ installationId: INSTALLATION });
  const row = await ledgerOf();
  return store.reserveAdmissionBudget({
    installationId: INSTALLATION,
    minute: Math.floor(at / 60000),
    second: Math.floor(at / 1000),
    milliseconds: 999999 - (row ? row.execMilliseconds : 0),
    statements: 1,
    execBudgetMs: 1000000,
    dmlBudget: 1000000,
    now: new Date(at).toISOString(),
  });
};

const doneIssue = (index, { labels = ['korca-topic-webhooks'], resolver = { accountId: ACTOR, entryId: `cl-${index}`, at: RESOLVED_AT }, created = CREATED_AT, updated = RESOLVED_AT, links = [], entries = null, components = [] } = {}) => ({
  key: issueKey(index),
  id: String(10000 + index),
  labels,
  resolver,
  created,
  updated,
  links,
  entries,
  components,
});

function site(t, {
  issues = [], perPage = 100, pulls = {}, creators = {}, pages = {}, authors = {},
  superseded = [], admin = true, rejectToken = false, extraHit = null, beforeSearch = null,
} = {}) {
  const list = [...issues];
  const calls = { jql: [], changelog: [], issueReads: [], prReads: [], creatorReads: [], cql: [], pageReads: [], authorship: [], permissions: [] };
  const creatorFailures = new Set();
  const visible = () => list.filter((issue) => !issue.hidden);
  const body = (issue) => ({
    id: issue.id,
    key: issue.key,
    self: `https://korca.atlassian.net/rest/api/3/issue/${issue.id}`,
    fields: {
      summary: `Handle ${issue.key}`,
      labels: issue.labels,
      created: issue.created,
      updated: issue.updated,
      issuelinks: issue.links,
      components: issue.components || [],
    },
  });
  const history = (issue) => (issue.entries || (issue.resolver ? [{
    id: issue.resolver.entryId,
    created: issue.resolver.at,
    author: { accountId: issue.resolver.accountId },
    items: [{ field: 'status', fieldId: 'status', from: IN_PROGRESS_ID, to: DONE_ID }],
  }] : [{
    id: `cl-open-${issue.key}`,
    created: issue.updated,
    author: { accountId: 'acct-robot' },
    items: [{ field: 'status', fieldId: 'status', from: IN_PROGRESS_ID, to: IN_PROGRESS_ID }],
  }]));
  const ok = (value) => ({ ok: true, status: 200, json: async () => value });
  let surface;
  const client = {
    requestJira: async (path, options) => {
      const url = new URL(path.value, 'https://korca.atlassian.net');
      if (url.pathname === '/rest/api/3/status') {
        return ok([{ id: IN_PROGRESS_ID, name: 'In Progress', statusCategory: { key: 'inprogress' } },
          { id: DONE_ID, name: 'Done', statusCategory: { key: 'done' } }]);
      }
      if (url.pathname === '/rest/api/3/mypermissions') {
        calls.permissions.push(url.searchParams.get('permissions'));
        if (admin === 'fail') return { ok: false, status: 403 };
        const granted = admin === true || admin === 'have-only' || admin === 'havePermission';
        const permission = admin === 'have-only' ? { have: true }
          : admin === 'havePermission' ? { havePermission: true }
            : { have: granted, havePermission: granted };
        return ok({ permissions: { ADMINISTER: permission } });
      }
      if (url.pathname === '/rest/api/3/search/jql') {
        const request = JSON.parse(options.body);
        calls.jql.push(request);
        if (beforeSearch) await beforeSearch({ request, page: calls.jql.length, site: surface });
        const keys = visible().map((issue) => issue.key).sort();
        let start = 0;
        if (request.nextPageToken) {
          if (rejectToken) return ok({ errorMessages: ['The nextPageToken is invalid or expired.'] });
          start = Number(request.nextPageToken.slice(2));
        } else {
          const filter = /key > "([^"]+)"/.exec(request.jql);
          if (filter) {
            start = keys.findIndex((key) => key > filter[1]);
            if (start < 0) start = keys.length;
          }
        }
        const size = Math.min(request.maxResults || INDEX_PAGE_SIZE, perPage);
        const slice = keys.slice(start, start + size);
        const end = start + slice.length;
        const hits = slice.map((key) => body(list.find((issue) => issue.key === key)));
        if (extraHit && start === 0) hits.push(extraHit);
        return ok({
          issues: hits,
          isLast: end >= keys.length,
          nextPageToken: end < keys.length ? `t-${end}` : undefined,
        });
      }
      const changelog = /^\/rest\/api\/3\/issue\/([^/]+)\/changelog$/.exec(url.pathname);
      if (changelog) {
        const issue = visible().find((item) => item.key === changelog[1]);
        if (!issue) return { ok: false, status: 404 };
        calls.changelog.push(issue.key);
        const values = history(issue);
        return ok({ startAt: 0, total: values.length, isLast: true, values });
      }
      const read = /^\/rest\/api\/3\/issue\/([^/]+)$/.exec(url.pathname);
      if (read) {
        const issue = visible().find((item) => item.key === read[1]);
        if (!issue) return { ok: false, status: 404 };
        calls.issueReads.push(issue.key);
        return ok(body(issue));
      }
      return { ok: false, status: 404 };
    },
    requestConfluence: async (path) => {
      const url = new URL(path.value, 'https://korca.atlassian.net');
      if (url.pathname === '/wiki/rest/api/search') {
        const cql = url.searchParams.get('cql');
        calls.cql.push(cql);
        if (cql.includes('superseded')) {
          const ids = [...cql.matchAll(/"([^"]+)"/g)].map((match) => match[1]).filter((id) => !id.startsWith('korca-topic-') && id !== 'superseded' && id !== 'page');
          return ok({ results: ids.filter((id) => superseded.includes(id)).map((id) => ({ content: { id } })), _links: {} });
        }
        const label = /label = "([^"]+)"/.exec(cql)?.[1];
        const found = Object.entries(pages).filter(([, page]) => page.label === label)
          .map(([id, page]) => ({ content: { id, title: page.title } }));
        return ok({ results: found, _links: { base: 'https://korca.atlassian.net/wiki' } });
      }
      const page = /^\/wiki\/api\/v2\/pages\/([^/]+)$/.exec(url.pathname);
      if (page) {
        calls.pageReads.push(page[1]);
        const found = pages[page[1]];
        if (!found) return { ok: false, status: 404 };
        return ok({
          id: page[1],
          title: found.title,
          authorId: found.authorId || null,
          labels: { results: (found.pageLabels || []).map((name) => ({ name })) },
          version: { createdAt: found.createdAt || RESOLVED_AT },
          _links: { base: 'https://korca.atlassian.net/wiki', webui: `/spaces/KORCA/pages/${page[1]}` },
        });
      }
      return { ok: false, status: 404 };
    },
    requestTeamworkGraph: withGraphBatching(async (query, variables, opName) => {
      if (opName === 'korca_issuePullRequests') {
        const issueId = variables.issueAri.split('/').pop();
        calls.prReads.push(issueId);
        const linked = pulls[issueId] || [];
        return { ok: true, status: 200, json: async () => ({ data: { jiraWorkItemLinkedExternalPullRequests: { edges: linked.map((node) => ({ node })), pageInfo: { hasNextPage: false } } } }) };
      }
      if (opName === 'korca_prCreator') {
        const prId = variables.queryParams.prAri;
        calls.creatorReads.push(prId);
        if (creatorFailures.has(prId)) {
          return { ok: true, status: 200, json: async () => ({ errors: [{ message: 'TWG alias error' }] }) };
        }
        const mapped = (creators[prId] || []).map((accountId) => ({ columns: [{ key: 'user', value: { data: { accountId } } }] }));
        return { ok: true, status: 200, json: async () => ({ data: { customQuery: { edges: mapped.map((node) => ({ node })), pageInfo: { hasNextPage: false } } } }) };
      }
      const pageId = variables.pageAri.split('/').pop();
      calls.authorship.push(pageId);
      const connection = (accountIds) => ({ edges: accountIds.map((accountId) => ({ node: { accountId } })), pageInfo: { hasNextPage: false } });
      const authorship = authors[pageId] || { creatorAccountIds: [], contributorAccountIds: [] };
      return { ok: true, status: 200, json: async () => ({ data: {
        confluencePageCreator: connection(authorship.creatorAccountIds),
        confluencePageContributors: connection(authorship.contributorAccountIds),
      } }) };
    }),
  };
  t.mock.method(api, 'asApp', () => client);
  t.mock.method(api, 'asUser', () => client);
  surface = {
    calls,
    list,
    hide: (...keys) => keys.forEach((key) => { const item = list.find((issue) => issue.key === key); if (item) item.hidden = true; }),
    relabel: (key, labels, updated = '2026-11-21T09:00:00.000Z') => Object.assign(list.find((issue) => issue.key === key), { labels, updated }),
    link: (issueId, pull) => { pulls[issueId] = [...(pulls[issueId] || []), pull]; },
    mapCreator: (prId, accountIds) => { creators[prId] = accountIds; },
    failCreator: (prId) => creatorFailures.add(prId),
    clearCreatorFailures: () => creatorFailures.clear(),
    publish: (pageId, page) => { pages[pageId] = page; },
    credit: (pageId, authorship) => { authors[pageId] = authorship; },
    setAdmin: (value) => { admin = value; },
    rejectTokens: (value) => { rejectToken = value; },
  };
  return surface;
}

const queued = (t) => {
  const pushes = [];
  t.mock.method(Queue.prototype, 'push', async (event) => { pushes.push(event); return { jobId: `job-${pushes.length}` }; });
  return pushes;
};

const rowsOf = (db, kind) => selectAll(db, 'expertise_evidence').filter((row) => row.kind === kind);
const register = (projectKey = PROJECT, cloudId = CLOUD) => store.ensureIndexState({ installationId: INSTALLATION, cloudId, projectKey, computedAs: 'app' });

test('topics: the curated prefix is the topic source and a plain label only serves as the fallback', () => {
  const prefixed = indexTopicsForLabels({ installationId: INSTALLATION, projectKey: PROJECT, labels: ['korca-topic-webhooks', 'korca-topic-kafka', 'bug', 'korca-topic-webhooks'] });
  assert.deepEqual(prefixed.map((topic) => topic.topic), ['webhooks', 'kafka']);
  assert.deepEqual(prefixed.map((topic) => topic.label), ['korca-topic-webhooks', 'korca-topic-kafka']);
  assert.equal(prefixed[0].topicKey, topicKeyOf('korca-topic-webhooks'));
  const fallback = indexTopicsForLabels({ installationId: INSTALLATION, projectKey: PROJECT, labels: ['payments', 'korca-synthetic-seed', 'korca-seed-3', 'korca-bench-1', 'korca-contrast-a-2'] });
  assert.deepEqual(fallback.map((topic) => topic.topic), ['payments']);
  assert.deepEqual(indexTopicsForLabels({ installationId: INSTALLATION, projectKey: PROJECT, labels: [] }), []);
});

test('jql: discovery walks every Done issue in the project by key, with no topic cap', () => {
  const first = buildIndexDiscoveryJql({ projectKey: PROJECT, lastKey: null });
  assert.equal(first, `project = ${PROJECT} AND statusCategory = Done ORDER BY key ASC`);
  assert.equal(buildIndexDiscoveryJql({ projectKey: PROJECT, lastKey: 'KORCA-0020' }),
    `project = ${PROJECT} AND statusCategory = Done AND key > "KORCA-0020" ORDER BY key ASC`);
  assert.equal(buildIndexDiscoveryJql({ projectKey: PROJECT, lastKey: 'A" OR x="B' }),
    `project = ${PROJECT} AND statusCategory = Done AND key > "A OR x=B" ORDER BY key ASC`);
});

test('run body: an index run is recognized by its kind and its reason and nothing else', () => {
  const body = indexRunBody({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, reason: 'scheduled' });
  assert.deepEqual(parseIndexRunBody({ body }), { installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, reason: 'scheduled', attempt: 0 });
  assert.equal(parseIndexRunBody({ body: { ...body, kind: 'analysis-job' } }), null);
  assert.equal(parseIndexRunBody({ body: { ...body, reason: 'whenever' } }), null);
  assert.equal(parseIndexRunBody({ body: { ...body, projectKey: '' } }), null);
  assert.equal(parseIndexRunBody({ body: undefined }), null);
  assert.equal('attempt' in body, false, 'a plain scheduled run carries no attempt');
  const retried = indexRunBody({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, reason: 'continuation', attempt: 3 });
  assert.equal(parseIndexRunBody({ body: retried }).attempt, 3);
  assert.equal(indexBackoffSeconds(1) < indexBackoffSeconds(2), true, 'the curve grows');
  assert.equal(indexBackoffSeconds(2), indexBackoffSeconds(1) * 2);
  assert.equal(indexBackoffSeconds(12), 900, 'and is capped');
});

test('event: a Done transition writes its topics and one evidence row per pair, stamped with the event generation', async (t) => {
  const db = fakeIndexSql(t);
  const f = site(t, { issues: [doneIssue(7, { labels: ['korca-topic-webhooks', 'korca-topic-kafka'] })] });
  const result = await indexResolutionFromEvent({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    issueId: '10007', issueKey: 'KORCA-0007', resolvedAt: RESOLVED_AT, actorAccountId: ACTOR,
    settings: jiraOnly, now: clock(),
  });
  assert.equal(result.status, 'ok');
  assert.equal(result.generation, 1);
  assert.equal(result.counted, true);
  const evidence = selectAll(db, 'expertise_evidence');
  assert.deepEqual(evidence.map((row) => row.issue_key).sort(), ['KORCA-0007', 'KORCA-0007']);
  assert.deepEqual(new Set(evidence.map((row) => row.topic_key)), new Set(['korca-topic-webhooks', 'korca-topic-kafka'].map(topicKeyOf)));
  assert.equal(evidence[0].evidence_id, 'resolved-issue:KORCA-0007:cl-7');
  assert.equal(evidence[0].account_id, ACTOR);
  assert.equal(evidence[0].kind, 'resolved-issue');
  assert.equal(JSON.parse(evidence[0].input_json).rankingInput.similarity, 1);
  assert.deepEqual(new Set(evidence.map((row) => row.computed_as)), new Set([`user:${ACTOR}`]));
  assert.deepEqual(new Set(evidence.map((row) => row.source)), new Set(['jira-event']));
  assert.deepEqual(new Set(evidence.map((row) => row.seen_generation)), new Set([1]));
  assert.deepEqual(new Set(selectAll(db, 'expertise_topics').map((row) => row.computed_as)), new Set([`user:${ACTOR}`]));
  assert.equal(f.calls.changelog.length, 1);
});

test('event: a redelivery and a concurrent delivery of the same transition converge on one row set', async (t) => {
  const db = fakeIndexSql(t);
  const f = site(t, { issues: [doneIssue(7)] });
  const args = {
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    issueId: '10007', issueKey: 'KORCA-0007', resolvedAt: RESOLVED_AT, actorAccountId: ACTOR,
    settings: jiraOnly, now: clock(),
  };
  const settled = await Promise.allSettled([indexResolutionFromEvent(args), indexResolutionFromEvent(args)]);
  const fulfilled = settled.filter((r) => r.status === 'fulfilled');
  const rejected = settled.filter((r) => r.status === 'rejected');
  assert.equal(fulfilled.length, 1);
  assert.equal(fulfilled[0].value.status, 'ok');
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].reason?.admissionRefusal?.reason, 'ADMISSION_LEASE');
  const retried = await indexResolutionFromEvent({ ...args, now: clock(T0 + 20000) });
  assert.equal(retried.status, 'ok');
  assert.equal(countRows(db, 'expertise_evidence'), 1);
  assert.equal(countRows(db, 'expertise_topics'), 1);
  const again = await indexResolutionFromEvent({ ...args, now: clock(T0 + 70000) });
  assert.ok(again.generation > 1, 'each delivery takes its own generation');
  assert.equal(again.counted, false, 'the counter was already earned by the first delivery');
  assert.equal(countRows(db, 'expertise_evidence'), 1);
  assert.equal(f.calls.issueReads.length, 3);
});

test('event: an issue nobody moved into Done earns membership only, and a Duplicate-linked one earns no credit', async (t) => {
  const db = fakeIndexSql(t);
  const f = site(t, { issues: [
    doneIssue(7, { resolver: null }),
    doneIssue(8, { labels: ['korca-topic-kafka'], links: [{ type: { name: 'Duplicate', outward: 'duplicates' }, outwardIssue: { key: 'KORCA-0001' } }] }),
  ] });
  const register_ = async (key, id) => indexResolutionFromEvent({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, issueId: id, issueKey: key,
    resolvedAt: RESOLVED_AT, actorAccountId: ACTOR, settings: jiraOnly, now: clock(),
  });
  await register_('KORCA-0007', '10007');
  await register_('KORCA-0008', '10008');
  assert.equal(countRows(db, 'expertise_evidence'), 0, 'no actor and no duplicate-free link means no ranking input');
  assert.deepEqual(selectAll(db, 'expertise_topics').map((row) => row.label).sort(), ['korca-topic-kafka', 'korca-topic-webhooks']);
  assert.equal(f.calls.changelog.length, 2);
});

test('event: a created issue fixes its topic only, and a failed read asks for a bounded platform retry', async (t) => {
  const db = fakeIndexSql(t);
  const f = site(t, { issues: [doneIssue(9, { labels: ['korca-topic-webhooks'] })] });
  const created = await indexCreatedIssueFromEvent({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, issueKey: 'KORCA-0009',
    actorAccountId: ACTOR, now: clock(),
  });
  assert.equal(created.status, 'ok');
  assert.equal(countRows(db, 'expertise_evidence'), 0, 'a created issue is not a resolution yet');
  assert.equal(countRows(db, 'expertise_topics'), 1);
  assert.equal(countRows(db, 'expertise_index_issues'), 0,
    'and it is not in the counted Done membership either (T3c finding 5)');
  assert.equal(f.calls.changelog.length, 0, 'the topic needs only the labels the trigger carried');
  f.hide('KORCA-0009');
  const retried = await indexCreatedIssueFromTrigger(
    { issue: { id: '10009', key: 'KORCA-0009', fields: { project: { key: PROJECT }, labels: [] } }, atlassianId: ACTOR },
    { installContext: INSTALLATION, cloudId: CLOUD },
    { now: clock(), log: () => {} },
  );
  assert.equal(retried?._retry, true);
  assert.equal(retried.retryOptions.retryReason, 'FUNCTION_RETRY_REQUEST');
  assert.equal(countRows(db, 'expertise_evidence'), 0);
});

test('event: created-then-Done is counted once and earns its resolution evidence', async (t) => {
  const db = fakeIndexSql(t);
  const f = site(t, { issues: [doneIssue(9, { labels: ['korca-topic-webhooks'] })], perPage: 10 });
  await register();
  const created = await indexCreatedIssueFromEvent({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, issueKey: 'KORCA-0009',
    actorAccountId: ACTOR, now: clock(),
  });
  assert.equal(created.membershipAffected, 0, 'a created issue is not counted as Done work');
  assert.deepEqual(await bucketsOf(db), [], 'nothing joins into the daily numbers yet');
  f.calls.changelog.length = 0;
  const pass = await runIndexPass({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, settings: jiraOnly,
    now: clock(T0 + 60000),
  });
  assert.equal(pass.status, 'ok');
  assert.equal(f.calls.changelog.filter((key) => key === 'KORCA-0009').length, 1,
    'the pass read the changelog the created write used to pre-empt');
  assert.deepEqual(rowsOf(db, 'resolved-issue').map((row) => [row.issue_key, row.account_id]),
    [['KORCA-0009', ACTOR]], 'and the resolver is credited');
  const counted = (await bucketsOf(db)).reduce((total, bucket) => total + bucket.doneCreatedCount, 0);
  assert.equal(counted, 1, 'counted once, by the pass that proved it Done');
  assert.deepEqual(membershipKeys(db), ['KORCA-0009']);
});

test('event: source discovery runs with the write and obeys the admin switches', async (t) => {
  const db = fakeIndexSql(t);
  const f = site(t, {
    issues: [doneIssue(7)],
    pulls: { 10007: [{ id: 'pr-9', url: 'https://bitbucket.org/korca/pull-requests/9', title: 'Retry hook deliveries', status: 'MERGED' }] },
    creators: { 'pr-9': [ACTOR, 'acct-c'] },
    pages: { 'page-1': { label: 'korca-topic-webhooks', title: 'Webhooks runbook', authorId: ACTOR } },
    authors: { 'page-1': { creatorAccountIds: ['acct-d'], contributorAccountIds: ['acct-e'] } },
  });
  const args = {
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, issueId: '10007',
    issueKey: 'KORCA-0007', resolvedAt: RESOLVED_AT, actorAccountId: ACTOR, now: clock(),
  };
  await indexResolutionFromEvent({ ...args, settings: jiraOnly });
  assert.equal(f.calls.prReads.length, 0, 'both optional sources are off: no Graph and no Confluence read');
  assert.equal(f.calls.cql.length, 0);
  await indexResolutionFromEvent({ ...args, settings: defaultSettings(), now: clock(T0 + 60000) });
  assert.deepEqual(rowsOf(db, 'pr-author').map((row) => row.account_id).sort(), ['acct-c', ACTOR].sort());
  assert.equal(rowsOf(db, 'pr-author')[0].source, 'teamwork-graph');
  assert.equal(rowsOf(db, 'pr-author').find((row) => row.account_id === 'acct-c').evidence_id, 'pr:pr-9@KORCA-0007#acct-c');
  assert.deepEqual(rowsOf(db, 'doc-author').map((row) => row.account_id).sort(), ['acct-d', 'acct-e']);
  assert.equal(rowsOf(db, 'doc-author')[0].kind, 'doc-author');
  assert.equal(rowsOf(db, 'doc-author')[0].issue_key, null, 'a runbook row belongs to a topic, not an issue');
  f.mapCreator('pr-9', []);
  await indexResolutionFromEvent({ ...args, settings: defaultSettings(), now: clock(T0 + 120000) });
  assert.equal(rowsOf(db, 'pr-author').length, 2, 'the mapped rows stay and no unmapped one is guessed');
});

test('counters: concurrent deliveries of one transition count the issue once', async (t) => {
  const db = fakeIndexSql(t);
  site(t, { issues: [doneIssue(7)] });
  const args = {
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, issueId: '10007',
    issueKey: 'KORCA-0007', resolvedAt: RESOLVED_AT, actorAccountId: ACTOR, settings: jiraOnly,
  };
  const settled = await Promise.allSettled([indexResolutionFromEvent(args), indexResolutionFromEvent({ ...args, now: clock(T0 + 3000) })]);
  assert.equal(settled.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(settled.find((r) => r.status === 'fulfilled').value.counted, true);
  assert.equal(settled.find((r) => r.status === 'rejected').reason?.admissionRefusal?.reason, 'ADMISSION_LEASE');
  const deferredRetry = await indexResolutionFromEvent({ ...args, now: clock(T0 + 20000) });
  assert.equal(deferredRetry.counted, false, 'the second delivery finds the issue already counted');
  assert.deepEqual(membershipKeys(db), ['KORCA-0007']);
  assert.deepEqual(await bucketsOf(db), [{ dayBucket: CREATED_AT.slice(0, 10), doneCreatedCount: 1 }]);
  const again = await indexResolutionFromEvent({ ...args, now: clock(T0 + 60000) });
  assert.equal(again.counted, false);
  assert.equal(countRows(db, 'expertise_index_issues'), 1);
  assert.deepEqual(await bucketsOf(db), [{ dayBucket: CREATED_AT.slice(0, 10), doneCreatedCount: 1 }]);
});

test('pass: a fresh generation indexes every Done issue as the app and marks the sweep complete', async (t) => {
  const db = fakeIndexSql(t);
  const f = site(t, { issues: [doneIssue(1), doneIssue(2), doneIssue(3, { labels: ['korca-topic-kafka'] })], perPage: 2 });
  await register();
  const result = await runIndexPass({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, settings: jiraOnly, now: clock(), log: () => {} });
  assert.equal(result.status, 'ok');
  assert.equal(result.terminal, true);
  assert.equal(result.issues, 3);
  assert.equal(result.pages, 2);
  assert.equal(result.generation, 1);
  assert.equal(countRows(db, 'expertise_evidence'), 3);
  assert.deepEqual(new Set(selectAll(db, 'expertise_evidence').map((row) => row.computed_as)), new Set(['app']));
  assert.deepEqual(new Set(selectAll(db, 'expertise_evidence').map((row) => row.source)), new Set(['jira-rest']));
  assert.deepEqual(new Set(selectAll(db, 'expertise_topics').map((row) => row.seen_generation)), new Set([1]));
  const state = await store.loadIndexState(INSTALLATION, PROJECT);
  assert.equal(state.terminalReached, true);
  assert.equal(state.cursorPages, 2);
  assert.equal(state.cursorLastKey, 'KORCA-0003');
  assert.ok(state.lastCompletionAt, 'a completed sweep records when it completed');
  assert.equal(f.calls.jql[0].maxResults, INDEX_PAGE_SIZE);
  assert.deepEqual(f.calls.jql[0].fields, ['summary', 'labels', 'created', 'updated', 'issuelinks', 'components']);
});

test('pass: every statement a run sends is admitted in the shared ledger', async (t) => {
  const db = fakeIndexSql(t);
  const issues = Array.from({ length: 250 }, (_, i) => doneIssue(i + 1, { labels: ['korca-topic-webhooks'] }));
  site(t, { issues, perPage: 100 });
  await register();
  resetRecording(db);
  const result = await runIndexPass({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, settings: jiraOnly, now: clock(),
    limits: { rows: INDEX_MAX_ROWS_PER_RUN },
  });
  assert.equal(result.status, 'ok', 'the pages fit their row budget');
  assert.equal(result.pages, 3);
  assert.equal(result.issues, 250);
  assert.equal(countRows(db, 'expertise_evidence'), 250);
  assert.equal(membershipKeys(db).length, 250, 'the counted membership is one row per Done issue');
  assert.equal(writesTo(db, 'expertise_index_issues'), 4, '250 membership rows are three batched statements plus the sweep, not two hundred and fifty');
  const order = db.__calls.order.filter((entry) => entry.kind === 'statement').map((entry) => entry.text);
  const ledger = order.filter((text) => text.includes('expertise_sql_admission'));
  const sent = order.filter((text) => !text.includes('expertise_sql_admission'));
  const reserves = ledger.filter((text) => /SET exec_milliseconds = IF\(exec_minute/.test(text));
  const settles = ledger.filter((text) => /SET exec_milliseconds = CASE WHEN/.test(text));
  assert.equal(settles.length, reserves.length, 'every reservation the run took was settled');
  const product = order
    .map((text, index) => ({ text, index }))
    .filter(({ text }) => !text.includes('expertise_sql_admission'));
  const uncharged = product
    .filter(({ index }, position) => {
      const until = product[position + 1] ? product[position + 1].index : order.length;
      return !order.slice(index + 1, until)
        .some((next) => /SET exec_milliseconds = IF\(exec_minute/.test(next));
    })
    .map(({ text }) => text.replace(/\s+/g, ' ').slice(0, 60));
  assert.deepEqual(uncharged, [], 'every product statement is followed by its reservation');
  assert.equal(reserves.length, sent.length, `${reserves.length} reservations cannot cover ${sent.length} statements`);
  assert.equal(reserves.length, result.statements, 'and the run reports exactly the statements it paid for');
  assert.equal(readsFrom(db, 'expertise_index_issues'), 4,
    'the skip test reads membership once per page, and the sweep reads it once more for the keys that left Done');
  assert.equal(readsFrom(db, 'expertise_evidence'), 3, 'the stale pairs are read once per page');
});

test('pass: a run that stops at the page limit resumes on the next page within the token life', async (t) => {
  const db = fakeIndexSql(t);
  const f = site(t, { issues: Array.from({ length: 25 }, (_, i) => doneIssue(i + 1)), perPage: 1 });
  await register();
  const first = await runIndexPass({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, settings: jiraOnly, now: clock() });
  assert.equal(first.status, 'ok');
  assert.equal(first.terminal, false);
  assert.equal(first.pages, INDEX_MAX_PAGES_PER_RUN);
  assert.equal(f.calls.jql.length, 20, 'the run spent its own page budget');
  assert.equal(countRows(db, 'expertise_evidence'), 20);
  const stopped = await store.loadIndexState(INSTALLATION, PROJECT);
  assert.deepEqual([stopped.cursorPages, stopped.cursorIssues], [20, 20]);
  f.calls.jql.length = 0;
  f.calls.changelog.length = 0;
  const second = await runIndexPass({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, settings: jiraOnly, now: clock(T0 + 300000) });
  assert.equal(second.status, 'ok');
  assert.equal(second.terminal, true, 'the remaining five pages reach the last one');
  assert.equal(f.calls.jql.length, 5);
  assert.deepEqual(f.calls.changelog, Array.from({ length: 5 }, (_, i) => issueKey(i + 21)),
    'the twenty already-read issues are not read again');
  assert.equal(second.pages, 25, 'the reported page count is the whole sweep');
  assert.equal(second.issues, 25);
  assert.equal(countRows(db, 'expertise_evidence'), 25);
  assert.equal((await store.loadIndexState(INSTALLATION, PROJECT)).cursorPages, 25);
});

test('consumer: a page-limited backfill queues its continuation before the cursor expires', async (t) => {
  const db = fakeIndexSql(t);
  const f = site(t, { issues: Array.from({ length: 25 }, (_, i) => doneIssue(i + 1)), perPage: 1 });
  await register();
  const pushes = queued(t);
  const body = indexRunBody({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, reason: 'scheduled' });
  const first = await consumeIndexRun({ body }, { now: clock() });
  assert.equal(first.outcome, 'ok');
  assert.equal(first.terminal, false);
  assert.equal(first.stoppedOnBudget, true);
  assert.equal(first.pages, INDEX_MAX_PAGES_PER_RUN, 'the real limit, not a test-only one');
  assert.equal(pushes.length, 1, 'the consumer queues the continuation itself, not a later hour');
  assert.equal(pushes[0].body.reason, 'continuation');
  assert.equal(pushes[0].delayInSeconds, INDEX_CONTINUATION_DELAY_S);
  assert.ok(INDEX_CONTINUATION_DELAY_S * 1000 < INDEX_CURSOR_TTL_MS,
    'the continuation lands while the cursor that says where it stopped is live');
  assert.deepEqual(pushes[0].concurrency, { key: `index|${PROJECT}`, limit: 1 },
    'and cannot overlap the run it continues');
  f.calls.jql.length = 0;
  f.calls.changelog.length = 0;
  const second = await consumeIndexRun({ body: pushes[0].body }, { now: clock(T0 + INDEX_CONTINUATION_DELAY_S * 1000) });
  assert.equal(second.outcome, 'ok');
  assert.equal(second.terminal, true, 'the pages still owed reach the last one');
  assert.equal(second.stoppedOnBudget, false);
  assert.equal(f.calls.jql.length, 5, 'the twenty pages already walked are not walked again');
  assert.deepEqual(f.calls.changelog, Array.from({ length: 5 }, (_, i) => issueKey(i + 21)),
    'continues from page 21');
  assert.equal(countRows(db, 'expertise_evidence'), 25);
  assert.equal(pushes.length, 1, 'a sweep that finished queues nothing further');
});

test('pass: an expired cursor restarts the sweep instead of resuming behind the key filter', async (t) => {
  const db = fakeIndexSql(t);
  const f = site(t, { issues: Array.from({ length: 8 }, (_, i) => doneIssue(i + 1)), perPage: 2 });
  await register();
  const first = await runIndexPass({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, settings: jiraOnly, now: clock(), limits: { pages: 3 } });
  assert.equal(first.terminal, false);
  assert.equal(countRows(db, 'expertise_evidence'), 6);
  const saved = await store.loadIndexState(INSTALLATION, PROJECT);
  assert.equal(saved.cursorToken, 't-6');
  f.hide('KORCA-0001');
  f.calls.jql.length = 0;
  const at = clock(T0 + INDEX_CURSOR_TTL_MS + 60000);
  const second = await runIndexPass({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, settings: jiraOnly, now: at, limits: { pages: 10 } });
  assert.equal(second.status, 'ok');
  assert.equal(second.terminal, true);
  assert.doesNotMatch(f.calls.jql[0].jql, /key >/, 'the restart walks from the first page, not behind the old key filter');
  assert.equal(f.calls.jql[0].nextPageToken, undefined, 'the expired token is never sent again');
  assert.equal(second.generation, saved.generation + 1, 'a fresh generation, so every visited issue is re-marked');
  assert.equal(countRows(db, 'expertise_evidence'), 7, 'the seven issues still in Done are indexed');
  assert.equal(second.swept, 1, 'the one hidden behind the old key filter is reconciled away');
  assert.deepEqual(membershipKeys(db), Array.from({ length: 7 }, (_, i) => issueKey(i + 2)),
    'and it leaves the counted membership too');
});

test('pass: a run stopped by its page budget removes nothing and the next run completes the sweep', async (t) => {
  const db = fakeIndexSql(t);
  const f = site(t, { issues: Array.from({ length: 8 }, (_, i) => doneIssue(i + 1)), perPage: 1 });
  await register();
  const stopped = await runIndexPass({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, settings: jiraOnly,
    now: clock(), limits: { pages: 5 },
  });
  assert.equal(stopped.terminal, false);
  assert.equal(stopped.pages, 5);
  assert.equal(f.calls.jql.length, 5);
  const state = await store.loadIndexState(INSTALLATION, PROJECT);
  assert.deepEqual([state.cursorPages, state.cursorLastKey, state.terminalReached], [5, 'KORCA-0005', false]);
  assert.equal(countRows(db, 'expertise_evidence'), 5, 'an interrupted pass deletes nothing');
  f.hide(...Array.from({ length: 5 }, (_, i) => issueKey(i + 1)));
  const resumed = await runIndexPass({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, settings: jiraOnly, now: clock(T0 + 7200000) });
  assert.equal(resumed.terminal, true);
  assert.equal(resumed.swept, 5, 'a generation that reached the last page reconciles what it walked past');
  assert.equal(countRows(db, 'expertise_evidence'), 3);
  assert.deepEqual(rowsOf(db, 'resolved-issue').map((row) => row.issue_key).sort(),
    Array.from({ length: 3 }, (_, i) => issueKey(i + 6)));
  assert.deepEqual(membershipKeys(db), Array.from({ length: 3 }, (_, i) => issueKey(i + 6)),
    'the count went down with them');
});

test('pass: a rejected token is reported as cursor-lost with the cursor untouched', async (t) => {
  fakeIndexSql(t);
  const f = site(t, { issues: Array.from({ length: 8 }, (_, i) => doneIssue(i + 1)), perPage: 2 });
  await register();
  const first = await runIndexPass({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, settings: jiraOnly, now: clock(), limits: { pages: 3 } });
  assert.equal(first.status, 'ok');
  const before = await store.loadIndexState(INSTALLATION, PROJECT);
  f.calls.jql.length = 0;
  f.rejectTokens(true);
  const expired = await runIndexPass({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, settings: jiraOnly, now: clock(T0 + 60000) });
  assert.equal(expired.status, 'cursor-lost');
  assert.equal(expired.reason, 'CURSOR_EXPIRED');
  assert.equal(f.calls.jql.length, 1);
  assert.equal(f.calls.jql[0].nextPageToken, before.cursorToken);
  const after = await store.loadIndexState(INSTALLATION, PROJECT);
  assert.deepEqual([after.cursorPages, after.cursorLastKey, after.cursorToken], [before.cursorPages, before.cursorLastKey, before.cursorToken], 'the refused run leaves the cursor exactly where it was');
});

test('pass: a reopened issue takes one resolver credit, not one per Done transition', async (t) => {
  const db = fakeIndexSql(t);
  const oldDone = {
    id: 'cl-old',
    created: '2026-11-15T08:00:00.000Z',
    author: { accountId: ACTOR },
    items: [{ field: 'status', fieldId: 'status', from: IN_PROGRESS_ID, to: DONE_ID }],
  };
  const reopened = {
    id: 'cl-back',
    created: '2026-11-19T08:00:00.000Z',
    author: { accountId: 'acct-robot' },
    items: [{ field: 'status', fieldId: 'status', from: DONE_ID, to: IN_PROGRESS_ID }],
  };
  const newDone = {
    id: 'cl-new',
    created: RESOLVED_AT,
    author: { accountId: 'acct-b' },
    items: [{ field: 'status', fieldId: 'status', from: IN_PROGRESS_ID, to: DONE_ID }],
  };
  const issue = doneIssue(7, { entries: [oldDone], updated: '2026-11-15T08:00:00.000Z' });
  const f = site(t, { issues: [issue], perPage: 10 });
  await register();
  await runIndexPass({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, settings: jiraOnly, now: clock() });
  assert.deepEqual(rowsOf(db, 'resolved-issue').map((row) => [row.account_id, row.evidence_id]),
    [[ACTOR, 'resolved-issue:KORCA-0007:cl-old']]);
  issue.entries = [oldDone, reopened, newDone];
  issue.updated = RESOLVED_AT;
  await indexResolutionFromEvent({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, issueId: '10007',
    issueKey: 'KORCA-0007', resolvedAt: RESOLVED_AT, actorAccountId: 'acct-b', settings: jiraOnly,
    now: clock(T0 + 60000),
  });
  assert.deepEqual(rowsOf(db, 'resolved-issue').map((row) => [row.account_id, row.evidence_id]),
    [['acct-b', 'resolved-issue:KORCA-0007:cl-new']],
    'the event writer already dropped the obsolete credit');
  await store.upsertIndexEvidence([{
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    topicKey: topicKeyOf('korca-topic-webhooks'), kind: 'resolved-issue',
    evidenceId: 'resolved-issue:KORCA-0007:cl-old', accountId: ACTOR,
    issueKey: 'KORCA-0007', refKey: 'KORCA-0007', input: {}, computedAs: 'app',
    source: 'jira-rest', issueUpdatedAt: '2026-11-15T08:00:00.000Z',
    resolvedAt: '2026-11-15T08:00:00.000Z', generation: 1,
  }]);
  assert.equal(rowsOf(db, 'resolved-issue').length, 2, 'both transitions are present before the sweep');
  const swept = await runIndexPass({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, reason: 'rebuild',
    settings: jiraOnly, now: clock(T0 + 120000),
  });
  assert.equal(swept.status, 'ok');
  assert.deepEqual(rowsOf(db, 'resolved-issue').map((row) => [row.account_id, row.evidence_id]),
    [['acct-b', 'resolved-issue:KORCA-0007:cl-new']],
    'the pass that read the issue reconciled the obsolete credit away, in the pass, not a year later');
});

test('pass: an unchanged issue is not re-read and a relabel moves membership inside the same pass', async (t) => {
  const db = fakeIndexSql(t);
  const f = site(t, { issues: [doneIssue(7, { labels: ['korca-topic-webhooks'] }), doneIssue(8, { labels: ['korca-topic-webhooks'] })], perPage: 10 });
  await register();
  await runIndexPass({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, settings: jiraOnly, now: clock() });
  assert.equal(rowsOf(db, 'resolved-issue').length, 2);
  f.relabel('KORCA-0007', ['korca-topic-kafka']);
  f.calls.changelog.length = 0;
  const second = await runIndexPass({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, settings: jiraOnly, now: clock(T0 + 3600000) });
  assert.equal(second.status, 'ok');
  assert.deepEqual(f.calls.changelog, ['KORCA-0007'], 'only the issue whose `updated` moved is re-read');
  const rows = rowsOf(db, 'resolved-issue');
  assert.equal(rows.length, 2, 'the relabelled issue moved topic, it did not gain a second credit');
  assert.deepEqual(rows.map((row) => row.issue_key).sort(), ['KORCA-0007', 'KORCA-0008']);
  const kafka = topicKeyOf('korca-topic-kafka');
  assert.equal(rows.find((row) => row.issue_key === 'KORCA-0007').topic_key, kafka);
  assert.equal(selectAll(db, 'expertise_topics').map((row) => row.label).includes('korca-topic-webhooks'), true, 'the topic still has KORCA-0008');
  assert.equal(second.swept, 0, 'the moved pair was deleted in-pass, not by the sweep');
});

test('pass: a vanished issue leaves the index only when the generation reaches the last page', async (t) => {
  const db = fakeIndexSql(t);
  const f = site(t, { issues: [doneIssue(7), doneIssue(8)], perPage: 10 });
  await register();
  await runIndexPass({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, settings: jiraOnly, now: clock() });
  assert.equal(countRows(db, 'expertise_evidence'), 2);
  f.hide('KORCA-0008');
  const walked = await runIndexPass({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, reason: 'rebuild',
    settings: jiraOnly, now: clock(T0 + 3600000), limits: { pages: 0 },
  });
  assert.equal(walked.terminal, false);
  assert.equal(countRows(db, 'expertise_evidence'), 2, 'a pass that walked nothing reconciles nothing');
  const terminal = await runIndexPass({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    settings: jiraOnly, now: clock(T0 + FULL_SWEEP_INTERVAL_MS + 7200000),
  });
  assert.equal(terminal.mode, 'full');
  assert.equal(terminal.swept, 1);
  assert.equal(countRows(db, 'expertise_evidence'), 1);
});

test('pass: a run that would exceed its row budget writes nothing past it and keeps its cursor', async (t) => {
  const db = fakeIndexSql(t);
  const f = site(t, { issues: Array.from({ length: 10 }, (_, i) => doneIssue(i + 1)), perPage: 10 });
  await register();
  const stopped = await runIndexPass({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, settings: jiraOnly, now: clock(), limits: { rows: 20 } });
  assert.equal(stopped.status, 'ok');
  assert.equal(stopped.pages, 0);
  assert.equal(countRows(db, 'expertise_evidence'), 0, 'the page is never written half-way');
  const state = await store.loadIndexState(INSTALLATION, PROJECT);
  assert.equal(state.cursorPages, 0);
  const whole = await runIndexPass({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, settings: jiraOnly, now: clock(T0 + 3600000), limits: { rows: INDEX_MAX_ROWS_PER_RUN } });
  assert.equal(whole.terminal, true);
  assert.equal(countRows(db, 'expertise_evidence'), 10, 'the next run takes the page it left');
  assert.equal(f.calls.jql.length, 2);
});

test('pass: a response naming another project or another cloud aborts before anything is written', async (t) => {
  const db = fakeIndexSql(t);
  const f = site(t, {
    issues: [doneIssue(7)],
    extraHit: { id: '20001', key: 'AUX-1', fields: { labels: ['korca-topic-elsewhere'] } },
  });
  await register();
  const mismatch = await runIndexPass({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, settings: jiraOnly, now: clock() });
  assert.equal(mismatch.status, 'unavailable');
  assert.equal(mismatch.reason, 'PROJECT_MISMATCH');
  assert.equal(countRows(db, 'expertise_evidence'), 0);
  assert.equal(countRows(db, 'expertise_topics'), 0);
  const wrongCloud = await runIndexPass({ installationId: INSTALLATION, cloudId: 'cloud-other', projectKey: PROJECT, settings: jiraOnly, now: clock(T0 + 60000) });
  assert.deepEqual({ status: wrongCloud.status, reason: wrongCloud.reason }, { status: 'skipped', reason: 'CLOUD_MISMATCH' });
  const unknown = await runIndexPass({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: 'NEVER-SEEN', settings: jiraOnly, now: clock(T0 + 120000) });
  assert.deepEqual({ status: unknown.status, reason: unknown.reason }, { status: 'skipped', reason: 'STATE_NOT_FOUND' });
  assert.equal(f.calls.jql.length, 1, 'a project the index does not know is never searched');
});

test('pass: an event arriving mid-scan defers on the project lease, and an event between slices outranks the older generation', async (t) => {
  const db = fakeIndexSql(t);
  const issues = Array.from({ length: 6 }, (_, i) => doneIssue(i + 1));
  let deferredDuringSlice = null;
  const f = site(t, {
    issues,
    perPage: 2,
    beforeSearch: async ({ page }) => {
      if (page !== 1 || deferredDuringSlice) return;
      try {
        await indexResolutionFromEvent({
          installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, issueId: '10003',
          issueKey: 'KORCA-0003', resolvedAt: RESOLVED_AT, actorAccountId: ACTOR, settings: jiraOnly,
          now: clock(T0 + 1000),
        });
      } catch (error) {
        deferredDuringSlice = error?.admissionRefusal?.reason || 'UNEXPECTED';
      }
    },
  });
  await register();
  const slice1 = await runIndexPass({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    settings: jiraOnly, now: clock(), limits: { pages: 1 },
  });
  assert.equal(slice1.status, 'ok');
  assert.equal(slice1.terminal, false);
  assert.equal(deferredDuringSlice, 'ADMISSION_LEASE', 'event defers while slice 1 holds the project lease');

  const landed = await indexResolutionFromEvent({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, issueId: '10003',
    issueKey: 'KORCA-0003', resolvedAt: RESOLVED_AT, actorAccountId: ACTOR, settings: jiraOnly,
    now: clock(T0 + 20000),
  });
  assert.ok(landed.generation > slice1.generation);
  const held = rowsOf(db, 'resolved-issue').find((row) => row.issue_key === 'KORCA-0003');
  assert.equal(held.computed_as, `user:${ACTOR}`, 'event row stamps the actor provenance');
  assert.equal(held.seen_generation, 2);
  await store.upsertIndexEvidence([{
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    topicKey: held.topic_key, kind: 'resolved-issue', evidenceId: held.evidence_id,
    accountId: ACTOR, issueKey: 'KORCA-0003', refKey: 'KORCA-0003', input: {},
    computedAs: 'app', source: 'jira-rest', issueUpdatedAt: RESOLVED_AT, resolvedAt: RESOLVED_AT,
    generation: slice1.generation,
  }]);
  const afterStaleWrite = rowsOf(db, 'resolved-issue').find((row) => row.issue_key === 'KORCA-0003');
  assert.equal(afterStaleWrite.computed_as, `user:${ACTOR}`, 'older generation cannot overwrite newer event row');
  assert.equal(afterStaleWrite.seen_generation, 2);
  assert.equal(f.calls.changelog.filter((key) => key === 'KORCA-0003').length, 1);
});

test('pass: source discovery rotates from its persisted positions and finds what appeared after the last run', async (t) => {
  const db = fakeIndexSql(t);
  const f = site(t, { issues: [doneIssue(7)], perPage: 10 });
  await register();
  await indexResolutionFromEvent({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, issueId: '10007',
    issueKey: 'KORCA-0007', resolvedAt: RESOLVED_AT, actorAccountId: ACTOR, settings: defaultSettings(), now: clock(),
  });
  assert.equal(rowsOf(db, 'pr-author').length, 0);
  assert.equal(rowsOf(db, 'doc-author').length, 0);
  f.link('10007', { id: 'pr-9', url: 'https://bitbucket.org/korca/pull-requests/9', title: 'Retry', status: 'MERGED' });
  f.mapCreator('pr-9', ['acct-c']);
  f.publish('page-1', { label: 'korca-topic-webhooks', title: 'Webhooks runbook', authorId: 'acct-d' });
  f.credit('page-1', { creatorAccountIds: ['acct-d'], contributorAccountIds: [] });
  f.calls.prReads.length = 0;
  f.calls.cql.length = 0;
  const result = await runIndexPass({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, settings: defaultSettings(), now: clock(T0 + 3600000) });
  assert.equal(result.status, 'ok');
  assert.equal(result.prIssues, 1);
  assert.equal(result.docTopics, 1);
  assert.deepEqual(rowsOf(db, 'pr-author').map((row) => [row.account_id, row.source, row.computed_as]), [['acct-c', 'teamwork-graph', 'user']]);
  assert.deepEqual(rowsOf(db, 'doc-author').map((row) => [row.account_id, row.computed_as]), [['acct-d', 'user']]);
  assert.equal(f.calls.prReads.length, 1, 'the rotated sweep read exactly the one resolution row it resumed on');
  assert.equal(f.calls.cql.length, 2, 'one topic search plus the superseded-label check');
  const state = await store.loadIndexState(INSTALLATION, PROJECT);
  assert.ok(state.prRotationKey, 'the PR rotation records where it got to');
  assert.ok(state.sourceCursorTopic, 'the runbook rotation records where it got to');
});

test('pass: each source rotation continues from its own position and wraps when it runs out', async (t) => {
  const db = fakeIndexSql(t);
  const labels = Array.from({ length: 5 }, (_, index) => `korca-topic-t${index}`);
  const f = site(t, {
    issues: Array.from({ length: 5 }, (_, index) => doneIssue(index + 1, { labels: [labels[index]] })),
    perPage: 10,
  });
  await register();
  await indexResolutionFromEvent({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, issueId: '10001',
    issueKey: 'KORCA-0001', resolvedAt: RESOLVED_AT, actorAccountId: ACTOR, settings: jiraOnly, now: clock(),
  });
  const settings = defaultSettings();
  const slice = { docTopics: 2, prRows: 2 };
  const walk = async (at) => runIndexPass({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, settings, now: clock(at), limits: slice,
  });
  const first = await walk(0);
  assert.deepEqual([first.docTopics, first.prIssues], [2, 2], 'a run reads its share of each source');
  const second = await walk(3600000);
  assert.deepEqual([second.docTopics, second.prIssues], [2, 2], 'and the next run takes the next two, not the same two');
  const third = await walk(7200000);
  assert.deepEqual([third.docTopics, third.prIssues], [1, 1], 'the third run finishes the five and then wraps');
  const fourth = await walk(10800000);
  assert.deepEqual([fourth.docTopics, fourth.prIssues], [2, 2], 'a wrapped rotation starts the source over');
  assert.equal(f.calls.cql.filter((cql) => /label = "korca-topic-/.test(cql)).length, 7,
    'the four runs spent 2 + 2 + 1 + 2 topic reads on it, not the same two four times');
  assert.equal(new Set(f.calls.prReads).size, 5, 'every resolution row reached the Graph');
  assert.equal(f.calls.prReads.length, 7, 'and the wrapped rotation read the first two again');
  assert.deepEqual(membershipKeys(db), Array.from({ length: 5 }, (_, index) => issueKey(index + 1)).sort());
  const state = await store.loadIndexState(INSTALLATION, PROJECT);
  assert.ok(state.sourceCursorTopic && state.prRotationKey, 'both positions persist after a completed pass');
});

test('pass: PR credit the rotation has not reached survives every Jira read, and reconciles when it does', async (t) => {
  const db = fakeIndexSql(t);
  const f = site(t, {
    issues: [doneIssue(1, { labels: ['korca-topic-t0'] }), doneIssue(2, { labels: ['korca-topic-t1'] })],
    perPage: 10,
  });
  await register();
  await indexResolutionFromEvent({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, issueId: '10001',
    issueKey: 'KORCA-0001', resolvedAt: RESOLVED_AT, actorAccountId: ACTOR, settings: jiraOnly, now: clock(),
  });
  const pull = (prId) => ({
    id: prId, url: `https://bitbucket.org/korca/pull-requests/${prId}`, title: 'Fix', status: 'MERGED',
  });
  f.link('10001', pull('pr-1')); f.mapCreator('pr-1', ['acct-c']);
  f.link('10002', pull('pr-2')); f.mapCreator('pr-2', ['acct-c']);
  const seeded = await runIndexPass({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, settings: defaultSettings(),
    now: clock(), limits: { prRows: 2 },
  });
  assert.equal(seeded.status, 'ok');
  assert.equal(rowsOf(db, 'pr-author').length, 2, 'both credits start out indexed');
  f.calls.prReads.length = 0;
  const sliced = await runIndexPass({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, settings: defaultSettings(),
    now: clock(T0 + 3600000), limits: { prRows: 1 },
  });
  assert.equal(sliced.status, 'ok');
  assert.equal(sliced.prIssues, 1, 'one resolution row reached the Graph');
  assert.equal(rowsOf(db, 'pr-author').length, 2,
    'and the pull request the rotation has not reached keeps its credit through the pages and the sweep');
  f.mapCreator('pr-1', []);
  const resumed = await runIndexPass({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, settings: defaultSettings(),
    now: clock(T0 + 7200000), limits: { prRows: 3 },
  });
  assert.equal(resumed.prIssues, 1, 'the rotation continues from the row its slice stopped at');
  assert.equal(rowsOf(db, 'pr-author').length, 2, 'nothing is reconciled for an issue it has not read');
  const wrapped = await runIndexPass({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, settings: defaultSettings(),
    now: clock(T0 + 10800000), limits: { prRows: 3 },
  });
  assert.equal(wrapped.prIssues, 2, 'a read past the position wraps and covers the whole source');
  assert.deepEqual(rowsOf(db, 'pr-author').map((row) => row.issue_key), ['KORCA-0002'],
    'the credit a completed discovery proved absent is gone, the one it confirmed is not');
});

test('pass: a 50-pair rotation slice reconciles 50 pairs and leaves the 51st topic credit alone', async (t) => {
  const db = fakeIndexSql(t);
  const labels = Array.from({ length: 51 }, (_, index) => `korca-topic-t${index}`);
  const f = site(t, { issues: [doneIssue(1, { labels })], perPage: 10 });
  await register();
  await indexResolutionFromEvent({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, issueId: '10001',
    issueKey: 'KORCA-0001', resolvedAt: RESOLVED_AT, actorAccountId: ACTOR, settings: jiraOnly, now: clock(),
  });
  f.link('10001', { id: 'pr-1', url: 'https://bitbucket.org/korca/pull-requests/1', title: 'Fix', status: 'MERGED' });
  f.mapCreator('pr-1', ['acct-c']);
  const seeded = await runIndexPass({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, settings: defaultSettings(),
    now: clock(), limits: { prRows: 51 },
  });
  assert.equal(seeded.status, 'ok');
  assert.equal(rowsOf(db, 'pr-author').length, 51, 'every one of the 51 topic credits starts out indexed');
  f.calls.prReads.length = 0;
  const sliced = await runIndexPass({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, settings: defaultSettings(),
    now: clock(T0 + 3600000),
  });
  assert.equal(sliced.status, 'ok');
  assert.equal(sliced.prIssues, 50, 'the default slice carried 50 pairs of one issue');
  assert.equal(f.calls.prReads.length, 1, 'and read the linked pull requests of that issue once');
  assert.equal(rowsOf(db, 'pr-author').length, 51, 'the 51st topic credit survives a slice that never reached it');
  f.mapCreator('pr-1', []);
  const resumed = await runIndexPass({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, settings: defaultSettings(),
    now: clock(T0 + 7200000), limits: { prRows: 51 },
  });
  assert.equal(resumed.prIssues, 1, 'the rotation continues from the pair its slice stopped at');
  assert.equal(rowsOf(db, 'pr-author').length, 50, 'the pair whose creator loss was proved loses its credit');
  const wrapped = await runIndexPass({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, settings: defaultSettings(),
    now: clock(T0 + 10800000), limits: { prRows: 51 },
  });
  assert.equal(wrapped.prIssues, 51, 'a read past the position wraps and covers every pair');
  assert.equal(rowsOf(db, 'pr-author').length, 0, 'and the coverage the narrowing withheld arrives run two later');
});

test('pass: a transient creator-lookup error keeps the credit it failed to re-prove', async (t) => {
  const db = fakeIndexSql(t);
  const f = site(t, { issues: [doneIssue(1, { labels: ['korca-topic-t0'] })], perPage: 10 });
  await register();
  await indexResolutionFromEvent({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, issueId: '10001',
    issueKey: 'KORCA-0001', resolvedAt: RESOLVED_AT, actorAccountId: ACTOR, settings: jiraOnly, now: clock(),
  });
  f.link('10001', { id: 'pr-1', url: 'https://bitbucket.org/korca/pull-requests/1', title: 'Fix', status: 'MERGED' });
  f.mapCreator('pr-1', ['acct-c']);
  const seeded = await runIndexPass({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, settings: defaultSettings(), now: clock(),
  });
  assert.equal(seeded.status, 'ok');
  assert.equal(rowsOf(db, 'pr-author').length, 1, 'the credit starts out indexed');
  f.failCreator('pr-1');
  const logs = [];
  const failed = await runIndexPass({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, settings: defaultSettings(),
    now: clock(T0 + 3600000), log: (line) => logs.push(line),
  });
  assert.equal(failed.status, 'ok', 'one unreadable creator does not stop the pass');
  assert.equal(rowsOf(db, 'pr-author').length, 1, 'one transient alias error keeps the existing credit: 1 stays 1');
  assert.ok(logs.some((line) => line.action === 'index_pr_creator_incomplete'), 'and the pass says what it could not read');
  f.clearCreatorFailures();
  f.mapCreator('pr-1', []);
  const settled = await runIndexPass({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, settings: defaultSettings(),
    now: clock(T0 + 7200000), log: () => {},
  });
  assert.equal(settled.status, 'ok');
  assert.equal(rowsOf(db, 'pr-author').length, 0, 'a completed discovery that found no creator takes the credit');
});

test('pass: a label that moved off a topic takes that pair pull request credit with it', async (t) => {
  const db = fakeIndexSql(t);
  const f = site(t, {
    issues: [doneIssue(1, { labels: ['korca-topic-webhooks'] }), doneIssue(2, { labels: ['korca-topic-webhooks'] })],
    perPage: 10,
  });
  const args = { installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT };
  await register();
  await indexResolutionFromEvent({
    ...args, issueId: '10001', issueKey: 'KORCA-0001', resolvedAt: RESOLVED_AT, actorAccountId: ACTOR,
    settings: jiraOnly, now: clock(),
  });
  const pull = (prId) => ({
    id: prId, url: `https://bitbucket.org/korca/pull-requests/${prId}`, title: 'Fix', status: 'MERGED',
  });
  f.link('10001', pull('pr-1')); f.mapCreator('pr-1', ['acct-c']);
  f.link('10002', pull('pr-2')); f.mapCreator('pr-2', ['acct-c']);
  const seeded = await runIndexPass({ ...args, settings: defaultSettings(), now: clock() });
  assert.equal(seeded.status, 'ok');
  assert.equal(rowsOf(db, 'pr-author').length, 2, 'both issues start with pull request credit on the webhooks topic');
  const webhooks = topicKeyOf('korca-topic-webhooks');
  await store.upsertIndexEvidence([{
    ...args, topicKey: webhooks, kind: 'pr-author', evidenceId: 'pr:pr-9@KORCA-0001#acct-e',
    accountId: 'acct-e', issueKey: issueKey(1), refKey: 'https://bitbucket.org/korca/pull-requests/9',
    input: {}, computedAs: `user:acct-e`, source: 'teamwork-graph', generation: 9999,
  }]);
  f.relabel(issueKey(1), ['korca-topic-billing']);
  const moved = await runIndexPass({ ...args, settings: defaultSettings(), now: clock(T0 + 3600000) });
  assert.equal(moved.status, 'ok');
  const oldPair = (kind) => rowsOf(db, kind)
    .filter((row) => row.issue_key === issueKey(1) && row.topic_key === webhooks);
  assert.equal(oldPair('resolved-issue').length, 0, 'the topic the issue left lost its resolver credit');
  assert.equal(oldPair('pr-author').filter((row) => row.account_id === 'acct-c').length, 0,
    'and the pull request credit that hung under the same pair goes with it, in the pass that noticed');
  assert.equal(oldPair('pr-author').length, 1, 'only the row a newer event generation wrote is out of reach');
  assert.equal(oldPair('pr-author')[0].account_id, 'acct-e');
  for (let i = 2; i <= 3; i += 1) {
    const again = await runIndexPass({ ...args, settings: defaultSettings(), now: clock(T0 + i * 3600000) });
    assert.equal(again.terminal, true, 'each pass walked the whole project');
    assert.equal(oldPair('pr-author').length, 1, 'and the moved pair stays as the sweep left it');
  }
  assert.equal(rowsOf(db, 'pr-author').filter((row) => row.issue_key === issueKey(2)).length, 1,
    'the issue that never moved keeps its credit');
  assert.equal(rowsOf(db, 'pr-author').filter((row) => row.issue_key === issueKey(1)
    && row.topic_key === topicKeyOf('korca-topic-billing')).length, 1,
    "the topic the issue moved TO earns the same pull request's credit on its own pair");
});

for (const mode of ['pr-delete', 'settle-after-resolver-delete']) {
  test(`pass: an interrupted old-topic cleanup still finishes the pull request credit (${mode})`, async (t) => {
    let armed = false;
    let settleNext = false;
    const db = fakeIndexSql(t, {
      fail: (query) => {
        if (!armed) return null;
        if (mode === 'settle-after-resolver-delete' && query.startsWith('DELETE FROM expertise_evidence')
          && query.includes("kind = 'resolved-issue'")) {
          settleNext = true;
          return null;
        }
        const prDelete = mode === 'pr-delete' && query.startsWith('DELETE FROM expertise_evidence')
          && query.includes("kind = 'pr-author'") && query.includes('(issue_key, topic_key) IN');
        const settle = settleNext && query.includes('SET exec_milliseconds = CASE WHEN');
        if (!prDelete && !settle) return null;
        settleNext = false;
        return Object.assign(new Error('too many requests'), { responseDetails: { status: 429 } });
      },
    });
    const f = site(t, {
      issues: [doneIssue(1, { labels: ['korca-topic-webhooks'] }), doneIssue(2, { labels: ['korca-topic-webhooks'] })],
      perPage: 10,
    });
    const args = { installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT };
    await register();
    await indexResolutionFromEvent({
      ...args, issueId: '10001', issueKey: 'KORCA-0001', resolvedAt: RESOLVED_AT, actorAccountId: ACTOR,
      settings: jiraOnly, now: clock(),
    });
    const pull = (prId) => ({
      id: prId, url: `https://bitbucket.org/korca/pull-requests/${prId}`, title: 'Fix', status: 'MERGED',
    });
    f.link('10001', pull('pr-1')); f.mapCreator('pr-1', ['acct-c']);
    f.link('10002', pull('pr-2')); f.mapCreator('pr-2', ['acct-c']);
    const seeded = await runIndexPass({ ...args, settings: defaultSettings(), now: clock() });
    assert.equal(seeded.status, 'ok');
    const webhooks = topicKeyOf('korca-topic-webhooks');
    const oldPair = (kind) => rowsOf(db, kind)
      .filter((row) => row.issue_key === issueKey(1) && row.topic_key === webhooks);
    assert.equal(oldPair('pr-author').length, 1, 'the pair starts with resolver and pull request credit');
    f.relabel(issueKey(1), ['korca-topic-billing']);
    const pushes = queued(t);
    armed = true;
    const body = indexRunBody({ ...args, reason: 'scheduled' });
    const stopped = await consumeIndexRun({ body }, { now: clock(T0 + 3600000) });
    assert.equal(stopped.outcome, 'deferred', 'the platform closed the window mid-cleanup');
    assert.equal(stopped.code, 'SQL_RATE_LIMIT');
    assert.equal(pushes.length, 1);
    assert.equal(pushes[0].delayInSeconds, indexBackoffSeconds(1));
    armed = false;
    const resumed = await consumeIndexRun({ body: pushes[0].body }, { now: clock(T0 + 3660000) });
    assert.equal(resumed.status, 'ok', 'the retry completed the pass');
    for (let pass = 2; pass <= 3; pass += 1) {
      assert.equal((await runIndexPass({ ...args, settings: defaultSettings(), now: clock(T0 + pass * 3600000) })).terminal, true);
    }
    assert.equal(oldPair('resolved-issue').length, 0, 'the old topic lost its resolver credit');
    assert.equal(oldPair('pr-author').length, 0, 'and the retry finished taking its pull request credit too');
    assert.equal(rowsOf(db, 'pr-author').filter((row) => row.issue_key === issueKey(2)).length, 1,
      'the issue that never moved kept its credit through the interruption');
  });
}

test('pass: a reopened issue takes its pull request credit with it through this generation', async (t) => {
  const db = fakeIndexSql(t);
  const f = site(t, { issues: [doneIssue(1), doneIssue(2, { labels: ['korca-topic-billing'] })], perPage: 10 });
  const args = { installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT };
  await register();
  await indexResolutionFromEvent({
    ...args, issueId: '10001', issueKey: 'KORCA-0001', resolvedAt: RESOLVED_AT, actorAccountId: ACTOR,
    settings: jiraOnly, now: clock(),
  });
  f.link('10001', { id: 'pr-1', url: 'https://bitbucket.org/korca/pull-requests/1', title: 'Fix', status: 'MERGED' });
  f.mapCreator('pr-1', ['acct-c']);
  const seeded = await runIndexPass({ ...args, settings: defaultSettings(), now: clock() });
  assert.equal(seeded.status, 'ok');
  assert.equal(rowsOf(db, 'pr-author').length, 1, 'the issue starts with pull request credit');
  await store.upsertIndexEvidence([{
    ...args, topicKey: topicKeyOf('korca-topic-webhooks'), kind: 'pr-author',
    evidenceId: 'pr:pr-9@KORCA-0001#acct-e', accountId: 'acct-e', issueKey: issueKey(1),
    refKey: 'https://bitbucket.org/korca/pull-requests/9',
    input: {}, computedAs: `user:acct-e`, source: 'teamwork-graph', generation: 9999,
  }]);
  f.hide(issueKey(1));
  for (let i = 1; i <= 3; i += 1) {
    const pass = await runIndexPass({
      ...args, settings: defaultSettings(), now: clock(T0 + i * (FULL_SWEEP_INTERVAL_MS + 3600000)),
    });
    assert.equal(pass.mode, 'full');
    assert.equal(pass.terminal, true, 'each sweep reached the last page');
  }
  assert.equal(membershipKeys(db).includes(issueKey(1)), false, 'the reopened issue left the counted membership');
  assert.equal(rowsOf(db, 'resolved-issue').filter((row) => row.issue_key === issueKey(1)).length, 0,
    'and its resolver credit with it');
  assert.deepEqual(rowsOf(db, 'pr-author').filter((row) => row.issue_key === issueKey(1)).map((row) => row.account_id),
    ['acct-e'], 'the credit this sweep re-stamped is gone too, and only a newer event generation survives it');
});

test('pass: with no actor identity ever recorded, background PR discovery is skipped with a code', async (t) => {
  fakeIndexSql(t);
  const f = site(t, { issues: [doneIssue(7)], perPage: 10 });
  await register();
  const logs = [];
  const result = await runIndexPass({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, settings: defaultSettings(), now: clock(), log: (line) => logs.push(line) });
  assert.equal(result.status, 'ok');
  assert.equal(result.prIssues, 0);
  assert.equal(f.calls.prReads.length, 0, 'Teamwork Graph has no asApp path, so nothing is read as nobody');
  assert.ok(logs.some((line) => line.code === 'NO_ACTOR_FOR_GRAPH'));
});

test('admission: a lease held by another writer refuses the run before it reads or writes', async (t) => {
  const db = fakeIndexSql(t);
  const f = site(t, { issues: [doneIssue(7)], perPage: 10 });
  await register();
  const now = clock();
  const slotKey = indexLeaseSlot(INSTALLATION, PROJECT);
  const held = await claimSqlLease({ installationId: INSTALLATION, slotKey, leaseClass: INDEX_LEASE_CLASS, ownerId: 'other-pass', now });
  assert.ok(held);
  const result = await runIndexPass({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, settings: jiraOnly, now, log: () => {} });
  assert.equal(result.status, 'refused');
  assert.equal(result.reason, 'ADMISSION_LEASE');
  assert.equal(f.calls.jql.length, 0);
  assert.equal(countRows(db, 'expertise_evidence'), 0);
});

test('admission: a full shared window stops the pass before it reads and the run is re-queued, not dropped', async (t) => {
  const db = fakeIndexSql(t);
  const f = site(t, { issues: Array.from({ length: 8 }, (_, i) => doneIssue(i + 1)), perPage: 2 });
  await register();
  const pushes = queued(t);
  const now = clock();
  assert.equal(await fillTheWindow(now()), true);
  const event = { body: indexRunBody({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, reason: 'scheduled' }) };
  const deferred = await consumeIndexRun(event, { now });
  assert.equal(deferred.outcome, 'deferred');
  assert.equal(deferred.code, 'SQL_ADMISSION');
  assert.equal(f.calls.jql.length, 0, 'a run the window cannot pay for never starts reading');
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].body.reason, 'continuation');
  assert.ok(pushes[0].delayInSeconds >= 1 && pushes[0].delayInSeconds <= 900);
  assert.equal(countRows(db, 'expertise_evidence'), 0);
  const state = await store.loadIndexState(INSTALLATION, PROJECT);
  assert.deepEqual([state.cursorPages, state.cursorLastKey, state.terminalReached], [0, null, false], 'the refused run dropped nothing: the next one starts at the first page');
  const later = await runIndexPass({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, settings: jiraOnly,
    reason: 'continuation', now: clock(T0 + 120000),
  });
  assert.equal(later.status, 'ok');
  assert.equal(countRows(db, 'expertise_evidence'), 8);
  assert.equal(f.calls.jql.length, 4);
});

test('admission: a full window is reported as refused, never as superseded', async (t) => {
  const db = fakeIndexSql(t);
  const f = site(t, { issues: Array.from({ length: 4 }, (_, i) => doneIssue(i + 1)), perPage: 2 });
  await register();
  const now = clock();
  assert.equal(await fillTheWindow(now()), true);
  const result = await runIndexPass({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, settings: jiraOnly, now });
  assert.equal(result.status, 'refused');
  assert.equal(result.reason, 'SQL_ADMISSION');
  assert.ok(result.retryAfterMs >= 1000, 'a refusal says when to come back, so the re-queue is not left to guess');
  assert.equal(result.generation, null, 'a refused run never took a generation, so it has none to report');
  assert.equal(f.calls.jql.length, 0);
  assert.equal(countRows(db, 'expertise_evidence'), 0);
});

test('admission: a window that closes mid-page re-queues the continuation instead of reporting superseded', async (t) => {
  const db = fakeIndexSql(t);
  const now = clock();
  let filled = false;
  const f = site(t, {
    issues: Array.from({ length: 8 }, (_, i) => doneIssue(i + 1)),
    perPage: 2,
    beforeSearch: async ({ page }) => {
      if (page !== 3 || filled) return;
      filled = true;
      await fillTheWindow(now());
    },
  });
  await register();
  const pushes = queued(t);
  const deferred = await consumeIndexRun({ body: indexRunBody({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, reason: 'scheduled' }) }, { now });
  assert.equal(filled, true, 'another writer closed the window on the third page');
  assert.equal(deferred.outcome, 'deferred');
  assert.equal(deferred.code, 'SQL_ADMISSION');
  assert.equal(f.calls.jql.length, 3, 'the run noticed before it wrote the page it could not pay for');
  assert.equal(pushes.length, 1, 'a refusal re-queues; only a superseded generation ends the run');
  assert.equal(pushes[0].body.reason, 'continuation');
  const state = await store.loadIndexState(INSTALLATION, PROJECT);
  assert.deepEqual([state.cursorPages, state.cursorLastKey, state.cursorToken], [2, 'KORCA-0004', 't-4'], 'the cursor holds the last page that was paid for');
  assert.equal(countRows(db, 'expertise_evidence'), 4);
});

test('admission: a SQL rate-limit error re-queues with backoff and loses neither the cursor nor the work', async (t) => {
  let armed = false;
  let fired = false;
  const db = fakeIndexSql(t, {
    fail: (query) => {
      if (!armed || fired || !query.startsWith('INSERT INTO expertise_index_issues')) return null;
      fired = true;
      return Object.assign(new Error('Too many statements'),
        { code: 'SQL_EXECUTION_ERROR', responseDetails: { status: 429 } });
    },
  });
  const now = clock();
  const f = site(t, {
    issues: Array.from({ length: 250 }, (_, i) => doneIssue(i + 1)),
    perPage: 100,
    beforeSearch: ({ page }) => { if (page === 2) armed = true; },
  });
  await register();
  const pushes = queued(t);
  const body = indexRunBody({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, reason: 'scheduled' });
  const deferred = await consumeIndexRun({ body }, { now });
  assert.equal(fired, true, 'the platform closed the window on the second page');
  assert.equal(deferred.outcome, 'deferred');
  assert.equal(deferred.code, 'SQL_RATE_LIMIT', 'the refusal names the platform limit, not the exhausted estimate');
  assert.equal(deferred.attempt, 1, 'the re-queued run knows it was backed off once');
  assert.equal(pushes.length, 1, 'a refused run re-queues itself once');
  assert.equal(pushes[0].delayInSeconds, indexBackoffSeconds(1), 'and waits the backoff, not the 30-second continuation');
  assert.equal(pushes[0].body.attempt, 1, 'the attempt travels with the body');
  const state = await store.loadIndexState(INSTALLATION, PROJECT);
  assert.deepEqual([state.cursorPages, state.cursorLastKey, state.cursorToken], [1, 'KORCA-0100', 't-100'],
    'the cursor holds the page that was paid for');
  assert.equal(membershipKeys(db).length, 100, 'the work the first page finished is in the database');
  f.calls.jql.length = 0;
  const resumed = await consumeIndexRun({ body: pushes[0].body }, { now: clock(T0 + 60000) });
  assert.equal(resumed.outcome, 'ok', 'the backed-off run finishes the sweep');
  assert.equal(f.calls.jql.length, 2, 'it picked the sweep up on page two instead of walking the project again');
  assert.equal(membershipKeys(db).length, 250, 'and every issue the project has is indexed');
});

test('admission: a throttle on the ledger bookkeeping re-queues with the backoff instead of throwing', async (t) => {
  let armed = false;
  const db = fakeIndexSql(t, {
    fail: (query) => (armed
      && query.startsWith('UPDATE expertise_sql_admission') && query.includes('SET exec_milliseconds')
      ? Object.assign(new Error('too many requests'), { code: 'SQL_EXECUTION_ERROR', responseDetails: { status: 429 } })
      : null),
  });
  site(t, { issues: [doneIssue(1)], perPage: 10 });
  await register();
  const pushes = queued(t);
  armed = true;
  const body = indexRunBody({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, reason: 'scheduled' });
  const throttled = await consumeIndexRun({ body }, { now: clock() });
  assert.equal(throttled.outcome, 'deferred', 'the run stopped on the throttle instead of throwing');
  assert.equal(throttled.code, 'SQL_RATE_LIMIT');
  assert.equal(throttled.attempt, 1, 'and it is the backed-off attempt the next run inherits');
  assert.equal(pushes.length, 1, 'a throttled run re-queues itself on a delay');
  assert.equal(pushes[0].delayInSeconds, indexBackoffSeconds(1));
  assert.equal(membershipKeys(db).length, 0, 'the throttled run wrote nothing');
  armed = false;
  const resumed = await consumeIndexRun({ body: pushes[0].body }, { now: clock(T0 + 60000) });
  assert.equal(resumed.outcome, 'ok');
  assert.equal(membershipKeys(db).length, 1, 'and nothing was lost between the two runs');
});

for (const mode of ['slot', 'claim']) {
  test(`admission: a throttle on the lease claim re-queues with the backoff (${mode})`, async (t) => {
    let armed = false;
    const db = fakeIndexSql(t, {
      fail: (query) => {
        if (!armed) return null;
        const hit = mode === 'slot'
          ? query.startsWith('INSERT INTO expertise_sql_admission')
          : query.startsWith('UPDATE expertise_sql_admission') && query.includes('SET lease_owner = ?');
        if (!hit) return null;
        return Object.assign(new Error('too many requests'), { responseDetails: { status: 429 } });
      },
    });
    site(t, { issues: [doneIssue(1)], perPage: 10 });
    await register();
    const pushes = queued(t);
    const args = { installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT };
    armed = true;
    const body = indexRunBody({ ...args, reason: 'scheduled' });
    const throttled = await consumeIndexRun({ body }, { now: clock() });
    assert.equal(throttled.outcome, 'deferred', `a ${mode} throttle reaches the consumer as a status`);
    assert.equal(throttled.code, 'SQL_RATE_LIMIT', 'named as the platform limit, not as a lost lease');
    assert.equal(throttled.attempt, 1, 'and it is the backed-off attempt the next run inherits');
    assert.equal(pushes.length, 1, `the ${mode} throttle queued its own continuation instead of throwing`);
    assert.equal(pushes[0].delayInSeconds, indexBackoffSeconds(1));
    assert.equal(membershipKeys(db).length, 0, 'the throttled run wrote nothing');
    armed = false;
    const resumed = await consumeIndexRun({ body: pushes[0].body }, { now: clock(T0 + 60000) });
    assert.equal(resumed.outcome, 'ok', 'the backed-off run does the work');
    assert.equal(membershipKeys(db).length, 1, 'and nothing was lost between the two runs');
  });
}

test('admission: a throttle on the lease renewal re-queues with the backoff and keeps the cursor', async (t) => {
  const now = clock();
  const db = fakeIndexSql(t, {
    fail: (query) => (query.includes('SET lease_expires_at = ?, lease_revision = lease_revision + 1')
      ? Object.assign(new Error('too many requests'), { responseDetails: { status: 429 } })
      : null),
  });
  const f = site(t, {
    issues: Array.from({ length: 6 }, (_, i) => doneIssue(i + 1)),
    perPage: 2,
    beforeSearch: ({ page }) => { if (page > 1) now.jump(SQL_LEASE_RENEW_MS * 2); },
  });
  await register();
  const pushes = queued(t);
  const deferred = await consumeIndexRun(
    { body: indexRunBody({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, reason: 'scheduled' }) },
    { now },
  );
  assert.equal(deferred.outcome, 'deferred', 'the throttled renewal reaches the consumer as a status');
  assert.equal(deferred.code, 'SQL_RATE_LIMIT', 'named as the platform limit, not as a lost lease');
  assert.equal(deferred.attempt, 1);
  assert.equal(pushes.length, 1, 'the run queued its own continuation instead of throwing');
  assert.equal(pushes[0].delayInSeconds, indexBackoffSeconds(1));
  const state = await store.loadIndexState(INSTALLATION, PROJECT);
  assert.equal(state.cursorPages, 2, 'the pages already paid for are where the continuation resumes');
  assert.equal(state.terminalReached, false);
  assert.equal(membershipKeys(db).length, 4, 'and the work those pages finished is in the database');
  const resumed = await consumeIndexRun({ body: pushes[0].body }, { now: clock(T0 + 60000) });
  assert.equal(resumed.outcome, 'ok', 'the backed-off run finishes the project');
  assert.equal(membershipKeys(db).length, 6);
});

for (const departed of [false, true]) {
  test(`cleanup: pull request credit follows the pair, not the resolver row (${departed ? 'with the control' : 'surviving pair'})`, async (t) => {
    const db = fakeIndexSql(t);
    const oldDone = {
      id: 'cl-old', created: '2026-11-15T08:00:00.000Z', author: { accountId: ACTOR },
      items: [{ field: 'status', fieldId: 'status', from: IN_PROGRESS_ID, to: DONE_ID }],
    };
    const reopened = {
      id: 'cl-back', created: '2026-11-17T09:00:00.000Z', author: { accountId: 'acct-robot' },
      items: [{ field: 'status', fieldId: 'status', from: DONE_ID, to: IN_PROGRESS_ID }],
    };
    const newDone = {
      id: 'cl-new', created: RESOLVED_AT, author: { accountId: 'acct-b' },
      items: [{ field: 'status', fieldId: 'status', from: IN_PROGRESS_ID, to: DONE_ID }],
    };
    const pull = (id) => ({
      id, url: `https://bitbucket.org/korca/pull-requests/${id}`, title: 'Fix', status: 'MERGED',
    });
    const issue = doneIssue(1, {
      labels: ['korca-topic-webhooks'], entries: [oldDone], updated: '2026-11-15T08:00:00.000Z',
    });
    const f = site(t, { issues: [issue, doneIssue(2, { labels: ['korca-topic-webhooks'] })], perPage: 10 });
    const args = { installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT };
    const event = (resolvedAt, actorAccountId, at) => indexResolutionFromEvent({
      ...args,
      issueId: '10001',
      issueKey: issueKey(1),
      resolvedAt,
      actorAccountId,
      settings: jiraOnly,
      now: clock(at),
    });
    await register();
    await event('2026-11-15T08:00:00.000Z', ACTOR, T0);
    f.link('10001', pull('pr-1'));
    f.mapCreator('pr-1', ['acct-c']);
    const seeded = await runIndexPass({ ...args, settings: defaultSettings(), now: clock() });
    assert.equal(seeded.status, 'ok');
    const creditOn = (label) => rowsOf(db, 'pr-author')
      .filter((row) => row.issue_key === issueKey(1) && row.topic_key === topicKeyOf(label));
    assert.equal(creditOn('korca-topic-webhooks').length, 1, 'the pair starts with a resolver and pull request credit');
    issue.entries = [oldDone, reopened, newDone];
    f.relabel(issueKey(1), ['korca-topic-webhooks', 'korca-topic-billing'], RESOLVED_AT);
    await event(RESOLVED_AT, 'acct-b', T0 + 60000);
    f.failCreator('pr-1');
    for (let pass = 1; pass <= 3; pass += 1) {
      const again = await runIndexPass({ ...args, settings: defaultSettings(), now: clock(T0 + pass * 3600000) });
      assert.equal(again.terminal, true, `sweep ${pass} reached the last page`);
    }
    const webhooks = rowsOf(db, 'resolved-issue')
      .filter((row) => row.issue_key === issueKey(1) && row.topic_key === topicKeyOf('korca-topic-webhooks'));
    assert.deepEqual(webhooks.map((row) => row.account_id), ['acct-b'], 'the obsolete resolver identity is gone');
    assert.equal(creditOn('korca-topic-webhooks').length, 1, 'and the pair that kept a resolver row kept its credit');
    if (!departed) return;
    f.clearCreatorFailures();
    f.relabel(issueKey(1), ['korca-topic-billing']);
    for (let pass = 1; pass <= 2; pass += 1) {
      const again = await runIndexPass({ ...args, settings: defaultSettings(), now: clock(T0 + (pass + 3) * 3600000) });
      assert.equal(again.terminal, true, `sweep ${pass} reached the last page`);
    }
    assert.equal(creditOn('korca-topic-webhooks').length, 0, 'a pair with no surviving resolver loses its credit');
  });
}

test('rebuild: a throttle on the rebuild admission answers with a retry', async (t) => {
  let armed = false;
  fakeIndexSql(t, {
    fail: (query) => (armed && query.includes('SET rebuild_last_admitted_at = ?')
      ? Object.assign(new Error('too many requests'), { responseDetails: { status: 429 } })
      : null),
  });
  site(t, { issues: [doneIssue(1)], perPage: 10 });
  const pushes = queued(t);
  const viewer = { accountId: 'acct-admin', installationId: INSTALLATION, cloudId: CLOUD };
  armed = true;
  const throttled = await rebuildExpertiseIndex({ viewer, projectKey: PROJECT });
  assert.equal(throttled.ok, false);
  assert.equal(throttled.code, 'SQL_RATE_LIMIT', 'the rate limit is named, not swallowed as a generic failure');
  assert.match(throttled.message, /try again shortly/i);
  assert.equal(pushes.length, 0, 'a refused admission queues nothing');
  armed = false;
  const retried = await rebuildExpertiseIndex({ viewer, projectKey: PROJECT });
  assert.equal(retried.ok, true);
  assert.equal(retried.queued, true);
  assert.equal(pushes.length, 1, 'and once the window frees, the same click queues the rebuild');
});

test('consumer: a body that is not an index run is ignored and the run body shape is what the queue carries', async (t) => {
  fakeIndexSql(t);
  site(t, { issues: [] });
  const pushes = queued(t);
  assert.deepEqual(await consumeIndexRun({ body: { kind: 'analysis-job', jobId: 'job-1' } }), { outcome: 'ignored', code: 'NOT_INDEX_RUN' });
  await enqueueIndexRun({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, reason: 'scheduled' });
  assert.deepEqual(pushes[0], {
    body: { kind: 'index-run', installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, reason: 'scheduled' },
    concurrency: { key: 'index|KORCA', limit: 1 },
  });
});

test('index event: a resolution write is its own job, keyed by the issue', async (t) => {
  const db = fakeIndexSql(t);
  const f = site(t, { issues: [doneIssue(7)] });
  const pushes = queued(t);
  const body = indexEventBody({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    issueId: '10007', issueKey: 'KORCA-0007', resolvedAt: RESOLVED_AT, actorAccountId: ACTOR,
  });
  const job = await enqueueIndexResolution({ ...body, kind: undefined });
  assert.ok(job.jobId);
  assert.deepEqual(pushes[0].body, body);
  assert.deepEqual(pushes[0].concurrency, { key: 'index-event|KORCA-0007', limit: 1 });
  assert.equal(parseIndexRunBody({ body }), null, 'an index event is not an index run');
  assert.deepEqual(parseIndexEventBody({ body }), {
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    issueId: '10007', issueKey: 'KORCA-0007', resolvedAt: RESOLVED_AT, actorAccountId: ACTOR,
  });
  assert.equal(parseIndexEventBody({ body: { ...body, issueKey: '' } }), null);
  assert.equal(parseIndexEventBody({ body: { ...body, kind: 'index-run' } }), null);
  const result = await consumeIndexEvent({ body });
  assert.equal(result.outcome, 'done');
  assert.deepEqual(rowsOf(db, 'resolved-issue').map((row) => row.account_id), [ACTOR]);
  assert.equal(f.calls.changelog.length, 1, 'the consumer did the read the handler handed off');
  assert.deepEqual(await consumeIndexEvent({ body: { kind: 'analysis-job' } }), { outcome: 'ignored', code: 'NOT_INDEX_EVENT' });
  f.hide('KORCA-0007');
  const retry = await consumeIndexEvent({ body: indexEventBody({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    issueId: '10007', issueKey: 'KORCA-0007', resolvedAt: RESOLVED_AT, actorAccountId: ACTOR,
  }) });
  assert.equal(retry.outcome, 'retry');
  assert.ok(retry.code);
});

test('index event: the expertise consumer dispatches the job the Done trigger handed off', async (t) => {
  const db = fakeIndexSql(t);
  const f = site(t, { issues: [doneIssue(7)] });
  const body = indexEventBody({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    issueId: '10007', issueKey: 'KORCA-0007', resolvedAt: RESOLVED_AT, actorAccountId: ACTOR,
  });
  const result = await consumeExpertiseScan({ body });
  assert.equal(result.outcome, 'done');
  assert.deepEqual(rowsOf(db, 'resolved-issue').map((row) => row.account_id), [ACTOR]);
  assert.equal(f.calls.changelog.length, 1);
  f.hide('KORCA-0007');
  await assert.rejects(() => consumeExpertiseScan({ body }));
});

test('tick: the projects the map already scanned are registered before they are queued', async (t) => {
  const db = fakeIndexSql(t);
  site(t, { issues: [] });
  const pushes = queued(t);
  const scan = 'INSERT INTO expertise_scans (scan_key, installation_id, cloud_id, project_key, viewer_account_id, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)';
  db.prepare(scan).run('scan-1', INSTALLATION, CLOUD, 'AUX', 'acct-a', 'ready', '2026-11-20T10:00:00.000Z', '2026-11-20T10:00:00.000Z');
  db.prepare(scan).run('scan-2', INSTALLATION, CLOUD, '', 'acct-b', 'ready', '2026-11-20T10:00:00.000Z', '2026-11-20T10:00:00.000Z');
  const result = await runScheduledIndexTick({ now: () => Date.now(), log: () => {} });
  assert.deepEqual(result, { projects: 1, queued: 1 });
  assert.deepEqual(pushes.map((push) => push.body.projectKey), ['AUX']);
  assert.equal(pushes[0].body.reason, 'scheduled');
  assert.equal(selectAll(db, 'expertise_index_state').length, 1);
  assert.equal((await store.loadIndexState(INSTALLATION, 'AUX')).generation, 0, 'registration takes no generation');
  const before = writesTo(db, 'expertise_index_state');
  await runScheduledIndexTick({ now: () => Date.now(), log: () => {} });
  assert.equal(writesTo(db, 'expertise_index_state') - before, 0, 'a known project is not re-registered');
  assert.equal(selectAll(db, 'expertise_index_state').length, 1);
  assert.deepEqual(pushes.map((push) => push.body.projectKey).filter((key) => key === ''), []);
});

test('rebuild: Jira havePermission is the authoritative admin answer', async (t) => {
  const db = fakeIndexSql(t);
  const viewer = { accountId: ACTOR, installationId: INSTALLATION, cloudId: CLOUD };
  const granted = site(t, { issues: [doneIssue(7)], admin: 'havePermission' });
  const pushes = queued(t);
  assert.deepEqual(await rebuildExpertiseIndex({ viewer, projectKey: PROJECT }), { ok: true, queued: true, code: 'QUEUED' });
  assert.equal(pushes.length, 1);
  granted.setAdmin('have-only');
  const claimed = await rebuildExpertiseIndex({ viewer, projectKey: 'AUX' });
  assert.deepEqual({ ok: claimed.ok, code: claimed.code }, { ok: false, code: 'NOT_ADMIN' });
  assert.equal(pushes.length, 1, 'a refused rebuild queues nothing');
  assert.equal(await store.loadIndexState(INSTALLATION, 'AUX'), null, 'and registers nothing');
  assert.equal(selectAll(db, 'expertise_scans').length, 0);
});

test('tick: the hourly trigger queues one budgeted run per known project and skips a project it just ran', async (t) => {
  fakeIndexSql(t);
  site(t, { issues: [doneIssue(7)], perPage: 10 });
  const pushes = queued(t);
  const logs = [];
  await store.ensureIndexState({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: 'AUX', computedAs: 'app' });
  await register();
  await runIndexPass({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, settings: jiraOnly, now: clock() });
  const result = await runScheduledIndexTick({ now: () => Date.now(), log: (line) => logs.push(line) });
  assert.deepEqual({ projects: result.projects, queued: result.queued }, { projects: 2, queued: 1 });
  assert.deepEqual(pushes.map((push) => push.body.projectKey), ['AUX']);
  assert.equal(pushes[0].body.reason, 'scheduled');
  assert.equal(pushes[0].concurrency.limit, 1);
  t.mock.method(Queue.prototype, 'push', async () => { throw new Error('queue rejected'); });
  const after = await runScheduledIndexTick({ now: () => Date.now(), log: (line) => logs.push(line) });
  assert.deepEqual(after, { projects: 0, queued: 0 });
  assert.ok(logs.some((line) => line.code === 'TICK_FAILED'));
});

test('rebuild: an admin queues one rebuild per installation per hour and nothing runs in the resolver', async (t) => {
  fakeIndexSql(t);
  const f = site(t, { issues: [doneIssue(7)], perPage: 10 });
  const pushes = queued(t);
  const viewer = { accountId: ACTOR, installationId: INSTALLATION, cloudId: CLOUD };
  const first = await rebuildExpertiseIndex({ viewer, projectKey: PROJECT });
  assert.deepEqual(first, { ok: true, queued: true, code: 'QUEUED' });
  const limited = await rebuildExpertiseIndex({ viewer, projectKey: PROJECT });
  assert.deepEqual({ ok: limited.ok, code: limited.code, message: limited.message }, { ok: false, code: 'REBUILD_LIMIT', message: REBUILD_LIMIT_MESSAGE });
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].body.reason, 'rebuild');
  assert.deepEqual(f.calls.permissions, ['ADMINISTER', 'ADMINISTER'], 'the admin check runs on every call');
  assert.equal(f.calls.jql.length, 0, 'the 25-second resolver queues the work instead of running it');
  const state = await store.loadIndexState(INSTALLATION, PROJECT);
  assert.equal(state.generation, 0, 'registering the project takes no generation');
});

test('rebuild: a non-admin, an unreadable permission response and a missing project are all refused', async (t) => {
  fakeIndexSql(t);
  const f = site(t, { issues: [doneIssue(7)], admin: false });
  const pushes = queued(t);
  const viewer = { accountId: 'acct-plain', installationId: INSTALLATION, cloudId: CLOUD };
  const denied = await rebuildExpertiseIndex({ viewer, projectKey: PROJECT });
  assert.deepEqual({ ok: denied.ok, code: denied.code, message: denied.message }, { ok: false, code: 'NOT_ADMIN', message: FORBIDDEN_MESSAGE });
  f.setAdmin(true);
  const noProject = await rebuildExpertiseIndex({ viewer, projectKey: '' });
  assert.deepEqual({ ok: noProject.ok, code: noProject.code }, { ok: false, code: 'PROJECT_MISSING' });
  f.setAdmin('fail');
  const unreadable = await rebuildExpertiseIndex({ viewer, projectKey: PROJECT });
  assert.deepEqual({ ok: unreadable.ok, code: unreadable.code }, { ok: false, code: 'PERMISSIONS_403' });
  const noActor = await rebuildExpertiseIndex({ viewer: { accountId: null, installationId: INSTALLATION, cloudId: CLOUD }, projectKey: PROJECT });
  assert.equal(noActor.code, 'ACTOR_MISSING');
  assert.equal(pushes.length, 0);
  assert.equal(await store.loadIndexState(INSTALLATION, PROJECT), null, 'a refused rebuild registers nothing');
});

test('rebuild: persists admin actor, discovers PRs and runbooks asUser with computedAs=user, and keeps credit on failure', async (t) => {
  const db = fakeIndexSql(t);
  db.exec('CREATE TABLE korca_settings (installation_id TEXT PRIMARY KEY, settings_json TEXT NOT NULL,'
    + ' updated_by TEXT NOT NULL, updated_at TEXT NOT NULL)');
  const f = site(t, {
    issues: [doneIssue(7, { labels: ['korca-topic-authentication'] })],
    pulls: { 10007: [{ id: 'pr-auth-1', url: 'https://bitbucket.org/korca/pull-requests/1', title: 'Auth fix', status: 'MERGED' }] },
    creators: { 'pr-auth-1': ['acct-bob'] },
    pages: { 'page-auth': { label: 'korca-topic-authentication', title: 'Auth runbook', authorId: 'acct-bob' } },
    authors: { 'page-auth': { creatorAccountIds: ['acct-bob'], contributorAccountIds: [] } },
  });
  const pushes = queued(t);
  await register();
  const beforeState = await store.loadIndexState(INSTALLATION, PROJECT);
  assert.equal(beforeState.lastActorAccountId, null);

  const viewer = { accountId: ACTOR, installationId: INSTALLATION, cloudId: CLOUD };
  const rebuilt = await rebuildExpertiseIndex({ viewer, projectKey: PROJECT });
  assert.deepEqual(rebuilt, { ok: true, queued: true, code: 'QUEUED' });
  assert.equal(pushes[0].body.actorAccountId, ACTOR);
  const afterState = await store.loadIndexState(INSTALLATION, PROJECT);
  assert.equal(afterState.lastActorAccountId, ACTOR, 'rebuild records the admin actor on existing index state');

  const consumed = await consumeIndexRun({ body: pushes[0].body }, { now: clock() });
  assert.equal(consumed.outcome, 'ok');
  assert.deepEqual(rowsOf(db, 'pr-author').map((r) => [r.account_id, r.computed_as]), [['acct-bob', 'user']]);
  assert.deepEqual(rowsOf(db, 'doc-author').map((r) => [r.account_id, r.computed_as]), [['acct-bob', 'user']]);

  db.prepare('UPDATE expertise_index_state SET last_actor_account_id = NULL').run();
  const appPass = await runIndexPass({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, settings: defaultSettings(), now: clock(T0 + 3600000),
  });
  assert.equal(appPass.status, 'ok');
  assert.equal(rowsOf(db, 'pr-author').length, 1, 'asApp pass with no actor leaves PR credit intact');
  assert.equal(rowsOf(db, 'doc-author').length, 1, 'asApp pass with no actor leaves doc credit intact');
  assert.ok(f.calls.prReads.length >= 1);
});

test('T4f P2-4: index run impersonates persisted lastActorAccountId only, never the queue body actor', async (t) => {
  fakeIndexSql(t);
  site(t);
  await store.ensureIndexState({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    computedAs: 'user:acct-a', actorAccountId: 'acct-a',
  });
  const persisted = await store.loadIndexState(INSTALLATION, PROJECT);
  assert.equal(persisted.lastActorAccountId, 'acct-a');
  const client = api.asApp();
  const used = [];
  t.mock.method(api, 'asUser', (id) => { used.push(id); return client; });
  await consumeIndexRun({
    body: indexRunBody({
      installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
      reason: 'rebuild', actorAccountId: 'acct-b',
    }),
  }, { now: clock() });
  assert.ok(!used.includes('acct-b'), 'queue actor must never override the persisted actor');
  assert.ok(used.includes('acct-a'), 'persisted actor is used');
});

test('pass: korca-area-* labels and components are frozen onto the indexed evidence input', async (t) => {
  const db = fakeIndexSql(t);
  site(t, { issues: [
    doneIssue(1, { labels: ['korca-topic-webhooks', 'korca-area-security'], components: [{ name: 'api' }] }),
    doneIssue(2),
  ] });
  await register();
  const result = await runIndexPass({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, settings: jiraOnly, now: clock(), log: () => {} });
  assert.equal(result.status, 'ok');
  const rows = selectAll(db, 'expertise_evidence');
  const rich = JSON.parse(rows.find((row) => row.issue_key === 'KORCA-0001').input_json);
  assert.deepEqual(rich.evidence.areaLabels, ['security']);
  assert.deepEqual(rich.evidence.components, ['api']);
  const bare = JSON.parse(rows.find((row) => row.issue_key === 'KORCA-0002').input_json);
  assert.equal('areaLabels' in bare.evidence, false);
  assert.equal('components' in bare.evidence, false);
});

test('pass: an unchanged issue indexed before T5 is re-read once, then skipped again', async (t) => {
  const db = fakeIndexSql(t);
  const f = site(t, { issues: [doneIssue(7, { labels: ['korca-topic-webhooks'], components: [{ name: 'api' }] })] });
  await register();
  await runIndexPass({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, settings: jiraOnly, now: clock(), log: () => {} });
  const stamped = selectAll(db, 'expertise_index_issues')[0];
  assert.equal(stamped.input_version, 2, 'a fresh read stamps the current input version');
  db.prepare('UPDATE expertise_index_issues SET input_version = 0').run();
  f.calls.changelog.length = 0;
  const second = await runIndexPass({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, settings: jiraOnly, now: clock(T0 + 3600000), log: () => {} });
  assert.equal(second.status, 'ok');
  assert.deepEqual(f.calls.changelog, ['KORCA-0007'], 'the pre-T5 issue is re-read despite the unchanged stamp');
  const row = JSON.parse(selectAll(db, 'expertise_evidence')[0].input_json);
  assert.deepEqual(row.evidence.components, ['api'], 'the area inputs are frozen now');
  assert.equal(selectAll(db, 'expertise_index_issues')[0].input_version, 2);
  f.calls.changelog.length = 0;
  await runIndexPass({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, settings: jiraOnly, now: clock(T0 + 7200000), log: () => {} });
  assert.deepEqual(f.calls.changelog, [], 'the refresh happened once, not every hour');
});
