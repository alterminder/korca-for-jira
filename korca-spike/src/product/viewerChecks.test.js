import test from 'node:test';
import assert from 'node:assert/strict';
import { Queue } from '@forge/events';
import * as store from './store.js';
import {
  CHECK_STALL_RETRY_MS, VIEWER_CHECK_TWG_CONCURRENCY, checkedSnapshotOf, consumeViewerCheckRun, recheckBudgetsFor, recheckChunks,
  recheckTopicsForViewer, RECHECK_DOC_CALLS, RECHECK_KEY_CALLS, RECHECK_MAX_PRS, RECHECK_PAGES_PER_CALL,
  requestViewerCheck, runViewerCheckPass,
} from './viewerChecks.js';
import { defaultSettings } from './settings.js';
import { readExpertiseMap } from './expertise.js';
import { checkLeaseSlot, claimSqlLease, CHECK_LEASE_CLASS } from './sqlAdmission.js';
import { fakeIndexSql, selectAll, countRows, resetRecording } from './index-sqlite-fake.js';
import { docEvidence, issueEvidence, prEvidence, revalidationClient, RESOLVED_AT } from './recheck-fake.js';

const INSTALLATION = 'install-1';
const CLOUD = 'cloud-1';
const PROJECT = 'KORCA';
const VIEWER = 'acct-viewer';
const TOPIC = 'korca-topic-redis';
const topicKey = store.indexTopicKey({ installationId: INSTALLATION, projectKey: PROJECT, label: TOPIC });

const now = '2026-11-20T12:00:00.000Z';

const seedTopic = async (label = TOPIC) => {
  const key = store.indexTopicKey({ installationId: INSTALLATION, projectKey: PROJECT, label });
  await store.upsertIndexTopics([{
    topicKey: key, installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    label, topic: label.replace('korca-topic-', ''), computedAs: 'app', source: 'jira-rest', generation: 3,
  }]);
  return key;
};

const seedEvidence = (key, evidenceId, overrides = {}) => store.upsertIndexEvidence([{
  installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, topicKey: key,
  kind: 'resolved-issue', evidenceId, accountId: 'acct-a', issueKey: 'KORCA-7',
  refKey: 'KORCA-7', input: { rankingInput: { evidenceId, resolverAccountId: 'acct-a', issueKey: 'KORCA-7' } },
  computedAs: 'app', source: 'jira-rest', issueUpdatedAt: '2026-11-16T00:00:00.000Z',
  resolvedAt: '2026-11-16T00:00:00.000Z', generation: 3, ...overrides,
}]);

const checkRow = (runId, evidenceId, overrides = {}) => ({
  installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, viewerAccountId: VIEWER,
  runId, topicKey, evidenceId, kind: 'resolved-issue', issueKey: 'KORCA-7',
  issueCreatedAt: '2026-11-10T00:00:00.000Z', checkedAt: now, ...overrides,
});

const reserve = (runSeed) => store.reserveCheckRun({
  installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, viewerAccountId: VIEWER,
  computedAs: `user:${runSeed || VIEWER}`,
});

test('reserve: the stage slot is the lock — a second open converges on the running pass', async (t) => {
  const db = fakeIndexSql(t);
  const first = await reserve();
  assert.equal(first.claimed, true);
  assert.ok(first.runId);
  const second = await reserve();
  assert.equal(second.claimed, false, 'a concurrent open never starts a second refresh');
  assert.equal(second.runId, first.runId);
  assert.equal(second.status, 'pending');
  assert.equal(countRows(db, 'expertise_check_runs'), 1);
  const other = await store.reserveCheckRun({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    viewerAccountId: 'acct-other', computedAs: 'user:acct-other',
  });
  assert.equal(other.claimed, true);
  assert.notEqual(other.runId, first.runId);
});

test('reserve: a pass that stopped answering is abandoned and its slot frees', async (t) => {
  const db = fakeIndexSql(t);
  const first = await reserve();
  db.prepare('UPDATE expertise_check_runs SET updated_at = ? WHERE run_id = ?')
    .run(new Date(Date.parse(now) - store.CHECK_ABANDON_MS - 1000).toISOString(), first.runId);
  const state = await store.loadCheckState({
    installationId: INSTALLATION, projectKey: PROJECT, viewerAccountId: VIEWER, now,
  });
  assert.equal(state.pending, null, 'the abandoned pass is no longer running');
  assert.equal(state.published, null, 'and it published nothing');
  const next = await reserve();
  assert.equal(next.claimed, true, 'the next open may take over');
  assert.equal(selectAll(db, 'expertise_check_runs').find((row) => row.run_id === first.runId).stage_key, null);
});

test('state: a published snapshot reads as current until its hour, then stale', async (t) => {
  fakeIndexSql(t);
  const { runId } = await reserve();
  await store.stampChecked([checkRow(runId, 'resolved-issue:KORCA-7:entry-1')]);
  assert.equal(await store.publishCheckRun({ runId, checkedCount: 1, now }), true);
  const fresh = await store.loadCheckState({
    installationId: INSTALLATION, projectKey: PROJECT, viewerAccountId: VIEWER,
    now: new Date(Date.parse(now) + 60000).toISOString(),
  });
  assert.equal(fresh.pending, null);
  assert.equal(fresh.stale, false);
  assert.equal(fresh.published.checkedCount, 1);
  assert.equal(fresh.published.partial, false);
  const aged = await store.loadCheckState({
    installationId: INSTALLATION, projectKey: PROJECT, viewerAccountId: VIEWER,
    now: new Date(Date.parse(now) + store.CHECK_TTL_MS + 1000).toISOString(),
  });
  assert.equal(aged.stale, true, 'the page may still show it, but only while refreshing it');
});

test('publish: fenced on the run still owning its slot, so a taken-over pass cannot stamp its set in', async (t) => {
  const db = fakeIndexSql(t);
  const first = await reserve();
  db.prepare('UPDATE expertise_check_runs SET status = ?, stage_key = NULL, updated_at = ? WHERE run_id = ?')
    .run('failed', new Date(Date.parse(now) - store.CHECK_ABANDON_MS - 1000).toISOString(), first.runId);
  assert.equal(await store.publishCheckRun({ runId: first.runId, checkedCount: 9, now }), false);
  assert.equal(countRows(db, 'expertise_checks'), 0);
  const second = await reserve();
  assert.equal(second.claimed, true);
  assert.equal(await store.publishCheckRun({ runId: second.runId, checkedCount: 1, now }), true);
  assert.equal(await store.publishCheckRun({ runId: second.runId, checkedCount: 1, now }), false,
    'a run publishes once');
});

test('sweep: only a completing pass takes out what it did not re-confirm, and it re-stamps what it did', async (t) => {
  const db = fakeIndexSql(t);
  const key = await seedTopic();
  await seedEvidence(key, 'resolved-issue:KORCA-7:entry-1');
  await seedEvidence(key, 'resolved-issue:KORCA-8:entry-1', { issueKey: 'KORCA-8' });
  const first = await reserve();
  await store.stampChecked([
    checkRow(first.runId, 'resolved-issue:KORCA-7:entry-1'),
    checkRow(first.runId, 'resolved-issue:KORCA-8:entry-1', { issueKey: 'KORCA-8' }),
  ]);
  await store.publishCheckRun({ runId: first.runId, checkedCount: 1, now });
  const before = selectAll(db, 'expertise_checks');
  assert.equal(before.length, 2);
  const second = await reserve();
  await store.stampChecked([checkRow(second.runId, 'resolved-issue:KORCA-7:entry-1', { checkedAt: now, stage: 'staging' })]);
  assert.equal(countRows(db, 'expertise_checks'), 3);
  await store.publishCheckRun({ runId: second.runId, checkedCount: 1, now });
  const swap = { installationId: INSTALLATION, projectKey: PROJECT, viewerAccountId: VIEWER };
  assert.equal(await store.publishCheckRows({ ...swap, runId: second.runId }), 1,
    'completing the pass is what switches its staged row into view');
  assert.equal(await store.sweepCheckedRun({ ...swap, runId: second.runId }), 2);
  const rows = selectAll(db, 'expertise_checks');
  assert.deepEqual(rows.map((row) => row.evidence_id), ['resolved-issue:KORCA-7:entry-1']);
  assert.equal(rows[0].run_id, second.runId);
  const third = await reserve();
  assert.notEqual(third.runId, second.runId, 'the completing pass freed the stage slot for the next one');
  assert.equal(await store.sweepCheckedRun({ ...swap, runId: third.runId }), 1,
    'a pass that confirmed nothing would otherwise leave a stale generation in force');
});

