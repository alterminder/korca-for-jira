import test from 'node:test';
import assert from 'node:assert/strict';
import { Queue } from '@forge/events';
import * as store from './store.js';
import { defaultSettings } from './settings.js';
import {
  checkExpertiseMap, MAP_PAGE_SIZE, mapQueryParams, normalizePageSize, readExpertiseMap,
  readTopicDetail, readTopicImpact,
} from './expertise.js';
import { consumeViewerCheckRun } from './viewerChecks.js';
import { fakeIndexSql, resetRecording, selectAll } from './index-sqlite-fake.js';
import { docEvidence, issueEvidence, prEvidence, revalidationClient, RESOLVED_AT } from './recheck-fake.js';

const INSTALLATION = 'install-1';
const CLOUD = 'cloud-1';
const PROJECT = 'KORCA';
const viewerOf = (accountId) => ({
  accountId, installationId: INSTALLATION, cloudId: CLOUD, siteUrl: 'https://korca.atlassian.net',
});
const VIEWER = viewerOf('acct-viewer');
const OTHER = viewerOf('acct-other');

const dayAgo = (days) => new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
const hoursAgo = (hours) => new Date(Date.now() - hours * 3600000).toISOString();

const labelOf = (topic) => `korca-topic-${topic}`;
const keyOf = (topic) => store.indexTopicKey({ installationId: INSTALLATION, projectKey: PROJECT, label: labelOf(topic) });

const items = {
  issue(n, accountId) {
    const one = issueEvidence(n, accountId);
    return {
      kind: 'resolved-issue', evidenceId: one.evidence.id, accountId, issueKey: one.evidence.key,
      refKey: one.evidence.key, source: 'jira-rest', input: { evidence: one.evidence, rankingInput: one.input },
    };
  },
  pr(n, prId, accountId) {
    const one = prEvidence(n, prId, accountId);
    return {
      kind: 'pr-author', evidenceId: one.input.evidenceId, accountId, issueKey: one.input.issueKey,
      refKey: prId, source: 'teamwork-graph', input: { rankingInput: one.input, pr: one.pull }, pull: one.pull,
    };
  },
  doc(pageId, accountId) {
    const one = docEvidence(pageId, accountId);
    return {
      kind: 'doc-author', evidenceId: one.evidenceId, accountId, refKey: pageId,
      source: 'confluence', input: { docAuthor: one },
    };
  },
};

function checkedFixture(t, client = {}, { settings = defaultSettings() } = {}) {
  const db = fakeIndexSql(t);
  if (settings) {
    db.exec('CREATE TABLE korca_settings (installation_id TEXT PRIMARY KEY, settings_json TEXT NOT NULL,'
      + ' updated_by TEXT NOT NULL, updated_at TEXT NOT NULL)');
    db.prepare('INSERT INTO korca_settings VALUES (?, ?, ?, ?)')
      .run(INSTALLATION, JSON.stringify(settings), 'acct-admin', new Date().toISOString());
  }
  const queued = [];
  t.mock.method(Queue.prototype, 'push', async (event) => {
    queued.push(event);
    return { jobId: `queue-${queued.length}` };
  });
  const logs = [];
  t.mock.method(console, 'log', (...args) => {
    logs.push(args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))));
  });
  const calls = revalidationClient(t, client);
  return { db, queued, logs, calls };
}

const markInitialBuildComplete = async () => {
  await store.ensureIndexState({ installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, computedAs: 'app' });
  const at = new Date().toISOString();
  await store.saveIndexCursor({
    installationId: INSTALLATION, projectKey: PROJECT, generation: 0,
    token: null, lastKey: null, pages: 0, issues: 0, terminal: true,
    expiresAt: at, completedAt: at, fullSweepCompletedAt: at,
  });
};

async function seedTopic(topic, list, {
  runId, viewer = VIEWER, generation = 3, days = null, checkedAt = null,
} = {}) {
  await markInitialBuildComplete();
  const topicKey = keyOf(topic);
  await store.upsertIndexTopics([{
    topicKey, installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    label: labelOf(topic), topic, computedAs: 'app', source: 'jira-rest', generation,
  }]);
  await store.upsertIndexEvidence(list.map((item) => ({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, topicKey,
    kind: item.kind, evidenceId: item.evidenceId, accountId: item.accountId || null,
    issueKey: item.issueKey || null, refKey: item.refKey, input: item.input,
    computedAs: 'app', source: item.source, issueUpdatedAt: RESOLVED_AT, resolvedAt: RESOLVED_AT, generation,
  })));
  if (days) {
    await store.indexIssuesVisited({
      installationId: INSTALLATION, projectKey: PROJECT, generation,
      issues: Object.entries(days).map(([issueKey, createdDay]) => ({ issueKey, createdDay, updatedAt: RESOLVED_AT })),
    });
  }
  for (const item of runId ? list : []) await stamp(runId, viewer, item, topic, checkedAt, days);
  return topicKey;
}

const stamp = (runId, viewer, item, topic, checkedAt = new Date().toISOString(), days = null, stage = 'staging') => store.stampChecked([{
  installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, viewerAccountId: viewer.accountId,
  runId, topicKey: keyOf(topic), evidenceId: item.evidenceId, kind: item.kind,
  issueKey: item.issueKey || null, checkedAt,
  issueCreatedAt: item.issueKey ? days?.[item.issueKey] || null : null,
  input: item.input, stage,
}]);

const openRun = (viewer = VIEWER) => store.reserveCheckRun({
  installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
  viewerAccountId: viewer.accountId, computedAs: `user:${viewer.accountId}`,
});

const publishRun = async (runId, {
  checkedCount = 1, partial = false, cursor = null, now = new Date().toISOString(),
} = {}) => {
  const record = await store.loadCheckRun(runId);
  await store.publishCheckRun({ runId, checkedCount, partial, cursor, now });
  return store.publishCheckRows({
    installationId: INSTALLATION, projectKey: record.projectKey, viewerAccountId: record.viewerAccountId, runId,
  });
};

async function published(t, topic, list, options = {}) {
  const run = await openRun(options.viewer || VIEWER);
  await seedTopic(topic, list, { ...options, runId: run.runId });
  await publishRun(run.runId, options);
  return run;
}

const expertIds = (row) => (row?.experts || []).map((expert) => expert.accountId);
const expertsById = (row) => Object.fromEntries(expertIds(row).map((accountId, index) => [accountId, row.experts[index]]));
const setVisible = (target, keys) => {
  target.length = 0;
  target.push(...keys);
};

test('read: with no checked snapshot the page waits \u2014 no aggregates, one pass, and a second open queues no other', async (t) => {
  const f = checkedFixture(t);
  await seedTopic('redis', [items.issue(7, 'acct-a')]);
  const first = await readExpertiseMap(VIEWER, PROJECT);
  assert.equal(first.state, 'checking', 'the page waits for the pass instead of showing index-wide numbers');
  assert.deepEqual(first.topics, []);
  assert.equal(first.matched, 0);
  assert.equal(first.cards, undefined, 'no cards, no totals and no People until the viewer has a set of their own');
  assert.equal(f.queued.length, 1, 'the open asked for exactly one pass');
  assert.ok(JSON.stringify(f.queued[0].body).includes('open'));
  assert.ok(!JSON.stringify(first).includes('acct-a'), 'the waiting page leaks nothing from the shared index');
  assert.ok(!JSON.stringify(first).includes('redis'));
  const second = await readExpertiseMap(VIEWER, PROJECT);
  assert.equal(second.state, 'checking');
  assert.equal(f.queued.length, 1, 'the pass already pending is the answer to the second open');
});

test('read: a fresh snapshot is served with no new pass', async (t) => {
  const f = checkedFixture(t);
  const fresh = await published(t, 'redis', [items.issue(7, 'acct-a')]);
  const map = await readExpertiseMap(VIEWER, PROJECT);
  assert.equal(map.state, 'done');
  assert.equal(map.checkedAt, (await store.loadCheckRun(fresh.runId)).completedAt);
  assert.equal(map.refreshing, false, 'a snapshot under an hour old is current: no background churn');
  assert.equal(map.stale, false);
  assert.equal(f.queued.length, 0);
});

test('read: an hour-old snapshot stays on screen while exactly one refresh is queued', async (t) => {
  const f = checkedFixture(t);
  const run = await openRun();
  await seedTopic('redis', [items.issue(7, 'acct-a')], { runId: run.runId });
  await publishRun(run.runId, { now: hoursAgo(2) });
  const map = await readExpertiseMap(VIEWER, PROJECT);
  assert.equal(map.state, 'done', 'the hour-old set stays on screen rather than blanking');
  assert.equal(map.stale, true);
  assert.equal(map.refreshing, true, 'and the page says a pass is running');
  assert.equal(f.queued.length, 1, 'exactly one refresh per stale read');
  assert.ok(JSON.stringify(f.queued[0].body).includes('open'));
});

