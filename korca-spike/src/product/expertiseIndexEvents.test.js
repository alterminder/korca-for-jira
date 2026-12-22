import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import api from '@forge/api';
import { Queue } from '@forge/events';
import { load } from 'js-yaml';
import * as store from './store.js';
import { defaultSettings } from './settings.js';
import {
  FULL_SWEEP_INTERVAL_MS,
  INCREMENTAL_OVERLAP_MS,
  buildIncrementalDiscoveryJql,
  consumeIndexEvent,
  consumeIndexRun,
  decideIndexPassMode,
  indexCreatedIssueFromEvent,
  indexCreatedIssueFromTrigger,
  indexEventBody,
  indexRunBody,
  onIssueDeletedTrigger,
  onIssueIndexUpdatedTrigger,
  removeIssueFromEvent,
  runIndexPass,
  runScheduledIndexTick,
  syncIssueFromEvent,
} from './expertiseIndex.js';
import {
  INDEX_LEASE_CLASS, SQL_LEASE_MS, claimSqlLease, indexLeaseSlot, releaseSqlLease,
} from './sqlAdmission.js';
import { onIssueCreated } from '../index.js';
import { countRows, fakeIndexSql, selectAll } from './index-sqlite-fake.js';

const INSTALLATION = 'install-1';
const CLOUD = 'cloud-1';
const PROJECT = 'KORCA';
const ACTOR = 'acct-a';
const DONE_ID = '31';
const IN_PROGRESS_ID = '21';
const CREATED_AT = '2026-11-10T08:00:00.000Z';
const T0 = Date.parse('2026-11-22T10:00:00.000Z');
const RESOLVED_AT = '2026-11-22T09:50:00.000Z';

const jiraOnly = { ...defaultSettings(), pullRequestsEnabled: false, confluenceEnabled: false };
const topicKeyOf = (label, projectKey = PROJECT) =>
  store.indexTopicKey({ installationId: INSTALLATION, projectKey, label });
const rowsOf = (db, kind) => selectAll(db, 'expertise_evidence').filter((row) => row.kind === kind);
const membershipKeys = (db, projectKey = PROJECT) => selectAll(db, 'expertise_index_issues')
  .filter((row) => row.project_key === projectKey)
  .map((row) => row.issue_key)
  .sort();
const bucketsOf = (db, fromDay = '2026-10-01') =>
  store.loadIndexCounters({ installationId: INSTALLATION, projectKey: PROJECT, fromDay });

const clock = (start = T0, step = 60) => {
  let at = start;
  const now = () => { const value = at; at += step; return value; };
  now.jump = (ms) => { at += ms; };
  return now;
};

const makeIssue = (num, {
  projectKey = PROJECT,
  labels = ['korca-topic-redis'],
  components = [],
  statusCategory = 'done',
  created = CREATED_AT,
  updated = RESOLVED_AT,
  resolver = { accountId: ACTOR, entryId: `cl-${num}`, at: RESOLVED_AT },
  summary = `Issue ${num}`,
} = {}) => ({
  key: `${projectKey}-${num}`,
  id: String(20000 + num),
  projectKey,
  labels,
  components,
  statusCategory,
  created,
  updated,
  resolver,
  summary,
  deleted: false,
});

function fakeSite(t, {
  issues = [], perPage = 100, nowMs = () => T0, enforceTokenJql = false, failToken400 = false,
  siteTzOffsetMinutes = 0, changelogOverride = null, onChangelog = null, onIssueRead = null,
  pulls = null, creators = null,
} = {}) {
  const list = [...issues];
  const redirects = new Map();
  const tokenJqls = new Map();
  const tokenCutoffs = new Map();
  let fail400Remaining = failToken400 ? 1 : 0;
  const calls = { jql: [], issueReads: [], changelog: [] };
  const ok = (value) => ({ ok: true, status: 200, json: async () => value });
  const body = (issue) => ({
    id: issue.id,
    key: issue.key,
    self: `https://korca.atlassian.net/rest/api/3/issue/${issue.id}`,
    fields: {
      summary: issue.summary,
      labels: issue.labels,
      created: issue.created,
      updated: issue.updated,
      issuelinks: [],
      components: issue.components,
      project: { key: issue.projectKey },
      status: {
        id: issue.statusCategory === 'done' ? DONE_ID : IN_PROGRESS_ID,
        statusCategory: { key: issue.statusCategory },
      },
    },
  });
  const client = {
    requestJira: async (path, options) => {
      const url = new URL(path.value, 'https://korca.atlassian.net');
      if (url.pathname === '/rest/api/3/status') {
        return ok([
          { id: IN_PROGRESS_ID, name: 'In Progress', statusCategory: { key: 'inprogress' } },
          { id: DONE_ID, name: 'Done', statusCategory: { key: 'done' } },
        ]);
      }
      if (url.pathname === '/rest/api/3/search/jql') {
        const request = JSON.parse(options.body);
        calls.jql.push(request);
        const projectMatch = /project = ([A-Z0-9_]+)/.exec(request.jql);
        const projectKey = projectMatch ? projectMatch[1] : PROJECT;
        const doneOnly = /statusCategory = Done/.test(request.jql);
        const relMatch = /updated >= "-(\d+)m"/.exec(request.jql);
        const absMatch = /updated >= "(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})"/.exec(request.jql);
        const cutoffMs = request.nextPageToken && tokenCutoffs.has(request.nextPageToken)
          ? tokenCutoffs.get(request.nextPageToken)
          : relMatch
            ? nowMs() - Number(relMatch[1]) * 60000
            : absMatch
              ? Date.parse(`${absMatch[1]}T${absMatch[2]}:00.000Z`) - siteTzOffsetMinutes * 60000
              : null;
        let matching = list.filter((issue) => !issue.deleted && issue.projectKey === projectKey);
        if (doneOnly) matching = matching.filter((issue) => issue.statusCategory === 'done');
        if (cutoffMs !== null) {
          matching = matching.filter((issue) => Date.parse(issue.updated) >= cutoffMs);
        }
        if (/ORDER BY updated ASC/.test(request.jql)) {
          matching.sort((a, b) => Date.parse(a.updated) - Date.parse(b.updated) || a.key.localeCompare(b.key));
        } else {
          matching.sort((a, b) => a.key.localeCompare(b.key));
        }
        let start = 0;
        if (request.nextPageToken) {
          if (fail400Remaining > 0) {
            fail400Remaining -= 1;
            return { ok: false, status: 400, json: async () => ({ errorMessages: ['Invalid nextPageToken'] }) };
          }
          if (enforceTokenJql && tokenJqls.get(request.nextPageToken) !== request.jql) {
            return { ok: false, status: 400, json: async () => ({ errorMessages: ['JQL mismatch for nextPageToken'] }) };
          }
          start = Number(request.nextPageToken.slice(2));
        }
        const size = Math.min(request.maxResults || 100, perPage);
        const slice = matching.slice(start, start + size);
        const end = start + slice.length;
        const nextToken = end < matching.length ? `t-${end}` : undefined;
        if (nextToken) {
          tokenJqls.set(nextToken, request.jql);
          if (cutoffMs !== null) tokenCutoffs.set(nextToken, cutoffMs);
        }
        return ok({
          issues: slice.map(body),
          isLast: end >= matching.length,
          nextPageToken: nextToken,
        });
      }
      const cl = /^\/rest\/api\/3\/issue\/([^/]+)\/changelog$/.exec(url.pathname);
      if (cl) {
        const key = redirects.get(cl[1]) || cl[1];
        const issue = list.find((i) => !i.deleted && i.key === key);
        if (!issue) return { ok: false, status: 404 };
        calls.changelog.push(issue.key);
        if (onChangelog) await onChangelog(issue.key, issue);
        if (changelogOverride) {
          const custom = changelogOverride(issue, url.searchParams);
          if (custom) return ok(custom);
        }
        const values = issue.resolver ? [{
          id: issue.resolver.entryId,
          created: issue.resolver.at,
          author: { accountId: issue.resolver.accountId },
          items: [{ field: 'status', fieldId: 'status', from: IN_PROGRESS_ID, to: DONE_ID }],
        }] : [];
        return ok({ startAt: 0, total: values.length, isLast: true, values });
      }
      const read = /^\/rest\/api\/3\/issue\/([^/]+)$/.exec(url.pathname);
      if (read) {
        const key = redirects.get(read[1]) || read[1];
        const issue = list.find((i) => !i.deleted && i.key === key);
        if (!issue) return { ok: false, status: 404 };
        calls.issueReads.push(read[1]);
        if (onIssueRead) {
          const override = await onIssueRead(issue.key, issue);
          if (override) return override;
        }
        return ok(body(issue));
      }
      return { ok: false, status: 404 };
    },
    requestTeamworkGraph: async (options) => {
      if (!pulls && !creators) throw new Error('unexpected TWG read');
      const parsed = JSON.parse(options.body);
      const query = parsed.query || '';
      if (query.includes('jiraWorkItemLinkedExternalPullRequests')) {
        const data = {};
        for (const match of query.matchAll(/(i\d+):/g)) {
          const alias = match[1];
          const idx = Number(alias.slice(1));
          const issueId = parsed.variables?.[`id${idx}`]?.split('/').pop();
          const prList = (pulls && pulls[issueId]) || [];
          data[alias] = {
            edges: prList.map((pr) => ({
              node: { id: pr.id, url: pr.url, title: pr.title, status: pr.status },
            })),
            pageInfo: { hasNextPage: false },
          };
        }
        return ok({ data });
      }
      if (query.includes('customQuery')) {
        const data = {};
        for (const match of query.matchAll(/(p\d+):/g)) {
          const alias = match[1];
          const idx = Number(alias.slice(1));
          const prId = parsed.variables?.[`pr${idx}`];
          const accs = (creators && creators[prId]) || [];
          data[alias] = {
            edges: accs.map((accountId) => ({ node: { __typename: 'AtlassianUser', accountId } })),
            pageInfo: { hasNextPage: false },
          };
        }
        return ok({ data });
      }
      return ok({ data: {} });
    },
    requestConfluence: async () => { throw new Error('unexpected Confluence read'); },
  };
  t.mock.method(api, 'asApp', () => client);
  t.mock.method(api, 'asUser', () => client);
  return {
    calls,
    list,
    redirect: (oldKey, newKey) => redirects.set(oldKey, newKey),
  };
}

const queued = (t) => {
  const pushes = [];
  t.mock.method(Queue.prototype, 'push', async (event) => {
    pushes.push(event);
    return { jobId: `job-${pushes.length}` };
  });
  return pushes;
};