test('sweep: a partial pass leaves the previous snapshot in force instead of a half set', async (t) => {
  const db = fakeIndexSql(t);
  const key = await seedTopic();
  await seedEvidence(key, 'resolved-issue:KORCA-7:entry-1');
  const first = await reserve();
  await store.stampChecked([checkRow(first.runId, 'resolved-issue:KORCA-7:entry-1')]);
  await store.publishCheckRun({ runId: first.runId, checkedCount: 1, now });
  const second = await reserve();
  await store.saveCheckCursor({ runId: second.runId, cursor: { topicKey: key, done: false }, checkedCount: 1, partial: true });
  await store.publishCheckRun({
    runId: second.runId, checkedCount: 1, partial: true, cursor: { topicKey: key, done: false }, now,
  });
  const run = await store.loadCheckRun(second.runId);
  assert.equal(run.partial, true, 'the page says "checked N of your topics", never "complete"');
  assert.equal(run.cursor.done, false, 'and the cursor survived for the next pass');
  assert.equal(countRows(db, 'expertise_checks'), 1);
});

test('revocation: an item the pass saw revoked is taken out at once, by id or by whole source', async (t) => {
  const db = fakeIndexSql(t);
  const key = await seedTopic();
  const run = await reserve();
  await store.stampChecked([
    checkRow(run.runId, 'resolved-issue:KORCA-7:entry-1'),
    checkRow(run.runId, 'pr:pr-1@KORCA-7#acct-b', { kind: 'pr-author', evidenceId: 'pr:pr-1@KORCA-7#acct-b' }),
    checkRow(run.runId, 'doc:page-9#acct-c', { kind: 'doc-author', issueKey: null }),
  ]);
  assert.equal(await store.dropCheckedEvidence({
    installationId: INSTALLATION, projectKey: PROJECT, viewerAccountId: VIEWER, topicKey: key,
    evidenceIds: ['resolved-issue:KORCA-7:entry-1'],
  }).then((r) => r.deleted), 1);
  assert.deepEqual(selectAll(db, 'expertise_checks').map((row) => row.kind).sort(), ['doc-author', 'pr-author']);
  await store.dropCheckedEvidence({
    installationId: INSTALLATION, projectKey: PROJECT, viewerAccountId: VIEWER, topicKey: key, kind: 'pr-author',
  });
  assert.deepEqual(selectAll(db, 'expertise_checks').map((row) => row.kind), ['doc-author']);
});

test('loadCheckedTopics: the viewer sees only their own rows with the index input behind each', async (t) => {
  fakeIndexSql(t);
  const key = await seedTopic();
  await seedEvidence(key, 'resolved-issue:KORCA-7:entry-1');
  await seedEvidence(key, 'pr:pr-1@KORCA-7#acct-b', {
    kind: 'pr-author', issueKey: 'KORCA-7', accountId: 'acct-b',
    input: { pr: { id: 'pr-1', title: 'Fix redis pool' }, rankingInput: { kind: 'pr-author', evidenceId: 'pr:pr-1@KORCA-7#acct-b', accountId: 'acct-b', similarity: 0.6, issueKey: 'KORCA-7' } },
    source: 'teamwork-graph',
  });
  const run = await reserve();
  await store.stampChecked([
    checkRow(run.runId, 'resolved-issue:KORCA-7:entry-1'),
    checkRow(run.runId, 'pr:pr-1@KORCA-7#acct-b', { kind: 'pr-author' }),
  ]);
  await store.publishCheckRun({ runId: run.runId, checkedCount: 2, now });
  const otherRun = await store.reserveCheckRun({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    viewerAccountId: 'acct-other', computedAs: 'user:acct-other',
  });
  await store.stampChecked([checkRow(otherRun.runId, 'resolved-issue:KORCA-7:entry-1', { viewerAccountId: 'acct-other' })]);
  await store.publishCheckRun({ runId: otherRun.runId, checkedCount: 1, now });
  const mine = await store.loadCheckedTopics({
    installationId: INSTALLATION, projectKey: PROJECT, viewerAccountId: VIEWER, after: null,
  });
  assert.equal(mine.topics.length, 1);
  assert.deepEqual(mine.topics[0].items.map((item) => item.kind).sort(), ['pr-author', 'resolved-issue']);
  assert.equal(mine.topics[0].items[0].input.rankingInput.similarity, 0.6);
  assert.deepEqual(mine.topics[0].items[1].input.rankingInput.resolverAccountId, 'acct-a');
  const theirs = await store.loadCheckedTopics({
    installationId: INSTALLATION, projectKey: PROJECT, viewerAccountId: 'acct-other', after: null,
  });
  assert.equal(theirs.topics[0].items.length, 1, 'sets are never shared between viewers');
});

test('loadCheckedTopics: an item whose index row was swept contributes nothing to the snapshot', async (t) => {
  const db = fakeIndexSql(t);
  const key = await seedTopic();
  await seedEvidence(key, 'resolved-issue:KORCA-7:entry-1');
  const run = await reserve();
  await store.stampChecked([checkRow(run.runId, 'resolved-issue:KORCA-7:entry-1')]);
  await store.publishCheckRun({ runId: run.runId, checkedCount: 1, now });
  db.prepare('DELETE FROM expertise_evidence').run();
  const { topics } = await store.loadCheckedTopics({
    installationId: INSTALLATION, projectKey: PROJECT, viewerAccountId: VIEWER, after: null,
  });
  assert.deepEqual(topics[0].items, [], 'the topic is listed but has no countable evidence');
});

test('loadCheckedTopics: pages by topic key so a large set is read in bounded statements', async (t) => {
  fakeIndexSql(t);
  const keys = [];
  for (const label of ['korca-topic-a', 'korca-topic-b', 'korca-topic-c']) keys.push([label, await seedTopic(label)]);
  for (const [label, key] of keys) {
    await seedEvidence(key, `resolved-issue:KORCA-7:${label}`);
  }
  const run = await reserve();
  await store.stampChecked(keys.map(([label, key]) => checkRow(run.runId, `resolved-issue:KORCA-7:${label}`, { topicKey: key })));
  await store.publishCheckRun({ runId: run.runId, checkedCount: 3, now });
  const firstPage = await store.loadCheckedTopics({
    installationId: INSTALLATION, projectKey: PROJECT, viewerAccountId: VIEWER, after: null, limit: 2,
  });
  assert.equal(firstPage.topics.length, 1, 'a full page holds back the topic it may have cut');
  const seen = [...firstPage.topics];
  let after = firstPage.nextAfter;
  for (let guard = 0; after && guard < 10; guard += 1) {
    const next = await store.loadCheckedTopics({
      installationId: INSTALLATION, projectKey: PROJECT, viewerAccountId: VIEWER, after, limit: 2,
    });
    seen.push(...next.topics);
    after = next.nextAfter;
    assert.ok(next.rows > 0, 'every page makes progress');
  }
  assert.equal(after, null, 'paging terminates');
  assert.deepEqual(seen.map((topic) => topic.topic).sort(), ['a', 'b', 'c']);
});

test('loadCheckedTopics: a page cut mid-topic hands that whole topic to the next page', async (t) => {
  fakeIndexSql(t);
  const keys = [];
  for (const label of ['korca-topic-a', 'korca-topic-b']) keys.push([label, await seedTopic(label)]);
  for (const [label, key] of keys) {
    for (const issue of ['KORCA-1', 'KORCA-2']) {
      await seedEvidence(key, `resolved-issue:${issue}:${label}`);
    }
  }
  const run = await reserve();
  for (const [label, key] of keys) {
    await store.stampChecked(['KORCA-1', 'KORCA-2'].map((issue) => checkRow(run.runId,
      `resolved-issue:${issue}:${label}`, { topicKey: key, issueKey: issue })));
  }
  await store.publishCheckRun({ runId: run.runId, checkedCount: 2, now });
  const firstPage = await store.loadCheckedTopics({
    installationId: INSTALLATION, projectKey: PROJECT, viewerAccountId: VIEWER, after: null, limit: 3,
  });
  assert.equal(firstPage.topics.length, 1);
  assert.equal(firstPage.topics[0].items.length, 2);
  const secondPage = await store.loadCheckedTopics({
    installationId: INSTALLATION, projectKey: PROJECT, viewerAccountId: VIEWER,
    after: firstPage.nextAfter, limit: 3,
  });
  assert.equal(secondPage.topics.length, 1);
  assert.equal(secondPage.topics[0].items.length, 2, 'no evidence is lost between pages');
});

