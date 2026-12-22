import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import api from '@forge/api';
import { Queue } from '@forge/events';
import { load } from 'js-yaml';
import * as store from './store.js';
import { assembleTopicResult, consumeExpertiseScan, expertiseContext, readExpertiseMap, topicRisk } from './expertise.js';
import {
  AUTO_BUILD_LIFECYCLE_PROJECT_CAP, AUTO_BUILD_LIMIT_MESSAGE, AUTO_BUILD_STALL_MS, AUTO_BUILD_WINDOW_MS,
  buildExpertiseMapNow, enqueueAutoIndexBuild, indexNeedsAutoBuild, onAppLifecycleTrigger,
} from './expertiseIndex.js';
import { knowledgeConcentration, rankCandidates } from './rank.js';
import { fakeIndexSql } from './index-sqlite-fake.js';
import { issueEvidence, revalidationClient, RESOLVED_AT } from './recheck-fake.js';

api.asUser ||= api.default.asUser;
api.asApp ||= api.default.asApp;

const viewerA = { accountId: '712020:aaaaaaaa-1111-2222-3333-444444444444', installationId: 'install-1', cloudId: 'cloud-1' };
const viewerB = { ...viewerA, accountId: '712020:bbbbbbbb-1111-2222-3333-444444444444' };
const ids = { installationId: 'install-1', cloudId: 'cloud-1', projectKey: 'KORCA' };

function mapFixture(t) {
  const db = fakeIndexSql(t);
  db.exec(`CREATE TABLE korca_settings (
    installation_id TEXT PRIMARY KEY, settings_json TEXT NOT NULL,
    updated_by TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE TABLE product_outcomes (
    outcome_id TEXT PRIMARY KEY, installation_id TEXT, cloud_id TEXT, project_key TEXT,
    issue_key TEXT, issue_id TEXT, changelog_id TEXT, resolver_account_id TEXT, resolved_at TEXT,
    suggested_top1 TEXT, suggested_top3_json TEXT, resolver_rank INTEGER,
    match_top1 INTEGER NOT NULL, match_top3 INTEGER NOT NULL, approved_account_id TEXT,
    ranking_version TEXT, created_at TEXT,
    UNIQUE (installation_id, issue_id, changelog_id)
  )`);
  const queued = [];
  t.mock.method(Queue.prototype, 'push', async (event) => { queued.push(event); return { jobId: `queue-${queued.length}` }; });
  const logs = [];
  t.mock.method(console, 'log', (tag, details) => logs.push([tag, JSON.parse(details)]));
  return { db, queued, logs };
}

test('manifest: the expertise project page, consumer and resource are wired', () => {
  const manifest = load(readFileSync(new URL('../../manifest.yml', import.meta.url), 'utf8'));
  const page = manifest.modules['jira:projectPage'].find(({ key }) => key === 'korca-expertise-map');
  assert.equal(page.title, 'Expertise map');
  assert.equal(page.render, 'native');
  assert.equal(page.layout, 'basic');
  assert.equal(page.resolver.function, 'resolver');
  assert.ok(manifest.modules.function.some(({ key }) => key === 'resolver'));
  const resource = manifest.resources.find(({ key }) => key === page.resource);
  assert.equal(resource.path, 'src/frontend/ExpertiseMap.jsx');
  const consumer = manifest.modules.consumer.find(({ key }) => key === 'expertise-scan-consumer');
  assert.equal(consumer.queue, 'expertise-queue');
  const fn = manifest.modules.function.find(({ key }) => key === consumer.function);
  assert.equal(fn.handler, 'index.consumeExpertiseScan');
  assert.equal(fn.timeoutSeconds, 300);
});

test('manifest: the hourly index tick is wired and stays inside the allowed scope', () => {
  const manifest = load(readFileSync(new URL('../../manifest.yml', import.meta.url), 'utf8'));
  const tick = manifest.modules.scheduledTrigger.find(({ key }) => key === 'expertise-index-tick');
  assert.equal(tick.interval, 'hour');
  assert.equal(tick.function, 'onHourlyIndexTick');
  const fn = manifest.modules.function.find(({ key }) => key === tick.function);
  assert.equal(fn.handler, 'index.onHourlyIndexTick');
  assert.equal(manifest.permissions.egress, undefined);
  assert.equal(manifest.modules.webtriggers, undefined);
  assert.deepEqual(manifest.modules.consumer.map(({ queue }) => queue), ['analysis-queue', 'expertise-queue']);
});

test('manifest: the app lifecycle trigger is wired with no new scope', () => {
  const manifest = load(readFileSync(new URL('../../manifest.yml', import.meta.url), 'utf8'));
  const trigger = manifest.modules.trigger.find(({ key }) => key === 'app-lifecycle-trigger');
  assert.deepEqual(trigger.events, ['avi:forge:installed:app', 'avi:forge:upgraded:app']);
  const fn = manifest.modules.function.find(({ key }) => key === trigger.function);
  assert.equal(fn.handler, 'index.onAppLifecycle');
  const scopes = Object.keys(manifest.permissions.scopes).sort();
  assert.deepEqual(scopes, [
    'read:graph:issue:jira', 'read:graph:page:confluence', 'read:graph:pull-request:external',
    'read:graph:user:atlassian', 'read:jira-user', 'read:jira-work', 'read:page:confluence',
    'search:confluence', 'storage:app', 'write:jira-work',
  ]);
});

