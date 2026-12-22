import test from 'node:test';
import assert from 'node:assert/strict';
import sql from '@forge/sql';
import * as store from './store.js';
import { countersFrom } from './expertiseIndex.js';
import { LEDGER_STATEMENTS_PER_CHARGE, createSqlBudget } from './sqlAdmission.js';
import { fakeIndexSql, selectAll } from './index-sqlite-fake.js';

const INSTALLATION = 'install-1';
const CLOUD = 'cloud-1';
const PROJECT = 'KORCA';

const frozenClock = (iso) => {
  const at = Date.parse(iso);
  return () => at;
};
const ledgerStatements = (db) => db.__calls.statements.filter((text) => /UPDATE expertise_sql_admission/.test(text)).length;
const ledger = async () => store.readAdmissionLedger({ installationId: INSTALLATION });

const topicRow = (label, overrides = {}) => ({
  topicKey: store.indexTopicKey({ installationId: INSTALLATION, projectKey: PROJECT, label }),
  installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
  label, topic: label.replace('korca-topic-', ''),
  computedAs: 'app', source: 'jira-rest', generation: 1, ...overrides,
});

const evidenceRow = (topicLabel, evidenceId, overrides = {}) => ({
  installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
  topicKey: store.indexTopicKey({ installationId: INSTALLATION, projectKey: PROJECT, label: topicLabel }),
  kind: 'resolved-issue', evidenceId, accountId: 'acct-a', issueKey: 'KORCA-7',
  refKey: `https://korca.atlassian.net/browse/KORCA-7`, input: { rankingInput: { evidenceId } },
  computedAs: 'app', source: 'jira-rest', issueUpdatedAt: '2026-11-16T00:00:00.000Z',
  resolvedAt: '2026-11-16T00:00:00.000Z', generation: 1, ...overrides,
});

const evidenceOf = (db, { issueKey, topicKey, kind } = {}) => selectAll(db, 'expertise_evidence').filter((row) =>
  (issueKey === undefined || row.issue_key === issueKey)
  && (topicKey === undefined || row.topic_key === topicKey)
  && (kind === undefined || row.kind === kind));

test('index keys: the identity is derived from the row, so a redelivery converges on one row set', async (t) => {
  const db = fakeIndexSql(t);
  await store.upsertIndexTopics([topicRow('korca-topic-webhooks')]);
  await store.upsertIndexEvidence([
    evidenceRow('korca-topic-webhooks', 'resolved-issue:KORCA-7:entry-1'),
    evidenceRow('korca-topic-webhooks', 'resolved-issue:KORCA-7:entry-1', {
      generation: 2, accountId: 'acct-b', input: { rankingInput: { resolverAccountId: 'acct-b' } },
    }),
  ]);
  await store.upsertIndexEvidence([evidenceRow('korca-topic-webhooks', 'resolved-issue:KORCA-7:entry-1', { generation: 2 })]);
  assert.equal(selectAll(db, 'expertise_evidence').length, 1);
  assert.equal(selectAll(db, 'expertise_topics').length, 1);
  const row = selectAll(db, 'expertise_evidence')[0];
  assert.equal(row.evidence_key, store.indexEvidenceKey({
    installationId: INSTALLATION,
    topicKey: store.indexTopicKey({ installationId: INSTALLATION, projectKey: PROJECT, label: 'korca-topic-webhooks' }),
    evidenceId: 'resolved-issue:KORCA-7:entry-1',
  }));
  assert.equal(row.seen_generation, 2);
  assert.equal(row.account_id, 'acct-a');
});

test('index rows: every write records the identity it was computed as and the source that produced it', async (t) => {
  const db = fakeIndexSql(t);
  await store.upsertIndexTopics([topicRow('korca-topic-webhooks', { computedAs: 'user:acct-a', source: 'jira-event', generation: 4 })]);
  await store.upsertIndexEvidence([
    evidenceRow('korca-topic-webhooks', 'resolved-issue:KORCA-7:entry-1', { computedAs: 'user:acct-a', source: 'jira-event' }),
    evidenceRow('korca-topic-webhooks', 'pr:pr-1@KORCA-7#acct-b', { kind: 'pr-author', accountId: 'acct-b', source: 'teamwork-graph', computedAs: 'app' }),
    evidenceRow('korca-topic-webhooks', 'doc:page-9#acct-c', { kind: 'doc-author', accountId: 'acct-c', issueKey: null, refKey: 'page-9', source: 'twg', computedAs: 'app' }),
  ]);
  const topics = selectAll(db, 'expertise_topics');
  const rows = selectAll(db, 'expertise_evidence');
  assert.equal(topics.length, 1);
  assert.deepEqual([topics[0].computed_as, topics[0].source], ['user:acct-a', 'jira-event']);
  assert.equal(rows.length, 3);
  for (const row of rows) {
    assert.ok(row.computed_as, 'every raw row names the identity it was written as');
    assert.ok(row.source, 'every raw row names the read that produced it');
    assert.equal(row.account_id === '' ? null : row.account_id, row.account_id);
  }
  assert.deepEqual([...new Set(rows.map((row) => row.computed_as))].sort(), ['app', 'user:acct-a']);
  assert.deepEqual(rows.find((row) => row.kind === 'doc-author').issue_key, null);
});