test('loadCheckedTopics: the created day is the one the check froze on its own row', async (t) => {
  const db = fakeIndexSql(t);
  const key = await seedTopic();
  await seedEvidence(key, 'resolved-issue:KORCA-7:entry-1');
  await store.indexIssuesVisited({
    installationId: INSTALLATION, projectKey: PROJECT, generation: 3,
    issues: [{ issueKey: 'KORCA-7', createdDay: '2026-11-18', updatedAt: '2026-11-19T00:00:00.000Z' }],
  });
  const run = await reserve();
  await store.stampChecked([checkRow(run.runId, 'resolved-issue:KORCA-7:entry-1', { issueCreatedAt: '2026-11-18' })]);
  await store.publishCheckRun({ runId: run.runId, checkedCount: 1, now });
  resetRecording(db);
  const { topics } = await store.loadCheckedTopics({
    installationId: INSTALLATION, projectKey: PROJECT, viewerAccountId: VIEWER, after: null,
  });
  assert.equal(topics[0].items[0].issueCreatedAt, '2026-11-18',
    'the New issues column reads the date off the checked row');
  assert.ok(!db.__calls.statements.some((text) => text.includes('expertise_index_issues')),
    'the read asks the index for nothing at all');
});

test('loadCheckedTopics: an index input rewritten after the check does not reach the snapshot', async (t) => {
  const db = fakeIndexSql(t);
  const key = await seedTopic();
  await seedEvidence(key, 'resolved-issue:KORCA-7:entry-1');
  const run = await reserve();
  await store.stampChecked([checkRow(run.runId, 'resolved-issue:KORCA-7:entry-1', {
    input: { evidence: { id: 'KORCA-7:entry-1', key: 'KORCA-7' }, rankingInput: { kind: 'resolved-issue', evidenceId: 'resolved-issue:KORCA-7:entry-1', accountId: 'acct-a', similarity: 0.42 } },
  })]);
  await store.publishCheckRun({ runId: run.runId, checkedCount: 1, now });
  await seedEvidence(key, 'resolved-issue:KORCA-7:entry-1', {
    input: { evidence: { id: 'KORCA-7:entry-1', key: 'KORCA-7' }, rankingInput: { kind: 'resolved-issue', evidenceId: 'resolved-issue:KORCA-7:entry-1', accountId: 'acct-a', similarity: 0.99 } },
  });
  const { topics } = await store.loadCheckedTopics({
    installationId: INSTALLATION, projectKey: PROJECT, viewerAccountId: VIEWER, after: null,
  });
  assert.equal(topics[0].items[0].input.rankingInput.similarity, 0.42,
    'the score inputs are the ones the pass proved, not the ones the index holds now');
  assert.ok(db);
});

test('check: a pass that has not finished stages rows no read can see', async (t) => {
  fakeIndexSql(t);
  const key = await seedTopic();
  await seedEvidence(key, 'resolved-issue:KORCA-7:entry-1');
  await seedEvidence(key, 'resolved-issue:KORCA-7:entry-2', { issueKey: 'KORCA-7' });
  const first = await reserve();
  await store.stampChecked([checkRow(first.runId, 'resolved-issue:KORCA-7:entry-1')]);
  await store.publishCheckRun({ runId: first.runId, checkedCount: 1, now });
  const staging = await reserve();
  await store.stampChecked([checkRow(staging.runId, 'resolved-issue:KORCA-7:entry-2', { stage: 'staging' })]);
  const before = await store.loadCheckedTopics({
    installationId: INSTALLATION, projectKey: PROJECT, viewerAccountId: VIEWER, after: null,
  });
  assert.deepEqual(before.topics[0].items.map((item) => item.evidenceId), ['resolved-issue:KORCA-7:entry-1'],
    'a topic the running pass discovered is nobody’s snapshot yet');
  assert.equal((await store.loadCheckState({
    installationId: INSTALLATION, projectKey: PROJECT, viewerAccountId: VIEWER, now,
  })).published.runId, first.runId);
  await store.publishCheckRun({ runId: staging.runId, checkedCount: 1, now });
  const after = await store.loadCheckedTopics({
    installationId: INSTALLATION, projectKey: PROJECT, viewerAccountId: VIEWER, after: null,
  });
  assert.deepEqual(after.topics[0].items.map((item) => item.evidenceId),
    ['resolved-issue:KORCA-7:entry-2'],
    'one atomic switch replaces the previous generation without merging');
  assert.equal(await store.publishCheckRows({
    installationId: INSTALLATION, projectKey: PROJECT, viewerAccountId: VIEWER, runId: staging.runId,
  }), 1);
  assert.equal(await store.publishCheckRows({
    installationId: INSTALLATION, projectKey: PROJECT, viewerAccountId: VIEWER, runId: staging.runId,
  }), 0, 'the stage update is a no-op the second time');
});

test('issue days: the New issues column comes from the membership rows the index keeps', async (t) => {
  const db = fakeIndexSql(t);
  await store.indexIssuesVisited({
    installationId: INSTALLATION, projectKey: PROJECT, generation: 3,
    issues: [
      { issueKey: 'KORCA-7', createdDay: '2026-11-18', updatedAt: '2026-11-19T00:00:00.000Z' },
      { issueKey: 'KORCA-2', createdDay: '2026-01-04', updatedAt: '2026-02-01T00:00:00.000Z' },
    ],
  });
  resetRecording(db);
  const days = await store.loadIssueCreatedDays({
    installationId: INSTALLATION, projectKey: PROJECT, issueKeys: ['KORCA-7', 'KORCA-2', 'KORCA-99'],
  });
  assert.equal(days.get('KORCA-7'), '2026-11-18');
  assert.equal(days.get('KORCA-2'), '2026-01-04');
  assert.equal(days.has('KORCA-99'), false, 'an issue the index never saw has no date, so no new-issue credit');
  assert.equal(db.__calls.statements.length, 1, 'one read whatever the key count, within the chunk');
});

const VIEWER_OBJ = {
  accountId: VIEWER, installationId: INSTALLATION, cloudId: CLOUD, siteUrl: 'https://korca.atlassian.net',
};

const markInitialBuildComplete = async () => {
  await store.ensureIndexState({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, computedAs: 'app' });
  const at = new Date().toISOString();
  await store.saveIndexCursor({
    installationId: INSTALLATION, projectKey: PROJECT, generation: 0,
    token: null, lastKey: null, pages: 0, issues: 0, terminal: true,
    expiresAt: at, completedAt: at, fullSweepCompletedAt: at,
  });
};

function setupConsumerFixture(t, clientOpts = {}) {
  const db = fakeIndexSql(t);
  db.exec('CREATE TABLE korca_settings (installation_id TEXT PRIMARY KEY, settings_json TEXT NOT NULL,'
    + ' updated_by TEXT NOT NULL, updated_at TEXT NOT NULL)');
  const queued = [];
  t.mock.method(Queue.prototype, 'push', async (event) => {
    queued.push(event);
    return { jobId: `job-${queued.length}` };
  });
  const calls = revalidationClient(t, clientOpts);
  return { db, queued, calls };
}

async function seedIndexTopic(topic, entries) {
  await markInitialBuildComplete();
  const label = `korca-topic-${topic}`;
  const key = store.indexTopicKey({ installationId: INSTALLATION, projectKey: PROJECT, label });
  await store.upsertIndexTopics([{
    topicKey: key, installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    label, topic, computedAs: 'app', source: 'jira-rest', generation: 3,
  }]);
  await store.upsertIndexEvidence(entries.map((entry) => ({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, topicKey: key,
    kind: entry.kind, evidenceId: entry.evidenceId, accountId: entry.accountId,
    issueKey: entry.issueKey || null, refKey: entry.refKey, input: entry.input,
    computedAs: 'app', source: entry.source, issueUpdatedAt: RESOLVED_AT, resolvedAt: RESOLVED_AT, generation: 3,
  })));
  return key;
}

const fullIssue = (n, acct) => {
  const one = issueEvidence(n, acct);
  return {
    kind: 'resolved-issue', evidenceId: one.evidence.id, accountId: acct,
    issueKey: one.evidence.key, refKey: one.evidence.key, source: 'jira-rest',
    input: { evidence: one.evidence, rankingInput: one.input },
  };
};

const fullPr = (n, prId, acct) => {
  const one = prEvidence(n, prId, acct);
  return {
    kind: 'pr-author', evidenceId: one.input.evidenceId, accountId: acct,
    issueKey: one.input.issueKey, refKey: prId, source: 'teamwork-graph',
    input: { rankingInput: one.input, pr: one.pull }, pull: one.pull,
  };
};

const fullDoc = (pageId, acct) => {
  const one = docEvidence(pageId, acct);
  return {
    kind: 'doc-author', evidenceId: one.evidenceId, accountId: acct,
    refKey: pageId, source: 'confluence', input: { docAuthor: one },
  };
};