test('risk: bus factor 1 is single-expert, an 80% leader is concentrated', () => {
  assert.equal(topicRisk(null), null);
  assert.equal(topicRisk({ people: 0, topShare: 0 }), null);
  assert.equal(topicRisk({ people: 1, topShare: 1 }), 'single-expert');
  assert.equal(topicRisk({ people: 3, topShare: 0.8 }), 'concentrated');
  assert.equal(topicRisk({ people: 3, topShare: 0.79 }), null);
});

test('assembly: bus factor counts every credited person, experts carry evidence counts', () => {
  const now = Date.parse('2026-11-18T00:00:00Z');
  const recent = '2026-11-17T00:00:00.000Z';
  const rankingInputs = [
    { evidenceId: 'resolved-issue:KORCA-1:c1', resolverAccountId: 'acct-a', similarity: 1, resolvedAt: recent, issueKey: 'KORCA-1', matchedTerms: ['korca-topic-redis'] },
    { evidenceId: 'resolved-issue:KORCA-2:c2', resolverAccountId: 'acct-a', similarity: 1, resolvedAt: recent, issueKey: 'KORCA-2', matchedTerms: ['korca-topic-redis'] },
    { kind: 'pr-author', evidenceId: 'pr:pr-1@KORCA-1#acct-b', accountId: 'acct-b', similarity: 1, resolvedAt: recent, issueKey: 'KORCA-1', title: 'Fix reconnect' },
    { kind: 'doc-author', evidenceId: 'doc:900#acct-c', accountId: 'acct-c', role: 'creator', pageId: '900', title: 'Redis runbook', url: 'https://korca.atlassian.net/wiki/spaces/KORCADOCS/pages/900', similarity: 1, modifiedAt: recent },
    { evidenceId: 'resolved-issue:KORCA-3:c3', resolverAccountId: 'acct-d', similarity: 1, resolvedAt: '2025-11-18T00:00:00.000Z', issueKey: 'KORCA-3', matchedTerms: ['korca-topic-redis'] },
  ];
  const evidence = ['KORCA-1', 'KORCA-2', 'KORCA-3'].map((key) => ({
    key, url: `https://korca.atlassian.net/browse/${key}`, kind: 'resolved-issue',
  }));
  const prContext = { status: 'ok', pulls: [
    { id: 'pr-1', title: 'Fix reconnect', url: 'https://bitbucket.org/pr/1', status: 'MERGED', issueKey: 'KORCA-1' },
    { id: 'pr-2', title: 'Follow-up', url: 'https://bitbucket.org/pr/2', status: 'OPEN', issueKey: 'KORCA-1' },
  ], truncated: false };
  const options = { rankingInputs, assignableAccountIds: ['acct-a', 'acct-b', 'acct-c', 'acct-d'], now };
  const row = assembleTopicResult({
    topic: 'redis', label: 'korca-topic-redis',
    ranking: rankCandidates(options), expertise: knowledgeConcentration(options),
    rankingInputs, evidence, prContext,
  });
  assert.equal(row.status, 'recommend');
  assert.equal(row.busFactor, 4);
  assert.equal(row.risk, null);
  assert.deepEqual(row.experts.map(({ accountId }) => accountId), ['acct-a', 'acct-b', 'acct-c']);
  const [resolver, author, docAuthor] = row.experts;
  assert.deepEqual(resolver.counts, { issues: 2, prs: 0, docs: 0 });
  assert.deepEqual(resolver.evidence, [
    { key: 'KORCA-1', webUrl: 'https://korca.atlassian.net/browse/KORCA-1' },
    { key: 'KORCA-2', webUrl: 'https://korca.atlassian.net/browse/KORCA-2' },
  ]);
  assert.deepEqual(author.counts, { issues: 0, prs: 1, docs: 0 });
  assert.deepEqual(author.pulls.map(({ id, counted }) => ({ id, counted })), [{ id: 'pr-1', counted: true }, { id: 'pr-2', counted: false }]);
  assert.deepEqual(docAuthor.counts, { issues: 0, prs: 0, docs: 1 });
  assert.deepEqual(docAuthor.docs, [{ pageId: '900', title: 'Redis runbook', url: 'https://korca.atlassian.net/wiki/spaces/KORCADOCS/pages/900', role: 'creator' }]);
  const solo = { rankingInputs: rankingInputs.slice(0, 1), assignableAccountIds: ['acct-a'], now };
  const soloRow = assembleTopicResult({
    topic: 'redis', label: 'korca-topic-redis',
    ranking: rankCandidates(solo), expertise: knowledgeConcentration(solo),
    rankingInputs: solo.rankingInputs, evidence, prContext,
  });
  assert.equal(soloRow.busFactor, 1);
  assert.equal(soloRow.risk, 'single-expert');
});

test('assembly: links use the site URL and a cached gateway URL renders as plain text', () => {
  const now = Date.parse('2026-11-18T00:00:00Z');
  const rankingInputs = [{
    evidenceId: 'resolved-issue:KORCA-1:c1', resolverAccountId: 'acct-a', similarity: 1,
    resolvedAt: '2026-11-17T00:00:00.000Z', issueKey: 'KORCA-1', matchedTerms: ['korca-topic-redis'],
  }];
  const options = { rankingInputs, assignableAccountIds: ['acct-a'], now };
  const links = (evidence, siteUrl) => assembleTopicResult({
    topic: 'redis', label: 'korca-topic-redis',
    ranking: rankCandidates(options), expertise: knowledgeConcentration(options),
    rankingInputs, evidence, prContext: null, siteUrl,
  }).experts[0].evidence;
  const gateway = [{ key: 'KORCA-1', url: 'https://api.atlassian.com/ex/jira/cloud-1/browse/KORCA-1' }];
  assert.deepEqual(links(gateway, null), [{ key: 'KORCA-1', webUrl: null }]);
  assert.deepEqual(links(gateway, 'https://korca.atlassian.net'), [{ key: 'KORCA-1', webUrl: 'https://korca.atlassian.net/browse/KORCA-1' }]);
  assert.deepEqual(links([{ key: 'KORCA-1', url: 'https://korca.atlassian.net/browse/KORCA-1' }], null),
    [{ key: 'KORCA-1', webUrl: 'https://korca.atlassian.net/browse/KORCA-1' }]);
});