test('generation: an older scan cannot overwrite a newer event write, column by column', async (t) => {
  const db = fakeIndexSql(t);
  await store.upsertIndexEvidence([evidenceRow('korca-topic-webhooks', 'resolved-issue:KORCA-7:entry-1', {
    generation: 9, accountId: 'acct-event', input: { rankingInput: { resolverAccountId: 'acct-event' } },
    issueUpdatedAt: '2026-11-18T00:00:00.000Z',
  })]);
  await store.upsertIndexEvidence([evidenceRow('korca-topic-webhooks', 'resolved-issue:KORCA-7:entry-1', {
    generation: 7, accountId: 'acct-stale', input: { rankingInput: { resolverAccountId: 'acct-stale' } },
    issueUpdatedAt: '2026-11-15T00:00:00.000Z',
  })]);
  const row = selectAll(db, 'expertise_evidence')[0];
  assert.equal(row.account_id, 'acct-event');
  assert.equal(row.issue_updated_at, '2026-11-18T00:00:00.000Z');
  assert.match(row.input_json, /acct-event/);
  assert.equal(row.seen_generation, 9);
  await store.upsertIndexEvidence([evidenceRow('korca-topic-webhooks', 'resolved-issue:KORCA-7:entry-1', {
    generation: 9, resolvedAt: '2026-11-19T00:00:00.000Z',
  })]);
  assert.equal(selectAll(db, 'expertise_evidence')[0].resolved_at, '2026-11-19T00:00:00.000Z');
});

test('generation: an older write never lowers a stored seen stamp', async (t) => {
  const db = fakeIndexSql(t);
  await store.upsertIndexTopics([topicRow('korca-topic-webhooks', { generation: 12 })]);
  await store.upsertIndexTopics([topicRow('korca-topic-webhooks', { generation: 3, topic: 'stale' })]);
  const [row] = selectAll(db, 'expertise_topics');
  assert.equal(row.seen_generation, 12);
  assert.equal(row.topic, 'webhooks');
});

test('state: one event registers the project and takes the next generation without clearing a cursor', async (t) => {
  const db = fakeIndexSql(t);
  assert.equal(await store.bumpIndexGenerationForEvent({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, actorAccountId: 'acct-a', computedAs: 'user:acct-a',
  }), 1);
  assert.equal((await store.loadIndexState(INSTALLATION, PROJECT)).cursorGeneration, 0);
  const pass = await store.startIndexPass({ installationId: INSTALLATION, projectKey: PROJECT, resume: false, computedAs: 'app' });
  assert.equal(pass.generation, 2);
  await store.saveIndexCursor({
    installationId: INSTALLATION, projectKey: PROJECT, generation: pass.generation,
    token: 'token-live', lastKey: 'KORCA-50', pages: 5, issues: 500, terminal: false,
    expiresAt: '2026-11-21T10:00:00.000Z', completedAt: null,
    sourceCursorTopic: 'topic-9', prRotationKey: 'rot-9',
  });
  assert.equal(await store.bumpIndexGenerationForEvent({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, actorAccountId: null, computedAs: 'app',
  }), 3);
  const state = await store.loadIndexState(INSTALLATION, PROJECT);
  assert.equal(state.generation, 3);
  assert.equal(state.cursorGeneration, 2);
  assert.equal(state.cursorToken, 'token-live');
  assert.equal(state.cursorLastKey, 'KORCA-50');
  assert.equal(state.sourceCursorTopic, 'topic-9');
  assert.equal(state.prRotationKey, 'rot-9');
  assert.equal(state.lastActorAccountId, 'acct-a');
  assert.equal(selectAll(db, 'expertise_index_state').length, 1);
});