test('read: cards, rows and totals come from this viewer\u2019s rows \u2014 two viewers of one project never share a set', async (t) => {
  checkedFixture(t);
  const evidence = [items.issue(7, 'acct-a'), items.issue(8, 'acct-b'), items.issue(9, 'acct-c')];
  const mine = await openRun(VIEWER);
  const theirs = await openRun(OTHER);
  await seedTopic('redis', evidence);
  await stamp(mine.runId, VIEWER, evidence[0], 'redis');
  await stamp(theirs.runId, OTHER, evidence[1], 'redis');
  await publishRun(mine.runId, { checkedCount: 1 });
  await publishRun(theirs.runId, { checkedCount: 1 });

  const first = await readExpertiseMap(VIEWER, PROJECT);
  assert.deepEqual(expertIds(first.topics[0]), ['acct-a'], 'one row of one topic is the whole of this viewer\u2019s map');
  assert.equal(first.topics[0].risk, 'single-expert');
  assert.equal(first.cards.atRisk.value, '1 of 1 topics');
  assert.equal(first.cards.atRisk.hot, 0);
  assert.equal(first.matched, 1);
  assert.equal(JSON.stringify(first).includes('acct-b'), false, 'a co-worker\u2019s evidence never appears');

  const second = await readExpertiseMap(OTHER, PROJECT);
  assert.deepEqual(expertIds(second.topics[0]), ['acct-b']);
  assert.equal(JSON.stringify(second).includes('acct-a'), false);
});

const manyTopics = async (runId) => {
  for (let n = 1; n <= 25; n += 1) {
    const solo = n >= 24;
    await seedTopic(`t${String(n).padStart(2, '0')}`, solo
      ? [items.issue(100 + n, `acct-a${n}`)]
      : [items.issue(100 + n, `acct-a${n}`), items.issue(130 + n, `acct-b${n}`)], { runId });
  }
};