const clock = (start = Date.parse('2026-11-21T10:00:00.000Z'), step = 60) => {
  let at = start;
  const now = () => { const value = at; at += step; return value; };
  now.jump = (ms) => { at += ms; };
  return now;
};

test('auto-build: the need test distinguishes never-run, stalled, running and honestly-empty', () => {
  const t0 = Date.parse('2026-11-21T10:00:00.000Z');
  const iso = (ms) => new Date(ms).toISOString();
  assert.equal(indexNeedsAutoBuild(null, t0), true);
  assert.equal(indexNeedsAutoBuild({ terminalReached: true }, t0), false, 'a completed empty sweep is an answer');
  assert.equal(indexNeedsAutoBuild({ lastRunAt: iso(t0) }, t0), false, 'a run already started');
  assert.equal(indexNeedsAutoBuild({ lastAutoBuildAt: iso(t0 - 1000) }, t0), false, 'a fresh ask is still in flight');
  assert.equal(indexNeedsAutoBuild({ lastAutoBuildAt: iso(t0 - AUTO_BUILD_STALL_MS - 1) }, t0), true,
    'a queued build that never started may be asked again');
});

test('auto-build: first open with no index enqueues exactly one build; a second viewer converges', async (t) => {
  const f = mapFixture(t);
  revalidationClient(t, {});
  const first = await readExpertiseMap(viewerA, 'KORCA');
  assert.equal(first.state, 'building');
  assert.equal(first.buildIssues, undefined, 'no raw count reaches the viewer');
  const builds = f.queued.filter(({ body }) => body.kind === 'index-run');
  assert.equal(builds.length, 1, 'exactly one build job');
  assert.equal(builds[0].body.projectKey, 'KORCA');
  assert.equal(builds[0].body.reason, 'scheduled');
  assert.equal(builds[0].concurrency.key, 'index|KORCA');
  const second = await readExpertiseMap(viewerB, 'KORCA');
  assert.equal(second.state, 'building');
  assert.equal(f.queued.filter(({ body }) => body.kind === 'index-run').length, 1);
  const state = await store.loadIndexState('install-1', 'KORCA');
  assert.ok(state.lastAutoBuildAt);
});

test('auto-build: the hourly admission is one conditional claim — a second ask inside the hour is refused', async (t) => {
  const f = mapFixture(t);
  const now = clock();
  const first = await enqueueAutoIndexBuild({ ...ids, now });
  assert.equal(first.queued, true);
  const second = await enqueueAutoIndexBuild({ ...ids, now });
  assert.deepEqual(second, { queued: false, code: 'AUTO_BUILD_LIMIT', message: AUTO_BUILD_LIMIT_MESSAGE });
  assert.equal(f.queued.length, 1);
  now.jump(AUTO_BUILD_WINDOW_MS + AUTO_BUILD_STALL_MS);
  const third = await enqueueAutoIndexBuild({ ...ids, now });
  assert.equal(third.queued, true);
  assert.equal(f.queued.length, 2);
});

test('auto-build: a project whose run already started is never auto-enqueued again', async (t) => {
  const f = mapFixture(t);
  await store.ensureIndexState({ ...ids, computedAs: 'app' });
  await store.startIndexPass({ ...ids, resume: false, computedAs: 'app' });
  const ask = await enqueueAutoIndexBuild({ ...ids, now: clock() });
  assert.deepEqual(ask, { queued: false, code: 'NOT_NEEDED' });
  assert.equal(f.queued.length, 0);
});

test('page: the building state holds while a run is in flight, and statusOnly never enqueues', async (t) => {
  const f = mapFixture(t);
  revalidationClient(t, {});
  await store.ensureIndexState({ ...ids, computedAs: 'app' });
  await store.startIndexPass({ ...ids, resume: false, computedAs: 'app' });
  await store.saveIndexCursor({
    ...ids, generation: 1, token: 't-100', lastKey: 'KORCA-0100', pages: 1, issues: 100,
    terminal: false, expiresAt: new Date(Date.now() + 600000).toISOString(), completedAt: null,
  });
  const map = await readExpertiseMap(viewerA, 'KORCA');
  assert.equal(map.state, 'building');
  assert.equal(map.buildIssues, undefined);
  assert.equal(f.queued.length, 0, 'a run already started: no second enqueue');
  const poll = await readExpertiseMap(viewerA, 'KORCA', { statusOnly: true });
  assert.equal(poll.state, 'building');
  assert.equal(poll.buildIssues, undefined);
  assert.equal(f.queued.length, 0);
});