test('state: a pass takes a fresh generation and clears the page cursor; a resume keeps it', async (t) => {
  const db = fakeIndexSql(t);
  await store.bumpIndexGenerationForEvent({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, actorAccountId: 'acct-a', computedAs: 'user:acct-a',
  });
  const first = await store.startIndexPass({ installationId: INSTALLATION, projectKey: PROJECT, resume: false, computedAs: 'app' });
  await store.saveIndexCursor({
    installationId: INSTALLATION, projectKey: PROJECT, generation: first.generation,
    token: 'token-live', lastKey: 'KORCA-30', pages: 3, issues: 300, terminal: false,
    expiresAt: '2026-11-21T10:00:00.000Z', completedAt: null,
    sourceCursorTopic: 'topic-7', prRotationKey: 'rot-7',
  });
  const resumed = await store.startIndexPass({ installationId: INSTALLATION, projectKey: PROJECT, resume: true, computedAs: 'app' });
  assert.equal(resumed.resumed, true);
  assert.equal(resumed.generation, first.generation);
  assert.equal(resumed.state.cursorLastKey, 'KORCA-30');
  assert.equal(resumed.state.cursorPages, 3);

  const fresh = await store.startIndexPass({ installationId: INSTALLATION, projectKey: PROJECT, resume: false, computedAs: 'app' });
  assert.equal(fresh.resumed, false);
  assert.equal(fresh.generation, first.generation + 1);
  assert.equal(fresh.state.cursorGeneration, first.generation + 1);
  assert.equal(fresh.state.generation, first.generation + 1);
  assert.equal(fresh.state.cursorToken, null);
  assert.equal(fresh.state.cursorLastKey, null);
  assert.equal(fresh.state.cursorPages, 0);
  assert.equal(fresh.state.cursorIssues, 0);
  assert.equal(fresh.state.terminalReached, false);
  assert.equal(fresh.state.sourceCursorTopic, 'topic-7', 'the document rotation keeps its place');
  assert.equal(fresh.state.prRotationKey, 'rot-7', 'and so does the resolution rotation');
  assert.equal(selectAll(db, 'expertise_index_state')[0].cursor_generation, first.generation + 1);
});

test('state: a page cursor is only kept while no newer generation has started', async (t) => {
  fakeIndexSql(t);
  await store.bumpIndexGenerationForEvent({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, actorAccountId: 'acct-a', computedAs: 'user:acct-a',
  });
  const pass = await store.startIndexPass({ installationId: INSTALLATION, projectKey: PROJECT, resume: false, computedAs: 'app' });
  const saved = await store.saveIndexCursor({
    installationId: INSTALLATION, projectKey: PROJECT, generation: pass.generation,
    token: 'token-1', lastKey: 'KORCA-100', pages: 1, issues: 100, terminal: false,
    expiresAt: '2026-11-21T10:00:00.000Z', completedAt: null,
  });
  assert.equal(saved, true);
  await store.bumpIndexGenerationForEvent({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, actorAccountId: 'acct-b', computedAs: 'user:acct-b',
  });
  const lost = await store.saveIndexCursor({
    installationId: INSTALLATION, projectKey: PROJECT, generation: pass.generation,
    token: 'token-2', lastKey: 'KORCA-200', pages: 2, issues: 200, terminal: false,
    expiresAt: '2026-11-21T10:00:00.000Z', completedAt: null,
  });
  assert.equal(lost, false);
  assert.equal((await store.loadIndexState(INSTALLATION, PROJECT)).cursorLastKey, 'KORCA-100');
});

test('state: a page write keeps the rotation positions it was not given', async (t) => {
  fakeIndexSql(t);
  await store.bumpIndexGenerationForEvent({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, actorAccountId: 'acct-a', computedAs: 'user:acct-a',
  });
  const pass = await store.startIndexPass({ installationId: INSTALLATION, projectKey: PROJECT, resume: false, computedAs: 'app' });
  await store.saveIndexCursor({
    installationId: INSTALLATION, projectKey: PROJECT, generation: pass.generation,
    token: null, lastKey: 'KORCA-100', pages: 1, issues: 100, terminal: false,
    expiresAt: '2026-11-21T10:00:00.000Z', completedAt: null,
    sourceCursorTopic: 'topic-5', prRotationKey: 'rot-5',
  });
  await store.saveIndexCursor({
    installationId: INSTALLATION, projectKey: PROJECT, generation: pass.generation,
    token: null, lastKey: 'KORCA-200', pages: 2, issues: 200, terminal: false,
    expiresAt: '2026-11-21T11:00:00.000Z', completedAt: null,
  });
  const state = await store.loadIndexState(INSTALLATION, PROJECT);
  assert.equal(state.sourceCursorTopic, 'topic-5');
  assert.equal(state.prRotationKey, 'rot-5');
  assert.equal(state.cursorLastKey, 'KORCA-200');
  assert.equal(state.lastCompletionAt, null);
  await store.saveIndexCursor({
    installationId: INSTALLATION, projectKey: PROJECT, generation: pass.generation,
    token: null, lastKey: 'KORCA-300', pages: 3, issues: 300, terminal: true,
    expiresAt: '2026-11-21T12:00:00.000Z', completedAt: '2026-11-21T12:00:00.000Z',
  });
  const done = await store.loadIndexState(INSTALLATION, PROJECT);
  assert.equal(done.lastCompletionAt, '2026-11-21T12:00:00.000Z');
  assert.equal(done.terminalReached, true);
  assert.equal(done.sourceCursorTopic, 'topic-5');
});