test('reserve: run_id fits the VARCHAR(36) schema so consumer lookup always matches', async (t) => {
  fakeIndexSql(t);
  const res = await reserve();
  assert.equal(res.claimed, true);
  assert.ok(res.runId.length <= 36, `runId "${res.runId}" must fit VARCHAR(36)`);
  const loaded = await store.loadCheckRun(res.runId);
  assert.equal(loaded.runId, res.runId);
  assert.equal(loaded.status, 'pending');
});

test('consumer: first open queues, runs as viewer, stamps checks, sweeps stale rows and logs timings only', async (t) => {
  const f = setupConsumerFixture(t, { visibleKeys: ['KORCA-7', 'KORCA-8'] });
  const key = await seedIndexTopic('redis', [fullIssue(7, 'acct-a'), fullIssue(8, 'acct-b')]);
  await store.indexIssuesVisited({
    installationId: INSTALLATION, projectKey: PROJECT, generation: 3,
    issues: [{ issueKey: 'KORCA-7', createdDay: '2026-11-18', updatedAt: RESOLVED_AT }],
  });
  const req = await requestViewerCheck({ viewer: VIEWER_OBJ, projectKey: PROJECT, reason: 'open' });
  assert.equal(req.queued, true);
  assert.equal(f.queued.length, 1);

  const logs = [];
  const res = await consumeViewerCheckRun({ body: f.queued[0].body }, { log: (d) => logs.push(d) });
  assert.equal(res.outcome, 'ok');
  assert.equal(res.topics, 1);
  assert.equal(res.partial, false);
  assert.ok(Number.isFinite(res.durationMs));
  const done = logs.find((entry) => entry.action === 'viewer_check');
  assert.equal(done.code, 'DONE');
  assert.equal(done.topics, 1);
  assert.ok(Number.isFinite(done.durationMs));
  const rawLogs = JSON.stringify(logs);
  assert.ok(!rawLogs.includes(VIEWER) && !rawLogs.includes('acct-') && !rawLogs.includes(req.runId),
    'consumer logs carry codes, counts and timings only — never account or run ids');
  const rows = selectAll(f.db, 'expertise_checks');
  assert.equal(rows.length, 2);
  assert.equal(rows.find((row) => row.issue_key === 'KORCA-7').issue_created_at, '2026-11-18');
  assert.equal(rows[0].topic_key, key);
});

test('consumer: mid-refresh revocation is dropped immediately and never swapped back in', async (t) => {
  const visible = ['KORCA-7', 'KORCA-8'];
  const f = setupConsumerFixture(t, { visibleKeys: visible });
  const redisKey = await seedIndexTopic('redis', [fullIssue(7, 'acct-a')]);
  const billingKey = await seedIndexTopic('billing', [fullIssue(8, 'acct-b')]);
  const first = await requestViewerCheck({ viewer: VIEWER_OBJ, projectKey: PROJECT, reason: 'open' });
  await consumeViewerCheckRun({ body: f.queued[0].body });
  assert.equal(countRows(f.db, 'expertise_checks'), 2);

  const firstKey = redisKey < billingKey ? 'KORCA-7' : 'KORCA-8';
  const keptKey = firstKey === 'KORCA-7' ? 'KORCA-8' : 'KORCA-7';
  visible.length = 0;
  visible.push(keptKey);
  const second = await requestViewerCheck({ viewer: VIEWER_OBJ, projectKey: PROJECT, reason: 'manual' });
  assert.equal(second.queued, true);
  assert.notEqual(second.runId, first.runId);
  const partialRes = await consumeViewerCheckRun({ body: f.queued[1].body }, { limits: { keys: 1 } });
  assert.equal(partialRes.outcome, 'continued');
  const afterMid = selectAll(f.db, 'expertise_checks');
  assert.deepEqual(afterMid.map((row) => row.issue_key), [keptKey],
    'the revoked item was dropped on sight and never waits for the final sweep');
});

test('check: a revocation proved by a read is not published again by the pass still running', async (t) => {
  const visible = ['KORCA-7', 'KORCA-8'];
  const f = setupConsumerFixture(t, { visibleKeys: visible });
  await seedIndexTopic('redis', [fullIssue(7, 'acct-a')]);
  await seedIndexTopic('billing', [fullIssue(8, 'acct-b')]);
  const first = await requestViewerCheck({ viewer: VIEWER_OBJ, projectKey: PROJECT, reason: 'open' });
  await consumeViewerCheckRun({ body: f.queued[0].body });
  assert.equal(countRows(f.db, 'expertise_checks'), 2);
  assert.equal((await store.loadCheckRun(first.runId)).status, 'done');

  const second = await requestViewerCheck({ viewer: VIEWER_OBJ, projectKey: PROJECT, reason: 'manual' });
  f.db.prepare('UPDATE expertise_check_runs SET started_at = ? WHERE run_id = ?')
    .run(new Date(Date.now() - 60000).toISOString(), second.runId);
  const part = await consumeViewerCheckRun({ body: f.queued[1].body }, { limits: { keys: 1 } });
  assert.equal(part.outcome, 'continued');
  const staged = selectAll(f.db, 'expertise_checks').filter((row) => row.stage === 'staging');
  const goneKey = staged.some((row) => row.issue_key === 'KORCA-7') ? 'KORCA-8' : 'KORCA-7';
  const goneTopic = goneKey === 'KORCA-8' ? 'billing' : 'redis';

  visible.splice(visible.indexOf(goneKey), 1);
  const lost = await readExpertiseMap(VIEWER_OBJ, PROJECT, {});
  assert.deepEqual(lost.topics.map((row) => row.topic), [goneTopic === 'billing' ? 'redis' : 'billing'],
    'the revoked topic leaves the map at once');
  assert.deepEqual(selectAll(f.db, 'expertise_checks').map((row) => `${row.issue_key}|${row.stage}`).sort(),
    [`${staged[0].issue_key}|published`, `${staged[0].issue_key}|staging`],
    'the item leaves the published generation and the staged one, and the rest of the set stays');

  visible.push(goneKey);
  const done = await consumeViewerCheckRun({ body: f.queued.at(-1).body });
  assert.equal(done.outcome, 'ok', 'the continuation still completes its work');
  assert.equal(selectAll(f.db, 'expertise_checks').some((row) => row.issue_key === goneKey), false,
    'a pass older than the revocation cannot restore it');
  assert.equal((await readExpertiseMap(VIEWER_OBJ, PROJECT, {})).topics.length, 1,
    'the next read sees the same one topic, from the set it was checked into');
  const fences = selectAll(f.db, 'expertise_check_invalidations');
  assert.equal(fences.length, 1, 'the revocation stays on file as the reason');
  assert.ok(fences[0].revision > Date.parse((await store.loadCheckRun(second.runId)).startedAt));

  const third = await requestViewerCheck({ viewer: VIEWER_OBJ, projectKey: PROJECT, reason: 'manual' });
  assert.notEqual(third.runId, second.runId);
  const restored = await consumeViewerCheckRun({ body: f.queued.at(-1).body }, { now: () => Date.now() + 3600000 });
  assert.equal(restored.outcome, 'ok', JSON.stringify(restored));
  assert.equal(countRows(f.db, 'expertise_checks'), 2, 'a newer pass re-proves what the viewer can see again');
  assert.equal(countRows(f.db, 'expertise_check_invalidations'), 0, 'and the superseded fence is retired with it');
});

test('consumer: SQL admission refusal re-queues with cursor and resumes without dropping work', async (t) => {
  const f = setupConsumerFixture(t, { visibleKeys: ['KORCA-7'] });
  await seedIndexTopic('redis', [fullIssue(7, 'acct-a')]);
  const req = await requestViewerCheck({ viewer: VIEWER_OBJ, projectKey: PROJECT, reason: 'open' });
  const slotKey = checkLeaseSlot({ installationId: INSTALLATION, projectKey: PROJECT, viewerAccountId: VIEWER });
  const otherLease = await claimSqlLease({
    installationId: INSTALLATION, slotKey, leaseClass: CHECK_LEASE_CLASS, ownerId: 'other-owner',
  });
  assert.ok(otherLease);
  const logs = [];
  const refused = await consumeViewerCheckRun({ body: f.queued[0].body }, { log: (d) => logs.push(d) });
  assert.equal(refused.outcome, 'deferred');
  assert.equal(refused.code, 'ADMISSION_LEASE');
  assert.equal(f.queued.length, 2, 'refused pass re-queued with delay instead of dropping');
  assert.equal(f.queued[1].body.runId, req.runId);
  assert.ok(f.queued[1].delayInSeconds >= 1);
  const pending = await store.loadCheckRun(req.runId);
  assert.equal(pending.status, 'pending');
  assert.equal(logs.some((entry) => entry.action === 'viewer_check_deferred'), true);
});