const fillTheWindow = async (at) => {
  await store.ensureAdmissionSlot({ installationId: INSTALLATION });
  const row = await store.readAdmissionLedger({ installationId: INSTALLATION });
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

test('T7 manifest: update and delete index triggers are wired with ignoreSelf, narrow filter and zero new scopes', () => {
  const manifest = load(readFileSync(new URL('../../manifest.yml', import.meta.url), 'utf8'));
  const resolved = manifest.modules.trigger.find(({ key }) => key === 'issue-resolved-trigger');
  assert.ok(resolved);
  assert.equal(resolved.function, 'onIssueResolved');

  const updated = manifest.modules.trigger.find(({ key }) => key === 'issue-index-updated-trigger');
  assert.ok(updated, 'issue-index-updated-trigger is registered');
  assert.deepEqual(updated.events, ['avi:jira:updated:issue']);
  assert.equal(updated.function, 'onIssueIndexUpdated');
  assert.equal(updated.filter?.ignoreSelf, true);
  for (const field of ['status', 'labels', 'Component', 'project', 'Key', 'summary']) {
    assert.ok(updated.filter.expression.includes(field), `filter includes ${field}`);
  }
  assert.ok(!updated.filter.expression.includes('assignee'), 'filter drops assignee-only updates');

  const deleted = manifest.modules.trigger.find(({ key }) => key === 'issue-deleted-trigger');
  assert.ok(deleted, 'issue-deleted-trigger is registered');
  assert.deepEqual(deleted.events, ['avi:jira:deleted:issue']);
  assert.equal(deleted.function, 'onIssueDeleted');
  assert.equal(deleted.filter?.ignoreSelf, true);

  assert.equal(manifest.modules.function.find(({ key }) => key === 'onIssueIndexUpdated')?.handler, 'index.onIssueIndexUpdated');
  assert.equal(manifest.modules.function.find(({ key }) => key === 'onIssueDeleted')?.handler, 'index.onIssueDeleted');

  assert.deepEqual(Object.keys(manifest.permissions.scopes).sort(), [
    'read:graph:issue:jira',
    'read:graph:page:confluence',
    'read:graph:pull-request:external',
    'read:graph:user:atlassian',
    'read:jira-user',
    'read:jira-work',
    'read:page:confluence',
    'search:confluence',
    'storage:app',
    'write:jira-work',
  ]);
});

test('T7 event: relabel moves topic membership, cleans old topic and updates component area inputs', async (t) => {
  const db = fakeIndexSql(t);
  const issue = makeIssue(101, { labels: ['korca-topic-redis'], components: [{ name: 'cache' }] });
  fakeSite(t, { issues: [issue] });
  const args = {
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    issueId: issue.id, issueKey: issue.key, actorAccountId: ACTOR, settings: jiraOnly,
  };
  const first = await syncIssueFromEvent({ ...args, eventUpdatedAt: issue.updated, now: clock() });
  assert.equal(first.status, 'ok');
  assert.deepEqual(rowsOf(db, 'resolved-issue').map((r) => r.topic_key), [topicKeyOf('korca-topic-redis')]);
  assert.deepEqual(JSON.parse(rowsOf(db, 'resolved-issue')[0].input_json).evidence.components, ['cache']);

  await store.upsertIndexEvidence([{
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    topicKey: topicKeyOf('korca-topic-redis'), kind: 'pr-author',
    evidenceId: `pr:pr-101@${issue.key}#acct-b`, accountId: 'acct-b',
    issueKey: issue.key, refKey: 'https://bitbucket.org/korca/pull-requests/101',
    input: {}, computedAs: 'user:acct-b', source: 'teamwork-graph', generation: first.generation,
  }]);

  issue.labels = ['korca-topic-csv-export'];
  issue.components = [{ name: 'exports' }];
  issue.updated = '2026-11-22T10:05:00.000Z';

  const relabelled = await syncIssueFromEvent({
    ...args, eventUpdatedAt: issue.updated, now: clock(T0 + 300000),
  });
  assert.equal(relabelled.status, 'ok');
  assert.deepEqual(rowsOf(db, 'resolved-issue').map((r) => r.topic_key), [topicKeyOf('korca-topic-csv-export')]);
  assert.equal(rowsOf(db, 'pr-author').length, 0, 'PR credit on departed topic is removed');
  assert.ok(selectAll(db, 'expertise_topics').some((r) => r.label === 'korca-topic-csv-export'),
    'new topic is indexed');
  assert.deepEqual(JSON.parse(rowsOf(db, 'resolved-issue')[0].input_json).evidence.components, ['exports'],
    'component change refreshed area inputs');
  assert.deepEqual(membershipKeys(db), [issue.key], 'membership stays at 1 (no double count)');
});

test('T7 event: reopen (left Done) removes Done membership, evidence credits and counters', async (t) => {
  const db = fakeIndexSql(t);
  const issue = makeIssue(102, { labels: ['korca-topic-redis'] });
  fakeSite(t, { issues: [issue] });
  const args = {
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    issueId: issue.id, issueKey: issue.key, actorAccountId: ACTOR, settings: jiraOnly,
  };
  const seeded = await syncIssueFromEvent({ ...args, eventUpdatedAt: issue.updated, now: clock() });
  await store.upsertIndexEvidence([{
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    topicKey: topicKeyOf('korca-topic-redis'), kind: 'pr-author',
    evidenceId: `pr:pr-102@${issue.key}#acct-b`, accountId: 'acct-b',
    issueKey: issue.key, refKey: 'https://bitbucket.org/korca/pull-requests/102',
    input: {}, computedAs: 'user:acct-b', source: 'teamwork-graph', generation: seeded.generation,
  }]);
  assert.equal(countRows(db, 'expertise_evidence'), 2);
  assert.deepEqual(membershipKeys(db), [issue.key]);
  assert.equal((await bucketsOf(db))[0].doneCreatedCount, 1);

  issue.statusCategory = 'indeterminate';
  issue.updated = '2026-11-22T10:10:00.000Z';
  const reopened = await syncIssueFromEvent({
    ...args, eventUpdatedAt: issue.updated, now: clock(T0 + 600000),
  });
  assert.equal(reopened.status, 'ok');
  assert.equal(reopened.removed, true);
  assert.equal(countRows(db, 'expertise_evidence'), 0, 'both resolver and PR credits are removed');
  assert.deepEqual(membershipKeys(db), [], 'Done membership is removed');
  assert.deepEqual(await bucketsOf(db), [], 'counter bucket is removed');
});

test('T7 event: delete event removes the issue everywhere and honours generation guards', async (t) => {
  const db = fakeIndexSql(t);
  const issue = makeIssue(103, { labels: ['korca-topic-redis'] });
  const sibling = makeIssue(104, { labels: ['korca-topic-redis'] });
  fakeSite(t, { issues: [issue, sibling] });
  const pushes = queued(t);
  const base = {
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    actorAccountId: ACTOR, settings: jiraOnly,
  };
  await syncIssueFromEvent({ ...base, issueId: issue.id, issueKey: issue.key, eventUpdatedAt: issue.updated, now: clock() });
  await syncIssueFromEvent({ ...base, issueId: sibling.id, issueKey: sibling.key, eventUpdatedAt: sibling.updated, now: clock(T0 + 1000) });

  const triggered = await onIssueDeletedTrigger({
    eventType: 'avi:jira:deleted:issue',
    atlassianId: ACTOR,
    timestamp: String(T0 + 60000),
    issue: { id: issue.id, key: issue.key, fields: { project: { key: PROJECT } } },
  }, { installContext: INSTALLATION, cloudId: CLOUD });
  assert.equal(triggered.outcome, 'queued');
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].body.action, 'delete');
  assert.equal(pushes[0].body.issueKey, issue.key);

  const consumed = await consumeIndexEvent({ body: pushes[0].body });
  assert.equal(consumed.outcome, 'done');
  assert.deepEqual(membershipKeys(db), [sibling.key]);
  assert.deepEqual(rowsOf(db, 'resolved-issue').map((r) => r.issue_key), [sibling.key]);
  assert.deepEqual(selectAll(db, 'expertise_topics').map((r) => r.label), ['korca-topic-redis'],
    'shared topic survives because sibling still has evidence');

  await store.upsertIndexEvidence([{
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    topicKey: topicKeyOf('korca-topic-redis'), kind: 'resolved-issue',
    evidenceId: `resolved-issue:${sibling.key}:future`, accountId: ACTOR,
    issueKey: sibling.key, refKey: sibling.key, input: {}, computedAs: 'app',
    source: 'jira-event', issueUpdatedAt: sibling.updated, resolvedAt: RESOLVED_AT, generation: 999,
  }]);
  await store.removeIndexIssue({
    installationId: INSTALLATION, projectKey: PROJECT, issueKey: sibling.key, generation: 50,
  });
  assert.ok(rowsOf(db, 'resolved-issue').some((r) => r.evidence_id === `resolved-issue:${sibling.key}:future`),
    'newer generation row survives an older delete');
});

test('T7 event: moved-out-of-project removes the old issue via trigger changelog and via read redirect', async (t) => {
  const db = fakeIndexSql(t);
  const issue = makeIssue(105, { labels: ['korca-topic-redis'] });
  const f = fakeSite(t, { issues: [issue] });
  const pushes = queued(t);
  await syncIssueFromEvent({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    issueId: issue.id, issueKey: issue.key, actorAccountId: ACTOR,
    eventUpdatedAt: issue.updated, settings: jiraOnly, now: clock(),
  });
  assert.deepEqual(membershipKeys(db, PROJECT), ['KORCA-105']);

  await store.ensureIndexState({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: 'OTHER', computedAs: 'app' });
  issue.key = 'OTHER-7';
  issue.projectKey = 'OTHER';
  issue.updated = '2026-11-22T10:15:00.000Z';
  f.redirect('KORCA-105', 'OTHER-7');

  const res = await onIssueIndexUpdatedTrigger({
    eventType: 'avi:jira:updated:issue',
    atlassianId: ACTOR,
    issue: {
      id: issue.id, key: 'OTHER-7',
      fields: { project: { key: 'OTHER' }, updated: issue.updated, status: { id: DONE_ID, statusCategory: { key: 'done' } } },
    },
    changelog: {
      id: 'cl-move',
      items: [
        { field: 'project', fieldId: 'project', fromString: 'KORCA', toString: 'OTHER' },
        { field: 'Key', fieldId: 'key', fromString: 'KORCA-105', toString: 'OTHER-7' },
      ],
    },
  }, { installContext: INSTALLATION, cloudId: CLOUD });
  assert.equal(res.outcome, 'queued');
  assert.equal(pushes.length, 2);
  assert.equal(pushes[0].body.action, 'delete');
  assert.equal(pushes[0].body.projectKey, 'KORCA');
  assert.equal(pushes[0].body.issueKey, 'KORCA-105');
  assert.equal(pushes[1].body.action, 'sync');
  assert.equal(pushes[1].body.projectKey, 'OTHER');
  assert.equal(pushes[1].body.issueKey, 'OTHER-7');

  for (const push of pushes) await consumeIndexEvent({ body: push.body });
  assert.deepEqual(membershipKeys(db, 'KORCA'), [], 'moved issue is gone from old project');
  assert.deepEqual(membershipKeys(db, 'OTHER'), ['OTHER-7'], 'and indexed in destination project');

  const issue2 = makeIssue(106, { labels: ['korca-topic-redis'] });
  f.list.push(issue2);
  await syncIssueFromEvent({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    issueId: issue2.id, issueKey: 'KORCA-106', actorAccountId: ACTOR,
    eventUpdatedAt: issue2.updated, settings: jiraOnly, now: clock(T0 + 2000),
  });
  issue2.key = 'OTHER-8';
  issue2.projectKey = 'OTHER';
  issue2.updated = '2026-11-22T10:20:00.000Z';
  f.redirect('KORCA-106', 'OTHER-8');
  const redirected = await syncIssueFromEvent({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    issueId: issue2.id, issueKey: 'KORCA-106', actorAccountId: ACTOR,
    eventUpdatedAt: issue2.updated, settings: jiraOnly, now: clock(T0 + 3000),
  });
  assert.equal(redirected.removed, true);
  assert.deepEqual(membershipKeys(db, 'KORCA'), []);
});