test('page: a completed build with no topics is the plain empty state, never re-enqueued', async (t) => {
  const f = mapFixture(t);
  revalidationClient(t, {});
  await store.ensureIndexState({ ...ids, computedAs: 'app' });
  await store.startIndexPass({ ...ids, resume: false, computedAs: 'app' });
  await store.saveIndexCursor({
    ...ids, generation: 1, token: null, lastKey: null, pages: 1, issues: 0, terminal: true,
    expiresAt: new Date().toISOString(), completedAt: new Date().toISOString(),
    fullSweepCompletedAt: new Date().toISOString(),
  });
  const map = await readExpertiseMap(viewerA, 'KORCA');
  assert.equal(map.state, 'empty');
  assert.equal(map.topics.length, 0);
  assert.equal((await readExpertiseMap(viewerB, 'KORCA')).state, 'empty');
  assert.equal(f.queued.length, 0);
});

test('page: once the build has rows the viewer check starts automatically and the map fills in', async (t) => {
  const f = mapFixture(t);
  revalidationClient(t, { visibleKeys: ['KORCA-1'] });
  await store.ensureIndexState({ ...ids, computedAs: 'app' });
  const at = new Date().toISOString();
  await store.saveIndexCursor({
    ...ids, generation: 0, token: null, lastKey: null, pages: 1, issues: 1, terminal: true,
    expiresAt: at, completedAt: at, fullSweepCompletedAt: at,
  });
  const key = store.indexTopicKey({ ...ids, label: 'korca-topic-redis' });
  await store.upsertIndexTopics([{
    topicKey: key, ...ids, label: 'korca-topic-redis', topic: 'redis',
    computedAs: 'app', source: 'jira-rest', generation: 1,
  }]);
  const one = issueEvidence(1, 'acct-a');
  await store.upsertIndexEvidence([{
    ...ids, topicKey: key, kind: 'resolved-issue', evidenceId: one.evidence.id, accountId: 'acct-a',
    issueKey: 'KORCA-1', refKey: 'KORCA-1', input: { evidence: one.evidence, rankingInput: one.input },
    computedAs: 'app', source: 'jira-rest', issueUpdatedAt: RESOLVED_AT, resolvedAt: RESOLVED_AT, generation: 1,
  }]);
  const first = await readExpertiseMap(viewerA, 'KORCA');
  assert.equal(first.state, 'checking', 'no snapshot yet: the check the read enqueued is running');
  const checks = f.queued.filter(({ body }) => body.kind === 'viewer-check');
  assert.equal(checks.length, 1, 'the viewer check started with no button press');
  assert.equal(checks[0].body.viewerAccountId, viewerA.accountId);
  assert.equal(f.queued.filter(({ body }) => body.kind === 'index-run').length, 0, 'no rebuild for an indexed project');
  const done = await consumeExpertiseScan(f.queued[0]);
  assert.equal(done.outcome, 'ok');
  const map = await readExpertiseMap(viewerA, 'KORCA');
  assert.equal(map.state, 'done');
  assert.deepEqual(map.topics.map((row) => row.topic), ['redis']);
});

test('page: a refused auto-build shows the plain reason and the one fallback button state', async (t) => {
  const f = mapFixture(t);
  revalidationClient(t, {});
  t.mock.method(Queue.prototype, 'push', async () => { throw new Error('queue down'); });
  const map = await readExpertiseMap(viewerA, 'KORCA');
  assert.equal(map.state, 'build-failed');
  assert.equal(map.message, 'Korca could not start building the map for this project.');
  assert.equal(f.queued.length, 0);
});

test('page: a fresh hourly stamp with no run yet keeps showing progress, a stalled one falls back', async (t) => {
  const f = mapFixture(t);
  revalidationClient(t, {});
  await store.ensureIndexState({ ...ids, computedAs: 'app' });
  f.db.prepare('UPDATE expertise_index_state SET last_auto_build_at = ?')
    .run(new Date(Date.now() - 10 * 60 * 1000).toISOString());
  const stalled = await readExpertiseMap(viewerA, 'KORCA');
  assert.equal(stalled.state, 'build-failed');
  assert.equal(stalled.message, AUTO_BUILD_LIMIT_MESSAGE);
  assert.equal(f.queued.length, 0);
  f.db.prepare('UPDATE expertise_index_state SET last_auto_build_at = ?')
    .run(new Date().toISOString());
  assert.equal((await readExpertiseMap(viewerA, 'KORCA')).state, 'building');
  assert.equal(f.queued.length, 0);
});

test('fallback: Build the map now enqueues through the same hourly gate and reports refusals plainly', async (t) => {
  const f = mapFixture(t);
  const now = clock();
  const receipt = await buildExpertiseMapNow({ viewer: viewerA, projectKey: 'KORCA', now });
  assert.deepEqual(receipt, { ok: true, queued: true, code: 'QUEUED' });
  assert.equal(f.queued.length, 1);
  const state = await store.loadIndexState('install-1', 'KORCA');
  assert.equal(state.lastActorAccountId, viewerA.accountId);
  const again = await buildExpertiseMapNow({ viewer: viewerA, projectKey: 'KORCA', now });
  assert.equal(again.ok, false);
  assert.equal(again.message, AUTO_BUILD_LIMIT_MESSAGE);
  assert.equal(f.queued.length, 1);
  const bad = await buildExpertiseMapNow({ viewer: { ...viewerA, accountId: undefined }, projectKey: 'KORCA', now });
  assert.equal(bad.ok, false);
});