test('consumer: budget stop saves exact cursor, resets per-run budgets on resume, and completes on continuation', async (t) => {
  const f = setupConsumerFixture(t, { visibleKeys: ['KORCA-1', 'KORCA-2', 'KORCA-3'] });
  await seedIndexTopic('alpha', [fullIssue(1, 'acct-a')]);
  await seedIndexTopic('beta', [fullIssue(2, 'acct-b')]);
  await seedIndexTopic('gamma', [fullIssue(3, 'acct-c')]);
  const req = await requestViewerCheck({ viewer: VIEWER_OBJ, projectKey: PROJECT, reason: 'open' });
  const pass1 = await consumeViewerCheckRun({ body: f.queued[0].body }, { limits: { keys: 1 } });
  assert.equal(pass1.outcome, 'continued');
  assert.equal(pass1.topics, 1);
  assert.equal(f.queued.length, 2);
  assert.equal((await store.loadCheckRun(req.runId)).status, 'pending',
    'run stays pending during continuation so previous snapshot remains in force');

  const pass2 = await consumeViewerCheckRun({ body: f.queued[1].body }, { limits: { keys: 1 } });
  assert.equal(pass2.outcome, 'continued');
  assert.equal(pass2.topics, 2);
  assert.equal(f.queued.length, 3);

  const pass3 = await consumeViewerCheckRun({ body: f.queued[2].body }, { limits: { keys: 1 } });
  assert.equal(pass3.outcome, 'ok');
  assert.equal(pass3.topics, 3);
  assert.equal(pass3.partial, false);
  assert.equal((await store.loadCheckRun(req.runId)).status, 'done');
  assert.equal(countRows(f.db, 'expertise_checks'), 3);
});

test('consumer: hidden PR and runbook give no checked row even when Jira counts match', async (t) => {
  const pr = fullPr(7, 'pr-7', 'acct-b');
  const f = setupConsumerFixture(t, {
    visibleKeys: ['KORCA-7'],
    pullsByIssueId: {},
    creatorsByPrId: {},
    visiblePages: [],
    pagesById: { 601: { title: 'Runbook' } },
  });
  await seedIndexTopic('redis', [fullIssue(7, 'acct-a'), pr, fullDoc('601', 'acct-c')]);
  await requestViewerCheck({ viewer: VIEWER_OBJ, projectKey: PROJECT, reason: 'open' });
  const res = await consumeViewerCheckRun({ body: f.queued[0].body });
  assert.equal(res.outcome, 'ok');
  const rows = selectAll(f.db, 'expertise_checks');
  assert.deepEqual(rows.map((row) => row.kind), ['resolved-issue']);
  assert.equal(rows.some((row) => row.evidence_id.includes('pr-7') || row.evidence_id.includes('601')), false);
});

test('requestViewerCheck: a stalled pending run older than 2 minutes without progress re-pushes once (deduped)', async (t) => {
  const f = setupConsumerFixture(t);
  const t0 = Date.parse('2026-11-21T12:00:00.000Z');
  const first = await requestViewerCheck({ viewer: VIEWER_OBJ, projectKey: PROJECT, reason: 'open', now: () => t0 });
  assert.equal(first.queued, true);
  assert.equal(f.queued.length, 1);

  const soon = await requestViewerCheck({ viewer: VIEWER_OBJ, projectKey: PROJECT, reason: 'open', now: () => t0 + 60000 });
  assert.equal(soon.queued, false);
  assert.equal(soon.running, true);
  assert.equal(f.queued.length, 1);

  const staleAt = new Date(t0 - CHECK_STALL_RETRY_MS - 5000).toISOString();
  f.db.prepare('UPDATE expertise_check_runs SET started_at = ?, updated_at = ? WHERE run_id = ?')
    .run(staleAt, staleAt, first.runId);

  const [r1, r2] = await Promise.all([
    requestViewerCheck({ viewer: VIEWER_OBJ, projectKey: PROJECT, reason: 'open', now: () => t0 }),
    requestViewerCheck({ viewer: VIEWER_OBJ, projectKey: PROJECT, reason: 'open', now: () => t0 }),
  ]);
  assert.equal([r1.queued, r2.queued].filter(Boolean).length, 1, 'atomic dedupe re-pushes exactly once');
  assert.equal(f.queued.length, 2);
  assert.equal(f.queued[1].body.runId, first.runId);
  assert.equal(f.queued[1].body.reason, 'continuation');
});

test('runViewerCheckPass: skips cleanly when run is no longer pending', async (t) => {
  setupConsumerFixture(t);
  const res = await runViewerCheckPass({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    viewerAccountId: VIEWER, runId: '00000000-0000-0000-0000-000000000000',
  });
  assert.equal(res.status, 'skipped');
  assert.equal(res.reason, 'RUN_NOT_FOUND');
});

test('consumer: discovers PRs and runbooks into raw index (computedAs=user) and hides them from restricted viewer', async (t) => {
  const pr = fullPr(7, 'pr-auth-1', 'acct-bob');
  const visiblePages = ['601'];
  const pullsByIssueId = { 10007: [pr.pull] };
  const creatorsByPrId = { 'pr-auth-1': ['acct-bob'] };
  const f = setupConsumerFixture(t, {
    visibleKeys: ['KORCA-7'],
    pullsByIssueId,
    creatorsByPrId,
    visiblePages,
    pagesById: { 601: { title: 'Auth runbook', label: 'korca-topic-authentication' } },
    authorshipByPage: { 601: { creatorAccountIds: ['acct-bob'], contributorAccountIds: [] } },
  });
  await seedIndexTopic('authentication', [fullIssue(7, 'acct-bob')]);

  await requestViewerCheck({ viewer: VIEWER_OBJ, projectKey: PROJECT, reason: 'open' });
  const resA = await consumeViewerCheckRun({ body: f.queued[0].body });
  assert.equal(resA.outcome, 'ok');
  const rawEvidence = selectAll(f.db, 'expertise_evidence');
  const rawPr = rawEvidence.find((row) => row.kind === 'pr-author');
  const rawDoc = rawEvidence.find((row) => row.kind === 'doc-author');
  assert.ok(rawPr && rawPr.computed_as === 'user', 'PR reference written to raw index with computedAs=user');
  assert.ok(rawDoc && rawDoc.computed_as === 'user', 'runbook reference written to raw index with computedAs=user');
  const checkedA = selectAll(f.db, 'expertise_checks').filter((r) => r.viewer_account_id === VIEWER);
  assert.deepEqual(checkedA.map((r) => r.kind).sort(), ['doc-author', 'pr-author', 'resolved-issue']);

  pullsByIssueId['10007'] = [];
  delete creatorsByPrId['pr-auth-1'];
  visiblePages.length = 0;
  const viewerB = { ...VIEWER_OBJ, accountId: 'acct-restricted' };
  await requestViewerCheck({ viewer: viewerB, projectKey: PROJECT, reason: 'open' });
  const resB = await consumeViewerCheckRun({ body: f.queued[1].body });
  assert.equal(resB.outcome, 'ok');
  const checkedB = selectAll(f.db, 'expertise_checks').filter((r) => r.viewer_account_id === 'acct-restricted');
  assert.deepEqual(checkedB.map((r) => r.kind), ['resolved-issue'],
    'hidden PR and runbook give restricted viewer zero credit even though they exist in the raw index');
  assert.equal(selectAll(f.db, 'expertise_evidence').filter((r) => r.kind === 'pr-author').length, 1);
  assert.equal(selectAll(f.db, 'expertise_evidence').filter((r) => r.kind === 'doc-author').length, 1);
});

test('consumer: failed PR/runbook discovery never deletes existing raw index or checked credit', async (t) => {
  const pr = fullPr(7, 'pr-auth-1', 'acct-bob');
  const f = setupConsumerFixture(t, {
    visibleKeys: ['KORCA-7'],
    twgStatus: 500,
    cqlStatus: 500,
  });
  await seedIndexTopic('authentication', [fullIssue(7, 'acct-bob'), pr, fullDoc('601', 'acct-bob')]);
  await requestViewerCheck({ viewer: VIEWER_OBJ, projectKey: PROJECT, reason: 'open' });
  const res = await consumeViewerCheckRun({ body: f.queued[0].body });
  assert.equal(res.outcome, 'ok');
  assert.equal(res.partial, true, 'degraded sources mark pass partial and skip sweep');
  assert.equal(selectAll(f.db, 'expertise_evidence').length, 3,
    'failed discovery never deletes existing raw index credit');
});