test('state: ensureIndexState registers a project without taking a generation', async (t) => {
  const db = fakeIndexSql(t);
  const state = await store.ensureIndexState({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, computedAs: 'user:acct-a' });
  assert.equal(state.generation, 0);
  assert.equal(state.cursorGeneration, 0);
  await store.ensureIndexState({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, computedAs: 'user:acct-b' });
  assert.equal(selectAll(db, 'expertise_index_state').length, 1);
  assert.equal((await store.loadIndexState(INSTALLATION, PROJECT)).generation, 0);
});

test('state: the scheduler enumerates every project the index knows', async (t) => {
  fakeIndexSql(t);
  for (const project of ['KORCA', 'AUX']) {
    await store.ensureIndexState({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: project, computedAs: 'app' });
  }
  await store.ensureIndexState({ installationId: 'install-2', cloudId: 'cloud-2', projectKey: 'OTHER', computedAs: 'app' });
  const projects = await store.listIndexedProjects();
  assert.deepEqual(projects.map(({ projectKey, installationId }) => `${installationId}/${projectKey}`),
    ['install-1/AUX', 'install-1/KORCA', 'install-2/OTHER']);
  assert.equal((await store.listIndexedProjects(2)).length, 2);
});

test('facts: an unchanged updated date is what lets a page skip a re-read', async (t) => {
  fakeIndexSql(t);
  await store.indexIssuesVisited({
    installationId: INSTALLATION, projectKey: PROJECT, generation: 4,
    issues: [
      { issueKey: 'KORCA-7', createdDay: '2026-10-05', updatedAt: '2026-11-16T00:00:00.000Z' },
      { issueKey: 'KORCA-9', createdDay: '2026-10-05', updatedAt: '2026-11-16T00:00:00.000Z' },
    ],
  });
  const facts = await store.loadIndexedIssueFacts({
    installationId: INSTALLATION, projectKey: PROJECT, issueKeys: ['KORCA-7', 'KORCA-9', 'KORCA-404'],
  });
  assert.deepEqual(facts.get('KORCA-7'), {
    issueUpdatedAt: '2026-11-16T00:00:00.000Z', createdDay: '2026-10-05', inputVersion: 0, seenGeneration: 4,
  });
  assert.equal(facts.has('KORCA-9'), true);
  assert.equal(facts.has('KORCA-404'), false, 'an issue the index never walked is not a fact');
});

test('markers: a confirmed issue marks only the evidence read at its own updated stamp', async (t) => {
  const db = fakeIndexSql(t);
  const topic = 'korca-topic-webhooks';
  const stale = '2026-11-15T00:00:00.000Z';
  const current = '2026-11-16T00:00:00.000Z';
  await store.upsertIndexTopics([topicRow(topic)]);
  await store.upsertIndexEvidence([
    evidenceRow(topic, 'resolved-issue:KORCA-7:31-old', { accountId: 'acct-old', issueUpdatedAt: stale, generation: 1 }),
    evidenceRow(topic, 'resolved-issue:KORCA-7:31-new', { accountId: 'acct-new', issueUpdatedAt: current, generation: 2 }),
  ]);
  const marked = await store.markIndexIssuesConfirmed({
    installationId: INSTALLATION, projectKey: PROJECT,
    issues: [{ issueKey: 'KORCA-7', updatedAt: current }], generation: 3,
  });
  assert.equal(marked.updatedGroups, 1);
  const dropped = await store.deleteStaleIndexRows({
    installationId: INSTALLATION, projectKey: PROJECT, issueKeys: ['KORCA-7'], generation: 3,
  });
  assert.equal(dropped.deleted, 1, 'the obsolete resolver identity dies in the same pass');
  assert.deepEqual(evidenceOf(db, { issueKey: 'KORCA-7' }).map((row) => row.account_id), ['acct-new']);
  assert.deepEqual(evidenceOf(db, { issueKey: 'KORCA-7' }).map((row) => row.seen_generation), [3]);
});