test('toolbar: Rebuild stays admin-only and is refused for a non-admin even past the gate', async (t) => {
  const f = mapFixture(t);
  const { rebuildExpertiseIndex } = await import('./expertiseIndex.js');
  t.mock.method(api, 'asUser', () => ({
    requestJira: async () => ({ ok: true, json: async () => ({ permissions: { ADMINISTER: { havePermission: false } } }) }),
  }));
  const refused = await rebuildExpertiseIndex({ viewer: viewerA, projectKey: 'KORCA' });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'NOT_ADMIN');
  assert.equal(f.queued.length, 0);
});

async function seedOneTopicRow() {
  const key = store.indexTopicKey({ ...ids, label: 'korca-topic-redis' });
  await store.upsertIndexTopics([{
    topicKey: key, ...ids, label: 'korca-topic-redis', topic: 'redis',
    computedAs: 'app', source: 'jira-rest', generation: 1,
  }]);
  const one = issueEvidence(1, 'acct-a');
  await store.upsertIndexEvidence([{
    ...ids, topicKey: key, kind: 'resolved-issue', evidenceId: one.evidence.id, accountId: 'acct-a',
    issueKey: 'KORCA-1', refKey: 'KORCA-1', input: { evidence: one.evidence, rankingInput: one.input },
    computedAs: 'app', source: 'jira-rest', issueUpdatedAt: RESOLVED_AT, resolvedAt: RESOLVED_AT, generation: 1,
  }]);
}

test('review 1: building progress never exposes the asApp issue count', async (t) => {
  mapFixture(t);
  const calls = revalidationClient(t, { visibleKeys: [] });
  await store.ensureIndexState({ ...ids, computedAs: 'app' });
  await store.startIndexPass({ ...ids, resume: false, computedAs: 'app' });
  await store.saveIndexCursor({
    ...ids, generation: 1, token: 'page-2', lastKey: 'KORCA-100', pages: 1, issues: 100,
    terminal: false, expiresAt: new Date(Date.now() + 600000).toISOString(), completedAt: null,
  });
  const map = await readExpertiseMap(viewerA, 'KORCA');
  assert.equal(map.state, 'building');
  assert.equal(map.buildIssues, undefined);
  const poll = await readExpertiseMap(viewerA, 'KORCA', { statusOnly: true });
  assert.equal(poll.buildIssues, undefined);
  assert.equal(calls.jql.length, 0);
});

test('review 2a: an unfinished first build is building, never done/complete', async (t) => {
  const f = mapFixture(t);
  revalidationClient(t, { visibleKeys: ['KORCA-1'] });
  await store.ensureIndexState({ ...ids, computedAs: 'app' });
  await store.startIndexPass({ ...ids, resume: false, computedAs: 'app' });
  await seedOneTopicRow();
  const map = await readExpertiseMap(viewerA, 'KORCA');
  assert.equal(map.state, 'building', 'one raw topic is not a completed initial sweep');
  assert.notEqual(map.coverage, 'complete');
  assert.equal(f.queued.filter(({ body }) => body.kind === 'viewer-check').length, 0);
});

test('review 2b: a topic written by a created-issue event does not suppress the first-open backfill', async (t) => {
  const f = mapFixture(t);
  revalidationClient(t, {});
  await store.bumpIndexGenerationForEvent({ ...ids, computedAs: 'app' });
  const key = store.indexTopicKey({ ...ids, label: 'korca-topic-redis' });
  await store.upsertIndexTopics([{
    topicKey: key, ...ids, label: 'korca-topic-redis', topic: 'redis',
    computedAs: 'app', source: 'jira-event', generation: 1,
  }]);
  const map = await readExpertiseMap(viewerA, 'KORCA');
  assert.equal(map.state, 'building');
  assert.equal(f.queued.filter(({ body }) => body.kind === 'index-run').length, 1, 'the backfill still enqueues');
  assert.equal(f.queued.filter(({ body }) => body.kind === 'viewer-check').length, 0);
});

test('review 3: a transient search failure re-queues; a dead build shows failed and the fallback restarts it', async (t) => {
  const f = mapFixture(t);
  revalidationClient(t, {});
  await store.ensureIndexState({ ...ids, computedAs: 'app' });
  t.mock.method(api, 'asApp', () => ({
    requestJira: async (path) => (path.value.includes('/status')
      ? { ok: true, json: async () => [{ id: 'done-id', statusCategory: { key: 'done' } }] }
      : { ok: false, status: 503 }),
  }));
  const index = await import('./expertiseIndex.js');
  const result = await index.consumeIndexRun(
    { body: index.indexRunBody({ ...ids, reason: 'scheduled' }) }, { now: clock() },
  );
  assert.equal(result.outcome, 'deferred');
  assert.equal(f.queued.length, 1, 'the failed run is re-queued, not dropped');
  assert.ok(f.queued[0].delayInSeconds >= 1);
  const dead = await index.consumeIndexRun(
    { body: index.indexRunBody({ ...ids, reason: 'scheduled', attempt: 6 }) }, { now: clock() },
  );
  assert.notEqual(dead.outcome, 'deferred');
  const read = await readExpertiseMap(viewerA, 'KORCA');
  assert.equal(read.state, 'build-failed');
  const fallback = await buildExpertiseMapNow({ viewer: viewerA, projectKey: 'KORCA', now: clock() });
  assert.equal(fallback.ok, true);
  assert.equal(fallback.code, 'QUEUED');
});