test('recheckTopicsForViewer: degraded PR/doc read fails closed without falsely marking complete=false', async (t) => {
  const pr = fullPr(7, 'pr-auth-1', 'acct-bob');
  setupConsumerFixture(t, {
    visibleKeys: ['KORCA-7'],
    twgStatus: 500,
    cqlStatus: 500,
  });
  const shape = checkedSnapshotOf({
    installationId: INSTALLATION,
    cloudId: CLOUD,
    items: [fullIssue(7, 'acct-bob'), pr, fullDoc('601', 'acct-bob')],
  });
  const result = await recheckTopicsForViewer([{ topicKey: 'korca-topic-authentication', shape }], VIEWER_OBJ);
  const entry = result.byTopic.get('korca-topic-authentication');
  assert.ok(entry);
  assert.deepEqual([...entry.survivors], ['resolved-issue:KORCA-7:e7'], 'PR and doc hidden fail-closed on degraded read');
  assert.equal(entry.complete, true, 'transient source degradation is not treated as a confirmed revocation');
  assert.ok(result.degraded.some((d) => d.source === 'pr'));
  assert.ok(result.degraded.some((d) => d.source === 'doc'));
});

test('recheckChunks: a topic that overflows the calls never drops a later topic that still fits', () => {
  const topic = (topicKey, keyCount, start) => ({
    topicKey, keys: Array.from({ length: keyCount }, (_, i) => `KORCA-${start + i}`), pageIds: [],
  });
  const { chunks, dropped } = recheckChunks([
    topic('a', 60, 1), topic('b', 60, 100), topic('c', 60, 200), topic('d', 30, 300),
  ]);
  assert.deepEqual(dropped, ['c'], 'only the topic that cannot be proved is hidden');
  assert.deepEqual(chunks.map((chunk) => chunk.map((row) => row.topicKey)), [['a', 'd'], ['b']]);
});

test('recheckChunks: a doc-budget overflow never drops a later topic with no runbook pages', () => {
  const { chunks, dropped } = recheckChunks([
    { topicKey: 'heavy-a', keys: ['KORCA-1'], pageIds: Array.from({ length: 10 }, (_, i) => `a${i}`) },
    { topicKey: 'heavy-b', keys: ['KORCA-2'], pageIds: Array.from({ length: 10 }, (_, i) => `b${i}`) },
    { topicKey: 'over-doc', keys: ['KORCA-3'], pageIds: ['c1'] },
    { topicKey: 'billing-redis', keys: ['KORCA-4'], pageIds: [] },
  ], { docCalls: 2, pagesPerCall: 10 });
  assert.deepEqual(dropped, ['over-doc'], 'only the topic whose pages exceed the doc cap drops');
  assert.deepEqual(chunks.map((chunk) => chunk.map((row) => row.topicKey)), [['heavy-a', 'heavy-b', 'billing-redis']]);
});

test('recheckChunks: 26 runbook pages across a 20-topic page fit the doc budget, so no topic drops out', () => {
  let n = 0;
  let page = 0;
  const topics = Array.from({ length: 20 }, (_, index) => ({
    topicKey: `t${index}`,
    keys: Array.from({ length: index < 15 ? 4 : 3 }, () => `KORCA-${(n += 1)}`),
    pageIds: Array.from({ length: index < 6 ? 2 : 1 }, () => String((page += 1))),
  }));
  const { chunks, dropped } = recheckChunks(topics);
  assert.deepEqual(dropped, [], 'every topic on the page is proved');
  assert.equal(chunks.length, 1, '75 keys fit one JQL call');
  assert.ok(RECHECK_DOC_CALLS * RECHECK_PAGES_PER_CALL >= 26);
});

test('recheckTopicsForViewer: every PR on a full page is re-read, in aliased batches, with nothing budget-truncated', async (t) => {
  const pullsByIssueId = {};
  const creatorsByPrId = {};
  const f = setupConsumerFixture(t, { pullsByIssueId, creatorsByPrId });
  const rows = [];
  let n = 1000;
  let prs = 0;
  for (let index = 0; index < 20; index += 1) {
    const owner = `acct-o${index}`;
    const issues = Array.from({ length: index < 15 ? 4 : 3 }, () => fullIssue((n += 1), owner));
    const prCount = index < 15 ? 3 : 4;
    const pulls = Array.from({ length: prCount }, (_, i) => {
      const issueNo = Number(issues[i % issues.length].issueKey.split('-')[1]);
      const pr = fullPr(issueNo, `pr-${(prs += 1)}`, owner);
      pullsByIssueId[String(10000 + issueNo)] = [...(pullsByIssueId[String(10000 + issueNo)] || []), pr.pull];
      creatorsByPrId[pr.refKey] = [owner];
      return pr;
    });
    const shape = checkedSnapshotOf({ installationId: INSTALLATION, cloudId: CLOUD, items: [...issues, ...pulls] });
    rows.push({ topicKey: `t${index}`, shape, prCount });
  }
  assert.equal(prs, 65);
  const result = await recheckTopicsForViewer(rows, VIEWER_OBJ, defaultSettings());
  assert.deepEqual(result.dropped, []);
  for (const row of rows) {
    const entry = result.byTopic.get(row.topicKey);
    assert.equal(entry.budgetTruncated, false, `${row.topicKey} keeps every PR`);
    const credited = [...entry.survivors].filter((id) => id.startsWith('pr:'));
    assert.equal(credited.length, row.prCount, `${row.topicKey} credits all ${row.prCount} PRs`);
    assert.equal(entry.complete, true);
  }
  assert.equal(new Set(f.calls.creatorReads).size, 65, 'one creator lookup per PR on the page');
  assert.equal(f.calls.creatorReads.length, 65, 'and none twice');
});

test('recheckTopicsForViewer: past the PR cap the budget is shared round-robin, never spent on the first topics', async (t) => {
  const pullsByIssueId = {};
  const creatorsByPrId = {};
  setupConsumerFixture(t, { pullsByIssueId, creatorsByPrId });
  const rows = [];
  let n = 2000;
  let prs = 0;
  const perTopic = Math.ceil((RECHECK_MAX_PRS + 20) / 20);
  for (let index = 0; index < 20; index += 1) {
    const owner = `acct-o${index}`;
    const issue = fullIssue((n += 1), owner);
    const issueNo = Number(issue.issueKey.split('-')[1]);
    const pulls = Array.from({ length: perTopic }, () => {
      const pr = fullPr(issueNo, `pr-${(prs += 1)}`, owner);
      pullsByIssueId[String(10000 + issueNo)] = [...(pullsByIssueId[String(10000 + issueNo)] || []), pr.pull];
      creatorsByPrId[pr.refKey] = [owner];
      return pr;
    });
    rows.push({ topicKey: `t${index}`, shape: checkedSnapshotOf({ installationId: INSTALLATION, cloudId: CLOUD, items: [issue, ...pulls] }) });
  }
  assert.ok(prs > RECHECK_MAX_PRS, 'the page really is over the cap');
  const result = await recheckTopicsForViewer(rows, VIEWER_OBJ, defaultSettings());
  const share = Math.floor(RECHECK_MAX_PRS / 20);
  let total = 0;
  for (const row of rows) {
    const entry = result.byTopic.get(row.topicKey);
    const credited = [...entry.survivors].filter((id) => id.startsWith('pr:')).length;
    total += credited;
    assert.ok(credited >= share, `${row.topicKey} gets its fair share (${credited} >= ${share})`);
    assert.equal(entry.budgetTruncated, true, 'an unbudgeted PR is disclosed as truncation');
    assert.equal(entry.revoked.length, 0, 'and never treated as a revocation');
  }
  assert.equal(total, RECHECK_MAX_PRS, 'the whole cap is used, and no more');
});

test('recheckBudgetsFor: 10-row page halves every 20-row budget', () => {
  const ten = recheckBudgetsFor(10);
  const twenty = recheckBudgetsFor(20);
  assert.deepEqual(ten, {
    keyCalls: 1, keysPerCall: 99, docCalls: 2, pagesPerCall: 10, maxPrs: 50, maxNames: 50,
  });
  assert.deepEqual(twenty, {
    keyCalls: RECHECK_KEY_CALLS, keysPerCall: 99, docCalls: RECHECK_DOC_CALLS,
    pagesPerCall: RECHECK_PAGES_PER_CALL, maxPrs: RECHECK_MAX_PRS, maxNames: 100,
  });
});