test('T7 event: duplicate and out-of-order deliveries are idempotent and older events never overwrite newer state', async (t) => {
  const db = fakeIndexSql(t);
  const issue = makeIssue(107, { labels: ['korca-topic-csv-export'], updated: '2026-11-22T10:05:00.000Z' });
  const f = fakeSite(t, { issues: [issue] });
  const args = {
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    issueId: issue.id, issueKey: issue.key, actorAccountId: ACTOR, settings: jiraOnly,
  };
  const first = await syncIssueFromEvent({ ...args, eventUpdatedAt: '2026-11-22T10:05:00.000Z', now: clock() });
  assert.equal(first.status, 'ok');
  assert.equal(countRows(db, 'expertise_evidence'), 1);

  f.calls.changelog.length = 0;
  const dup = await syncIssueFromEvent({ ...args, eventUpdatedAt: '2026-11-22T10:05:00.000Z', now: clock(T0 + 1000) });
  assert.equal(dup.status, 'ok');
  assert.equal(dup.skipped, 'unchanged');
  assert.equal(f.calls.changelog.length, 0);
  assert.equal(countRows(db, 'expertise_evidence'), 1);
  assert.equal((await bucketsOf(db))[0].doneCreatedCount, 1);

  issue.labels = ['korca-topic-redis'];
  issue.updated = '2026-11-22T10:00:00.000Z';
  f.calls.issueReads.length = 0;
  const older = await syncIssueFromEvent({ ...args, eventUpdatedAt: '2026-11-22T10:00:00.000Z', now: clock(T0 + 2000) });
  assert.equal(older.status, 'ok');
  assert.equal(older.skipped, 'stale-event');
  assert.equal(f.calls.issueReads.length, 0, 'older event skipped before hitting Jira');
  assert.deepEqual(rowsOf(db, 'resolved-issue').map((r) => r.topic_key), [topicKeyOf('korca-topic-csv-export')],
    'newer topic state is untouched');

  const del1 = await removeIssueFromEvent({ ...args, now: clock(T0 + 3000) });
  const del2 = await removeIssueFromEvent({ ...args, now: clock(T0 + 4000) });
  assert.equal(del1.status, 'ok');
  assert.equal(del2.status, 'ok');
  assert.equal(countRows(db, 'expertise_evidence'), 0);
});

test('T7 event: selfGenerated events (e.g. Korca Assign) and irrelevant field updates are ignored', async (t) => {
  fakeIndexSql(t);
  const pushes = queued(t);
  const ctx = { installContext: INSTALLATION, cloudId: CLOUD };

  const selfUpdated = await onIssueIndexUpdatedTrigger({
    eventType: 'avi:jira:updated:issue',
    selfGenerated: true,
    atlassianId: ACTOR,
    issue: { id: '20108', key: 'KORCA-108', fields: { project: { key: PROJECT }, updated: RESOLVED_AT } },
    changelog: { id: 'cl-self', items: [{ field: 'assignee', fieldId: 'assignee', from: null, to: ACTOR }] },
  }, ctx);
  assert.deepEqual(selfUpdated, { outcome: 'skipped', code: 'SELF_GENERATED' });

  const selfDeleted = await onIssueDeletedTrigger({
    eventType: 'avi:jira:deleted:issue',
    selfGenerated: true,
    atlassianId: ACTOR,
    issue: { id: '20108', key: 'KORCA-108', fields: { project: { key: PROJECT } } },
  }, ctx);
  assert.deepEqual(selfDeleted, { outcome: 'skipped', code: 'SELF_GENERATED' });

  const assigneeOnly = await onIssueIndexUpdatedTrigger({
    eventType: 'avi:jira:updated:issue',
    selfGenerated: false,
    atlassianId: ACTOR,
    issue: { id: '20108', key: 'KORCA-108', fields: { project: { key: PROJECT }, updated: RESOLVED_AT } },
    changelog: { id: 'cl-asg', items: [{ field: 'assignee', fieldId: 'assignee', from: null, to: ACTOR }] },
  }, ctx);
  assert.deepEqual(assigneeOnly, { outcome: 'skipped', code: 'IRRELEVANT_FIELDS' });

  assert.equal(pushes.length, 0, 'nothing was queued');
});

test('T7 incremental: hourly sweep picks up missed relabel and reopen, and overlap does not double-count', async (t) => {
  const db = fakeIndexSql(t);
  let nowAt = T0;
  const i1 = makeIssue(201, { labels: ['korca-topic-redis'], updated: '2026-11-22T09:00:00.000Z' });
  const i2 = makeIssue(202, { labels: ['korca-topic-redis'], updated: '2026-11-22T09:10:00.000Z' });
  const i3 = makeIssue(203, { labels: ['korca-topic-redis'], updated: '2026-11-22T09:20:00.000Z' });
  const f = fakeSite(t, { issues: [i1, i2, i3], nowMs: () => nowAt });
  await store.ensureIndexState({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, computedAs: 'app' });

  const full = await runIndexPass({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    reason: 'scheduled', settings: jiraOnly, now: clock(nowAt),
  });
  assert.equal(full.status, 'ok');
  assert.equal(full.mode, 'full');
  assert.equal(full.issues, 3);
  assert.equal(countRows(db, 'expertise_evidence'), 3);

  i2.labels = ['korca-topic-csv-export'];
  i2.updated = '2026-11-22T10:30:00.000Z';
  i3.statusCategory = 'indeterminate';
  i3.updated = '2026-11-22T10:40:00.000Z';

  nowAt = T0 + 3600000;
  f.calls.jql.length = 0;
  f.calls.changelog.length = 0;
  const inc1 = await runIndexPass({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    reason: 'scheduled', settings: jiraOnly, now: clock(nowAt),
  });
  assert.equal(inc1.status, 'ok');
  assert.equal(inc1.mode, 'incremental');
  assert.equal(inc1.issues, 2, 'only the 2 issues updated since last sweep were read (not i1)');
  assert.match(f.calls.jql[0].jql, /updated >= "-6[56]m"/);
  assert.match(f.calls.jql[0].jql, /ORDER BY updated ASC, key ASC/);
  assert.doesNotMatch(f.calls.jql[0].jql, /statusCategory = Done/, 'incremental sees all statuses so reopens are caught');
  assert.deepEqual(f.calls.changelog, ['KORCA-202'], 'changelog read only for changed Done issue');
  assert.deepEqual(membershipKeys(db), ['KORCA-201', 'KORCA-202'], 'reopened i3 removed; untouched i1 preserved');
  assert.equal(rowsOf(db, 'resolved-issue').find((r) => r.issue_key === 'KORCA-202').topic_key,
    topicKeyOf('korca-topic-csv-export'));

  nowAt = T0 + 3600000 + 120000;
  i2.updated = '2026-11-22T10:58:00.000Z';
  await syncIssueFromEvent({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    issueId: i2.id, issueKey: i2.key, actorAccountId: ACTOR,
    eventUpdatedAt: i2.updated, settings: jiraOnly, now: clock(nowAt - 60000),
  });
  f.calls.changelog.length = 0;
  const inc2 = await runIndexPass({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    reason: 'scheduled', settings: jiraOnly, now: clock(nowAt),
  });
  assert.equal(inc2.status, 'ok');
  assert.equal(inc2.mode, 'incremental');
  assert.equal(f.calls.changelog.length, 0, 'overlap issue with unchanged updated stamp is skipped');
  assert.equal(countRows(db, 'expertise_evidence'), 2, 'overlap does not double-count evidence');
  assert.equal((await bucketsOf(db))[0].doneCreatedCount, 2, 'overlap does not double-count counters');
});

test('T7 full sweep: runs only at first install, admin Rebuild, and after 7 days', async (t) => {
  fakeIndexSql(t);
  let nowAt = T0;
  const i1 = makeIssue(301, { updated: '2026-11-22T09:00:00.000Z' });
  const f = fakeSite(t, { issues: [i1], nowMs: () => nowAt });
  await store.ensureIndexState({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, computedAs: 'app' });

  const first = await runIndexPass({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    reason: 'scheduled', settings: jiraOnly, now: clock(nowAt),
  });
  assert.equal(first.mode, 'full');
  const afterFirst = await store.loadIndexState(INSTALLATION, PROJECT);
  assert.ok(afterFirst.lastFullSweepAt);
  assert.ok(afterFirst.lastIncrementalStartAt);

  nowAt = T0 + 6 * 86400000;
  assert.equal(decideIndexPassMode(afterFirst, { reason: 'scheduled', nowMs: nowAt }), 'incremental');
  const day6 = await runIndexPass({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    reason: 'scheduled', settings: jiraOnly, now: clock(nowAt),
  });
  assert.equal(day6.mode, 'incremental');
  assert.equal(day6.issues, 0, 'no changed issues read on quiet day 6');

  nowAt = T0 + 6 * 86400000 + 60000;
  const rebuild = await runIndexPass({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    reason: 'rebuild', settings: jiraOnly, now: clock(nowAt),
  });
  assert.equal(rebuild.mode, 'full');
  assert.equal(rebuild.issues, 1);

  nowAt = nowAt + FULL_SWEEP_INTERVAL_MS + 60000;
  f.calls.jql.length = 0;
  const weekly = await runIndexPass({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    reason: 'scheduled', settings: jiraOnly, now: clock(nowAt),
  });
  assert.equal(weekly.mode, 'full');
  assert.match(f.calls.jql[0].jql, /statusCategory = Done/);
  assert.equal(INCREMENTAL_OVERLAP_MS, 5 * 60 * 1000);
  assert.equal(FULL_SWEEP_INTERVAL_MS, 7 * 86400000);
  assert.equal(buildIncrementalDiscoveryJql({ projectKey: PROJECT, sinceMs: T0 - 65 * 60000, nowMs: T0 }),
    'project = KORCA AND updated >= "-65m" ORDER BY updated ASC, key ASC');
});

test('T7 admission: incremental sweep and event writes refused by SQL admission re-queue with cursor and finish later', async (t) => {
  const db = fakeIndexSql(t);
  let nowAt = T0;
  const issues = [
    makeIssue(401, { updated: '2026-11-22T09:00:00.000Z' }),
    makeIssue(402, { updated: '2026-11-22T10:10:00.000Z' }),
    makeIssue(403, { updated: '2026-11-22T10:20:00.000Z' }),
    makeIssue(404, { updated: '2026-11-22T10:30:00.000Z' }),
  ];
  fakeSite(t, { issues, perPage: 2, nowMs: () => nowAt });
  await store.ensureIndexState({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, computedAs: 'app' });

  await store.saveIndexCursor({
    installationId: INSTALLATION, projectKey: PROJECT, generation: 0,
    token: null, lastKey: 'KORCA-401', pages: 1, issues: 1, terminal: true,
    expiresAt: new Date(T0 + 600000).toISOString(), completedAt: new Date(T0).toISOString(),
    fullSweepCompletedAt: new Date(T0).toISOString(), incrementalStartAt: new Date(T0).toISOString(),
  });

  nowAt = T0 + 3600000;
  const pushes = queued(t);
  const refusedClock = clock(nowAt);
  await fillTheWindow(refusedClock());
  const deferred = await consumeIndexRun(
    { body: indexRunBody({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, reason: 'scheduled' }) },
    { now: refusedClock },
  );
  assert.equal(deferred.outcome, 'deferred');
  assert.equal(deferred.code, 'SQL_ADMISSION');
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].body.reason, 'continuation');

  nowAt += 120000;
  const finished = await consumeIndexRun({ body: pushes[0].body }, { now: clock(nowAt) });
  assert.equal(finished.outcome, 'ok');
  assert.equal(finished.mode, 'incremental');
  assert.deepEqual(membershipKeys(db), ['KORCA-402', 'KORCA-403', 'KORCA-404']);

  const eventNow = clock(nowAt + 120000);
  await fillTheWindow(eventNow());
  pushes.length = 0;
  const eventBody = indexEventBody({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    issueId: issues[0].id, issueKey: issues[0].key, actorAccountId: ACTOR,
    action: 'sync', eventUpdatedAt: issues[0].updated,
  });
  const eventDeferred = await consumeIndexEvent({ body: eventBody }, { now: eventNow });
  assert.equal(eventDeferred.outcome, 'deferred');
  assert.equal(eventDeferred.code, 'SQL_ADMISSION');
  assert.equal(pushes.length, 1);
  assert.ok(pushes[0].delayInSeconds >= 1);
});