test('read: search, the attention filter, every sort and the page are answered server-side', async (t) => {
  const f = checkedFixture(t);
  const run = await openRun();
  await manyTopics(run.runId);
  await publishRun(run.runId, { checkedCount: 25 });

  const page1 = await readExpertiseMap(VIEWER, PROJECT, {});
  assert.equal(page1.matched, 25);
  assert.equal(page1.pages, 3);
  assert.equal(page1.page, 1);
  assert.equal(page1.pageSize, 10);
  assert.equal(page1.changed, false);
  assert.equal(page1.topics.length, MAP_PAGE_SIZE, 'default page is 10 rows, however big the set');
  assert.deepEqual([page1.from, page1.to], [1, 10]);
  assert.deepEqual(page1.topics.slice(0, 2).map((row) => row.topic), ['t24', 't25']);

  const page2 = await readExpertiseMap(VIEWER, PROJECT, { page: 2 });
  assert.equal(page2.topics.length, 10, 'page 2 is topics 11-20 at size 10');
  assert.deepEqual([page2.from, page2.to, page2.page, page2.pageSize], [11, 20, 2, 10]);
  const page3 = await readExpertiseMap(VIEWER, PROJECT, { page: 3 });
  assert.equal(page3.topics.length, 5, 'page 3 is the remainder, not a repeat');
  assert.deepEqual([page3.from, page3.to, page3.page], [21, 25, 3]);
  const deep = await readExpertiseMap(VIEWER, PROJECT, { page: 99 });
  assert.equal(deep.page, 3, 'a stale deep link clamps to the last page that exists');

  const twenty = await readExpertiseMap(VIEWER, PROJECT, { pageSize: 20 });
  assert.equal(twenty.topics.length, 20);
  assert.deepEqual([twenty.from, twenty.to, twenty.pages, twenty.pageSize], [1, 20, 2, 20]);

  const searched = await readExpertiseMap(VIEWER, PROJECT, { query: ' t24 ' });
  assert.deepEqual(searched.topics.map((row) => row.topic), ['t24']);
  assert.equal(searched.matched, 1);
  assert.equal(searched.query, 't24', 'the trimmed query comes back for the field to keep');

  const attention = await readExpertiseMap(VIEWER, PROJECT, { attention: true });
  assert.equal(attention.matched, 2);
  assert.deepEqual(attention.topics.map((row) => row.risk), ['single-expert', 'single-expert']);
  assert.equal(attention.attention, true);

  const alphabetical = await readExpertiseMap(VIEWER, PROJECT, { sort: 'topic' });
  assert.equal(alphabetical.topics[0].topic, 't01');
  assert.equal(alphabetical.topics[1].topic, 't02');
  assert.equal(expertIds(alphabetical.topics[0]).length, 2);
  assert.equal(await readExpertiseMap(VIEWER, PROJECT, { sort: 'people' }).then((m) => m.topics[0].topic), 't24',
    'fewest people first');
  const byActive = await readExpertiseMap(VIEWER, PROJECT, { sort: 'active' });
  assert.equal(byActive.sort, 'active');
  assert.equal(byActive.topics[0].topic, 't24', 'equal 30-day activity falls back to the urgency order');
  const junk = await readExpertiseMap(VIEWER, PROJECT, { sort: 'drop table', view: 'secrets', page: -4, pageSize: 999 });
  assert.deepEqual([junk.view, junk.sort, junk.page, junk.pageSize], ['topics', 'urgency', 1, 10],
    'unrecognised params fall back');

  const keys = [...f.calls.jql[0].jql.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
  assert.equal(keys.length, 18);
  assert.ok(keys.includes('KORCA-101') && !keys.includes('KORCA-109'));
  for (const body of f.calls.jql) {
    assert.ok([...body.jql.matchAll(/"([^"]+)"/g)].length <= 99, 'no re-check call is wider than one JQL page');
  }
});

test('read: people and areas pages read the stored set and spend no viewer re-check at all', async (t) => {
  const f = checkedFixture(t, { userNames: { 'acct-a24': 'Ada Nguyen', 'acct-b1': 'Bo Kim' } });
  const run = await openRun();
  await manyTopics(run.runId);
  await publishRun(run.runId, { checkedCount: 25 });

  const people = await readExpertiseMap(VIEWER, PROJECT, { view: 'people', page: 2 });
  assert.deepEqual(people.topics, []);
  assert.equal(people.matched, 48, 'every person with credit in the viewer\u2019s own set');
  assert.equal(people.people.length, MAP_PAGE_SIZE);
  assert.equal(people.pageSize, 10);
  assert.equal(people.pages, 5);
  assert.deepEqual([people.from, people.to], [11, 20]);
  assert.equal(people.namesTruncated, false);
  assert.equal(people.cards.keyPerson.displayName, 'Ada Nguyen', 'Key person card resolves displayName on People view');
  const people20 = await readExpertiseMap(VIEWER, PROJECT, { view: 'people', page: 2, pageSize: 20 });
  assert.equal(people20.people.length, 20);
  assert.equal(people20.pageSize, 20);
  assert.equal(people20.pages, 3);
  assert.deepEqual([people20.from, people20.to], [21, 40]);
  const named = await readExpertiseMap(VIEWER, PROJECT, { view: 'people', query: 'ada' });
  assert.deepEqual(named.people.map((person) => person.displayName), ['Ada Nguyen']);
  const byName = await readExpertiseMap(VIEWER, PROJECT, { view: 'people', sort: 'topic' });
  assert.equal(byName.people[0].displayName, 'Ada Nguyen', 'the name search and the name order share one read');

  const areas = await readExpertiseMap(VIEWER, PROJECT, { view: 'areas' });
  assert.equal(areas.view, 'areas');
  assert.equal(areas.cards.keyPerson.displayName, 'Ada Nguyen', 'Key person card resolves displayName on Area grouping');
  assert.equal(f.calls.jql.length, 0, 'a people or areas read proves nothing, so it asks Jira for nothing');
  assert.equal(f.calls.prReads.length, 0);
  assert.equal(f.calls.cql.length, 0);
});

test('read: a revoked row is removed with no placeholder, lowers the count, says so and asks for a pass', async (t) => {
  const f = checkedFixture(t, { visibleKeys: ['KORCA-7', 'KORCA-8'] });
  const run = await openRun();
  await seedTopic('redis', [items.issue(7, 'acct-a'), items.issue(8, 'acct-b')], { runId: run.runId });
  await seedTopic('billing', [items.issue(9, 'acct-c')], { runId: run.runId });
  await publishRun(run.runId, { checkedCount: 2 });

  const map = await readExpertiseMap(VIEWER, PROJECT, {});
  assert.equal(map.state, 'done');
  assert.deepEqual(map.topics.map((row) => row.topic), ['redis']);
  assert.equal(JSON.stringify(map.topics).includes('billing'), false, 'the gone topic leaves no empty row behind');
  assert.equal(JSON.stringify(map.topics).includes('acct-c'), false);
  assert.equal(map.changed, true, 'the page says results moved since the check');
  assert.equal(map.matched, 1, 'the count follows the proven rows instead of leaving a hole in it');
  assert.equal(map.recheckLimited, 0);
  assert.equal(map.cards.atRisk.total, 1, 'the cards count the same topics the table pages');
  assert.deepEqual([map.from, map.to, map.matched], [1, 1, 1], 'one set, one count');
  assert.equal(f.queued.length, 1, 'a read that found a gone row asks for a fresh pass now');
  assert.ok(JSON.stringify(f.queued[0].body).includes('changed'));
  const again = await readExpertiseMap(VIEWER, PROJECT, {});
  assert.equal(again.refreshing, true);
  assert.equal(f.queued.length, 1, 'the pass already running is not queued twice');
});

test('read: a topic wider than one re-check call stays hidden and is counted as beyond budget', async (t) => {
  const f = checkedFixture(t);
  const run = await openRun();
  const wide = Array.from({ length: 100 }, (_, index) => items.issue(200 + index, `acct-w${index}`));
  await seedTopic('wide', wide, { runId: run.runId });
  await seedTopic('narrow', [items.issue(300, 'acct-n')], { runId: run.runId });
  await publishRun(run.runId, { checkedCount: 2 });
  const map = await readExpertiseMap(VIEWER, PROJECT, {});
  assert.equal(map.state, 'done');
  assert.deepEqual(map.topics.map((row) => row.topic), ['narrow'], 'an unprovable row is not a shown row');
  assert.equal(JSON.stringify(map.topics).includes('acct-w1'), false);
  assert.equal(map.recheckLimited, 1);
  assert.equal(map.matched, 1);
  assert.equal(map.truncated, true);
  assert.equal(map.changed, false);
  assert.equal(f.queued.length, 0, 'page-budget cap must not loop background refreshes');
  assert.equal(f.calls.jql.length, 1, 'the over-cap topic is dropped before any call is spent on it');
  assert.ok(f.calls.jql[0].jql.includes('KORCA-300'));
});

test('read: a hidden PR or runbook earns no credit, no count and no name \u2014 and earns them back when visible', async (t) => {
  const stub = {
    pullsByIssueId: {}, creatorsByPrId: {}, visiblePages: ['601'],
    pagesById: { 601: { title: 'Runbook 601' } },
    authorshipByPage: { 601: { creatorAccountIds: ['acct-c'], contributorAccountIds: [] } },
  };
  const f = checkedFixture(t, stub);
  const run = await openRun();
  const issue = items.issue(7, 'acct-a');
  const pr = items.pr(7, 'pr-7', 'acct-b');
  stub.pullsByIssueId['10007'] = [pr.pull];
  stub.creatorsByPrId['pr-7'] = ['acct-b'];
  await seedTopic('redis', [issue, pr, items.doc('601', 'acct-c')], { runId: run.runId });
  await publishRun(run.runId, { checkedCount: 3 });

  const proven = await readExpertiseMap(VIEWER, PROJECT, {});
  assert.deepEqual(expertIds(proven.topics[0]).slice().sort(), ['acct-a', 'acct-b', 'acct-c']);
  assert.deepEqual(expertsById(proven.topics[0])['acct-b'].counts, { issues: 0, prs: 1, docs: 0 });
  assert.deepEqual(expertsById(proven.topics[0])['acct-c'].counts, { issues: 0, prs: 0, docs: 1 });
  assert.equal(proven.changed, false);

  delete stub.creatorsByPrId['pr-7'];
  stub.visiblePages.length = 0;
  const lost = await readExpertiseMap(VIEWER, PROJECT, {});
  assert.deepEqual(expertIds(lost.topics[0]), ['acct-a'], 'only the evidence this read proved is credited');
  assert.equal(JSON.stringify(lost.topics).includes('acct-b'), false, 'no name, no avatar, no zero-score row');
  assert.equal(JSON.stringify(lost.topics).includes('acct-c'), false);
  assert.deepEqual(lost.topics[0].experts[0].counts, { issues: 1, prs: 0, docs: 0 });
  assert.equal(lost.changed, true, 'part of the row went away, so the snapshot is behind');
  assert.equal(lost.cards.atRisk.total, 1, 'the topic is still counted once, on its proven evidence');
  assert.equal(f.calls.prReads.length > 0, true, 'the PR was re-read as this viewer, not taken on trust');
});

test('evidence: a PR is credited to its author, never to the resolver of its issue', async (t) => {
  const stub = { pullsByIssueId: {}, creatorsByPrId: {} };
  const f = checkedFixture(t, stub);
  const run = await openRun();
  const list = [
    items.issue(81, 'acct-e'), items.issue(82, 'acct-e'), items.issue(83, 'acct-e'),
    items.pr(81, 'pr-33', 'acct-e'), items.pr(82, 'pr-34', 'acct-e'), items.pr(83, 'pr-35', 'acct-e'),
    items.pr(81, 'pr-1', 'acct-d'),
  ];
  for (const n of [81, 82, 83]) {
    stub.pullsByIssueId[`100${n}`] = list.filter((item) => item.kind === 'pr-author' && item.issueKey === `KORCA-${n}`)
      .map((item) => item.pull);
  }
  Object.assign(stub.creatorsByPrId, { 'pr-33': ['acct-e'], 'pr-34': ['acct-e'], 'pr-35': ['acct-e'], 'pr-1': ['acct-d'] });
  await seedTopic('pr-credit-author', list, { runId: run.runId });
  await publishRun(run.runId, { checkedCount: 7 });

  const row = (await readExpertiseMap(VIEWER, PROJECT, {})).topics[0];
  const e = expertsById(row)['acct-e'];
  assert.deepEqual(e.counts, { issues: 3, prs: 3, docs: 0 }, 'three resolutions and the three PRs E wrote, no more');
  const counted = Object.fromEntries(e.pulls.map((pr) => [pr.id, pr.counted]));
  assert.deepEqual(counted, { 'pr-33': true, 'pr-34': true, 'pr-35': true, 'pr-1': false },
    "PR 1 shows as context on E's row: linked to a resolved issue, but not written by E");
  const d = expertsById(row)['acct-d'];
  assert.deepEqual(d.counts, { issues: 0, prs: 1, docs: 0 }, 'D is credited for the PR D wrote, never for E\u2019s issue');
  assert.deepEqual(Object.fromEntries(d.pulls.map((pr) => [pr.id, pr.counted])), { 'pr-33': false, 'pr-1': true });
  assert.equal(e.evidence.filter((item) => item.key === 'KORCA-81').length, 1, 'an issue is E\u2019s evidence once');
  assert.equal(row.busFactor, 2);
});

test('evidence: a resolved issue without a pull request still counts as a resolution', async (t) => {
  const stub = { pullsByIssueId: {}, creatorsByPrId: {}, pagesById: { 707: { title: 'Runbook 707' } }, authorshipByPage: {} };
  const f = checkedFixture(t, stub);
  const run = await openRun();
  const list = [
    items.issue(13, 'acct-e'), items.issue(18, 'acct-e'), items.issue(26, 'acct-e'), items.issue(168, 'acct-e'),
    items.pr(13, 'pr-16', 'acct-e'), items.pr(18, 'pr-18', 'acct-e'), items.pr(26, 'pr-26', 'acct-e'),
    items.doc('707', 'acct-e'),
  ];
  for (const [n, pr] of [['13', 'pr-16'], ['18', 'pr-18'], ['26', 'pr-26']]) {
    stub.pullsByIssueId[`100${n}`] = [list.find((item) => item.refKey === pr).pull];
    stub.creatorsByPrId[pr] = ['acct-e'];
  }
  stub.authorshipByPage['707'] = { creatorAccountIds: ['acct-e'], contributorAccountIds: [] };
  await seedTopic('pr-credit-mixed', list, { runId: run.runId });
  await publishRun(run.runId, { checkedCount: 8 });

  const row = (await readExpertiseMap(VIEWER, PROJECT, {})).topics[0];
  assert.deepEqual(expertsById(row)['acct-e'].counts, { issues: 4, prs: 3, docs: 1 },
    'the issue with no pull request still counts as a resolution');
  assert.deepEqual(expertsById(row)['acct-e'].pulls.map((pr) => pr.counted), [true, true, true]);
});

test('read: no assignability read is spent \u2014 the accounts a topic proved are its own allowlist', async (t) => {
  const f = checkedFixture(t, {
    pagesById: { 601: { title: 'Runbook 601' } },
    authorshipByPage: { 601: { creatorAccountIds: ['acct-c'], contributorAccountIds: [] } },
  });
  const run = await openRun();
  await seedTopic('redis', [items.issue(7, 'acct-a'), items.doc('601', 'acct-c')], { runId: run.runId });
  await publishRun(run.runId, { checkedCount: 2 });
  const map = await readExpertiseMap(VIEWER, PROJECT, {});
  assert.deepEqual(expertIds(map.topics[0]).slice().sort(), ['acct-a', 'acct-c'],
    'a doc-only author keeps credit without a fresh assignability check');
  assert.equal(f.calls.assignable.length, 0);
  assert.equal(f.calls.jql.length, 1);
});

test('read: Active (30 d), Most active sort and Fragile hot count come from the frozen check day', async (t) => {
  const f = checkedFixture(t);
  const run = await openRun();
  await seedTopic('redis', [items.issue(7, 'acct-a')], {
    runId: run.runId, days: { 'KORCA-7': dayAgo(5), 'KORCA-8': dayAgo(90) },
  });
  await seedTopic('billing', [items.issue(8, 'acct-b')], { runId: run.runId });
  await publishRun(run.runId, { checkedCount: 2 });
  resetRecording(f.db);
  const map = await readExpertiseMap(VIEWER, PROJECT, { sort: 'active' });
  assert.deepEqual(map.topics.map((row) => [row.topic, row.recentIssues]), [['redis', 1], ['billing', 0]],
    'Most active (30 d) sorts server-side by recentIssues descending');
  assert.equal(map.cards.atRisk.hot, 0, 'one owner with one recent issue is fragile, not hot');
  assert.equal(f.db.__calls.statements.some((text) => text.includes('expertise_index_issues')), false,
    'the day is read off the checked row, so the membership table is never consulted again');
  f.db.prepare('DELETE FROM expertise_index_issues').run();
  const after = await readExpertiseMap(VIEWER, PROJECT, { sort: 'active' });
  assert.deepEqual(after.topics.map((row) => [row.topic, row.recentIssues]), [['redis', 1], ['billing', 0]],
    'and a sweep of the index cannot move the number the viewer was already shown');
});

test('read: Most active (30 d) sort orders by rolling 30-day count and shares the window with the Fragile card', async (t) => {
  checkedFixture(t);
  const run = await openRun();
  await seedTopic('shared-busy', [
    items.issue(1, 'acct-a'), items.issue(2, 'acct-b'), items.issue(3, 'acct-a'), items.issue(4, 'acct-b'),
  ], {
    runId: run.runId,
    days: { 'KORCA-1': dayAgo(2), 'KORCA-2': dayAgo(4), 'KORCA-3': dayAgo(10), 'KORCA-4': dayAgo(20) },
  });
  await seedTopic('redis', [items.issue(7, 'acct-a'), items.issue(8, 'acct-a'), items.issue(9, 'acct-a')], {
    runId: run.runId, days: { 'KORCA-7': dayAgo(1), 'KORCA-8': dayAgo(15), 'KORCA-9': dayAgo(28) },
  });
  await seedTopic('ledger', [items.issue(11, 'acct-b'), items.issue(12, 'acct-b'), items.issue(13, 'acct-b')], {
    runId: run.runId, days: { 'KORCA-11': dayAgo(5), 'KORCA-12': dayAgo(25), 'KORCA-13': dayAgo(90) },
  });
  await publishRun(run.runId, { checkedCount: 3 });
  const map = await readExpertiseMap(VIEWER, PROJECT, { sort: 'active' });
  assert.deepEqual(
    map.topics.map((row) => [row.topic, row.recentIssues]),
    [['shared-busy', 4], ['redis', 3], ['ledger', 2]],
    'Most active sorts strictly by recentIssues descending over the rolling 30-day window',
  );
  assert.equal(map.cards.atRisk.hot, 1, 'only the fragile topic with 3+ recent issues is hot');
  assert.equal(map.cards.atRisk.subline, '1 hot \u00b7 3+ new in 30 days');
});

test('read: an issue the index has no created day for earns no 30-day activity credit', async (t) => {
  checkedFixture(t);
  const run = await openRun();
  await seedTopic('solo', [items.issue(7, 'acct-a')], { runId: run.runId });
  await publishRun(run.runId, { checkedCount: 1 });
  const map = await readExpertiseMap(VIEWER, PROJECT, {});
  assert.equal(map.topics[0].risk, 'single-expert', 'one owner, so the card would count it if the work were recent');
  assert.equal(map.topics[0].recentIssues, 0);
  assert.equal(map.cards.atRisk.hot, 0);
});

test('read: a swept index row still renders from the checked row it was proved with', async (t) => {
  const f = checkedFixture(t);
  const run = await openRun();
  await manyTopics(run.runId);
  await stamp(run.runId, VIEWER, items.issue(999, 'acct-orphan'), 't01');
  await publishRun(run.runId, { checkedCount: 7, partial: true });
  const map = await readExpertiseMap(VIEWER, PROJECT, { page: 3 });
  assert.deepEqual(expertIds(map.topics.find((row) => row.topic === 't01')), ['acct-a1', 'acct-b1', 'acct-orphan'],
    'the checked row carries the evidence it was proved with, so an index sweep cannot erase credit');
  assert.ok(f.calls.jql[0].jql.includes('KORCA-999'), 'and the read re-proves it like every other row of the set');
});

test('read: a partial pass says how far it got, never complete', async (t) => {
  const f = checkedFixture(t);
  const run = await openRun();
  await manyTopics(run.runId);
  await publishRun(run.runId, { checkedCount: 7, partial: true, cursor: { topicAfter: 't07' } });
  const map = await readExpertiseMap(VIEWER, PROJECT, {});
  assert.equal(map.partial, true);
  assert.equal(map.coverage, 'topics', 'the pass stopped before the last topic, which is what the line says');
  assert.equal(map.checkedTopics, 7, 'the page says "checked 7 of your topics", never "complete"');
  assert.equal(map.topicsCovered, map.matched, 'and the number it says is the set the table pages');
  assert.equal(map.legacy, undefined, 'a checked map is not the labelled first-run scan');
  assert.equal(map.rankingVersion, 'rank-v5');
  assert.ok(!map.sources.includes('settings could not be read'));
});

test('read: a pass that reached every topic never claims it covered only some', async (t) => {
  checkedFixture(t);
  const run = await openRun();
  await seedTopic('redis', [items.issue(7, 'acct-a'), items.issue(8, 'acct-b')], { runId: run.runId });
  await seedTopic('billing', [items.issue(9, 'acct-c')], { runId: run.runId });
  await publishRun(run.runId, { checkedCount: 2, partial: true });
  const map = await readExpertiseMap(VIEWER, PROJECT, {});
  assert.equal(map.partial, true, 'the pass was still told incomplete');
  assert.equal(map.coverage, 'sources');
  assert.equal(map.topicsCovered, 2);
  assert.equal(map.matched, 2, 'the table counts the same two topics');
  assert.equal(map.cards.atRisk.total, 2, 'the cards denominator too');
});

test('read: a pass still running never replaces the published snapshot and the page says it is refreshing', async (t) => {
  const f = checkedFixture(t);
  const first = await published(t, 'redis', [items.issue(7, 'acct-a'), items.issue(8, 'acct-b')]);
  const next = await openRun();
  await stamp(next.runId, VIEWER, items.issue(7, 'acct-a'), 'redis');
  const map = await readExpertiseMap(VIEWER, PROJECT, {});
  assert.equal(map.state, 'done');
  assert.equal(map.refreshing, true);
  assert.equal(map.checkedAt, (await store.loadCheckRun(first.runId)).completedAt,
    '"Checked for you at" names the published pass, not the running one');
  assert.equal(expertIds(map.topics[0]).length, 2,
    'a row the running pass has not reached yet stays in force until it completes and sweeps');
  assert.equal(f.queued.length, 0, 'a read never queues a second pass behind a running one');
  const rows = selectAll(f.db, 'expertise_checks');
  assert.deepEqual(rows.map((row) => `${row.stage}:${row.run_id === next.runId ? 'running' : 'published'}`).sort(),
    ['published:published', 'published:published', 'staging:running'],
    'the running pass writes its own generation; nothing published is swept or rewritten mid-pass');
});

test('check: "Check again" queues whatever the snapshot\u2019s age and never twice for one viewer', async (t) => {
  const f = checkedFixture(t);
  const run = await published(t, 'redis', [items.issue(7, 'acct-a')]);
  const receipt = await checkExpertiseMap(VIEWER, PROJECT);
  assert.equal(receipt.state, 'checking');
  assert.equal(receipt.publishedAt, (await store.loadCheckRun(run.runId)).completedAt,
    'the page keeps what it showed while the new pass runs');
  assert.equal(f.queued.length, 1, 'a fresh snapshot does not talk the manual ask out of it');
  assert.ok(JSON.stringify(f.queued[0].body).includes('manual'));
  assert.equal((await checkExpertiseMap(VIEWER, PROJECT)).state, 'checking');
  assert.equal(f.queued.length, 1);
  assert.equal(f.queued[0].concurrency.key, 'viewer-check|KORCA|acct-viewer', 'one pass per viewer at a time');
});

test('read: a failed settings read leaves Jira evidence only, recomputed on this read', async (t) => {
  const f = checkedFixture(t, {
    pullsByIssueId: {}, creatorsByPrId: { 'pr-7': ['acct-b'] }, pagesById: { 601: { title: 'Runbook 601' } },
  }, { settings: null });
  const run = await openRun();
  const pr = items.pr(7, 'pr-7', 'acct-b');
  await seedTopic('redis', [items.issue(7, 'acct-a'), pr, items.doc('601', 'acct-c')], { runId: run.runId });
  await publishRun(run.runId, { checkedCount: 3 });
  const map = await readExpertiseMap(VIEWER, PROJECT, {});
  assert.equal(map.state, 'done', 'the page still works: Jira evidence is always on');
  assert.equal(map.sources, 'Korca settings could not be read; showing Jira evidence only.');
  assert.deepEqual(expertIds(map.topics[0]), ['acct-a'], 'the stored PR and runbook rows contribute nothing');
  assert.equal(JSON.stringify(map.topics).includes('acct-b'), false);
  assert.equal(JSON.stringify(map.topics).includes('acct-c'), false);
  assert.equal(f.calls.prReads.length, 0, 'the recomputed read does not even reach for the disabled sources');
  assert.equal(f.logs.some((line) => line.includes('KORCA_SETTINGS_READ')), true);
});

test('read: the log lines a checked read leaves behind carry stage names and codes only', async (t) => {
  const stub = { pullsByIssueId: {}, creatorStatus: 500 };
  const f = checkedFixture(t, stub);
  const run = await openRun();
  const pr = items.pr(7, 'pr-7', 'acct-b');
  stub.pullsByIssueId['10007'] = [pr.pull];
  await seedTopic('redis', [items.issue(7, 'acct-a'), pr], { runId: run.runId });
  await publishRun(run.runId, { checkedCount: 2 });
  const map = await readExpertiseMap(VIEWER, PROJECT, {});
  assert.deepEqual(expertIds(map.topics[0]), ['acct-a'], 'a failed PR re-read drops that source only');
  const timed = f.logs.filter((line) => line[0] === 'KORCA_EXPERTISE_TIMINGS');
  assert.equal(timed.length, 1, 'one timing line per read, so a warm reload is diagnosable');
  const payload = JSON.parse(timed[0][1]);
  assert.equal(payload.projectKey, PROJECT);
  assert.equal(payload.view, 'topics');
  assert.ok(payload.stages.total >= 0);
  assert.ok(payload.stages['page-recheck'] >= 0);
  for (const line of f.logs) {
    const text = line.join(' ');
    assert.ok(!/acct-|KORCA-\d|@|[Bb]earer|token|nonce/.test(text), `ids and secrets never reach the log: "${text.slice(0, 90)}"`);
  }
});

test('detail: the topic modal proves the topic again on open and says gone when its evidence went', async (t) => {
  const visible = ['KORCA-7', 'KORCA-8'];
  const f = checkedFixture(t, { visibleKeys: visible });
  const run = await openRun();
  await seedTopic('redis', [items.issue(7, 'acct-a'), items.issue(8, 'acct-b')], { runId: run.runId });
  await seedTopic('billing', [items.issue(9, 'acct-c')], { runId: run.runId });
  await publishRun(run.runId, { checkedCount: 2 });

  const detail = await readTopicDetail(VIEWER, PROJECT, keyOf('redis'));
  assert.equal(detail.state, 'done');
  assert.deepEqual(expertIds(detail.topic).slice().sort(), ['acct-a', 'acct-b']);
  assert.equal(f.calls.jql.length, 1, 'the modal re-proves on its own rather than riding the page\u2019s read');
  assert.equal(detail.truncated, false);

  setVisible(visible, ['KORCA-7']);
  const half = await readTopicDetail(VIEWER, PROJECT, keyOf('redis'));
  assert.deepEqual(expertIds(half.topic), ['acct-a']);
  assert.equal(half.changed, true);

  setVisible(visible, []);
  const gone = await readTopicDetail(VIEWER, PROJECT, keyOf('redis'));
  assert.equal(gone.state, 'gone', 'nothing left to prove: the modal shows no evidence at all');
  assert.equal(gone.topic, null);
  const never = await readTopicDetail(VIEWER, PROJECT, keyOf('billing'));
  assert.equal(never.state, 'gone', 'a topic this viewer never checked has no detail to open');
  assert.equal((await readTopicDetail(VIEWER, PROJECT, 'nope'.repeat(40))).state, 'unavailable');
});

test('impact: the person modal covers only that person\u2019s topics, proven now', async (t) => {
  const visible = ['KORCA-7', 'KORCA-8', 'KORCA-9', 'KORCA-10'];
  const f = checkedFixture(t, { visibleKeys: visible });
  const run = await openRun();
  await seedTopic('redis', [items.issue(7, 'acct-a'), items.issue(8, 'acct-b')], { runId: run.runId });
  await seedTopic('search', [items.issue(9, 'acct-a')], { runId: run.runId });
  await seedTopic('billing', [items.issue(10, 'acct-c')], { runId: run.runId });
  await publishRun(run.runId, { checkedCount: 3 });

  const impact = await readTopicImpact(VIEWER, PROJECT, 'acct-a');
  assert.equal(impact.state, 'done');
  assert.equal(impact.person.accountId, 'acct-a');
  assert.deepEqual(impact.person.topics.map((row) => row.topic).sort(), ['redis', 'search'],
    'the other topics of this project are not this person\u2019s exposure');
  assert.equal(impact.person.sole, 1, 'sole owner of search, one of two on redis');
  assert.equal(f.calls.jql.length, 1);

  setVisible(visible, ['KORCA-8', 'KORCA-9', 'KORCA-10']);
  const reduced = await readTopicImpact(VIEWER, PROJECT, 'acct-a');
  assert.deepEqual(reduced.person.topics.map((row) => row.topic), ['search']);
  assert.equal(reduced.changed, true);

  setVisible(visible, ['KORCA-7', 'KORCA-8']);
  const gone = await readTopicImpact(VIEWER, PROJECT, 'acct-c');
  assert.equal(gone.state, 'gone', 'a person whose only topic is out of reach has no impact read');
  assert.equal(gone.person, null);
});

test('modals: detail and impact resolve display names and enqueue refresh on revocation', async (t) => {
  const visible = ['KORCA-7', 'KORCA-8'];
  const f = checkedFixture(t, {
    visibleKeys: visible,
    userNames: { 'acct-a': 'Alice Vance', 'acct-b': 'Bob Patel' },
  });
  const run = await openRun();
  await seedTopic('redis', [items.issue(7, 'acct-a'), items.issue(8, 'acct-b')], { runId: run.runId });
  await publishRun(run.runId, { checkedCount: 1 });

  const detail = await readTopicDetail(VIEWER, PROJECT, keyOf('redis'));
  assert.equal(detail.state, 'done');
  assert.deepEqual(detail.topic.experts.map((e) => e.displayName).sort(), ['Alice Vance', 'Bob Patel']);

  const impact = await readTopicImpact(VIEWER, PROJECT, 'acct-a');
  assert.equal(impact.state, 'done');
  assert.equal(impact.person.displayName, 'Alice Vance');
  assert.equal(impact.person.topics[0].backup.displayName, 'Bob Patel',
    'impact modal resolves backup display name instead of rendering Unknown person');

  setVisible(visible, ['KORCA-7']);
  const after = await readTopicImpact(VIEWER, PROJECT, 'acct-a');
  assert.equal(after.changed, true);
  assert.equal(after.person.topics[0].backup, null);
  assert.equal(f.queued.length, 1, 'modal revocation enqueues a viewer check refresh');
});

test('detail: a PR this read could not see is absent, never returned as uncredited context', async (t) => {
  const f = checkedFixture(t, { pullsByIssueId: {}, creatorsByPrId: {} });
  await published(t, 'redis', [items.issue(7, 'acct-a'), items.pr(7, 'SECRET-PR', 'acct-a')]);
  const result = await readTopicDetail(VIEWER, PROJECT, keyOf('redis'));
  assert.equal(result.state, 'done', 'the issue is still visible, so the topic still opens');
  const leaked = result.topic.experts.flatMap((expert) => expert.pulls || []);
  assert.deepEqual(leaked, [], 'a PR the viewer cannot see is not listed at all, credited or not');
  assert.ok(!JSON.stringify(result).includes('SECRET-PR'), 'no id, title or url of the hidden PR survives');
  assert.equal(result.topic.experts[0].counts.prs, 0, 'and it earns no PR count either');
  assert.equal(f.calls.prReads.length, 1, 'the re-read ran, it simply returned nothing');
});

test('detail: a runbook this read re-read is shown with the metadata THIS read returned', async (t) => {
  checkedFixture(t, {
    pagesById: { 601: { title: 'Public runbook title' } },
    authorshipByPage: { 601: { creatorAccountIds: ['acct-a'], contributorAccountIds: [] } },
  });
  const doc = items.doc('601', 'acct-a');
  doc.input.docAuthor.title = 'Old sensitive title';
  await published(t, 'redis', [doc]);
  const result = await readTopicDetail(VIEWER, PROJECT, keyOf('redis'));
  assert.equal(result.state, 'done');
  assert.deepEqual(result.topic.experts[0].docs.map((entry) => entry.title), ['Public runbook title'],
    'the stored title is stale evidence; the viewer\u2019s own read is the authority');
});

test('check: a queue body cannot choose the account the pass impersonates', async (t) => {
  const f = checkedFixture(t);
  await seedTopic('redis', [items.issue(7, 'acct-a')]);
  const run = await openRun();
  const api = (await import('@forge/api')).default;
  const client = api.asUser();
  const impersonated = [];
  t.mock.method(api, 'asUser', (accountId) => {
    impersonated.push(accountId ?? null);
    return client;
  });
  const result = await consumeViewerCheckRun({ body: {
    kind: 'viewer-check', installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    viewerAccountId: OTHER.accountId, runId: run.runId, reason: 'open',
  } });
  assert.equal(result.outcome, 'skipped');
  assert.equal(result.reason, 'RUN_SCOPE_MISMATCH');
  assert.equal(impersonated.includes(OTHER.accountId), false, 'the named-but-not-stored account is never impersonated');
  assert.equal((await store.loadCheckRun(run.runId)).status, 'pending', 'the run is left for the pass that owns it');
  assert.deepEqual(selectAll(f.db, 'expertise_checks'), [], 'and nothing is stamped for anybody');
});

test('check: the pass a viewer asked for runs as that viewer and stamps only their rows', async (t) => {
  const f = checkedFixture(t);
  await seedTopic('redis', [items.issue(7, 'acct-a')]);
  await checkExpertiseMap(VIEWER, PROJECT);
  const pass = await consumeViewerCheckRun({ body: f.queued.at(-1).body });
  assert.equal(pass.outcome, 'ok');
  const owners = new Set(selectAll(f.db, 'expertise_checks').map((row) => row.viewer_account_id));
  assert.deepEqual([...owners], [VIEWER.accountId], 'one job, one owner');
  assert.equal((await store.loadCheckRun(f.queued.at(-1).body.runId)).status, 'done');
});

test('read: checked evidence older than its 24 h stale-while-refreshing ceiling is excluded from every aggregate', async (t) => {
  const f = checkedFixture(t, { visibleKeys: [], userNames: { 'acct-a': 'Alice' } });
  await published(t, 'restricted', [items.issue(7, 'acct-a')], { checkedAt: hoursAgo(25) });
  const result = await readExpertiseMap(VIEWER, PROJECT, { view: 'people' });
  assert.equal(result.stale, true);
  assert.deepEqual(result.people, [], 'a 25-hour-old check is not an answer about who knows this project');
  assert.ok(!JSON.stringify(result).includes('acct-a'), 'no id, name or score of it survives either');
  assert.ok(!JSON.stringify(result).includes('Alice'));
  assert.equal(f.queued.length, 1, 'the read asked for this viewer\u2019s pass now instead of waiting out the hour');
  const detail = await readTopicDetail(VIEWER, PROJECT, keyOf('restricted'));
  assert.equal(detail.state, 'gone', 'and the modal does not open what the map refused to count');
});

test('read: a new pass renews only the evidence it actually re-proved', async (t) => {
  checkedFixture(t, { userNames: { 'acct-a': 'Alice', 'acct-b': 'Bob' } });
  const first = await openRun();
  await seedTopic('aging', [items.issue(8, 'acct-b')], { runId: first.runId, checkedAt: hoursAgo(25) });
  await publishRun(first.runId, { checkedCount: 1 });
  const second = await openRun();
  await seedTopic('kept', [items.issue(7, 'acct-a')], { runId: second.runId });
  await store.carryForwardCheckedRows({
    installationId: INSTALLATION, projectKey: PROJECT, viewerAccountId: VIEWER.accountId,
    fromRunId: first.runId, toRunId: second.runId,
  });
  await publishRun(second.runId, { checkedCount: 1, partial: true });
  const map = await readExpertiseMap(VIEWER, PROJECT, { view: 'people' });
  assert.deepEqual(map.people.map((person) => person.accountId), ['acct-a'],
    'the 25-hour-old topic drops out while the one this pass proved stays');
  assert.equal(map.stale, true, 'the page says its own check is behind rather than that access shrank');
  assert.equal(map.matched, 1);
});

test('read: an expired set is withheld even when no refresh can be queued', async (t) => {
  checkedFixture(t, { visibleKeys: [], userNames: { 'acct-a': 'Alice' } });
  await published(t, 'restricted', [items.issue(7, 'acct-a')], { checkedAt: hoursAgo(3) });
  t.mock.method(Queue.prototype, 'push', async () => { throw new Error('QUEUE_UNAVAILABLE'); });
  const result = await readExpertiseMap(VIEWER, PROJECT, { view: 'people' });
  assert.equal(result.state, 'unavailable');
  assert.ok(result.message);
  assert.ok(!result.refreshing, 'the page is not promised a pass the queue refused');
  assert.deepEqual(result.people, []);
  assert.ok(!JSON.stringify(result).includes('Alice'));
});

test('read: 20-topic page with 60 distinct experts uses two /user/bulk calls of <=50 ids', async (t) => {
  const userNames = {};
  for (let n = 1; n <= 60; n += 1) userNames[`acct-u${n}`] = `User ${n}`;
  const f = checkedFixture(t, { userNames });
  const run = await openRun();
  for (let topicIdx = 0; topicIdx < 20; topicIdx += 1) {
    const base = topicIdx * 3;
    await seedTopic(`p${String(topicIdx + 1).padStart(2, '0')}`, [
      items.issue(400 + base + 1, `acct-u${base + 1}`),
      items.issue(400 + base + 2, `acct-u${base + 2}`),
      items.issue(400 + base + 3, `acct-u${base + 3}`),
    ], { runId: run.runId });
  }
  await publishRun(run.runId, { checkedCount: 20 });

  const map = await readExpertiseMap(VIEWER, PROJECT, { pageSize: 20 });
  assert.equal(map.topics.length, 20);
  assert.equal(map.namesTruncated, false, '60 distinct experts fit inside two 50-id /user/bulk calls');
  assert.equal(f.calls.userReads.length, 60);
  const allNamed = map.topics.every((row) => row.experts.every((e) => e.displayName && e.displayName.startsWith('User ')));
  assert.equal(allNamed, true);

  f.calls.userReads.length = 0;
  const ten = await readExpertiseMap(VIEWER, PROJECT, {});
  assert.equal(ten.topics.length, 10);
  assert.equal(ten.namesTruncated, false);
  assert.equal(f.calls.userReads.length, 30, '10-row page resolves only its 30 experts in one <=50 call');
});

test('read: off-page revocation never leaks evidence and converges immediately after Check again', async (t) => {
  const visible = [];
  for (let n = 1; n <= 25; n += 1) {
    visible.push(`KORCA-${100 + n}`);
    if (n < 24) visible.push(`KORCA-${130 + n}`);
  }
  const f = checkedFixture(t, { visibleKeys: visible });
  const run = await openRun();
  await manyTopics(run.runId);
  await publishRun(run.runId, { checkedCount: 25 });

  const revokedKeys = new Set(['KORCA-123', 'KORCA-153']);
  setVisible(visible, visible.filter((key) => !revokedKeys.has(key)));

  const p3 = await readExpertiseMap(VIEWER, PROJECT, { page: 3 });
  assert.equal(p3.topics.some((row) => row.topic === 't23'), false, 'revoked off-page topic is removed on page 3');
  assert.equal(p3.changed, true);
  const modal = await readTopicDetail(VIEWER, PROJECT, keyOf('t23'));
  assert.equal(modal.state, 'gone', 'detail modal never shows revoked off-page topic');

  await checkExpertiseMap(VIEWER, PROJECT);
  assert.ok(f.queued.length >= 1);
  let clock = Date.now();
  let pass;
  for (let i = 0; i < 5; i += 1) {
    const nextJob = f.queued[f.queued.length - 1];
    pass = await consumeViewerCheckRun({ body: nextJob.body }, { now: () => (clock += 50) });
    if (pass.outcome === 'ok') break;
    clock += (pass.delayInSeconds || 60) * 1000;
  }
  assert.equal(pass.outcome, 'ok');
  assert.equal(pass.topics, 24);

  const converged = await readExpertiseMap(VIEWER, PROJECT, {});
  assert.equal(converged.cards.atRisk.total, 24, 'totals converged after Check');
  assert.equal(converged.matched, 24);
  const searchGone = await readExpertiseMap(VIEWER, PROJECT, { query: 't23' });
  assert.equal(searchGone.matched, 0);
  const peopleGone = await readExpertiseMap(VIEWER, PROJECT, { view: 'people' });
  assert.equal(peopleGone.topicsCovered, 24);
});

test('read: People search and name sort reach past the names one read can afford', async (t) => {
  const userNames = Object.fromEntries(Array.from({ length: 120 }, (_, index) => [`acct-p${index}`, `Person ${index}`]));
  const f = checkedFixture(t, { userNames });
  for (let topic = 0; topic < 40; topic += 1) {
    await seedTopic(`team${topic}`, Array.from({ length: 3 }, (_, index) => (
      items.issue(topic * 3 + index + 1, `acct-p${topic * 3 + index}`)
    )));
  }
  const run = await openRun();
  const bodyOf = (runId) => ({
    kind: 'viewer-check', installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    viewerAccountId: VIEWER.accountId, runId, reason: 'open',
  });
  let clock = Date.now();
  let next = bodyOf(run.runId);
  let pass;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    pass = await consumeViewerCheckRun({ body: next }, { now: () => (clock += 50) });
    if (pass.outcome === 'ok') break;
    next = f.queued.at(-1).body;
    clock += (pass.delayInSeconds || 60) * 1000;
  }
  assert.equal(pass.outcome, 'ok');
  const people = await readExpertiseMap(VIEWER, PROJECT, { view: 'people' });
  assert.equal(people.matched, 120);
  const tail = people.people.at(-1);
  const searched = await readExpertiseMap(VIEWER, PROJECT, {
    view: 'people', query: `Person ${tail.accountId.replace('acct-p', '')}`,
  });
  assert.deepEqual(searched.people.map((person) => person.accountId), [tail.accountId],
    'the person past the read’s name budget is still findable by the name the pass recorded for them');
  const sorted = await readExpertiseMap(VIEWER, PROJECT, { view: 'people', sort: 'topic', page: 12 });
  assert.equal(sorted.to, 120, 'name order reaches the last page at default size 10');
  assert.ok(sorted.people.every((person) => person.displayName), 'and every row it shows is named');
  const sorted20 = await readExpertiseMap(VIEWER, PROJECT, { view: 'people', sort: 'topic', page: 6, pageSize: 20 });
  assert.equal(sorted20.to, 120, 'name order reaches the last page at size 20');
  assert.equal(sorted20.people.length, 20);
});

test('read: the live 20-topic page shows every topic with every PR and runbook at size 20 and across pages 1-2 at size 10', async (t) => {
  const stub = { pullsByIssueId: {}, creatorsByPrId: {}, pagesById: {}, authorshipByPage: {} };
  const f = checkedFixture(t, stub);
  const run = await openRun();
  const expected = new Map();
  let n = 500;
  let prs = 0;
  let page = 900;
  for (let index = 0; index < 20; index += 1) {
    const owner = `acct-owner${index}`;
    const issueCount = index < 15 ? 4 : 3;
    const issues = Array.from({ length: issueCount }, () => items.issue((n += 1), owner));
    const pulls = Array.from({ length: index < 15 ? 4 : 1 }, (_, i) => {
      const issueNo = Number(issues[i].issueKey.split('-')[1]);
      const pr = items.pr(issueNo, `pr-${(prs += 1)}`, owner);
      const issueId = String(10000 + issueNo);
      stub.pullsByIssueId[issueId] = [...(stub.pullsByIssueId[issueId] || []), pr.pull];
      stub.creatorsByPrId[pr.refKey] = [owner];
      return pr;
    });
    const docs = Array.from({ length: index < 6 ? 2 : 1 }, () => {
      const pageId = String((page += 1));
      stub.pagesById[pageId] = { title: `Runbook ${pageId}` };
      stub.authorshipByPage[pageId] = { creatorAccountIds: [owner], contributorAccountIds: [] };
      return items.doc(pageId, owner);
    });
    const topic = `full${String(index).padStart(2, '0')}`;
    expected.set(topic, { issues: issues.length, prs: pulls.length, docs: docs.length });
    await seedTopic(topic, [...issues, ...pulls, ...docs], { runId: run.runId });
  }
  await publishRun(run.runId, { checkedCount: 20 });
  assert.equal(prs, 65);
  assert.equal(page - 900, 26);

  const map20 = await readExpertiseMap(VIEWER, PROJECT, { pageSize: 20 });
  assert.equal(map20.state, 'done');
  assert.equal(map20.pageSize, 20);
  assert.equal(map20.pages, 1);
  assert.equal(map20.recheckLimited, 0, 'no topic is beyond the 20-row page budget');
  assert.equal(map20.topics.length, 20, 'all 20 topics are on the page');
  for (const row of map20.topics) {
    assert.deepEqual(row.experts[0].counts, expected.get(row.topic), `${row.topic} shows its whole evidence`);
    assert.equal(row.truncated, false, `${row.topic} is not budget-truncated`);
  }
  assert.equal(map20.changed, false);
  assert.equal(map20.truncated, false);
  assert.equal(f.calls.jql.length, 1);
  const visibilityCql = f.calls.cql.filter((value) => !decodeURIComponent(value).includes('superseded'));
  assert.equal(visibilityCql.length, 3, '26 pages in three CQL calls of at most 10');
  for (const value of f.calls.cql) {
    assert.ok([...decodeURIComponent(value).matchAll(/"(\d+)"/g)].length <= 10, 'no CQL call is wider than 10 pages');
  }
  assert.equal(f.calls.creatorReads.length, 65, 'every PR on the page is re-read');
  const creatorRequests = f.calls.requests.filter((entry) => entry.opName === 'korca_prCreatorBatch');
  assert.equal(creatorRequests.length, 7, '65 creator lookups cost seven batch requests');
  for (const entry of f.calls.requests) {
    assert.ok(entry.aliases <= 10, `${entry.opName} carries at most 10 aliases (${entry.aliases})`);
  }

  const resetCalls = () => {
    f.calls.jql.length = 0;
    f.calls.cql.length = 0;
    f.calls.creatorReads.length = 0;
    f.calls.requests.length = 0;
  };
  resetCalls();
  const page1 = await readExpertiseMap(VIEWER, PROJECT, {});
  assert.equal(page1.pageSize, 10);
  assert.deepEqual([page1.page, page1.pages, page1.from, page1.to, page1.matched], [1, 2, 1, 10, 20]);
  assert.equal(page1.topics.length, 10);
  assert.equal(page1.recheckLimited, 0, 'no topic dropped on page 1 at size 10');
  assert.equal(f.calls.jql.length, 1, '10-row page spends 1 JQL call');
  assert.ok(f.calls.creatorReads.length <= 50, '10-row page stays within 50-PR budget');
  assert.ok(f.calls.cql.filter((v) => !decodeURIComponent(v).includes('superseded')).length <= 2,
    '10-row page spends at most 2 doc CQL slices');

  resetCalls();
  const page2 = await readExpertiseMap(VIEWER, PROJECT, { page: 2 });
  assert.equal(page2.pageSize, 10);
  assert.deepEqual([page2.page, page2.pages, page2.from, page2.to, page2.matched], [2, 2, 11, 20, 20]);
  assert.equal(page2.topics.length, 10);
  assert.equal(page2.recheckLimited, 0, 'no topic dropped on page 2 at size 10');
  assert.equal(f.calls.jql.length, 1);
  assert.ok(f.calls.creatorReads.length <= 50);

  const combined = [...page1.topics, ...page2.topics];
  assert.deepEqual(combined.map((r) => r.topic), map20.topics.map((r) => r.topic),
    'pages 1 and 2 at size 10 match the exact 20-row order with no gaps or duplicates');
  for (const row of combined) {
    assert.deepEqual(row.experts[0].counts, expected.get(row.topic), `${row.topic} matches across 10-row pages`);
    assert.equal(row.truncated, false);
  }
});

test('params: pageSize validation accepts only 10 and 20 and falls back to 10 for everything else', () => {
  assert.equal(normalizePageSize(10), 10);
  assert.equal(normalizePageSize(20), 20);
  assert.equal(normalizePageSize('10'), 10);
  assert.equal(normalizePageSize('20'), 20);
  for (const bad of [undefined, null, 0, -10, 5, 15, 25, 50, 100, 10.5, 20.1, '15', '20px', '', 'drop', NaN, Infinity, {}, [20]]) {
    assert.equal(normalizePageSize(bad), 10, `invalid pageSize ${JSON.stringify(bad)} -> 10`);
    assert.equal(mapQueryParams({ pageSize: bad }).pageSize, 10);
  }
  assert.equal(mapQueryParams({}).pageSize, 10);
  assert.equal(mapQueryParams({ pageSize: 20 }).pageSize, 20);
});

test('T4f P1-1: an active refresh cannot restore a revocation recorded while its network read is in flight', async (t) => {
  const visible = ['KORCA-7'];
  const f = checkedFixture(t, { visibleKeys: visible, userNames: { 'acct-a': 'Alice' } });
  await published(t, 'restricted', [items.issue(7, 'acct-a')]);
  await checkExpertiseMap(VIEWER, PROJECT);
  const job = f.queued.at(-1).body;
  f.db.prepare('UPDATE expertise_check_runs SET started_at = ? WHERE run_id = ?')
    .run(hoursAgo(0.01), job.runId);
  const api = (await import('@forge/api')).default;
  const client = api.asUser();
  const original = client.requestJira;
  let intercepted = false;
  t.mock.method(client, 'requestJira', async (path, options) => {
    const answer = await original(path, options);
    if (!intercepted && path.value.includes('/search/jql')) {
      intercepted = true;
      visible.length = 0;
      const gone = await readTopicDetail(VIEWER, PROJECT, keyOf('restricted'));
      assert.equal(gone.state, 'gone');
      assert.equal(selectAll(f.db, 'expertise_check_invalidations').length, 1);
    }
    return answer;
  });
  let clock = Date.now();
  await consumeViewerCheckRun({ body: job }, { now: () => (clock += 50) });
  const result = await readExpertiseMap(VIEWER, PROJECT, { view: 'people' });
  assert.deepEqual(result.people, [], 'a revocation recorded during an active pass must stay absent');
});

test('T4f P1-2: summary cards rebuild from surviving partially re-checked rows so the key-person card drops a rejected expert', async (t) => {
  checkedFixture(t, {
    visibleKeys: ['KORCA-7'],
    visiblePages: [],
    userNames: { 'acct-a': 'Alice', 'acct-b': 'Bob' },
  });
  await published(t, 'redis', [
    items.issue(7, 'acct-a'),
    ...Array.from({ length: 20 }, (_, n) => items.doc(String(1000 + n), 'acct-b')),
  ]);
  const result = await readExpertiseMap(VIEWER, PROJECT, {});
  assert.deepEqual(result.topics[0].experts.map((x) => x.accountId), ['acct-a']);
  assert.equal(result.changed, true);
  assert.equal(result.cards.keyPerson.accountId, 'acct-a',
    'hidden runbooks must not keep their rejected author in the key-person card');
});

test('T4f P1-3a: completed generation replaces old rows in one switch without merging', async (t) => {
  checkedFixture(t, { userNames: { 'acct-a': 'Alice', 'acct-b': 'Bob' } });
  await published(t, 'old', [items.issue(7, 'acct-a')]);
  const next = await openRun();
  await seedTopic('new', [items.issue(8, 'acct-b')], { runId: next.runId });
  await store.publishCheckRun({ runId: next.runId, checkedCount: 1, now: new Date(Date.now() + 1000).toISOString() });
  const people = await readExpertiseMap(VIEWER, PROJECT, { view: 'people' });
  assert.equal(people.topicsCovered, 1, 'new complete generation cannot merge with the previous generation');
  assert.deepEqual(people.people.map((entry) => entry.accountId), ['acct-b']);
  assert.deepEqual(people.people[0].topics.map((entry) => entry.topic), ['new']);
});

test('T4f P1-3b: refused publication stays pending and resumable without labelling old scores current', async (t) => {
  const f = checkedFixture(t, { userNames: { 'acct-a': 'Alice' } });
  const item = items.issue(9, 'acct-a');
  await published(t, 'redis', [item]);
  const before = await readExpertiseMap(VIEWER, PROJECT, { view: 'people' });
  const beforeScore = before.people[0].topics[0].score;
  item.input.rankingInput.similarity = 0.01;
  await seedTopic('redis', [item], { generation: 4 });
  await checkExpertiseMap(VIEWER, PROJECT);
  const job = f.queued.at(-1).body;
  const sql = (await import('@forge/sql')).default;
  const original = sql.prepare;
  let injected = false;
  t.mock.method(sql, 'prepare', (statement) => {
    if (!injected && (statement.startsWith("UPDATE expertise_checks SET stage = 'published'")
      || statement.includes('SET status = ?, stage_key = NULL'))) {
      injected = true;
      const fail = async () => { throw Object.assign(new Error('rate limit'), { code: 'SQL_RATE_LIMIT' }); };
      return { execute: fail, bindParams: () => ({ execute: fail }) };
    }
    return original(statement);
  });
  let clock = Date.now() + 2000;
  const first = await consumeViewerCheckRun({ body: job }, { now: () => (clock += 50) });
  assert.equal(first.outcome, 'deferred');
  assert.equal((await store.loadCheckRun(job.runId)).status, 'pending',
    'unfinished publication keeps the run pending so retry can resume');
  const during = await readExpertiseMap(VIEWER, PROJECT, { view: 'people' });
  assert.equal(during.checkedAt, before.checkedAt, 'refused publication never stamps the old generation as current');
  assert.ok(Math.abs(during.people[0].topics[0].score - beforeScore) < 1e-5);
  const second = await consumeViewerCheckRun({ body: f.queued.at(-1).body }, { now: () => (clock += 60000) });
  assert.notEqual(second.reason, 'RUN_NOT_PENDING', 'refused publication must finish on retry');
  assert.equal(second.outcome, 'ok');
  const after = await readExpertiseMap(VIEWER, PROJECT, { view: 'people' });
  assert.notEqual(after.checkedAt, before.checkedAt, 'completed retry advances checkedAt atomically');
  assert.deepEqual(after.people, [],
    'resumed publication exposes the new input (below minSimilarity -> empty), never old scores labelled current');
});

test('T4f P2-3: busy shared SQL window defers cleanly instead of throwing ReferenceError', async (t) => {
  const f = checkedFixture(t);
  await seedTopic('redis', [items.issue(7, 'acct-a')]);
  await checkExpertiseMap(VIEWER, PROJECT);
  await store.ensureAdmissionSlot({ installationId: INSTALLATION });
  const ms = Date.now();
  f.db.prepare("UPDATE expertise_sql_admission SET exec_minute = ?, exec_milliseconds = 55000 WHERE installation_id = ? AND slot_key = ''")
    .run(Math.floor(ms / 60000), INSTALLATION);
  const result = await consumeViewerCheckRun({ body: f.queued.at(-1).body }, { now: () => ms });
  assert.equal(result.outcome, 'deferred');
});

test('T4f P2-5: expired run metadata never reports historical checkedTopics when all items expired', async (t) => {
  checkedFixture(t, { visibleKeys: [] });
  await published(t, 'restricted', [items.issue(7, 'acct-a')], { checkedAt: hoursAgo(3), now: hoursAgo(3) });
  t.mock.method(Queue.prototype, 'push', async () => { throw new Error('QUEUE_UNAVAILABLE'); });
  const result = await readExpertiseMap(VIEWER, PROJECT, { view: 'people' });
  assert.equal(result.stale, true);
  assert.equal(result.matched, 0);
  assert.equal(result.state, 'unavailable');
  assert.equal(result.checkedTopics, undefined, 'expired run metadata must not report hidden-topic counts');
});

test('read: statusOnly checks whether a viewer pass finished without spending JQL, TWG or Confluence calls', async (t) => {
  const f = checkedFixture(t);
  const run = await openRun();
  await seedTopic('redis', [items.issue(7, 'acct-a')], { runId: run.runId });
  await publishRun(run.runId, { checkedCount: 1 });

  const status = await readExpertiseMap(VIEWER, PROJECT, { statusOnly: true });
  assert.equal(status.state, 'status');
  assert.equal(status.refreshing, false);
  assert.ok(status.checkedAt, 'reports the published snapshot timestamp');
  assert.equal(f.calls.jql.length, 0);
  assert.equal(f.calls.cql.length, 0);
  assert.equal(f.calls.requests.length, 0);
});

test('T8: expired <=24 h snapshot returns immediately with refreshing:true, dedupes refresh, and re-checks displayed rows', async (t) => {
  const visible = ['KORCA-7', 'KORCA-8'];
  const f = checkedFixture(t, { visibleKeys: visible, userNames: { 'acct-a': 'Alice', 'acct-b': 'Bob' } });
  const run = await openRun();
  await seedTopic('redis', [items.issue(7, 'acct-a')], { runId: run.runId, checkedAt: hoursAgo(3) });
  await seedTopic('billing', [items.issue(8, 'acct-b')], { runId: run.runId, checkedAt: hoursAgo(3) });
  await publishRun(run.runId, { checkedCount: 2, now: hoursAgo(3) });

  const first = await readExpertiseMap(VIEWER, PROJECT, {});
  assert.equal(first.state, 'done', 'expired <=24 h snapshot renders immediately while refreshing');
  assert.equal(first.stale, true);
  assert.equal(first.refreshing, true);
  assert.equal(first.checkedAt, (await store.loadCheckRun(run.runId)).completedAt);
  assert.equal(first.topics.length, 2);
  assert.equal(first.cards.atRisk.total, 2);
  assert.equal(f.queued.length, 1, 'exactly one refresh is queued');

  const second = await readExpertiseMap(VIEWER, PROJECT, {});
  assert.equal(second.state, 'done');
  assert.equal(second.refreshing, true);
  assert.equal(f.queued.length, 1, 'refresh dedupes to the in-flight pass');

  const detailOk = await readTopicDetail(VIEWER, PROJECT, keyOf('redis'));
  assert.equal(detailOk.state, 'done');
  const impactOk = await readTopicImpact(VIEWER, PROJECT, 'acct-a');
  assert.equal(impactOk.state, 'done');

  setVisible(visible, ['KORCA-7']);
  const revokedRead = await readExpertiseMap(VIEWER, PROJECT, {});
  assert.equal(revokedRead.state, 'done');
  assert.deepEqual(revokedRead.topics.map((row) => row.topic), ['redis'], 'revoked row removed with no placeholder');
  assert.equal(JSON.stringify(revokedRead.topics).includes('billing'), false);
  assert.equal(revokedRead.changed, true);
  assert.equal(revokedRead.cards.atRisk.total, 1);

  const afterFence = await readExpertiseMap(VIEWER, PROJECT, {});
  assert.equal(afterFence.state, 'checking', 'expired snapshot invalidated by revocation fence falls back to checking');
  assert.deepEqual(afterFence.topics, []);
  assert.equal(afterFence.cards, undefined);
});

test('T8: snapshot older than 24 h falls back to checking state with no aggregates', async (t) => {
  const f = checkedFixture(t, { visibleKeys: ['KORCA-7'], userNames: { 'acct-a': 'Alice' } });
  const run = await openRun();
  await seedTopic('redis', [items.issue(7, 'acct-a')], { runId: run.runId, checkedAt: hoursAgo(25) });
  await publishRun(run.runId, { checkedCount: 1, now: hoursAgo(25) });

  const map = await readExpertiseMap(VIEWER, PROJECT, {});
  assert.equal(map.state, 'checking', 'snapshot > 24 h old must not be served stale');
  assert.deepEqual(map.topics, []);
  assert.equal(map.cards, undefined);
  assert.equal(map.refreshing, true);
  assert.equal(f.queued.length, 1);
  assert.ok(!JSON.stringify(map).includes('redis'));
  assert.ok(!JSON.stringify(map).includes('acct-a'));

  const detail = await readTopicDetail(VIEWER, PROJECT, keyOf('redis'));
  assert.equal(detail.state, 'gone', 'modal also refuses snapshots > 24 h old');
});

test('T8: expired <=24 h snapshot with a pre-existing revocation fence falls back to checking state', async (t) => {
  const f = checkedFixture(t, { visibleKeys: ['KORCA-7'], userNames: { 'acct-a': 'Alice' } });
  const run = await openRun();
  await seedTopic('redis', [items.issue(7, 'acct-a')], { runId: run.runId, checkedAt: hoursAgo(3) });
  await publishRun(run.runId, { checkedCount: 1, now: hoursAgo(3) });
  await store.recordCheckedRevocations({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, viewerAccountId: VIEWER.accountId,
    entries: [{ topicKey: keyOf('other'), evidenceIds: ['resolved-issue:KORCA-99:e99'] }],
    revision: Date.now(),
  });

  const map = await readExpertiseMap(VIEWER, PROJECT, { view: 'people' });
  assert.equal(map.state, 'checking', 'fenced expired snapshot must wait for a fresh pass');
  assert.deepEqual(map.people, []);
  assert.equal(map.cards, undefined);
  assert.equal(f.queued.length, 1);
});

test('T8f: when the refresh queue refuses and every row has expired, the read says unavailable, never an empty done map', async (t) => {
  const f = checkedFixture(t, { visibleKeys: ['KORCA-7'], userNames: { 'acct-a': 'Alice' } });
  const run = await openRun();
  await seedTopic('redis', [items.issue(7, 'acct-a')], { runId: run.runId, checkedAt: hoursAgo(25) });
  await publishRun(run.runId, { checkedCount: 1, now: hoursAgo(25) });
  t.mock.method(Queue.prototype, 'push', async () => { throw new Error('QUEUE_REFUSED'); });
  const map = await readExpertiseMap(VIEWER, PROJECT, {});
  assert.notEqual(map.state, 'done', 'a fully expired snapshot with no refresh in flight is not an answer');
  assert.equal(map.state, 'unavailable');
  assert.ok(map.message, 'the page gets an explicit try-again message');
  assert.equal(map.cards, undefined);
  assert.deepEqual(map.topics, []);
  assert.ok(!JSON.stringify(map).includes('acct-a'));
  assert.equal(f.queued.length, 0, 'the refused push left nothing queued');
});