test('recheckTopicsForViewer: a 10-row page does not spend 20-row PR, doc or JQL budgets', async (t) => {
  const pullsByIssueId = {};
  const creatorsByPrId = {};
  const f = setupConsumerFixture(t, { pullsByIssueId, creatorsByPrId });
  const prRows = [];
  let n = 3000;
  let prs = 0;
  for (let index = 0; index < 10; index += 1) {
    const owner = `acct-s${index}`;
    const issue = fullIssue((n += 1), owner);
    const issueNo = Number(issue.issueKey.split('-')[1]);
    const pulls = Array.from({ length: 7 }, () => {
      const pr = fullPr(issueNo, `pr10-${(prs += 1)}`, owner);
      pullsByIssueId[String(10000 + issueNo)] = [...(pullsByIssueId[String(10000 + issueNo)] || []), pr.pull];
      creatorsByPrId[pr.refKey] = [owner];
      return pr;
    });
    prRows.push({ topicKey: `s${index}`, shape: checkedSnapshotOf({ installationId: INSTALLATION, cloudId: CLOUD, items: [issue, ...pulls] }) });
  }
  const tenPr = await recheckTopicsForViewer(prRows, VIEWER_OBJ, defaultSettings(), null, { pageSize: 10 });
  const tenCredited = prRows.reduce((sum, row) => sum + [...tenPr.byTopic.get(row.topicKey).survivors]
    .filter((id) => id.startsWith('pr:')).length, 0);
  assert.equal(tenCredited, 50, '10-row page spends at most 50 PR lookups, never 100');
  assert.equal(f.calls.creatorReads.length, 50);
  for (const row of prRows) {
    assert.equal([...tenPr.byTopic.get(row.topicKey).survivors].filter((id) => id.startsWith('pr:')).length, 5,
      'round-robin gives each of the 10 topics 5 PRs');
    assert.equal(tenPr.byTopic.get(row.topicKey).budgetTruncated, true);
  }

  const docTopics = [
    { topicKey: 'd1', keys: ['KORCA-1'], pageIds: Array.from({ length: 10 }, (_, i) => `p1-${i}`) },
    { topicKey: 'd2', keys: ['KORCA-2'], pageIds: Array.from({ length: 10 }, (_, i) => `p2-${i}`) },
    { topicKey: 'd3', keys: ['KORCA-3'], pageIds: ['p3-0'] },
  ];
  assert.deepEqual(recheckChunks(docTopics, recheckBudgetsFor(10)).dropped, ['d3'], '10-row doc budget caps at 20 pages');
  assert.deepEqual(recheckChunks(docTopics, recheckBudgetsFor(20)).dropped, [], '20-row doc budget allows up to 40 pages');

  const keyTopics = [
    { topicKey: 'k1', keys: Array.from({ length: 60 }, (_, i) => `KORCA-${4000 + i}`), pageIds: [] },
    { topicKey: 'k2', keys: Array.from({ length: 60 }, (_, i) => `KORCA-${4100 + i}`), pageIds: [] },
  ];
  assert.deepEqual(recheckChunks(keyTopics, recheckBudgetsFor(10)).dropped, ['k2'], '10-row JQL budget caps at 1 call');
  assert.deepEqual(recheckChunks(keyTopics, recheckBudgetsFor(20)).dropped, [], '20-row JQL budget allows 2 calls');
});

test('T4f P2-2: recheckChunks tries later chunks before dropping a topic and caps doc CQL slices at docCalls', async (t) => {
  const a = { topicKey: 'a', keys: Array.from({ length: 60 }, (_, n) => `KORCA-${n}`), pageIds: Array.from({ length: 20 }, (_, n) => String(n + 1)) };
  const b = { topicKey: 'b', keys: Array.from({ length: 60 }, (_, n) => `KORCA-${n + 100}`), pageIds: Array.from({ length: 20 }, (_, n) => String(n + 21)) };
  const c = { topicKey: 'c', keys: [], pageIds: ['21'] };
  const res = recheckChunks([a, b, c]);
  assert.deepEqual(res.dropped, [], 'topic c shares page 21 with chunk b and fits without spending another slice');

  const opts = { pagesById: {}, authorshipByPage: {} };
  for (let n = 1; n <= 40; n += 1) {
    opts.pagesById[String(n)] = { title: `Book ${n}` };
    opts.authorshipByPage[String(n)] = { creatorAccountIds: ['acct-a'], contributorAccountIds: [] };
  }
  const f = setupConsumerFixture(t, opts);
  const first = [...Array.from({ length: 99 }, (_, n) => fullIssue(n + 1, 'acct-a')), fullDoc('1', 'acct-a')];
  const second = [fullIssue(100, 'acct-a'), ...Array.from({ length: 39 }, (_, n) => fullDoc(String(n + 2), 'acct-a'))];
  const rows = [
    { topicKey: 'a', shape: checkedSnapshotOf({ installationId: INSTALLATION, cloudId: CLOUD, items: first }) },
    { topicKey: 'b', shape: checkedSnapshotOf({ installationId: INSTALLATION, cloudId: CLOUD, items: second }) },
  ];
  await recheckTopicsForViewer(rows, VIEWER_OBJ);
  const visibility = f.calls.cql.filter((x) => !decodeURIComponent(x).includes('superseded'));
  assert.ok(visibility.length <= RECHECK_DOC_CALLS,
    `RECHECK_DOC_CALLS is a call ceiling (${visibility.length} <= ${RECHECK_DOC_CALLS})`);
});

test('T4f P2-2: creator retry attempts count against the page PR budget', async (t) => {
  const opts = { pullsByIssueId: {}, creatorsByPrId: {} };
  setupConsumerFixture(t, opts);
  const rows = [];
  for (let n = 1; n <= 20; n += 1) {
    const owner = `acct-${n}`;
    const issue = fullIssue(n, owner);
    const pulls = [];
    for (let p = 1; p <= 5; p += 1) {
      const pr = fullPr(n, `PR-${n}-${p}`, owner);
      pulls.push(pr);
      opts.creatorsByPrId[pr.refKey] = [owner];
    }
    opts.pullsByIssueId[String(10000 + n)] = pulls.map((x) => x.pull);
    rows.push({ topicKey: `t${n}`, shape: checkedSnapshotOf({ installationId: INSTALLATION, cloudId: CLOUD, items: [issue, ...pulls] }) });
  }
  const api = (await import('@forge/api')).default;
  const client = api.asUser();
  const original = client.requestTeamworkGraph;
  let rejected = 0;
  let attempted = 0;
  t.mock.method(client, 'requestTeamworkGraph', async (q, v, op) => {
    if (op === 'korca_prCreatorBatch') {
      attempted += Object.keys(v).filter((x) => /\d+$/.test(x)).length;
      if (rejected < 2) {
        rejected += 1;
        return { ok: true, json: async () => ({ data: {}, errors: [{ message: 'Query exceeded the query limit' }] }) };
      }
    }
    return original(q, v, op);
  });
  await recheckTopicsForViewer(rows, VIEWER_OBJ);
  assert.ok(attempted <= RECHECK_MAX_PRS, `creator attempt budget must include retries (${attempted} <= ${RECHECK_MAX_PRS})`);
});

test('consumer: the checked row freezes the proven issue\u2019s first component (NULL when it has none)', async (t) => {
  const f = setupConsumerFixture(t, { visibleKeys: ['KORCA-7', 'KORCA-8'] });
  const withComponent = fullIssue(7, 'acct-a');
  withComponent.input.evidence.components = ['api', 'ui'];
  await seedIndexTopic('redis', [withComponent, fullIssue(8, 'acct-b')]);
  await requestViewerCheck({ viewer: VIEWER_OBJ, projectKey: PROJECT, reason: 'open' });
  const res = await consumeViewerCheckRun({ body: f.queued[0].body });
  assert.equal(res.outcome, 'ok');
  const rows = selectAll(f.db, 'expertise_checks');
  assert.equal(rows.find((row) => row.issue_key === 'KORCA-7').component, 'api');
  assert.equal(rows.find((row) => row.issue_key === 'KORCA-8').component, null);
});