function lifecycleSite(t, { projects, doneProjects = [], listStatus = 200 }) {
  const calls = { lists: [], probes: [] };
  t.mock.method(api, 'asApp', () => ({
    requestJira: async (path, options) => {
      const value = path.value;
      if (value.includes('/rest/api/3/project/search')) {
        calls.lists.push(value);
        if (listStatus !== 200) return { ok: false, status: listStatus };
        const startAt = Number(new URL(value, 'https://x').searchParams.get('startAt')) || 0;
        const values = projects.slice(startAt, startAt + 50).map((key) => ({ key }));
        return { ok: true, status: 200, json: async () => ({ values, isLast: startAt + 50 >= projects.length }) };
      }
      if (value.includes('/search/jql')) {
        const body = JSON.parse(options.body);
        const key = /project = (\S+)/.exec(body.jql)[1];
        calls.probes.push(key);
        return { ok: true, status: 200, json: async () => ({ issues: doneProjects.includes(key) ? [{ key: `${key}-1` }] : [] }) };
      }
      return { ok: false, status: 404 };
    },
  }));
  return calls;
}

const lifecycleContext = { cloudId: 'cloud-1', installContext: 'install-1' };

test('lifecycle: installed and upgraded queue builds only for projects with Done issues', async (t) => {
  const f = mapFixture(t);
  const calls = lifecycleSite(t, { projects: ['ALPHA', 'BETA', 'GAMMA'], doneProjects: ['ALPHA', 'GAMMA'] });
  for (const eventType of ['avi:forge:installed:app', 'avi:forge:upgraded:app']) {
    f.queued.length = 0;
    f.db.prepare('UPDATE expertise_index_state SET last_auto_build_at = NULL').run();
    const result = await onAppLifecycleTrigger({ eventType }, lifecycleContext, { now: clock() });
    assert.equal(result.outcome, 'queued');
    assert.deepEqual(calls.probes.slice(-3), ['ALPHA', 'BETA', 'GAMMA']);
    const builds = f.queued.filter(({ body }) => body.kind === 'index-run');
    assert.deepEqual(builds.map(({ body }) => body.projectKey), ['ALPHA', 'GAMMA']);
  }
});

test('lifecycle: at most 20 projects are queued per event; the rest build on first open', async (t) => {
  const f = mapFixture(t);
  const projects = Array.from({ length: 25 }, (_, i) => `P${String(i).padStart(2, '0')}`);
  lifecycleSite(t, { projects, doneProjects: projects });
  const result = await onAppLifecycleTrigger({ eventType: 'avi:forge:installed:app' }, lifecycleContext, { now: clock() });
  assert.equal(result.queued, AUTO_BUILD_LIFECYCLE_PROJECT_CAP);
  assert.equal(f.queued.filter(({ body }) => body.kind === 'index-run').length, 20);
});

test('lifecycle: an already-indexed project is never re-enqueued, and a wrong event or context is skipped', async (t) => {
  const f = mapFixture(t);
  lifecycleSite(t, { projects: ['ALPHA'], doneProjects: ['ALPHA'] });
  await store.ensureIndexState({ ...ids, projectKey: 'ALPHA', computedAs: 'app' });
  await store.startIndexPass({ ...ids, projectKey: 'ALPHA', resume: false, computedAs: 'app' });
  const result = await onAppLifecycleTrigger({ eventType: 'avi:forge:installed:app' }, lifecycleContext, { now: clock() });
  assert.equal(result.queued, 0);
  assert.equal(f.queued.length, 0);
  assert.deepEqual(await onAppLifecycleTrigger({ eventType: 'avi:jira:created:issue' }, lifecycleContext),
    { outcome: 'skipped', code: 'WRONG_EVENT_TYPE' });
  assert.deepEqual(await onAppLifecycleTrigger({ eventType: 'avi:forge:installed:app' }, {}),
    { outcome: 'skipped', code: 'NO_CONTEXT' });
});

test('lifecycle: a 401 during install asks the platform for a bounded retry, then gives up cleanly', async (t) => {
  mapFixture(t);
  lifecycleSite(t, { projects: ['ALPHA'], listStatus: 401 });
  const retry = await onAppLifecycleTrigger({ eventType: 'avi:forge:installed:app' }, lifecycleContext);
  assert.equal(retry?._retry, true);
  assert.equal(retry?.retryOptions?.retryReason, 'FUNCTION_RETRY_REQUEST');
  const exhausted = await onAppLifecycleTrigger(
    { eventType: 'avi:forge:installed:app', retryContext: { retryCount: 3 } }, lifecycleContext,
  );
  assert.deepEqual(exhausted, { outcome: 'skipped', code: 'PROJECT_LIST_UNAUTHORIZED' });
});

test('consumer: a stale first-run scan body is ignored, never run', async (t) => {
  const f = mapFixture(t);
  const result = await consumeExpertiseScan({ body: { scanKey: 'old|scan', installationId: 'install-1', cloudId: 'cloud-1', projectKey: 'KORCA', viewerAccountId: viewerA.accountId } });
  assert.deepEqual(result, { outcome: 'invalid-body' });
  assert.equal(f.queued.length, 0);
});

function projectGate(t, { status = 200 } = {}) {
  const requests = [];
  const mock = t.mock.method(api, 'asUser', (...args) => {
    assert.ok(args.length === 0 || (args.length === 1 && typeof args[0] === 'string' && args[0]),
      'api.asUser is only ever called ambiently or for one named viewer');
    return { requestJira: async (path) => {
      requests.push(path.value);
      return status === 200 ? { ok: true, json: async () => ({ key: 'KORCA' }) } : { ok: false, status };
    } };
  });
  return { requests, restore: () => mock.mock.restore() };
}