test('markers: a confirmed issue keeps every evidence row read at that same stamp', async (t) => {
  const db = fakeIndexSql(t);
  const topic = 'korca-topic-webhooks';
  const current = '2026-11-16T00:00:00.000Z';
  await store.upsertIndexEvidence([
    evidenceRow(topic, 'resolved-issue:KORCA-7:31', { issueUpdatedAt: current, generation: 1 }),
    evidenceRow(topic, 'pr:pr-1@KORCA-7#acct-b', { kind: 'pr-author', issueUpdatedAt: current, generation: 1 }),
    evidenceRow(topic, 'resolved-issue:KORCA-8:30', { issueKey: 'KORCA-8', issueUpdatedAt: current, generation: 1 }),
  ]);
  await store.markIndexIssuesConfirmed({
    installationId: INSTALLATION, projectKey: PROJECT,
    issues: [{ issueKey: 'KORCA-7', updatedAt: current }], generation: 4,
  });
  const dropped = await store.deleteStaleIndexRows({
    installationId: INSTALLATION, projectKey: PROJECT, issueKeys: ['KORCA-7'], generation: 4,
  });
  assert.equal(dropped.deleted, 0);
  const rows = selectAll(db, 'expertise_evidence');
  assert.deepEqual(rows.map((row) => row.seen_generation), [4, 4, 1], 'both of the issue\'s rows, and nothing of its neighbour');
});

test('sweep: a terminal pass removes what it did not see, and PR credit only when its issue left Done', async (t) => {
  const db = fakeIndexSql(t);
  const seen = 5;
  await store.upsertIndexTopics([topicRow('korca-topic-webhooks', { generation: seen }), topicRow('korca-topic-dead', { generation: 1 })]);
  await store.upsertIndexEvidence([
    evidenceRow('korca-topic-webhooks', 'resolved-issue:KORCA-1:entry-1', { generation: seen }),
    evidenceRow('korca-topic-webhooks', 'resolved-issue:KORCA-2:entry-2', { issueKey: 'KORCA-2', generation: 1 }),
    evidenceRow('korca-topic-webhooks', 'pr:pr-9@KORCA-3#acct-b', { kind: 'pr-author', issueKey: 'KORCA-3', generation: 1 }),
    evidenceRow('korca-topic-webhooks', 'pr:pr-10@KORCA-4#acct-b', { kind: 'pr-author', issueKey: 'KORCA-4', generation: 1 }),
    evidenceRow('korca-topic-webhooks', 'doc:page-9#acct-c', { kind: 'doc-author', issueKey: null, refKey: 'page-9', generation: 1 }),
  ]);
  await store.indexIssuesVisited({
    installationId: INSTALLATION, projectKey: PROJECT, generation: seen,
    issues: [{ issueKey: 'KORCA-1', createdDay: '2026-11-01', updatedAt: '2026-11-16T00:00:00.000Z' }],
  });
  await store.indexIssuesVisited({
    installationId: INSTALLATION, projectKey: PROJECT, generation: 1,
    issues: [{ issueKey: 'KORCA-4', createdDay: '2026-11-01', updatedAt: '2026-11-10T00:00:00.000Z' }],
  });
  const result = await store.sweepIndexRows({ installationId: INSTALLATION, projectKey: PROJECT, generation: seen });
  assert.equal(result.deleted, 2, 'the stale resolution and the empty topic');
  assert.equal(result.pullRequestsDeleted, 1, 'only the PR whose issue left Done');
  assert.deepEqual(evidenceOf(db).map((row) => row.evidence_id).sort(),
    ['doc:page-9#acct-c', 'pr:pr-9@KORCA-3#acct-b', 'resolved-issue:KORCA-1:entry-1']);
  assert.deepEqual(selectAll(db, 'expertise_topics').map((row) => row.label), ['korca-topic-webhooks']);
  assert.equal(result.statements, 6);
  assert.equal(selectAll(db, 'expertise_index_issues').length, 1, 'the membership the pass saw stays');
});