test('T7c finding 1: upgraded T3 install still runs weekly full sweep after incremental runs', async (t) => {
  fakeIndexSql(t);
  let nowAt = T0;
  const issue = makeIssue(501, { updated: '2026-11-22T09:00:00.000Z' });
  fakeSite(t, { issues: [issue], nowMs: () => nowAt });
  await store.ensureIndexState({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, computedAs: 'app' });
  await store.saveIndexCursor({
    installationId: INSTALLATION, projectKey: PROJECT, generation: 0,
    token: null, lastKey: 'KORCA-501', pages: 1, issues: 1, terminal: true,
    expiresAt: new Date(T0 + 600000).toISOString(), completedAt: new Date(T0).toISOString(),
    fullSweepCompletedAt: null, incrementalStartAt: null,
  });

  nowAt = T0 + 6 * 86400000;
  const day6 = await runIndexPass({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    reason: 'scheduled', settings: jiraOnly, now: clock(nowAt),
  });
  assert.equal(day6.mode, 'incremental');

  nowAt = T0 + FULL_SWEEP_INTERVAL_MS + 3600000;
  const day7 = await runIndexPass({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    reason: 'scheduled', settings: jiraOnly, now: clock(nowAt),
  });
  assert.equal(day7.mode, 'full', 'weekly full sweep runs after 7 days even on T3-upgraded rows');
});

test('T7c finding 2: interrupted admin Rebuild stays in full mode even after cursor token expires', async (t) => {
  fakeIndexSql(t);
  let nowAt = T0;
  const issues = [
    makeIssue(511, { updated: '2026-11-22T09:00:00.000Z' }),
    makeIssue(512, { updated: '2026-11-22T09:10:00.000Z' }),
    makeIssue(513, { updated: '2026-11-22T09:20:00.000Z' }),
    makeIssue(514, { updated: '2026-11-22T09:30:00.000Z' }),
  ];
  fakeSite(t, { issues, perPage: 2, nowMs: () => nowAt });
  await store.ensureIndexState({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, computedAs: 'app' });

  await store.saveIndexCursor({
    installationId: INSTALLATION, projectKey: PROJECT, generation: 0,
    token: null, lastKey: 'KORCA-514', pages: 2, issues: 4, terminal: true,
    expiresAt: new Date(T0 + 600000).toISOString(), completedAt: new Date(T0).toISOString(),
    fullSweepCompletedAt: new Date(T0).toISOString(), incrementalStartAt: new Date(T0).toISOString(),
  });

  nowAt = T0 + 3600000;
  const pushes = queued(t);
  const slice1 = await runIndexPass({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    reason: 'rebuild', settings: jiraOnly, now: clock(nowAt), limits: { pages: 1 },
  });
  assert.equal(slice1.mode, 'full');
  assert.equal(slice1.terminal, false);
  assert.equal(slice1.stoppedOnBudget, true);

  nowAt += 15 * 60000;
  const stateBeforeResume = await store.loadIndexState(INSTALLATION, PROJECT);
  assert.equal(
    decideIndexPassMode(stateBeforeResume, { reason: 'continuation', nowMs: nowAt }),
    'full',
    'unfinished full sweep must stay full even when cursor token expired',
  );
  const slice2 = await runIndexPass({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    reason: 'continuation', settings: jiraOnly, now: clock(nowAt),
  });
  assert.equal(slice2.mode, 'full');
  assert.equal(slice2.terminal, true);

  nowAt += 60000;
  const refusedClock = clock(nowAt);
  await fillTheWindow(refusedClock());
  const deferred = await consumeIndexRun(
    { body: indexRunBody({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, reason: 'rebuild' }) },
    { now: refusedClock },
  );
  assert.equal(deferred.outcome, 'deferred');
  assert.equal(pushes[0].body.reason, 'rebuild', 'rebuild re-queue preserves rebuild reason');
});

test('T7c finding 3: events on open/unindexed issues do not bump generation or supersede an in-flight full sweep', async (t) => {
  fakeIndexSql(t);
  const done1 = makeIssue(521, { updated: '2026-11-22T09:00:00.000Z' });
  const done2 = makeIssue(522, { updated: '2026-11-22T09:10:00.000Z' });
  const openIssue = makeIssue(523, { statusCategory: 'indeterminate', updated: '2026-11-22T10:01:00.000Z' });
  fakeSite(t, { issues: [done1, done2, openIssue], perPage: 1 });
  await store.ensureIndexState({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, computedAs: 'app' });

  const slice1 = await runIndexPass({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    reason: 'scheduled', settings: jiraOnly, now: clock(T0), limits: { pages: 1 },
  });
  assert.equal(slice1.status, 'ok');
  assert.equal(slice1.terminal, false);
  const genBefore = (await store.loadIndexState(INSTALLATION, PROJECT)).generation;

  const openSync = await syncIssueFromEvent({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    issueId: openIssue.id, issueKey: openIssue.key, actorAccountId: ACTOR,
    eventUpdatedAt: openIssue.updated, settings: jiraOnly, now: clock(T0 + 1000),
  });
  assert.equal(openSync.status, 'ok');
  assert.equal(openSync.removed, false);

  const unindexedDel = await removeIssueFromEvent({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    issueKey: 'KORCA-9999', actorAccountId: ACTOR, now: clock(T0 + 2000),
  });
  assert.equal(unindexedDel.status, 'ok');
  assert.equal(unindexedDel.removed, false);

  const notFoundSync = await syncIssueFromEvent({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    issueId: '99998', issueKey: 'KORCA-9998', actorAccountId: ACTOR,
    eventUpdatedAt: '2026-11-22T10:02:00.000Z', settings: jiraOnly, now: clock(T0 + 3000),
  });
  assert.equal(notFoundSync.status, 'ok');
  assert.equal(notFoundSync.removed, false);

  assert.equal((await store.loadIndexState(INSTALLATION, PROJECT)).generation, genBefore,
    'unindexed open/delete/404 events must not bump generation');

  const slice2 = await runIndexPass({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    reason: 'continuation', settings: jiraOnly, now: clock(T0 + 5000),
  });
  assert.equal(slice2.status, 'ok');
  assert.equal(slice2.terminal, true);
  assert.equal(slice2.generation, genBefore, 'full sweep finished in the same generation without superseding');
});

test('T7c finding 4: multi-slice full sweep sets incremental watermark from slice 1 start, not slice 2 start', async (t) => {
  fakeIndexSql(t);
  const issues = [
    makeIssue(531, { updated: '2026-11-22T09:00:00.000Z' }),
    makeIssue(532, { updated: '2026-11-22T09:10:00.000Z' }),
  ];
  fakeSite(t, { issues, perPage: 1 });
  await store.ensureIndexState({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, computedAs: 'app' });

  const slice1Clock = clock(T0, 100);
  const slice1 = await runIndexPass({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    reason: 'scheduled', settings: jiraOnly, now: slice1Clock, limits: { pages: 1 },
  });
  assert.equal(slice1.status, 'ok');
  assert.equal(slice1.terminal, false);

  const slice2Start = T0 + 8 * 60000;
  const slice2 = await runIndexPass({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    reason: 'continuation', settings: jiraOnly, now: clock(slice2Start, 100),
  });
  assert.equal(slice2.status, 'ok');
  assert.equal(slice2.terminal, true);

  const state = await store.loadIndexState(INSTALLATION, PROJECT);
  assert.ok(Date.parse(state.lastIncrementalStartAt) < T0 + 60000,
    `expected lastIncrementalStartAt near T0 (10:00Z), got ${state.lastIncrementalStartAt}`);
});

test('T7c finding 5: incremental sweep persists exact JQL across token pages and recovers from HTTP 400 on token', async (t) => {
  const db = fakeIndexSql(t);
  let nowAt = T0 + 3600000;
  const issues = [
    makeIssue(541, { updated: '2026-11-22T10:10:00.000Z' }),
    makeIssue(542, { updated: '2026-11-22T10:20:00.000Z' }),
    makeIssue(543, { updated: '2026-11-22T10:30:00.000Z' }),
  ];
  const f = fakeSite(t, { issues, perPage: 1, nowMs: () => nowAt, enforceTokenJql: true });
  await store.ensureIndexState({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, computedAs: 'app' });
  await store.saveIndexCursor({
    installationId: INSTALLATION, projectKey: PROJECT, generation: 0,
    token: null, lastKey: 'KORCA-540', pages: 1, issues: 1, terminal: true,
    expiresAt: new Date(T0 + 600000).toISOString(), completedAt: new Date(T0).toISOString(),
    fullSweepCompletedAt: new Date(T0).toISOString(), incrementalStartAt: new Date(T0).toISOString(),
  });

  const tickClock = () => { const cur = nowAt; nowAt += 90000; return cur; };
  const pass1 = await runIndexPass({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    reason: 'scheduled', settings: jiraOnly, now: tickClock,
  });
  assert.equal(pass1.status, 'ok');
  assert.equal(pass1.mode, 'incremental');
  assert.equal(pass1.issues, 3);
  assert.equal(f.calls.jql.length, 3);
  assert.match(f.calls.jql[0].jql, /updated >= "-\d+m"/, 'uses timezone-independent relative offset');
  assert.equal(f.calls.jql[1].jql, f.calls.jql[0].jql, 'page 2 reuses exact page-1 JQL with nextPageToken');
  assert.equal(f.calls.jql[2].jql, f.calls.jql[0].jql, 'page 3 reuses exact page-1 JQL with nextPageToken');

  const i4 = makeIssue(544, { updated: '2026-11-22T11:10:00.000Z' });
  const i5 = makeIssue(545, { updated: '2026-11-22T11:20:00.000Z' });
  nowAt = T0 + 2 * 3600000;
  const f2 = fakeSite(t, { issues: [i4, i5], perPage: 1, nowMs: () => nowAt, failToken400: true });
  const pass2 = await runIndexPass({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    reason: 'scheduled', settings: jiraOnly, now: clock(nowAt, 1000),
  });
  assert.equal(pass2.status, 'ok', 'HTTP 400 on nextPageToken recovers instead of returning unavailable');
  assert.equal(pass2.mode, 'incremental');
  assert.ok(f2.calls.jql.length >= 3, 'retried without token after HTTP 400');
  assert.ok(membershipKeys(db).includes('KORCA-544'));
  assert.ok(membershipKeys(db).includes('KORCA-545'));
});

test('T7c finding 6: relabel/remove does not prematurely delete a topic still carried by a Done issue without evidence', async (t) => {
  const db = fakeIndexSql(t);
  const withEvidence = makeIssue(551, { labels: ['korca-topic-redis'] });
  const noEvidenceDone = makeIssue(552, { labels: ['korca-topic-redis'], resolver: null });
  fakeSite(t, { issues: [withEvidence, noEvidenceDone] });
  await store.ensureIndexState({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, computedAs: 'app' });

  const full = await runIndexPass({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    reason: 'scheduled', settings: jiraOnly, now: clock(T0),
  });
  assert.equal(full.status, 'ok');
  assert.deepEqual(selectAll(db, 'expertise_topics').map((r) => r.label), ['korca-topic-redis']);

  withEvidence.labels = ['korca-topic-csv-export'];
  withEvidence.updated = '2026-11-22T10:05:00.000Z';
  await syncIssueFromEvent({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    issueId: withEvidence.id, issueKey: withEvidence.key, actorAccountId: ACTOR,
    eventUpdatedAt: withEvidence.updated, settings: jiraOnly, now: clock(T0 + 300000),
  });
  assert.ok(
    selectAll(db, 'expertise_topics').some((r) => r.label === 'korca-topic-redis'),
    'topic carried by another Done issue with no evidence is not deleted prematurely',
  );
});

test('T7c finding 7: corrupt incremental_cursor_json parses safely to null and tick isolates per-project errors', async (t) => {
  const db = fakeIndexSql(t);
  await store.ensureIndexState({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: 'BAD', computedAs: 'app' });
  await store.ensureIndexState({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: 'GOOD', computedAs: 'app' });
  db.prepare("UPDATE expertise_index_state SET incremental_cursor_json = '{not-json' WHERE project_key = 'BAD'").run();

  const badState = await store.loadIndexState(INSTALLATION, 'BAD');
  assert.equal(badState.incrementalCursor, null, 'corrupt cursor JSON degrades to null instead of throwing');

  const pushes = [];
  t.mock.method(Queue.prototype, 'push', async (event) => {
    if (event.body.projectKey === 'BAD') throw new Error('single-project queue error');
    pushes.push(event);
    return { jobId: `job-${pushes.length}` };
  });
  const logs = [];
  const tick = await runScheduledIndexTick({ now: () => T0 + 7200000, log: (l) => logs.push(l) });
  assert.equal(tick.queued, 1, 'healthy project is still queued when another project fails');
  assert.deepEqual(pushes.map((p) => p.body.projectKey), ['GOOD']);
  assert.ok(logs.some((l) => l.code === 'PROJECT_TICK_FAILED'));
});