async function invokeResolver(functionKey, payload, accountId) {
  const { handler } = await import('../resolvers/index.js');
  return handler({ call: { functionKey, payload }, context: {
    cloudId: 'cloud-1', extension: { project: { key: 'KORCA' } },
  } }, { installContext: 'install-1', principal: { accountId } });
}

test('resolver: readExpertiseMap ignores payload identity and answers the calling viewer only', async (t) => {
  const f = mapFixture(t);
  revalidationClient(t, {});
  const { requests } = projectGate(t);
  const a = await invokeResolver('readExpertiseMap', { viewerAccountId: 'attacker', projectKey: 'OTHER' }, viewerA.accountId);
  assert.equal(a.state, 'building', 'the context project, not the payload project');
  assert.deepEqual(requests, ['/rest/api/3/project/KORCA']);
  assert.equal(f.queued.filter(({ body }) => body.kind === 'index-run' && body.projectKey === 'KORCA').length, 1);
  assert.equal(f.queued.filter(({ body }) => body.projectKey === 'OTHER').length, 0);
});

test('resolver: buildExpertiseMapNow uses the context identity and project only', async (t) => {
  const f = mapFixture(t);
  projectGate(t);
  const receipt = await invokeResolver('buildExpertiseMapNow', { projectKey: 'OTHER', accountId: 'attacker' }, viewerA.accountId);
  assert.equal(receipt.ok, true);
  assert.equal(f.queued.length, 1);
  assert.equal(f.queued[0].body.projectKey, 'KORCA');
  const state = await store.loadIndexState('install-1', 'KORCA');
  assert.equal(state.lastActorAccountId, viewerA.accountId);
});

test('page: a cached result never outlives project access, and untrusted contexts read safely', async (t) => {
  mapFixture(t);
  const gate = projectGate(t);
  gate.restore();
  projectGate(t, { status: 403 });
  assert.equal((await readExpertiseMap(viewerB, 'KORCA')).state, 'no-access');
  const untrusted = await readExpertiseMap({ ...viewerA, accountId: '-1' }, 'KORCA');
  assert.equal(untrusted.state, 'unavailable');
  assert.deepEqual(untrusted.topics, []);
  assert.throws(() => expertiseContext({ accountId: viewerA.accountId, installContext: 'install-1', cloudId: 'cloud-1' }), /UNAVAILABLE/);
});

async function seedCheckedSnapshot(db) {
  await store.ensureIndexState({ ...ids, computedAs: 'app' });
  const at = new Date().toISOString();
  db.prepare('UPDATE expertise_index_state SET terminal_reached = 1, last_full_sweep_at = ?, last_completion_at = ?').run(at, at);
  const key = store.indexTopicKey({ ...ids, label: 'korca-topic-redis' });
  const one = issueEvidence(1, 'acct-a');
  await store.upsertIndexTopics([{
    topicKey: key, ...ids, label: 'korca-topic-redis', topic: 'redis',
    computedAs: 'app', source: 'jira-rest', generation: 1,
  }]);
  const reserved = await store.reserveCheckRun({ ...ids, viewerAccountId: viewerA.accountId, computedAs: `user:${viewerA.accountId}` });
  await store.stampChecked([{
    ...ids, viewerAccountId: viewerA.accountId, runId: reserved.runId, topicKey: key,
    evidenceId: one.evidence.id, kind: 'resolved-issue', issueKey: 'KORCA-1',
    issueCreatedAt: '2026-11-10T00:00:00.000Z', checkedAt: new Date().toISOString(),
    input: { evidence: one.evidence, rankingInput: one.input },
  }]);
  await store.publishCheckRun({ runId: reserved.runId, checkedCount: 1 });
}

async function seedTrackOutcome(issueKey, rank) {
  await store.recordOutcome({
    ...ids, issueKey, issueId: `9${issueKey.split('-')[1]}`, changelogId: `cl-${issueKey}`,
    resolverAccountId: 'acct-a', resolvedAt: RESOLVED_AT,
    suggestedTop1: 'acct-a', suggestedTop3: ['acct-a', 'acct-b'],
    resolverRank: rank, matchTop1: rank === 1, matchTop3: rank !== null && rank <= 3,
    approvedAccountId: null, rankingVersion: 'rank-v5',
  });
}

test('read: the track record counts only viewer-visible resolved issues', async (t) => {
  const f = mapFixture(t);
  await seedTrackOutcome('KORCA-90', 1);
  await seedTrackOutcome('KORCA-91', 2);
  await seedTrackOutcome('KORCA-92', null);
  await seedCheckedSnapshot(f.db);
  const calls = revalidationClient(t, { visibleKeys: ['KORCA-1', 'KORCA-90', 'KORCA-91'] });
  const map = await readExpertiseMap(viewerA, 'KORCA');
  assert.equal(map.state, 'done');
  assert.deepEqual(map.trackRecord, { total: 2, top1: 1, top3: 2, capped: false });
  assert.equal(calls.jql.length, 2);
});

test('read: a failed track-record visibility check hides the counts, never the map', async (t) => {
  const f = mapFixture(t);
  await seedTrackOutcome('KORCA-90', 1);
  await seedCheckedSnapshot(f.db);
  revalidationClient(t, { visibleKeys: ['KORCA-1', 'KORCA-90'] });
  const inner = api.asUser;
  t.mock.method(api, 'asUser', () => {
    const client = inner();
    return { ...client, requestJira: async (path, options) => {
      if (path.value.includes('/search/jql') && JSON.parse(options.body).jql.includes('KORCA-90')) {
        return { ok: false, status: 503 };
      }
      return client.requestJira(path, options);
    } };
  });
  const map = await readExpertiseMap(viewerA, 'KORCA');
  assert.equal(map.state, 'done');
  assert.equal(map.topics.length, 1);
  assert.equal(map.trackRecord, null);
});