test('sweep: runbooks leave only for a topic whose read completed', async (t) => {
  const db = fakeIndexSql(t);
  await store.upsertIndexEvidence([
    evidenceRow('korca-topic-webhooks', 'doc:page-1#acct-c', { kind: 'doc-author', issueKey: null, refKey: 'page-1', generation: 1 }),
    evidenceRow('korca-topic-webhooks', 'doc:page-2#acct-d', { kind: 'doc-author', issueKey: null, refKey: 'page-2', generation: 5 }),
    evidenceRow('korca-topic-search', 'doc:page-3#acct-e', { kind: 'doc-author', issueKey: null, refKey: 'page-3', generation: 1 }),
  ]);
  const swept = await store.sweepIndexRunbooks({
    installationId: INSTALLATION, projectKey: PROJECT,
    topicKeys: [store.indexTopicKey({ installationId: INSTALLATION, projectKey: PROJECT, label: 'korca-topic-webhooks' })],
    generation: 5,
  });
  assert.equal(swept.deleted, 1);
  assert.deepEqual(evidenceOf(db, { kind: 'doc-author' }).map((row) => row.evidence_id),
    ['doc:page-2#acct-d', 'doc:page-3#acct-e']);
});

test('topics: discovery enumerates every labelled topic, with no scan-era cap', async (t) => {
  fakeIndexSql(t);
  const labels = Array.from({ length: 40 }, (_, index) => `korca-topic-t${String(index).padStart(2, '0')}`);
  await store.upsertIndexTopics(labels.map((label, index) => topicRow(label, { generation: index + 1 })));
  const first = await store.loadIndexTopics({ installationId: INSTALLATION, projectKey: PROJECT, after: null, limit: 25 });
  assert.equal(first.length, 25);
  const rest = await store.loadIndexTopics({ installationId: INSTALLATION, projectKey: PROJECT, after: first[24].topicKey, limit: 25 });
  assert.equal(rest.length, 15);
  const all = [...first, ...rest];
  assert.equal(new Set(all.map(({ topic }) => topic)).size, 40);
  assert.deepEqual(all.map(({ topicKey }) => topicKey), all.map(({ topicKey }) => topicKey).slice().sort());
  assert.equal(intersect(first, rest).size, 0);
});

const intersect = (a, b) => new Set(a.map(({ topicKey }) => topicKey).filter((key) => b.some((row) => row.topicKey === key)));

test('paging: a page size reaches SQL as an integer in the text, never as a binding', async (t) => {
  const db = fakeIndexSql(t);
  await store.loadIndexTopics({ installationId: INSTALLATION, projectKey: PROJECT, after: null, limit: 25 });
  assert.match(db.__calls.statements.at(-1), /LIMIT 25$/);
  assert.throws(() => sql.prepare(
    'SELECT topic_key FROM expertise_topics WHERE project_key = ? LIMIT ?',
  ), /bound LIMIT/);
  await store.loadIndexTopics({ installationId: INSTALLATION, projectKey: PROJECT, after: null, limit: 'ten' });
  assert.match(db.__calls.statements.at(-1), /LIMIT 1$/);
});

test('evidence: a budget-stopped reader resumes from the same stable position', async (t) => {
  fakeIndexSql(t);
  const topic = 'korca-topic-webhooks';
  await store.upsertIndexEvidence(Array.from({ length: 12 }, (_, index) => evidenceRow(topic, `resolved-issue:KORCA-${index}:entry-${index}`, {
    issueKey: `KORCA-${index}`, generation: 1,
  })));
  const page = await store.loadIndexEvidence({ installationId: INSTALLATION, projectKey: PROJECT, kind: 'resolved-issue', limit: 5 });
  assert.equal(page.length, 5);
  assert.equal(page[0].input.rankingInput.evidenceId, page[0].evidenceId);
  assert.equal(page[0].computedAs, 'app');
  assert.equal(page[0].source, 'jira-rest');
  const next = await store.loadIndexEvidence({
    installationId: INSTALLATION, projectKey: PROJECT, kind: 'resolved-issue', after: page[4].evidenceKey, limit: 5,
  });
  const third = await store.loadIndexEvidence({
    installationId: INSTALLATION, projectKey: PROJECT, kind: 'resolved-issue', after: next[4].evidenceKey, limit: 5,
  });
  const walked = [...page, ...next, ...third];
  assert.deepEqual([page.length, next.length, third.length], [5, 5, 2]);
  assert.equal(walked.length, 12);
  assert.equal(new Set(walked.map(({ evidenceKey }) => evidenceKey)).size, walked.length);
  assert.equal(new Set(walked.map(({ evidenceId }) => evidenceId)).size, walked.length);
});