test('T7e P1-1: tombstone fence blocks an older generation write from resurrecting a deleted issue', async (t) => {
  const db = fakeIndexSql(t);
  const victim = makeIssue(601, { labels: ['korca-topic-redis'], updated: '2026-11-22T09:00:00.000Z' });
  const keeper = makeIssue(602, { labels: ['korca-topic-redis'], updated: '2026-11-22T09:10:00.000Z' });
  await store.ensureIndexState({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, computedAs: 'app' });
  fakeSite(t, { issues: [victim, keeper] });

  await store.upsertIndexEvidence([{
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    topicKey: topicKeyOf('korca-topic-redis'), kind: 'resolved-issue',
    evidenceId: `resolved-issue:${victim.key}:seed`, accountId: ACTOR,
    issueKey: victim.key, refKey: victim.key, input: {}, computedAs: 'app',
    source: 'jira-event', issueUpdatedAt: '2026-11-22T08:00:00.000Z',
    resolvedAt: '2026-11-22T08:00:00.000Z', generation: 1,
  }]);
  await store.indexIssuesVisited({
    installationId: INSTALLATION, projectKey: PROJECT, generation: 1,
    issues: [{ issueKey: victim.key, createdDay: '2026-11-10', updatedAt: '2026-11-22T08:00:00.000Z', inputVersion: 2 }],
  });
  victim.deleted = true;
  const del = await removeIssueFromEvent({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    issueKey: victim.key, actorAccountId: ACTOR, now: clock(T0 + 500),
  });
  assert.equal(del.removed, true);
  assert.equal(countRows(db, 'expertise_index_tombstones'), 1, 'deletion tombstone persists until terminal full sweep');

  await store.upsertIndexEvidence([{
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    topicKey: topicKeyOf('korca-topic-redis'), kind: 'resolved-issue',
    evidenceId: `resolved-issue:${victim.key}:stale`, accountId: ACTOR,
    issueKey: victim.key, refKey: victim.key, input: {}, computedAs: 'app',
    source: 'jira-rest', issueUpdatedAt: '2026-11-22T09:00:00.000Z',
    resolvedAt: '2026-11-22T09:00:00.000Z', generation: del.generation,
  }]);
  await store.indexIssuesVisited({
    installationId: INSTALLATION, projectKey: PROJECT, generation: del.generation,
    issues: [{ issueKey: victim.key, createdDay: '2026-11-10', updatedAt: '2026-11-22T09:00:00.000Z', inputVersion: 2 }],
  });
  assert.ok(!membershipKeys(db).includes(victim.key), 'deleted issue membership must NOT be resurrected by older write');
  assert.ok(!rowsOf(db, 'resolved-issue').some((r) => r.issue_key === victim.key),
    'deleted issue evidence must NOT be resurrected by older write');

  const full = await runIndexPass({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    reason: 'rebuild', settings: jiraOnly, now: clock(T0 + 60000),
  });
  assert.equal(full.status, 'ok');
  assert.equal(full.terminal, true);
  assert.equal(countRows(db, 'expertise_index_tombstones'), 0, 'terminal full sweep cleans up older tombstones');
});

test('T7e P1-2: truncated changelog without Done transition preserves existing credit and defers stamp', async (t) => {
  const db = fakeIndexSql(t);
  let nowAt = T0;
  const issue = makeIssue(611, { labels: ['korca-topic-redis'], updated: '2026-11-22T09:00:00.000Z' });
  let truncateHistory = false;
  fakeSite(t, {
    issues: [issue],
    nowMs: () => nowAt,
    changelogOverride: (hit, params) => {
      if (!truncateHistory || hit.key !== issue.key) return null;
      const startAt = Number(params.get('startAt') || 0);
      const values = Array.from({ length: 100 }, (_, idx) => ({
        id: `noise-${startAt + idx}`,
        created: '2026-11-22T09:30:00.000Z',
        author: { accountId: ACTOR },
        items: [{ field: 'labels', fieldId: 'labels', fromString: 'a', toString: 'b' }],
      }));
      return { startAt, total: 700, isLast: startAt + 100 >= 700, values };
    },
  });
  const base = {
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    issueId: issue.id, issueKey: issue.key, actorAccountId: ACTOR, settings: jiraOnly,
  };
  const seeded = await syncIssueFromEvent({ ...base, eventUpdatedAt: issue.updated, now: clock(nowAt) });
  await store.upsertIndexEvidence([{
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    topicKey: topicKeyOf('korca-topic-redis'), kind: 'pr-author',
    evidenceId: `pr:pr-611@${issue.key}#acct-b`, accountId: 'acct-b',
    issueKey: issue.key, refKey: 'https://bitbucket.org/korca/pull-requests/611',
    input: {}, computedAs: 'user:acct-b', source: 'teamwork-graph', generation: seeded.generation,
  }]);
  assert.equal(rowsOf(db, 'resolved-issue').length, 1);
  assert.equal(rowsOf(db, 'pr-author').length, 1);

  truncateHistory = true;
  issue.summary = 'Edited summary with long history';
  issue.updated = '2026-11-22T10:05:00.000Z';
  const eventRes = await syncIssueFromEvent({ ...base, eventUpdatedAt: issue.updated, now: clock(T0 + 300000) });
  assert.equal(eventRes.status, 'ok');
  assert.equal(rowsOf(db, 'resolved-issue').length, 1, 'event must preserve existing resolver credit on truncated history');
  assert.equal(rowsOf(db, 'pr-author').length, 1, 'event must preserve existing PR credit on truncated history');
  const factAfterEvent = (await store.loadIndexedIssueFacts({
    installationId: INSTALLATION, projectKey: PROJECT, issueKeys: [issue.key],
  })).get(issue.key);
  assert.equal(factAfterEvent.issueUpdatedAt, '2026-11-22T09:00:00.000Z',
    'event must not advance issue_updated_at when resolver could not be established');

  db.prepare(
    'UPDATE expertise_index_state SET terminal_reached = 1, last_completion_at = ?, last_full_sweep_at = ?, last_incremental_start_at = ? WHERE project_key = ?',
  ).run(new Date(T0).toISOString(), new Date(T0).toISOString(), new Date(T0).toISOString(), PROJECT);
  nowAt = T0 + 3600000;
  const incRes = await runIndexPass({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    reason: 'scheduled', settings: jiraOnly, now: clock(nowAt),
  });
  assert.equal(incRes.mode, 'incremental');
  assert.equal(rowsOf(db, 'resolved-issue').length, 1, 'incremental sweep must preserve resolver credit on truncated history');
  assert.equal(rowsOf(db, 'pr-author').length, 1, 'incremental sweep must preserve PR credit on truncated history');
  const factAfterInc = (await store.loadIndexedIssueFacts({
    installationId: INSTALLATION, projectKey: PROJECT, issueKeys: [issue.key],
  })).get(issue.key);
  assert.equal(factAfterInc.issueUpdatedAt, '2026-11-22T09:00:00.000Z',
    'incremental sweep must not advance issue_updated_at on truncated history');
});

test('T7e P1-3: full sweep stamps last_full_sweep_at only after sweepIndexRows finishes', async (t) => {
  let failSweepOnce = true;
  const db = fakeIndexSql(t, {
    fail: (statement) => {
      if (failSweepOnce && /SELECT issue_key FROM expertise_index_issues/.test(statement)) {
        failSweepOnce = false;
        const err = new Error('Too many requests');
        err.code = 'SQL_RATE_LIMIT';
        return err;
      }
      return null;
    },
  });
  const keep = makeIssue(621, { updated: '2026-11-22T09:00:00.000Z' });
  fakeSite(t, { issues: [keep] });
  await store.ensureIndexState({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, computedAs: 'app' });
  await store.indexIssuesVisited({
    installationId: INSTALLATION, projectKey: PROJECT, generation: 0,
    issues: [{ issueKey: 'KORCA-999', createdDay: '2026-11-01', updatedAt: '2026-11-01T00:00:00.000Z', inputVersion: 2 }],
  });

  const first = await runIndexPass({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    reason: 'scheduled', settings: jiraOnly, now: clock(T0),
  });
  assert.equal(first.status, 'refused', 'refusal during sweepIndexRows stops the run');
  const midState = await store.loadIndexState(INSTALLATION, PROJECT);
  assert.equal(midState.terminalReached, false, 'terminal_reached must stay false until cleanup finishes');
  assert.equal(midState.lastFullSweepAt, null, 'last_full_sweep_at must NOT be stamped before sweepIndexRows');
  assert.equal(decideIndexPassMode(midState, { reason: 'continuation', nowMs: T0 + 60000 }), 'full',
    'continuation after interrupted cleanup must resume in full mode');

  const second = await runIndexPass({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    reason: 'continuation', settings: jiraOnly, now: clock(T0 + 120000),
  });
  assert.equal(second.status, 'ok');
  assert.equal(second.mode, 'full');
  assert.equal(second.terminal, true);
  assert.deepEqual(membershipKeys(db), ['KORCA-621'], 'vanished issue removed once cleanup completes');
  const doneState = await store.loadIndexState(INSTALLATION, PROJECT);
  assert.equal(doneState.terminalReached, true);
  assert.ok(doneState.lastFullSweepAt);
});

test('T7e P1-4: stale negative reads (reopen/move) with older updated timestamp do not delete newer Done credit', async (t) => {
  const db = fakeIndexSql(t);
  let nowAt = T0 + 3600000;
  const issue = makeIssue(631, { labels: ['korca-topic-redis'], updated: '2026-11-22T10:30:00.000Z' });
  fakeSite(t, { issues: [issue], nowMs: () => nowAt });
  const base = {
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    issueId: issue.id, issueKey: issue.key, actorAccountId: ACTOR, settings: jiraOnly,
  };
  await syncIssueFromEvent({ ...base, eventUpdatedAt: issue.updated, now: clock(T0) });
  assert.equal(rowsOf(db, 'resolved-issue').length, 1);

  issue.statusCategory = 'indeterminate';
  issue.updated = '2026-11-22T10:15:00.000Z';
  const staleReopen = await syncIssueFromEvent({
    ...base, eventUpdatedAt: null, now: clock(T0 + 60000),
  });
  assert.equal(staleReopen.skipped, 'stale-read');
  assert.equal(rowsOf(db, 'resolved-issue').length, 1, 'stale reopen read must not delete newer Done credit');
  assert.deepEqual(membershipKeys(db), [issue.key]);

  issue.projectKey = 'OTHER';
  issue.updated = '2026-11-22T10:20:00.000Z';
  const staleMove = await syncIssueFromEvent({
    ...base, eventUpdatedAt: null, now: clock(T0 + 120000),
  });
  assert.equal(staleMove.skipped, 'stale-read');
  assert.equal(rowsOf(db, 'resolved-issue').length, 1, 'stale moved-project read must not delete newer Done credit');

  issue.projectKey = PROJECT;
  issue.statusCategory = 'indeterminate';
  issue.updated = '2026-11-22T10:15:00.000Z';
  db.prepare(
    'UPDATE expertise_index_state SET terminal_reached = 1, last_completion_at = ?, last_full_sweep_at = ?, last_incremental_start_at = ? WHERE project_key = ?',
  ).run(new Date(T0).toISOString(), new Date(T0).toISOString(), new Date(T0).toISOString(), PROJECT);
  const inc = await runIndexPass({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    reason: 'scheduled', settings: jiraOnly, now: clock(nowAt),
  });
  assert.equal(inc.mode, 'incremental');
  assert.equal(rowsOf(db, 'resolved-issue').length, 1, 'incremental stale non-Done hit must not delete newer Done credit');
  assert.deepEqual(membershipKeys(db), [issue.key]);
});