test('read: without outcomes the map shows no track record and makes no extra JQL read', async (t) => {
  const f = mapFixture(t);
  await seedCheckedSnapshot(f.db);
  const calls = revalidationClient(t, { visibleKeys: ['KORCA-1'] });
  const map = await readExpertiseMap(viewerA, 'KORCA');
  assert.equal(map.state, 'done');
  assert.equal(map.trackRecord, null);
  assert.equal(calls.jql.length, 1);
});

test('toolbar: Check again / Refresh / Rebuild are hidden until an index exists; Rebuild is admin-only', async () => {
  const fs = await import('node:fs');
  const source = fs.readFileSync(new URL('../frontend/ExpertiseMap.jsx', import.meta.url), 'utf8');
  const line = source.split('\n').find((l) => l.includes('const hasIndex ='));
  assert.ok(line, 'the toolbar gate exists');
  const hasIndexFor = new Function('map', `${line.trim()} return hasIndex;`);
  for (const state of ['building', 'empty', 'build-failed']) {
    assert.equal(hasIndexFor({ state }), false, `${state} hides every start action`);
  }
  for (const state of ['checking', 'done', 'unavailable', 'no-access']) {
    assert.equal(hasIndexFor({ state }), true, `${state} keeps the toolbar`);
  }
  assert.ok(source.includes("{hasIndex ? <Button appearance=\"primary\" isDisabled={busy || awaiting} onClick={check}>Check again</Button> : null}"));
  assert.ok(source.includes('{hasIndex ? <Button isDisabled={busy} onClick={refresh}>Refresh</Button> : null}'));
  assert.ok(source.includes('{hasIndex && admin ? <Button isDisabled={busy} onClick={rebuildIndex}>Rebuild index</Button> : null}'));
  assert.ok(!source.includes('Run first-run scan'));
  assert.ok(!source.includes('runExpertiseScan'));
  assert.ok(!source.includes('Nothing to check yet'));
  assert.ok(!source.includes('shared expertise index'));
  const fallbackCount = (source.match(/Build the map now/g) || []).length;
  assert.equal(fallbackCount, 1);
  const failedBranch = source.slice(source.indexOf("if (map.state === 'build-failed')"), source.indexOf('// The access check is running'));
  assert.ok(failedBranch.includes('Build the map now'));
});

test('states: building shows no issue count, empty is the plain learn-from-resolved-issues copy', async () => {
  const fs = await import('node:fs');
  const source = fs.readFileSync(new URL('../frontend/ExpertiseMap.jsx', import.meta.url), 'utf8');
  const emptyLine = source.split('\n').find((l) => l.includes('const EMPTY_MAP_TEXT ='));
  const text = new Function(`${emptyLine.trim()} return EMPTY_MAP_TEXT;`)();
  assert.equal(text, 'Korca learns from resolved issues: label resolved issues with korca-topic-<name>, and the map fills in automatically.');
  const buildingBranch = source.slice(source.indexOf("if (map.state === 'building')"), source.indexOf("if (map.state === 'empty')"));
  assert.ok(buildingBranch.includes('Building the expertise map'));
  assert.ok(!buildingBranch.includes('issues read'), 'no raw issue count in the building copy');
  assert.ok(!buildingBranch.includes('buildIssues'));
  assert.ok(buildingBranch.includes('<Spinner'));
  const emptyBranch = source.slice(source.indexOf("if (map.state === 'empty')"), source.indexOf("if (map.state === 'build-failed')"));
  assert.ok(emptyBranch.includes('<EmptyState'));
  assert.ok(!emptyBranch.includes('<Button'));
});

test('recheck 3: a refused failure-marker write propagates so the delivery retries', async (t) => {
  const f = mapFixture(t);
  revalidationClient(t, {});
  await readExpertiseMap(viewerA, 'KORCA');
  const firstJob = f.queued.find((job) => job.body.kind === 'index-run');
  assert.ok(firstJob);
  f.queued.length = 0;
  t.mock.method(api, 'asApp', () => ({
    requestJira: async (path) => (path.value.includes('/status')
      ? { ok: true, json: async () => [{ id: 'done', statusCategory: { key: 'done' } }] }
      : { ok: false, status: 503 }),
  }));
  const { default: sql } = await import('@forge/sql');
  const prepare = sql.prepare;
  t.mock.method(sql, 'prepare', (statement) => {
    if (statement.includes('SET last_failure_code = ?')) {
      const error = new Error('SQL_RATE_LIMIT');
      error.code = 'SQL_RATE_LIMIT';
      throw error;
    }
    return prepare(statement);
  });
  const index = await import('./expertiseIndex.js');
  const logs = [];
  await assert.rejects(
    index.consumeIndexRun({ body: { ...firstJob.body, attempt: 6 } }, { now: clock(), log: (d) => logs.push(d) }),
    /SQL_RATE_LIMIT/,
    'the marker write failure reaches the queue as a retry, never an acknowledged failure',
  );
  assert.ok(logs.some((entry) => entry.code === 'BUILD_FAILURE_PERSIST_FAILED'));
});