test('counters: a day bucket is a read over unique per-issue membership', async (t) => {
  const db = fakeIndexSql(t);
  await store.ensureIndexState({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, computedAs: 'app' });
  const at = (index) => `2026-11-1${index}T00:00:00.000Z`;
  const visit = (generation, issues) => store.indexIssuesVisited({
    installationId: INSTALLATION, projectKey: PROJECT, generation, issues,
  });
  await visit(1, [
    { issueKey: 'KORCA-1', createdDay: '2026-10-31', updatedAt: at(1) },
    { issueKey: 'KORCA-2', createdDay: '2026-10-31', updatedAt: at(2) },
    { issueKey: 'KORCA-3', createdDay: '2026-11-01', updatedAt: at(3) },
  ]);
  await visit(2, [
    { issueKey: 'KORCA-1', createdDay: '2026-10-31', updatedAt: at(9) },
    { issueKey: 'KORCA-2', createdDay: '2026-10-31', updatedAt: at(2) },
    { issueKey: 'KORCA-3', createdDay: '2026-11-01', updatedAt: at(3) },
  ]);
  const buckets = await store.loadIndexCounters({ installationId: INSTALLATION, projectKey: PROJECT, fromDay: '2026-09-01' });
  assert.deepEqual(buckets, [
    { dayBucket: '2026-10-31', doneCreatedCount: 2 },
    { dayBucket: '2026-11-01', doneCreatedCount: 1 },
  ]);
  assert.equal(selectAll(db, 'expertise_index_issues').length, 3);
  const state = await store.loadIndexState(INSTALLATION, PROJECT);
  assert.equal(state.generation, 0, 'membership writes take no generation');
  assert.equal(state.lastRunAt, null, 'a page visit is not a completed pass');
  const onTheFirst = countersFrom(buckets, Date.parse('2026-11-01T08:00:00Z'));
  assert.deepEqual(onTheFirst, { monthIssues: 1, last30Issues: 3 });
  assert.deepEqual(countersFrom([], Date.parse('2018-01-01T00:00:00Z')), { monthIssues: 0, last30Issues: 0 },
    'a project with no membership yet reads zeroes, not a crash');
  assert.deepEqual(countersFrom(buckets, Date.parse('2026-11-30T08:00:00Z')), { monthIssues: 1, last30Issues: 3 });
  assert.deepEqual(countersFrom(buckets, Date.parse('2026-12-01T08:00:00Z')), { monthIssues: 0, last30Issues: 1 });
});

test('counters: a terminal sweep is what takes a reopened or deleted issue out', async (t) => {
  const db = fakeIndexSql(t);
  await store.indexIssuesVisited({
    installationId: INSTALLATION, projectKey: PROJECT, generation: 1,
    issues: [
      { issueKey: 'KORCA-1', createdDay: '2026-10-31', updatedAt: '2026-11-11T00:00:00.000Z' },
      { issueKey: 'KORCA-2', createdDay: '2026-10-31', updatedAt: '2026-11-12T00:00:00.000Z' },
    ],
  });
  await store.indexIssuesVisited({
    installationId: INSTALLATION, projectKey: PROJECT, generation: 2,
    issues: [{ issueKey: 'KORCA-1', createdDay: '2026-10-31', updatedAt: '2026-11-14T00:00:00.000Z' }],
  });
  const before = await store.loadIndexCounters({ installationId: INSTALLATION, projectKey: PROJECT, fromDay: '2026-10-01' });
  assert.deepEqual(before, [{ dayBucket: '2026-10-31', doneCreatedCount: 2 }]);
  await store.sweepIndexRows({ installationId: INSTALLATION, projectKey: PROJECT, generation: 2 });
  assert.deepEqual((await store.loadIndexCounters({ installationId: INSTALLATION, projectKey: PROJECT, fromDay: '2026-10-01' })),
    [{ dayBucket: '2026-10-31', doneCreatedCount: 1 }]);
  assert.deepEqual(selectAll(db, 'expertise_index_issues').map((row) => row.issue_key), ['KORCA-1']);
  await store.sweepIndexRows({ installationId: INSTALLATION, projectKey: PROJECT, generation: 7 });
  assert.deepEqual(await store.loadIndexCounters({ installationId: INSTALLATION, projectKey: PROJECT, fromDay: '2026-10-01' }), []);
  assert.deepEqual(countersFrom([], Date.parse('2026-11-30T08:00:00Z')), { monthIssues: 0, last30Issues: 0 });
});