test('T7e P1-5: incremental JQL is timezone-independent on a UTC-08 Jira site and keeps identical JQL across token pages', async (t) => {
  const db = fakeIndexSql(t);
  let nowAt = T0 + 3600000;
  const i1 = makeIssue(641, { updated: '2026-11-22T10:15:00.000Z' });
  const i2 = makeIssue(642, { updated: '2026-11-22T10:30:00.000Z' });
  const f = fakeSite(t, {
    issues: [i1, i2], perPage: 1, nowMs: () => nowAt,
    siteTzOffsetMinutes: -480,
    enforceTokenJql: true,
  });
  await store.ensureIndexState({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, computedAs: 'app' });
  await store.saveIndexCursor({
    installationId: INSTALLATION, projectKey: PROJECT, generation: 0,
    token: null, lastKey: 'KORCA-640', pages: 1, issues: 1, terminal: true,
    expiresAt: new Date(T0 + 600000).toISOString(), completedAt: new Date(T0).toISOString(),
    fullSweepCompletedAt: new Date(T0).toISOString(), incrementalStartAt: new Date(T0).toISOString(),
  });

  const tickClock = () => { const cur = nowAt; nowAt += 90000; return cur; };
  const pass = await runIndexPass({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    reason: 'scheduled', settings: jiraOnly, now: tickClock,
  });
  assert.equal(pass.status, 'ok');
  assert.equal(pass.mode, 'incremental');
  assert.deepEqual(membershipKeys(db), ['KORCA-641', 'KORCA-642'],
    'UTC-08 site must not lose updates between 10:00Z and 11:00Z');
  assert.equal(f.calls.jql.length, 2);
  assert.equal(f.calls.jql[1].jql, f.calls.jql[0].jql, 'token page 2 reuses exact page-1 JQL');
});

test('T7e P2-6: updated and deleted triggers skip unindexed projects before queueing', async (t) => {
  fakeIndexSql(t);
  const f = fakeSite(t, { issues: [] });
  const pushes = queued(t);
  const ctx = { installContext: INSTALLATION, cloudId: CLOUD };

  await store.ensureIndexState({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, computedAs: 'app' });

  const updSkipped = await onIssueIndexUpdatedTrigger({
    eventType: 'avi:jira:updated:issue',
    atlassianId: ACTOR,
    issue: { id: '30001', key: 'UNRELATED-1', fields: { project: { key: 'UNRELATED' }, updated: RESOLVED_AT } },
    changelog: { id: 'cl-unrel-1', items: [{ field: 'status', fieldId: 'status', fromString: 'To Do', toString: 'In Progress' }] },
  }, ctx);
  assert.deepEqual(updSkipped, { outcome: 'skipped', code: 'PROJECT_NOT_INDEXED' });

  const delSkipped = await onIssueDeletedTrigger({
    eventType: 'avi:jira:deleted:issue',
    atlassianId: ACTOR,
    issue: { id: '30001', key: 'UNRELATED-1', fields: { project: { key: 'UNRELATED' } } },
  }, ctx);
  assert.deepEqual(delSkipped, { outcome: 'skipped', code: 'PROJECT_NOT_INDEXED' });

  assert.equal(pushes.length, 0, 'unrelated project events never enqueue consumer work');
  assert.equal(f.calls.issueReads.length, 0, 'unrelated project events never read Jira');
});

test('T7f P1-1: delete before first indexing during an in-flight sweep is deferred and never resurrects the issue', async (t) => {
  const db = fakeIndexSql(t);
  const victim = makeIssue(701, { labels: ['korca-topic-redis'], updated: '2026-11-22T09:00:00.000Z' });
  const keeper = makeIssue(702, { labels: ['korca-topic-redis'], updated: '2026-11-22T09:10:00.000Z' });
  await store.ensureIndexState({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, computedAs: 'app' });
  const pushes = queued(t);

  let eventOutcome = null;
  fakeSite(t, {
    issues: [victim, keeper],
    onChangelog: async (issueKey) => {
      if (issueKey === victim.key && !eventOutcome) {
        victim.deleted = true;
        eventOutcome = await consumeIndexEvent({
          body: indexEventBody({
            installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
            issueId: victim.id, issueKey: victim.key, actorAccountId: ACTOR, action: 'delete',
          }),
        }, { now: clock(T0 + 500) });
      }
    },
  });

  const pass = await runIndexPass({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    reason: 'rebuild', settings: jiraOnly, now: clock(T0),
  });
  assert.equal(pass.status, 'ok');
  assert.equal(eventOutcome.outcome, 'deferred', 'delete event arriving mid-sweep defers on the project lease');
  assert.equal(eventOutcome.code, 'ADMISSION_LEASE');
  assert.equal(pushes.length, 1);
  assert.ok(pushes[0].delayInSeconds >= 10 && pushes[0].delayInSeconds <= 30, 'short lease retry delay');

  const applied = await consumeIndexEvent({ body: pushes[0].body }, { now: clock(T0 + 20000) });
  assert.equal(applied.outcome, 'done');
  assert.equal(applied.removed, true);
  assert.ok(!membershipKeys(db).includes(victim.key), 'deleted issue does not remain in membership');
  assert.ok(!rowsOf(db, 'resolved-issue').some((r) => r.issue_key === victim.key), 'deleted issue does not remain in evidence');

  const preDel = await removeIssueFromEvent({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    issueKey: 'KORCA-799', actorAccountId: ACTOR, now: clock(T0 + 30000),
  });
  assert.equal(preDel.status, 'ok');
  assert.ok(
    selectAll(db, 'expertise_index_tombstones').some((row) => row.issue_key === 'KORCA-799'),
    'delete before first indexing still persists a tombstone fence',
  );
});

test('T7f P1-2: source rotation during Rebuild does not mark terminal=true before sweepIndexRows completes', async (t) => {
  let failSweepOnce = true;
  const db = fakeIndexSql(t, {
    fail: (statement) => {
      if (failSweepOnce && /SELECT issue_key FROM expertise_index_issues/.test(statement)) {
        failSweepOnce = false;
        const err = new Error('Too many requests');
        err.code = 'SQL_RATE_LIMIT';
        return err;
      }
      return null;
    },
  });
  const keep = makeIssue(711, { updated: '2026-11-22T09:00:00.000Z' });
  fakeSite(t, {
    issues: [keep],
    pulls: { [keep.id]: [{ id: 'pr-711', url: 'https://bitbucket.org/korca/pull-requests/711', title: 'Fix', status: 'MERGED' }] },
    creators: { 'pr-711': ['acct-b'] },
  });
  await store.ensureIndexState({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, computedAs: `user:${ACTOR}`, actorAccountId: ACTOR,
  });
  db.prepare(
    'UPDATE expertise_index_state SET terminal_reached = 1, last_completion_at = ?, last_full_sweep_at = ?, last_incremental_start_at = ? WHERE project_key = ?',
  ).run(new Date(T0).toISOString(), new Date(T0).toISOString(), new Date(T0).toISOString(), PROJECT);
  await store.indexIssuesVisited({
    installationId: INSTALLATION, projectKey: PROJECT, generation: 0,
    issues: [{ issueKey: 'KORCA-999', createdDay: '2026-11-01', updatedAt: '2026-11-01T00:00:00.000Z', inputVersion: 2 }],
  });

  const prOnly = { ...defaultSettings(), pullRequestsEnabled: true, confluenceEnabled: false };
  const first = await runIndexPass({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    reason: 'rebuild', settings: prOnly, now: clock(T0 + 3600000),
  });
  assert.equal(first.status, 'refused');
  const midState = await store.loadIndexState(INSTALLATION, PROJECT);
  assert.ok(midState.prRotationKey, 'PR rotation ran and saved its cursor before refusal');
  assert.equal(midState.terminalReached, false, 'source rotation must NOT flip terminal_reached=true before sweepIndexRows');
  assert.equal(
    decideIndexPassMode(midState, { reason: 'continuation', nowMs: T0 + 3660000 }),
    'full',
    'continuation after rotation+sweep refusal stays in full mode even within 7 days of prior sweep',
  );

  const second = await runIndexPass({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    reason: 'continuation', settings: prOnly, now: clock(T0 + 3720000),
  });
  assert.equal(second.status, 'ok');
  assert.equal(second.mode, 'full');
  assert.equal(second.terminal, true);
  assert.deepEqual(membershipKeys(db), ['KORCA-711'], 'vanished issue is swept on continuation');
});

test('T7f P1-3: stale 10:15 reopen event cannot overwrite 10:30 Done credit from an overlapping sweep', async (t) => {
  const db = fakeIndexSql(t);
  const issue = makeIssue(721, { labels: ['korca-topic-redis'], updated: '2026-11-22T10:00:00.000Z' });
  await store.ensureIndexState({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, computedAs: 'app' });

  const initialClock = clock(T0);
  fakeSite(t, { issues: [issue] });
  await syncIssueFromEvent({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    issueId: issue.id, issueKey: issue.key, actorAccountId: ACTOR,
    eventUpdatedAt: '2026-11-22T10:00:00.000Z', settings: jiraOnly, now: initialClock,
  });

  const pushes = queued(t);
  let reopenTriggered = false;
  let reopenOutcome = null;
  issue.updated = '2026-11-22T10:30:00.000Z';
  issue.statusCategory = 'done';
  fakeSite(t, {
    issues: [issue],
    onChangelog: async (issueKey) => {
      if (issueKey === issue.key && !reopenTriggered) {
        reopenTriggered = true;
        reopenOutcome = await consumeIndexEvent({
          body: indexEventBody({
            installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
            issueId: issue.id, issueKey: issue.key, actorAccountId: ACTOR,
            action: 'sync', eventUpdatedAt: '2026-11-22T10:15:00.000Z',
          }),
        }, { now: clock(T0 + 1800000) });
      }
    },
  });

  const sweep = await runIndexPass({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    reason: 'rebuild', settings: jiraOnly, now: clock(T0 + 1800000),
  });
  assert.equal(sweep.status, 'ok');
  assert.equal(reopenOutcome.outcome, 'deferred', 'event defers while sweep holds the project lease');
  assert.equal(reopenOutcome.code, 'ADMISSION_LEASE');

  issue.statusCategory = 'indeterminate';
  issue.updated = '2026-11-22T10:15:00.000Z';
  const replay = await consumeIndexEvent({ body: pushes[0].body }, { now: clock(T0 + 1820000) });
  assert.equal(replay.outcome, 'done');
  assert.equal(replay.skipped, 'stale-event');
  assert.equal(rowsOf(db, 'resolved-issue').length, 1, '10:30 Done credit survives stale 10:15 reopen');
  assert.deepEqual(membershipKeys(db), [issue.key]);
});