test('T7g P1-3b: viewer PR discovery serializes on the project lease and never restores obsolete PR credit after newer relabel cleanup', async (t) => {
  const f = setupConsumerFixture(t, {
    visibleKeys: ['KORCA-7'],
    pullsByIssueId: { 10007: [{ id: 'pr-redis-1', url: 'https://bitbucket.org/korca/pull-requests/7', title: 'Redis fix', status: 'MERGED' }] },
    creatorsByPrId: { 'pr-redis-1': ['acct-bob'] },
  });
  await store.ensureIndexState({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, computedAs: 'app' });
  await seedIndexTopic('redis', [fullIssue(7, 'acct-bob')]);
  f.db.prepare('UPDATE expertise_index_state SET generation = 3 WHERE project_key = ?').run(PROJECT);
  const redisTopicKey = store.indexTopicKey({ installationId: INSTALLATION, projectKey: PROJECT, label: 'korca-topic-redis' });

  const api = (await import('@forge/api')).default;
  const client = api.asUser();
  const origTwg = client.requestTeamworkGraph;
  let relabelled = false;
  t.mock.method(client, 'requestTeamworkGraph', async (q, v, op) => {
    const out = await origTwg(q, v, op);
    if (!relabelled && op === 'korca_prCreatorBatch') {
      relabelled = true;
      const gen = await store.bumpIndexGenerationForEvent({
        installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
        actorAccountId: 'acct-bob', computedAs: 'user:acct-bob',
      });
      const del = await store.deleteStaleIndexRows({
        installationId: INSTALLATION, projectKey: PROJECT, issueKeys: ['KORCA-7'], generation: gen,
      });
      assert.equal(del.deleted, 1, 'relabel cleanup actually removed the old-topic resolved-issue row');
    }
    return out;
  });

  await requestViewerCheck({ viewer: VIEWER_OBJ, projectKey: PROJECT, reason: 'open' });
  const res = await consumeViewerCheckRun({ body: f.queued[0].body });
  assert.equal(res.outcome, 'ok');
  assert.equal(relabelled, true, 'relabel cleanup ran during viewer PR discovery');
  const obsoletePrRows = selectAll(f.db, 'expertise_evidence')
    .filter((row) => row.kind === 'pr-author' && row.topic_key === redisTopicKey && row.issue_key === 'KORCA-7');
  assert.equal(obsoletePrRows.length, 0,
    'viewer PR discovery must NOT restore obsolete PR credit on a topic cleared by a newer relabel');
});

test('T7h P1-2: viewer PR discovery at generation N does not restore a PR unlinked by a newer rotation at N+1 even when the issue-topic pair survives', async (t) => {
  const f = setupConsumerFixture(t, {
    visibleKeys: ['KORCA-7'],
    pullsByIssueId: { 10007: [{ id: 'pr-unlinked-1', url: 'https://bitbucket.org/korca/pull-requests/77', title: 'Old PR', status: 'MERGED' }] },
    creatorsByPrId: { 'pr-unlinked-1': ['acct-bob'] },
  });
  await store.ensureIndexState({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, computedAs: 'app' });
  await seedIndexTopic('redis', [fullIssue(7, 'acct-bob'), fullPr(7, 'pr-unlinked-1', 'acct-bob')]);
  f.db.prepare('UPDATE expertise_index_state SET generation = 3 WHERE project_key = ?').run(PROJECT);
  const redisTopicKey = store.indexTopicKey({ installationId: INSTALLATION, projectKey: PROJECT, label: 'korca-topic-redis' });

  const api = (await import('@forge/api')).default;
  const client = api.asUser();
  const origTwg = client.requestTeamworkGraph;
  let rotated = false;
  t.mock.method(client, 'requestTeamworkGraph', async (q, v, op) => {
    const out = await origTwg(q, v, op);
    if (!rotated && (op === 'korca_issuePullRequestsBatch' || op === 'korca_issuePullRequests')) {
      rotated = true;
      const started = await store.startIncrementalPass({
        installationId: INSTALLATION, projectKey: PROJECT, cursor: null, computedAs: 'app',
      });
      const rec = await store.reconcileIndexPullRequests({
        installationId: INSTALLATION, projectKey: PROJECT,
        pairs: [{ issueKey: 'KORCA-7', topicKey: redisTopicKey }],
        generation: started.generation,
      });
      assert.equal(rec.deleted, 1, 'rotation at gen 4 removed the unlinked PR while keeping the resolved-issue pair');
    }
    return out;
  });

  await requestViewerCheck({ viewer: VIEWER_OBJ, projectKey: PROJECT, reason: 'open' });
  const res = await consumeViewerCheckRun({ body: f.queued[0].body });
  assert.equal(res.outcome, 'ok');
  assert.equal(rotated, true);
  assert.equal(
    selectAll(f.db, 'expertise_evidence').filter((r) => r.kind === 'resolved-issue' && r.issue_key === 'KORCA-7').length,
    1,
    'parent issue-topic pair still survives',
  );
  const restoredPr = selectAll(f.db, 'expertise_evidence')
    .filter((row) => row.kind === 'pr-author' && row.topic_key === redisTopicKey && row.issue_key === 'KORCA-7');
  assert.equal(restoredPr.length, 0,
    'stale viewer discovery from generation 3 must NOT restore PR removed by generation 4 rotation');
});

test('T8: viewer check skips creator lookups when raw index holds mapped author, keeps them when absent, and gives zero credit to hidden PR', async (t) => {
  const prIndexed = fullPr(7, 'pr-indexed-1', 'acct-bob');
  const prHidden = fullPr(8, 'pr-hidden-1', 'acct-carol');
  const prNew = fullPr(9, 'pr-new-1', 'acct-dave');
  const f = setupConsumerFixture(t, {
    visibleKeys: ['KORCA-7', 'KORCA-8', 'KORCA-9'],
    pullsByIssueId: {
      10007: [prIndexed.pull],
      10008: [],
      10009: [prNew.pull],
    },
    creatorsByPrId: { 'pr-new-1': ['acct-dave'] },
  });
  await seedIndexTopic('alpha', [fullIssue(7, 'acct-a'), prIndexed]);
  await seedIndexTopic('beta', [fullIssue(8, 'acct-a'), prHidden]);
  await seedIndexTopic('gamma', [fullIssue(9, 'acct-a')]);

  await requestViewerCheck({ viewer: VIEWER_OBJ, projectKey: PROJECT, reason: 'open' });
  const res = await consumeViewerCheckRun({ body: f.queued[0].body });
  assert.equal(res.outcome, 'ok');
  assert.deepEqual(f.calls.creatorReads, ['pr-new-1'],
    'creator lookup skipped for indexed PRs (visible and hidden), kept when raw index has no author');
  const checkedPrs = selectAll(f.db, 'expertise_checks')
    .filter((row) => row.kind === 'pr-author')
    .map((row) => row.evidence_id)
    .sort();
  assert.deepEqual(checkedPrs, [
    'pr:pr-indexed-1@KORCA-7#acct-bob',
    'pr:pr-new-1@KORCA-9#acct-dave',
  ], 'visible indexed PR and newly discovered PR score; hidden PR gets zero credit even with indexed author');
});

test('T8: viewer check respects VIEWER_CHECK_TWG_CONCURRENCY via shared limiter and degrades per alias on errors', async (t) => {
  assert.ok(VIEWER_CHECK_TWG_CONCURRENCY >= 4 && VIEWER_CHECK_TWG_CONCURRENCY <= 5,
    `VIEWER_CHECK_TWG_CONCURRENCY must be 4 or 5 (got ${VIEWER_CHECK_TWG_CONCURRENCY})`);
  const pullsByIssueId = {};
  const visibleKeys = [];
  for (let n = 1; n <= 8; n += 1) {
    visibleKeys.push(`KORCA-${n}`);
    pullsByIssueId[String(10000 + n)] = [fullPr(n, `pr-c-${n}`, `acct-${n}`).pull];
  }
  const f = setupConsumerFixture(t, { visibleKeys, pullsByIssueId });
  for (let n = 1; n <= 8; n += 1) {
    await seedIndexTopic(`t${String(n).padStart(2, '0')}`, [
      fullIssue(n, `acct-${n}`),
      fullPr(n, `pr-c-${n}`, `acct-${n}`),
    ]);
  }
  const api = (await import('@forge/api')).default;
  const client = api.asUser();
  const origTwg = client.requestTeamworkGraph;
  let inFlight = 0;
  let maxInFlight = 0;
  t.mock.method(client, 'requestTeamworkGraph', async (q, v, op) => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 15));
    inFlight -= 1;
    if (op === 'korca_issuePullRequests' && v?.issueAri?.endsWith('/10004')) {
      return { ok: true, json: async () => ({ data: {}, errors: [{ message: 'alias failure on 10004' }] }) };
    }
    return origTwg(q, v, op);
  });

  await requestViewerCheck({ viewer: VIEWER_OBJ, projectKey: PROJECT, reason: 'open' });
  const res = await consumeViewerCheckRun({ body: f.queued[0].body });
  assert.equal(res.outcome, 'ok');
  assert.ok(maxInFlight >= 3 && maxInFlight <= VIEWER_CHECK_TWG_CONCURRENCY,
    `shared limiter should allow >2 and <=${VIEWER_CHECK_TWG_CONCURRENCY} in flight (got ${maxInFlight})`);
  assert.equal(f.calls.creatorReads.length, 0, 'all PRs had indexed authors so zero creator lookups ran');
  const checked = selectAll(f.db, 'expertise_checks');
  assert.equal(checked.filter((row) => row.kind === 'resolved-issue').length, 8);
  assert.equal(checked.filter((row) => row.kind === 'pr-author').length, 7);
});