test('counters: reading membership is bounded by the batch, however many issues are asked for', async (t) => {
  const db = fakeIndexSql(t);
  const keys = Array.from({ length: 250 }, (_, index) => `KORCA-${index}`);
  await store.indexIssuesVisited({
    installationId: INSTALLATION, projectKey: PROJECT, generation: 1,
    issues: keys.map((issueKey, index) => ({
      issueKey, createdDay: '2026-11-01', updatedAt: `2026-11-1${index % 9}T00:00:00.000Z`,
    })),
  });
  assert.equal(db.__calls.statements.filter((text) => /INSERT INTO expertise_index_issues/.test(text)).length, 3);
  const facts = await store.loadIndexedIssueFacts({
    installationId: INSTALLATION, projectKey: PROJECT, issueKeys: keys,
  });
  assert.equal(facts.size, 250, 'the counted membership is what the page skip test reads');
  assert.equal(db.__calls.statements.filter((text) => /FROM expertise_index_issues/.test(text)).length, 3,
    '250 keys are three chunked reads, not two hundred and fifty');
});

test('registration: the projects the map already knows are queued for backfill', async (t) => {
  const db = fakeIndexSql(t);
  const into = 'INSERT INTO expertise_scans (scan_key, installation_id, cloud_id, project_key, viewer_account_id, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)';
  db.prepare(into).run('scan-1', INSTALLATION, CLOUD, 'AUX', 'acct-a', 'stale', '2026-11-20T10:00:00.000Z', '2026-11-20T10:00:00.000Z');
  db.prepare(into).run('scan-2', INSTALLATION, CLOUD, 'KORCA', 'acct-b', 'ready', '2026-11-20T10:00:00.000Z', '2026-11-20T10:00:00.000Z');
  db.prepare(into).run('scan-3', 'install-2', 'cloud-2', 'OTHER', 'acct-c', 'failed', '2026-11-20T10:00:00.000Z', '2026-11-20T10:00:00.000Z');
  db.prepare(into).run('scan-4', INSTALLATION, CLOUD, '', 'acct-d', 'ready', '2026-11-20T10:00:00.000Z', '2026-11-20T10:00:00.000Z');
  const added = await store.registerIndexedProjects({ computedAs: 'app' });
  assert.equal(added, 3);
  assert.deepEqual((await store.listIndexedProjects()).map(({ projectKey }) => projectKey), ['AUX', 'KORCA', 'OTHER']);
  const state = await store.loadIndexState(INSTALLATION, 'AUX');
  assert.equal(state.generation, 0, 'registration takes no generation');
  assert.equal(state.computedAs, 'app');
  assert.equal(await store.registerIndexedProjects({ computedAs: 'app' }), 0);
  assert.equal(selectAll(db, 'expertise_index_state').length, 3);
  assert.equal(selectAll(db, 'expertise_scans').length, 4, 'a registration reads the scans, it never rewrites them');
});

test('batches: a 250-row page is admitted as three statements, and a closed window stops the third', async (t) => {
  const db = fakeIndexSql(t);
  const now = frozenClock('2026-11-21T10:00:00.000Z');
  const rows = Array.from({ length: 250 }, (_, index) => evidenceRow('korca-topic-webhooks', `resolved-issue:KORCA-${index}:entry`, {
    issueKey: `KORCA-${index}`,
  }));
  const budget = createSqlBudget({ installationId: INSTALLATION, now });
  const before = ledgerStatements(db);
  assert.equal((await store.upsertIndexEvidence(rows, budget)).statements, 3);
  assert.equal(selectAll(db, 'expertise_evidence').length, 250);
  assert.equal(db.__calls.statements.filter((text) => /INSERT INTO expertise_evidence/.test(text)).length, 3);
  assert.deepEqual(budget.totals(), { statements: 3, batches: 3, milliseconds: 3 });
  assert.equal(ledgerStatements(db) - before, 3 * LEDGER_STATEMENTS_PER_CHARGE,
    'each chunk spent its own reserve and settle, and nothing else');
  assert.deepEqual(store.chunkRows([1, 2, 3], 2), [[1, 2], [3]]);
  const dmlInWindow = (await ledger()).dmlStatements;
  const closed = createSqlBudget({ installationId: INSTALLATION, dmlBudget: dmlInWindow + 3, now });
  const more = Array.from({ length: 250 }, (_, index) => evidenceRow('korca-topic-search', `resolved-issue:KORCA-${index}:entry`, {
    issueKey: `KORCA-${index}`,
  }));
  await assert.rejects(() => store.upsertIndexEvidence(more, closed), /SQL_ADMISSION/);
  assert.equal(selectAll(db, 'expertise_evidence').length, 350, 'the first chunk landed, the rest never ran');
  assert.equal(closed.refused().reason, 'SQL_ADMISSION');
});