test('T7f serialization: sweep defers to event, lease expiry recovers, bounded event retries fall back, and projects do not block each other', async (t) => {
  fakeIndexSql(t);
  const issue = makeIssue(731, { updated: '2026-11-22T09:00:00.000Z' });
  fakeSite(t, { issues: [issue] });
  const pushes = queued(t);
  await store.ensureIndexState({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, computedAs: 'app' });
  await store.ensureIndexState({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: 'AUX', computedAs: 'app' });

  const korcaSlot = indexLeaseSlot(INSTALLATION, PROJECT);
  const auxSlot = indexLeaseSlot(INSTALLATION, 'AUX');
  assert.notEqual(korcaSlot, auxSlot, 'distinct projects use distinct writer lease slots');
  const held = await claimSqlLease({
    installationId: INSTALLATION, slotKey: korcaSlot, leaseClass: INDEX_LEASE_CLASS, ownerId: 'event-owner', now: clock(T0),
  });
  assert.ok(held);

  const sweepDeferred = await consumeIndexRun({
    body: indexRunBody({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, reason: 'scheduled' }),
  }, { now: clock(T0 + 1000) });
  assert.equal(sweepDeferred.outcome, 'deferred');
  assert.equal(sweepDeferred.code, 'ADMISSION_LEASE');
  assert.equal(pushes.length, 1);

  const auxPass = await runIndexPass({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: 'AUX',
    reason: 'scheduled', settings: jiraOnly, now: clock(T0 + 2000),
  });
  assert.equal(auxPass.status, 'ok');

  pushes.length = 0;
  const exhausted = await consumeIndexEvent({
    body: indexEventBody({
      installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
      issueId: issue.id, issueKey: issue.key, actorAccountId: ACTOR, action: 'sync', attempt: 12,
    }),
  }, { now: clock(T0 + 3000) });
  assert.equal(exhausted.outcome, 'skipped');
  assert.equal(exhausted.code, 'LEASE_RETRIES_EXHAUSTED');
  assert.equal(pushes.length, 0, 'exhausted event does not re-queue forever');

  const recovered = await runIndexPass({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    reason: 'scheduled', settings: jiraOnly, now: clock(T0 + SQL_LEASE_MS + 5000),
  });
  assert.equal(recovered.status, 'ok');
  assert.equal(recovered.terminal, true);
  await releaseSqlLease({ installationId: INSTALLATION, slotKey: korcaSlot, ownerId: 'event-owner', now: clock(T0 + SQL_LEASE_MS + 6000) });
});

test('T7g P1-1: syncIssueFromEvent holds the project lease until reopen/move/404 removal settles', async (t) => {
  const db = fakeIndexSql(t);
  const issue = makeIssue(801, { labels: ['korca-topic-redis'], updated: '2026-11-22T10:00:00.000Z' });
  fakeSite(t, { issues: [issue] });
  const base = {
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    issueId: issue.id, issueKey: issue.key, actorAccountId: ACTOR, settings: jiraOnly,
  };
  await syncIssueFromEvent({ ...base, eventUpdatedAt: '2026-11-22T10:00:00.000Z', now: clock(T0) });
  assert.equal(rowsOf(db, 'resolved-issue').length, 1);

  const slotKey = indexLeaseSlot(INSTALLATION, PROJECT);
  let sweepDuringRemoval = null;
  const { default: sql } = await import('@forge/sql');
  const prevPrepare = sql.prepare;
  let probed = false;
  t.mock.method(sql, 'prepare', (statement) => {
    const stmt = prevPrepare.call(sql, statement);
    if (!probed && /DELETE FROM expertise_evidence/.test(statement)) {
      const origBind = stmt.bindParams.bind(stmt);
      return {
        ...stmt,
        bindParams: (...params) => {
          const bound = origBind(...params);
          return {
            execute: async () => {
              if (!probed) {
                probed = true;
                sweepDuringRemoval = await claimSqlLease({
                  installationId: INSTALLATION, slotKey, leaseClass: INDEX_LEASE_CLASS,
                  ownerId: 'competing-sweep', now: clock(T0 + 60000),
                });
              }
              return bound.execute();
            },
          };
        },
      };
    }
    return stmt;
  });

  issue.statusCategory = 'indeterminate';
  issue.updated = '2026-11-22T10:15:00.000Z';
  const reopened = await syncIssueFromEvent({ ...base, eventUpdatedAt: '2026-11-22T10:15:00.000Z', now: clock(T0 + 60000) });
  assert.equal(reopened.removed, true);
  assert.equal(probed, true, 'probe actually fired during removeIfIndexed DELETE');
  assert.equal(sweepDuringRemoval, null, 'project lease MUST still be held while removeIfIndexed is executing');

  const afterRelease = await claimSqlLease({
    installationId: INSTALLATION, slotKey, leaseClass: INDEX_LEASE_CLASS,
    ownerId: 'next-sweep', now: clock(T0 + 61000),
  });
  assert.ok(afterRelease, 'lease is released once removal settles');
  await releaseSqlLease({ installationId: INSTALLATION, slotKey, ownerId: 'next-sweep', now: clock(T0 + 62000) });
});

test('T7g P1-2: delete/move event that exhausts lease retries persists pending removal drained by the next incremental sweep', async (t) => {
  const db = fakeIndexSql(t);
  let nowAt = T0;
  const victim = makeIssue(811, { labels: ['korca-topic-redis'], updated: '2026-11-22T09:00:00.000Z' });
  const keeper = makeIssue(812, { labels: ['korca-topic-redis'], updated: '2026-11-22T09:10:00.000Z' });
  fakeSite(t, { issues: [victim, keeper], nowMs: () => nowAt });
  await store.ensureIndexState({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, computedAs: 'app' });

  const full = await runIndexPass({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    reason: 'scheduled', settings: jiraOnly, now: clock(nowAt),
  });
  assert.equal(full.mode, 'full');
  assert.deepEqual(membershipKeys(db), ['KORCA-811', 'KORCA-812']);

  victim.deleted = true;
  const slotKey = indexLeaseSlot(INSTALLATION, PROJECT);
  const held = await claimSqlLease({
    installationId: INSTALLATION, slotKey, leaseClass: INDEX_LEASE_CLASS,
    ownerId: 'long-sweep', now: clock(nowAt + 1000),
  });
  assert.ok(held);

  const exhausted = await consumeIndexEvent({
    body: indexEventBody({
      installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
      issueId: victim.id, issueKey: victim.key, actorAccountId: ACTOR, action: 'delete', attempt: 12,
    }),
  }, { now: clock(nowAt + 2000) });
  assert.notEqual(exhausted.outcome, 'deferred');

  await releaseSqlLease({ installationId: INSTALLATION, slotKey, ownerId: 'long-sweep', now: clock(nowAt + 3000) });
  nowAt = T0 + 3600000;
  const inc = await runIndexPass({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    reason: 'scheduled', settings: jiraOnly, now: clock(nowAt),
  });
  assert.equal(inc.status, 'ok');
  assert.equal(inc.mode, 'incremental', 'fallback is the next incremental sweep, not waiting 7 days for full');
  assert.deepEqual(membershipKeys(db), ['KORCA-812'], 'deleted issue membership is removed by the incremental fallback');
  assert.ok(!rowsOf(db, 'resolved-issue').some((r) => r.issue_key === victim.key),
    'deleted issue credit is removed by the incremental fallback');
});

test('T7g P1-3a: created-issue indexing respects the project lease and never supersedes an in-flight full sweep', async (t) => {
  const db = fakeIndexSql(t);
  const done1 = makeIssue(821, { labels: ['korca-topic-redis'], updated: '2026-11-22T09:00:00.000Z' });
  const newlyCreated = makeIssue(822, { labels: ['korca-topic-kafka'], statusCategory: 'new', updated: '2026-11-22T10:00:00.000Z' });
  let createdResult = null;
  fakeSite(t, {
    issues: [done1, newlyCreated],
    onChangelog: async (issueKey) => {
      if (issueKey === done1.key && !createdResult) {
        createdResult = await indexCreatedIssueFromEvent({
          installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
          issueKey: newlyCreated.key, actorAccountId: ACTOR, now: clock(T0 + 500),
        });
      }
    },
  });
  await store.ensureIndexState({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, computedAs: 'app' });
  await store.indexIssuesVisited({
    installationId: INSTALLATION, projectKey: PROJECT, generation: 0,
    issues: [{ issueKey: 'KORCA-999', createdDay: '2026-11-01', updatedAt: '2026-11-01T00:00:00.000Z', inputVersion: 2 }],
  });

  const sweep = await runIndexPass({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    reason: 'rebuild', settings: jiraOnly, now: clock(T0),
  });
  assert.equal(createdResult?.status, 'deferred', 'created-issue writer defers when sweep holds the project lease');
  assert.equal(sweep.status, 'ok', 'created-issue event must NOT supersede an in-flight full sweep');
  assert.equal(sweep.terminal, true);
  assert.deepEqual(membershipKeys(db), ['KORCA-821'], 'vanished KORCA-999 is cleanly swept');

  const after = await indexCreatedIssueFromTrigger(
    { issue: { key: newlyCreated.key, fields: { project: { key: PROJECT } } }, authorAccountId: ACTOR },
    { installContext: INSTALLATION, cloudId: CLOUD },
    { now: clock(T0 + 5000) },
  );
  assert.equal(after.status, 'ok');
});

test('T7h P1-1: interrupted pending removal (before evidence delete or membership delete, for delete or move) stays pending until both deletes succeed', async (t) => {
  const cases = [
    { name: 'delete refused before evidence delete', num: 851, failPattern: /DELETE FROM expertise_evidence/ },
    { name: 'delete refused before membership delete', num: 852, failPattern: /DELETE FROM expertise_index_issues/ },
    { name: 'move-out refused before evidence delete', num: 853, failPattern: /DELETE FROM expertise_evidence/, moved: true },
    { name: 'move-out refused before membership delete', num: 854, failPattern: /DELETE FROM expertise_index_issues/, moved: true },
  ];
  for (const c of cases) {
    let armFail = false;
    const db = fakeIndexSql(t, {
      fail: (statement) => {
        if (armFail && c.failPattern.test(statement)) {
          armFail = false;
          const err = new Error('Too many requests');
          err.code = 'SQL_RATE_LIMIT';
          return err;
        }
        return null;
      },
    });
    let nowAt = T0;
    const victim = makeIssue(c.num, { labels: ['korca-topic-redis'], updated: '2026-11-22T09:00:00.000Z' });
    const keeper = makeIssue(c.num + 100, { labels: ['korca-topic-redis'], updated: '2026-11-22T09:10:00.000Z' });
    fakeSite(t, { issues: [victim, keeper], nowMs: () => nowAt });
    await store.ensureIndexState({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, computedAs: 'app' });

    const full = await runIndexPass({
      installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
      reason: 'scheduled', settings: jiraOnly, now: clock(nowAt),
    });
    assert.equal(full.mode, 'full');

    if (c.moved) {
      victim.projectKey = 'OTHER';
      victim.key = `OTHER-${c.num}`;
    } else {
      victim.deleted = true;
    }
    const oldKey = `${PROJECT}-${c.num}`;

    const slotKey = indexLeaseSlot(INSTALLATION, PROJECT);
    await claimSqlLease({
      installationId: INSTALLATION, slotKey, leaseClass: INDEX_LEASE_CLASS,
      ownerId: 'busy-sweep', now: clock(nowAt + 1000),
    });
    const exhausted = await consumeIndexEvent({
      body: indexEventBody({
        installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
        issueId: victim.id, issueKey: oldKey, actorAccountId: ACTOR, action: 'delete', attempt: 12,
      }),
    }, { now: clock(nowAt + 2000) });
    assert.equal(exhausted.code, 'PENDING_REMOVAL_RECORDED');
    await releaseSqlLease({ installationId: INSTALLATION, slotKey, ownerId: 'busy-sweep', now: clock(nowAt + 3000) });

    nowAt = T0 + 3600000;
    armFail = true;
    const refused = await runIndexPass({
      installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
      reason: 'scheduled', settings: jiraOnly, now: clock(nowAt),
    });
    assert.equal(refused.status, 'refused', `${c.name}: first incremental sweep must be refused`);
    const pendingRow = selectAll(db, 'expertise_index_tombstones').find((row) => row.issue_key === oldKey);
    assert.equal(pendingRow?.pending_cleanup, 1, `${c.name}: pending_cleanup must stay 1 until both deletes succeed`);

    nowAt += 60000;
    const cont = await runIndexPass({
      installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
      reason: 'continuation', settings: jiraOnly, now: clock(nowAt),
    });
    assert.equal(cont.status, 'ok', `${c.name}: continuation succeeds`);
    assert.equal(cont.mode, 'incremental');
    assert.ok(!membershipKeys(db).includes(oldKey), `${c.name}: membership removed after continuation`);
    assert.ok(!rowsOf(db, 'resolved-issue').some((r) => r.issue_key === oldKey),
      `${c.name}: evidence removed after continuation`);
    const clearedRow = selectAll(db, 'expertise_index_tombstones').find((row) => row.issue_key === oldKey);
    assert.equal(clearedRow?.pending_cleanup, 0, `${c.name}: pending_cleanup cleared after both deletes succeed`);
  }
});

test('review 4: created trigger defers a busy-lease write onto the queue instead of dropping it', async (t) => {
  const db = fakeIndexSql(t);
  const issue = makeIssue(999, { statusCategory: 'new' });
  const site = fakeSite(t, { issues: [issue] });
  const pushes = queued(t);
  await store.ensureIndexState({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, computedAs: 'app' });
  const slotKey = indexLeaseSlot(INSTALLATION, PROJECT);
  await claimSqlLease({ installationId: INSTALLATION, slotKey, leaseClass: INDEX_LEASE_CLASS, ownerId: 'first-build', now: clock(T0) });
  const result = await indexCreatedIssueFromTrigger(
    { eventType: 'avi:jira:created:issue', atlassianId: ACTOR, issue: { key: issue.key, fields: { project: { key: PROJECT } } } },
    { installContext: INSTALLATION, cloudId: CLOUD }, { now: clock(T0 + 1000) },
  );
  assert.equal(result.status, 'deferred');
  assert.equal(pushes.length, 1, 'the deferred write is queued for retry, not acknowledged away');
  assert.equal(pushes[0].body.action, 'create');
  assert.ok(pushes[0].delayInSeconds >= 1);
  assert.equal(site.calls.issueReads.length, 0, 'no read while the sweep holds the lease');
  await releaseSqlLease({ installationId: INSTALLATION, slotKey, ownerId: 'first-build', now: clock(T0 + 2000) });
  const done = await consumeIndexEvent(pushes[0], { now: clock(T0 + 3000) });
  assert.equal(done.outcome, 'done');
  assert.equal(countRows(db, 'expertise_topics'), 1, 'the created-issue topic lands after the retry');
});

test('review 4b: a failed created-issue read asks the platform for a bounded retry', async (t) => {
  fakeIndexSql(t);
  const issue = makeIssue(998, { statusCategory: 'new' });
  fakeSite(t, { issues: [issue], onIssueRead: () => ({ ok: false, status: 503 }) });
  queued(t);
  const result = await indexCreatedIssueFromTrigger(
    { eventType: 'avi:jira:created:issue', atlassianId: ACTOR, issue: { key: issue.key, fields: { project: { key: PROJECT } } } },
    { installContext: INSTALLATION, cloudId: CLOUD }, { now: clock(T0) },
  );
  assert.equal(result?._retry, true, 'a read failure is a platform retry, never a silent skip');
});

test('recheck 1: the production entry keeps the indexing retry after the analysis enqueue, and logs it', async (t) => {
  const db = fakeIndexSql(t);
  db.exec(`CREATE TABLE korca_settings (installation_id TEXT PRIMARY KEY, settings_json TEXT NOT NULL,
    updated_by TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE product_jobs (
    job_key TEXT PRIMARY KEY, installation_id TEXT, cloud_id TEXT, issue_id TEXT,
    issue_version TEXT, computed_as TEXT, status TEXT, created_at TEXT, updated_at TEXT,
    error_message TEXT, active_issue_key TEXT UNIQUE, attempt_key TEXT, published INTEGER NOT NULL DEFAULT 0,
    lease_revision INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE product_analysis_budget (
    installation_id TEXT, hour_bucket INTEGER, admissions INTEGER NOT NULL,
    PRIMARY KEY (installation_id, hour_bucket)
  );
  CREATE TABLE product_snapshots (
    job_key TEXT PRIMARY KEY, issue_id TEXT, ranking_version TEXT
  )`);
  const issue = makeIssue(980, { statusCategory: 'new' });
  let failReads = true;
  const site = fakeSite(t, { issues: [issue], onIssueRead: () => (failReads ? { ok: false, status: 503 } : null) });
  const pushes = queued(t);
  const logs = [];
  t.mock.method(console, 'log', (...args) => logs.push(args));
  const result = await onIssueCreated(
    { eventType: 'avi:jira:created:issue', atlassianId: ACTOR, issue: { key: issue.key, id: issue.id, fields: { project: { key: PROJECT }, created: CREATED_AT } } },
    { installContext: INSTALLATION, cloudId: CLOUD },
  );
  assert.equal(pushes.filter(({ body }) => body.jobKey).length, 1, 'the analysis enqueue still runs');
  assert.equal(result?._retry, true, 'the indexing retry reaches the platform, not the analysis receipt');
  assert.equal(countRows(db, 'expertise_topics'), 0);
  const created = logs.filter(([tag]) => tag === 'KORCA_INDEX_CREATED').map(([, line]) => JSON.parse(line));
  assert.ok(created.some((entry) => entry.code === 'READ_FAILED'), 'the failure is logged with a stable code');
  assert.ok(created.every((entry) => !JSON.stringify(entry).includes(ACTOR)), 'no account ids in the log');
  failReads = false;
  const receipt = await onIssueCreated(
    { eventType: 'avi:jira:created:issue', atlassianId: ACTOR, issue: { key: issue.key, id: issue.id, fields: { project: { key: PROJECT }, created: CREATED_AT } } },
    { installContext: INSTALLATION, cloudId: CLOUD },
  );
  assert.equal(pushes.filter(({ body }) => body.jobKey).length, 1, 'no second analysis job on redelivery');
  assert.ok(receipt?.jobKey, 'the redelivery returns the analysis receipt');
  assert.notEqual(receipt?._retry, true);
  assert.equal(countRows(db, 'expertise_topics'), 1, 'the redelivery indexes the topic');
  assert.ok(site.calls.issueReads.length >= 2);
});

test('recheck 2: a queued create that finds the lease busy again re-queues, never outcome done', async (t) => {
  fakeIndexSql(t);
  const issue = makeIssue(981, { statusCategory: 'new' });
  const site = fakeSite(t, { issues: [issue] });
  const pushes = queued(t);
  const slotKey = indexLeaseSlot(INSTALLATION, PROJECT);
  await claimSqlLease({ installationId: INSTALLATION, slotKey, leaseClass: INDEX_LEASE_CLASS, ownerId: 'build', now: clock(T0) });
  const first = await indexCreatedIssueFromTrigger(
    { atlassianId: ACTOR, issue: { key: issue.key, fields: { project: { key: PROJECT } } } },
    { installContext: INSTALLATION, cloudId: CLOUD }, { now: clock(T0 + 1000) },
  );
  assert.equal(first.queued, true);
  const result = await consumeIndexEvent(pushes[0], { now: clock(T0 + 2000) });
  assert.equal(result.outcome, 'deferred', 'the busy lease defers through the admission-refusal retry path');
  assert.equal(pushes.length, 2, 'a replacement job is queued');
  assert.equal(pushes[1].body.action, 'create');
  assert.ok(pushes[1].delayInSeconds >= 1);
  assert.equal(site.calls.issueReads.length, 0);
});

test('recheck 4: every created path logs a stable KORCA_INDEX_CREATED code', async (t) => {
  const db = fakeIndexSql(t);
  db.exec(`CREATE TABLE korca_settings (installation_id TEXT PRIMARY KEY, settings_json TEXT NOT NULL,
    updated_by TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE product_jobs (
    job_key TEXT PRIMARY KEY, installation_id TEXT, cloud_id TEXT, issue_id TEXT,
    issue_version TEXT, computed_as TEXT, status TEXT, created_at TEXT, updated_at TEXT,
    error_message TEXT, active_issue_key TEXT UNIQUE, attempt_key TEXT, published INTEGER NOT NULL DEFAULT 0,
    lease_revision INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE product_analysis_budget (
    installation_id TEXT, hour_bucket INTEGER, admissions INTEGER NOT NULL,
    PRIMARY KEY (installation_id, hour_bucket)
  )`);
  const yes = makeIssue(982, { statusCategory: 'new' });
  const no = makeIssue(983, { statusCategory: 'new', labels: [] });
  fakeSite(t, { issues: [yes, no] });
  queued(t);
  const logs = [];
  t.mock.method(console, 'log', (...args) => logs.push(args));
  for (const issue of [yes, no]) {
    await onIssueCreated(
      { eventType: 'avi:jira:created:issue', atlassianId: ACTOR, issue: { key: issue.key, id: issue.id, fields: { project: { key: PROJECT }, created: CREATED_AT } } },
      { installContext: INSTALLATION, cloudId: CLOUD },
    );
  }
  await onIssueCreated({ eventType: 'avi:jira:created:issue' }, { installContext: INSTALLATION, cloudId: CLOUD });
  await onIssueCreated({ eventType: 'avi:jira:created:issue', issue: { key: 'KORCA-984' } }, {});
  const created = logs.filter(([tag]) => tag === 'KORCA_INDEX_CREATED').map(([, line]) => JSON.parse(line));
  const codes = created.map((entry) => entry.code);
  assert.ok(codes.includes('INDEXED'), `INDEXED logged: ${codes}`);
  assert.ok(codes.includes('NO_LABELS'), `NO_LABELS logged: ${codes}`);
  assert.ok(codes.includes('NO_ISSUE') && codes.includes('NO_CONTEXT'));
  assert.equal(countRows(db, 'expertise_topics'), 1);
  for (const entry of created) {
    assert.ok(entry.stage, 'every line names its stage');
    assert.ok(!JSON.stringify(entry).includes(ACTOR), 'no account ids');
  }
});

test('privacy: emails, account ids and tokens in thrown errors never reach any log', async (t) => {
  fakeIndexSql(t);
  const issue = makeIssue(990, { statusCategory: 'new' });
  const EMAIL = ['leak.person', 'example.com'].join('@');
  const ACCOUNT = '712020:deadbeef-1111-2222-3333-444444444444';
  const TOKEN = 'eyJhbGciOiJIUzI1NiJ9.supersecrettoken';
  fakeSite(t, {
    issues: [issue],
    onIssueRead: () => {
      const error = new Error(`insert failed for ${EMAIL} account ${ACCOUNT} bearer ${TOKEN}`);
      throw error;
    },
  });
  queued(t);
  const logs = [];
  t.mock.method(console, 'log', (...args) => logs.push(args.map(String).join(' ')));
  const result = await indexCreatedIssueFromTrigger(
    { eventType: 'avi:jira:created:issue', atlassianId: ACTOR, issue: { key: issue.key, fields: { project: { key: PROJECT } } } },
    { installContext: INSTALLATION, cloudId: CLOUD },
    { now: clock(T0), log: (d) => console.log('KORCA_INDEX_CREATED', JSON.stringify(d)) },
  );
  assert.equal(result?._retry, true);
  const all = logs.join('\n');
  assert.ok(!all.includes(EMAIL), 'no email in any log');
  assert.ok(!all.includes(ACCOUNT), 'no account id in any log');
  assert.ok(!all.includes(TOKEN), 'no token in any log');
  assert.ok(logs.some((line) => line.includes('KORCA_INDEX_CREATED') || line.includes('WRITE_FAILED')));
});

test('privacy: the index-event retry log carries an allowlisted code, never the error message', async (t) => {
  fakeIndexSql(t);
  const EMAIL = ['event.leak', 'example.com'].join('@');
  const TOKEN = 'tok_9f8e7d6c5b4a3210';
  const issue = makeIssue(991, { statusCategory: 'new' });
  fakeSite(t, {
    issues: [issue],
    onIssueRead: () => { throw new Error(`read failed for ${EMAIL} bearer ${TOKEN}`); },
  });
  const logs = [];
  const result = await consumeIndexEvent({
    body: indexEventBody({
      installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
      issueId: issue.id, issueKey: issue.key, action: 'sync',
    }),
  }, {
    now: clock(T0),
    log: (d) => logs.push(JSON.stringify(d)),
  });
  assert.equal(result.outcome, 'retry');
  const all = logs.join('\n');
  assert.ok(!all.includes(EMAIL) && !all.includes(TOKEN));
  assert.match(result.code, /^[A-Za-z0-9_:]{1,40}$/);
});
