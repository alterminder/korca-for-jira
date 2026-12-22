import test from 'node:test';
import assert from 'node:assert/strict';
import { Queue } from '@forge/events';
import * as store from './store.js';
import * as llmAreas from './llmAreas.js';
import { defaultSettings } from './settings.js';
import { readExpertiseMap, readTopicDetail, readTopicImpact } from './expertise.js';
import { fakeIndexSql, selectAll } from './index-sqlite-fake.js';
import { issueEvidence, revalidationClient } from './recheck-fake.js';
import { summariseAreas } from './summary.js';

const INSTALLATION = 'install-1';
const CLOUD = 'cloud-1';
const PROJECT = 'KORCA';
const VIEWER = { accountId: 'acct-viewer', installationId: INSTALLATION, cloudId: CLOUD, siteUrl: 'https://korca.atlassian.net' };
const OTHER = { ...VIEWER, accountId: 'acct-other' };

const labelOf = (topic) => `korca-topic-${topic}`;
const keyOf = (topic) => store.indexTopicKey({ installationId: INSTALLATION, projectKey: PROJECT, label: labelOf(topic) });

function issue(n, accountId, { areaLabels = null, components = null } = {}) {
  const one = issueEvidence(n, accountId);
  if (areaLabels) one.evidence.areaLabels = areaLabels;
  if (components) one.evidence.components = components;
  return {
    kind: 'resolved-issue', evidenceId: one.evidence.id, accountId, issueKey: one.evidence.key,
    refKey: one.evidence.key, source: 'jira-rest', input: { evidence: one.evidence, rankingInput: one.input },
  };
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

function fixture(t, client = {}, { settings = defaultSettings() } = {}) {
  const db = fakeIndexSql(t);
  db.exec('CREATE TABLE korca_settings (installation_id TEXT PRIMARY KEY, settings_json TEXT NOT NULL,'
    + ' updated_by TEXT NOT NULL, updated_at TEXT NOT NULL)');
  if (settings) {
    db.prepare('INSERT INTO korca_settings VALUES (?, ?, ?, ?)')
      .run(INSTALLATION, JSON.stringify(settings), 'acct-admin', new Date().toISOString());
  }
  const queued = [];
  t.mock.method(Queue.prototype, 'push', async (event) => {
    queued.push(event);
    return { jobId: `queue-${queued.length}` };
  });
  t.mock.method(console, 'log', () => {});
  const calls = revalidationClient(t, client);
  const llm = { calls: [], verdicts: {} };
  llm.mock = t.mock.method(llmAreas.areaLlm, 'map', async (names, areaList, { onMapped } = {}) => {
    llm.calls.push({ names: [...names], areaList: [...areaList] });
    for (const name of names) {
      const area = llm.verdicts[name];
      if (area) await onMapped?.(name, area, 'llm:test-model');
    }
    return { attempted: names.length, model: 'test-model', deferred: 0 };
  });
  return { db, queued, calls, llm };
}

async function seedTopic(topic, list, { runId = null, viewer = VIEWER } = {}) {
  await markInitialBuildComplete();
  const topicKey = keyOf(topic);
  await store.upsertIndexTopics([{
    topicKey, installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    label: labelOf(topic), topic, computedAs: 'app', source: 'jira-rest', generation: 3,
  }]);
  await store.upsertIndexEvidence(list.map((item) => ({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, topicKey,
    kind: item.kind, evidenceId: item.evidenceId, accountId: item.accountId || null,
    issueKey: item.issueKey || null, refKey: item.refKey, input: item.input,
    computedAs: 'app', source: item.source, issueUpdatedAt: '2026-11-01T00:00:00.000Z',
    resolvedAt: '2026-11-01T00:00:00.000Z', generation: 3,
  })));
  if (runId) {
    await store.stampChecked(list.map((item) => ({
      installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, viewerAccountId: viewer.accountId,
      runId, topicKey, evidenceId: item.evidenceId, kind: item.kind,
      issueKey: item.issueKey || null, checkedAt: new Date().toISOString(),
      issueCreatedAt: null, input: item.input, stage: 'staging',
    })));
  }
  return topicKey;
}

const openRun = (viewer = VIEWER) => store.reserveCheckRun({
  installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
  viewerAccountId: viewer.accountId, computedAs: `user:${viewer.accountId}`,
});

async function publishRun(runId, { checkedCount = 1, viewer = VIEWER } = {}) {
  await store.publishCheckRun({ runId, checkedCount, now: new Date().toISOString() });
  await store.publishCheckRows({
    installationId: INSTALLATION, projectKey: PROJECT, viewerAccountId: viewer.accountId, runId,
  });
}

const areaFacts = (map) => ({
  topics: map.topics.map((row) => [row.topic, row.area]).sort(),
  options: map.areaOptions,
  areas: map.areas.map((entry) => ({
    ...entry,
    topPeople: entry.topPeople.map(({ accountId, topics, displayName }) => ({ accountId, topics, displayName })),
  })),
  chart: map.areaChart,
});

test('areas: checked label beats checked components, components beat the name mapping, unmapped names fall to Other', async (t) => {
  const f = fixture(t, { settings: defaultSettings() });
  f.llm.verdicts = { billing: 'Data', mystery: null };
  const run = await openRun();
  await seedTopic('auth', [
    issue(1, 'acct-a', { areaLabels: ['Security'], components: ['db'] }),
    issue(2, 'acct-b', { components: ['db'] }),
    issue(3, 'acct-c', { components: ['db'] }),
  ], { runId: run.runId });
  await seedTopic('cache', [
    issue(4, 'acct-a', { components: ['api'] }),
    issue(5, 'acct-b', { components: ['api'] }),
    issue(6, 'acct-c', { components: ['ui'] }),
  ], { runId: run.runId });
  await seedTopic('billing', [issue(7, 'acct-a')], { runId: run.runId });
  await seedTopic('mystery', [issue(8, 'acct-a')], { runId: run.runId });
  await publishRun(run.runId, { checkedCount: 4 });

  const map = await readExpertiseMap(VIEWER, PROJECT, { view: 'topics', pageSize: 10 });
  assert.equal(map.state, 'done');
  const byTopic = Object.fromEntries(map.topics.map((row) => [row.topic, row.area]));
  assert.deepEqual(byTopic, { auth: 'Security', cache: 'api', billing: 'Data', mystery: 'Other' });
  assert.deepEqual(f.llm.calls.length, 1);
  assert.deepEqual([...f.llm.calls[0].names].sort(), ['billing', 'mystery']);

  const areas = await readExpertiseMap(VIEWER, PROJECT, { view: 'areas' });
  assert.equal(f.llm.calls.length, 2);
  assert.deepEqual(f.llm.calls[1].names, ['mystery']);
  assert.equal(areas.view, 'areas');
  assert.equal(areas.matched, 4);
  assert.deepEqual(areas.areas.map((entry) => entry.area).sort(), ['Data', 'Other', 'Security', 'api']);
  const security = areas.areas.find((entry) => entry.area === 'Security');
  assert.equal(security.topics, 1);
  assert.equal(security.concentrated + security.shared, 1);
  assert.equal(security.atRisk, security.concentrated);
  assert.deepEqual(security.topPeople.map((person) => person.accountId).length, 1, 'top people come from the topic\u2019s top expert');
  const chartTotal = areas.areaChart.reduce((sum, entry) => sum + entry.topics, 0);
  assert.equal(chartTotal, 4);
  for (const entry of areas.areas) {
    assert.equal(entry.topics, entry.single + entry.concentrated + entry.shared, 'the bands partition the topics');
  }
  assert.equal(f.llm.calls.length, 2);
});

test('areas: the Areas tab pages 10/20 like the other tables and the chart holds the riskiest 15 areas', async (t) => {
  const f = fixture(t);
  await store.saveSettings(INSTALLATION, {
    ...defaultSettings(), areas: Array.from({ length: 17 }, (_, index) => `Area ${String(index).padStart(2, '0')}`),
  }, 'acct-admin');
  const run = await openRun();
  const names = Array.from({ length: 17 }, (_, index) => `zone-${String(index).padStart(2, '0')}`);
  f.llm.verdicts = Object.fromEntries(names.map((name, index) => [name, `Area ${String(index).padStart(2, '0')}`]));
  for (let index = 0; index < names.length; index += 1) {
    await seedTopic(names[index], [issue(100 + index, `acct-x${index}`)], { runId: run.runId });
  }
  await publishRun(run.runId, { checkedCount: 17 });
  const page1 = await readExpertiseMap(VIEWER, PROJECT, { view: 'areas' });
  assert.equal(page1.matched, 17);
  assert.equal(page1.pages, 2);
  assert.equal(page1.areas.length, 10, 'the 10-row default holds on the Areas tab too');
  assert.equal(page1.from, 1);
  assert.equal(page1.to, 10);
  const page2 = await readExpertiseMap(VIEWER, PROJECT, { view: 'areas', page: 2 });
  assert.equal(page2.areas.length, 7);
  assert.equal(page2.from, 11);
  const wide = await readExpertiseMap(VIEWER, PROJECT, { view: 'areas', pageSize: 20 });
  assert.equal(wide.areas.length, 17);
  assert.equal(new Set(page1.areaChart.map((entry) => entry.area)).size, 15);
  assert.deepEqual([...new Set(page1.areaChart.map((entry) => entry.area))],
    Array.from({ length: 15 }, (_, index) => `Area ${String(index).padStart(2, '0')}`));
  assert.ok(page1.areaChart.every((entry) => entry.risk === 'single-expert' && entry.topics === 1));
});

test('areas: changing ONLY hidden issues and hidden topics never moves a viewer\u2019s areas, order or chart', async (t) => {
  const f = fixture(t);
  f.llm.verdicts = { billing: 'Data' };
  const run = await openRun();
  const visible = issue(1, 'acct-a', { components: ['web'] });
  await seedTopic('frontend', [visible, issue(9, 'acct-h', { areaLabels: ['Security'], components: ['db'] })]);
  await store.stampChecked([{
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, viewerAccountId: VIEWER.accountId,
    runId: run.runId, topicKey: keyOf('frontend'), evidenceId: visible.evidenceId, kind: 'resolved-issue',
    issueKey: 'KORCA-1', checkedAt: new Date().toISOString(), issueCreatedAt: null, input: visible.input, stage: 'staging',
  }]);
  await seedTopic('auth', [issue(3, 'acct-a', { areaLabels: ['Security'] })], { runId: run.runId });
  await seedTopic('billing', [issue(4, 'acct-a')], { runId: run.runId });
  await seedTopic('ghost', [issue(5, 'acct-h', { areaLabels: ['Infrastructure'] })]);
  await publishRun(run.runId, { checkedCount: 3 });

  const beforeTopics = await readExpertiseMap(VIEWER, PROJECT, { view: 'topics' });
  const beforeAreas = await readExpertiseMap(VIEWER, PROJECT, { view: 'areas' });
  assert.equal(beforeTopics.topics.find((row) => row.topic === 'frontend').area, 'web',
    'the hidden issue\u2019s label and db component are invisible to the derivation');

  const hiddenKey = keyOf('frontend');
  const hidden = issue(9, 'acct-h', { areaLabels: ['Data'], components: ['api'] });
  const extra = issue(10, 'acct-h', { areaLabels: ['Quality'], components: ['api'] });
  await store.upsertIndexEvidence([hidden, extra].map((item) => ({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, topicKey: hiddenKey,
    kind: item.kind, evidenceId: item.evidenceId, accountId: item.accountId, issueKey: item.issueKey,
    refKey: item.refKey, input: item.input, computedAs: 'app', source: item.source,
    issueUpdatedAt: '2026-11-01T00:00:00.000Z', resolvedAt: '2026-11-01T00:00:00.000Z', generation: 4,
  })));
  await seedTopic('ghost', [issue(5, 'acct-h', { areaLabels: ['Support'] }), issue(6, 'acct-h', { components: ['ui'] })]);

  const afterTopics = await readExpertiseMap(VIEWER, PROJECT, { view: 'topics' });
  const afterAreas = await readExpertiseMap(VIEWER, PROJECT, { view: 'areas' });
  assert.deepEqual(
    { topics: afterTopics.topics.map((r) => [r.topic, r.area]).sort(), options: afterTopics.areaOptions },
    { topics: beforeTopics.topics.map((r) => [r.topic, r.area]).sort(), options: beforeTopics.areaOptions },
    'area names, membership and the dropdown are unchanged by hidden-only edits',
  );
  assert.deepEqual(areaFacts(afterAreas), areaFacts(beforeAreas),
    'the Areas rollup, its order and every chart count are unchanged');
  assert.ok(!JSON.stringify(afterAreas).includes('ghost') && !JSON.stringify(afterTopics).includes('ghost'));
});

test('areas: editing the admin list invalidates every cached mapping and unmapped names fall to Other', async (t) => {
  const f = fixture(t);
  f.llm.verdicts = { billing: 'Data', search: 'Backend' };
  const run = await openRun();
  await seedTopic('billing', [issue(1, 'acct-a')], { runId: run.runId });
  await seedTopic('search', [issue(2, 'acct-b')], { runId: run.runId });
  await publishRun(run.runId, { checkedCount: 2 });

  const first = await readExpertiseMap(VIEWER, PROJECT, { view: 'topics' });
  assert.deepEqual(Object.fromEntries(first.topics.map((row) => [row.topic, row.area])), { billing: 'Data', search: 'Backend' });
  assert.equal(selectAll(f.db, 'expertise_areas').length, 2, 'both verdicts cached under the default-list hash');

  await store.saveSettings(INSTALLATION, { ...defaultSettings(), areas: ['Data', 'Platform'] }, 'acct-admin');
  f.llm.verdicts = { billing: 'Data' };
  const second = await readExpertiseMap(VIEWER, PROJECT, { view: 'topics' });
  assert.deepEqual(Object.fromEntries(second.topics.map((row) => [row.topic, row.area])), { billing: 'Data', search: 'Other' },
    'the old-generation cache never answers for the new list; an unmapped name is deterministically Other');
  assert.equal(f.llm.calls.length, 2, 'the edit forced a fresh mapping pass for every name');
  assert.deepEqual(f.llm.calls[1].areaList, ['Data', 'Platform']);
  const rows = selectAll(f.db, 'expertise_areas');
  assert.equal(rows.length, 3);
  assert.equal(new Set(rows.map((row) => row.area_list_hash)).size, 2);
});

test('areas: an off-list model reply never reaches the cache \u2014 the REAL mapper validates before onMapped', async (t) => {
  const f = fixture(t);
  const { mapNamesWithLlm } = await import('./llmAreas.js');
  t.mock.method(llmAreas.areaLlm, 'map', (names, areaList, opts) => mapNamesWithLlm(names, areaList, {
    ...opts,
    listFn: async () => ({ models: [{ model: 'anthropic.claude-3-haiku', status: 'active' }] }),
    chatFn: async () => ({ choices: [{ finish_reason: 'stop', message: { content: 'Payments Infrastructure' } }] }),
  }));
  const run = await openRun();
  await seedTopic('billing', [issue(1, 'acct-a')], { runId: run.runId });
  await publishRun(run.runId);
  const map = await readExpertiseMap(VIEWER, PROJECT, { view: 'topics' });
  assert.equal(map.topics[0].area, 'Other');
  assert.equal(selectAll(f.db, 'expertise_areas').length, 0, 'no off-list verdict became a shared row');
});

test('areas: expertise_areas holds only name\u2192area per list hash \u2014 no evidence id, count or viewer key', async (t) => {
  const f = fixture(t);
  f.llm.verdicts = { billing: 'Data' };
  const mine = await openRun(VIEWER);
  const theirs = await openRun(OTHER);
  const list = [issue(1, 'acct-a'), issue(2, 'acct-b')];
  await seedTopic('billing', list);
  const stampOne = (runId, viewer, item) => store.stampChecked([{
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT, viewerAccountId: viewer.accountId,
    runId, topicKey: keyOf('billing'), evidenceId: item.evidenceId, kind: item.kind, issueKey: item.issueKey,
    checkedAt: new Date().toISOString(), issueCreatedAt: null, input: item.input, stage: 'staging',
  }]);
  await stampOne(mine.runId, VIEWER, list[0]);
  await stampOne(theirs.runId, OTHER, list[1]);
  await publishRun(mine.runId, { viewer: VIEWER });
  await publishRun(theirs.runId, { viewer: OTHER });

  const first = await readExpertiseMap(VIEWER, PROJECT, { view: 'topics' });
  const second = await readExpertiseMap(OTHER, PROJECT, { view: 'topics' });
  assert.equal(first.topics[0].area, 'Data');
  assert.equal(second.topics[0].area, 'Data', 'the second viewer rides the same name mapping');
  assert.equal(f.llm.calls.length, 1, 'one model pass for the name, not one per viewer');
  const rows = selectAll(f.db, 'expertise_areas');
  assert.equal(rows.length, 1);
  const columns = Object.keys(rows[0]).sort();
  assert.deepEqual(columns, ['area', 'area_key', 'area_list_hash', 'computed_as', 'created_at', 'installation_id', 'topic_name', 'updated_at']);
  const serialised = JSON.stringify(rows);
  assert.ok(!serialised.includes('acct-'), 'no viewer or expert id');
  assert.ok(!serialised.includes('KORCA-'), 'no evidence or issue id');
  assert.equal(rows[0].topic_name, 'billing');
  assert.equal(rows[0].area, 'Data');
});

test('areas: the Area filter combines with search, attention, sort and paging server-side', async (t) => {
  const f = fixture(t);
  const run = await openRun();
  for (let index = 0; index < 12; index += 1) {
    const name = index === 0 ? 'redis-api' : index === 1 ? 'billing-api' : `api-${String(index).padStart(2, '0')}`;
    const people = index === 2 ? [issue(200 + index, `acct-s${index}`)]
      : [issue(200 + index, `acct-s${index}`), issue(240 + index, `acct-t${index}`)];
    await seedTopic(name, people.map((item) => ({ ...item, input: { ...item.input, evidence: { ...item.input.evidence, components: ['api'] } } })), { runId: run.runId });
  }
  for (let index = 0; index < 3; index += 1) {
    await seedTopic(`web-${index}`, [issue(300 + index, `acct-w${index}`, { components: ['web'] })], { runId: run.runId });
  }
  await publishRun(run.runId, { checkedCount: 15 });

  const all = await readExpertiseMap(VIEWER, PROJECT, { view: 'topics' });
  assert.equal(all.matched, 15);
  assert.deepEqual(all.areaOptions, [{ area: 'api', count: 12 }, { area: 'web', count: 3 }]);

  const filtered = await readExpertiseMap(VIEWER, PROJECT, { view: 'topics', area: 'api' });
  assert.equal(filtered.matched, 12, 'the count is the filtered set, not the page');
  assert.equal(filtered.pages, 2);
  assert.ok(filtered.topics.every((row) => row.area === 'api'));
  assert.equal(filtered.area, 'api');
  const page2 = await readExpertiseMap(VIEWER, PROJECT, { view: 'topics', area: 'api', page: 2 });
  assert.equal(page2.topics.length, 2);
  const searched = await readExpertiseMap(VIEWER, PROJECT, { view: 'topics', area: 'api', query: 'redis' });
  assert.deepEqual(searched.topics.map((row) => row.topic), ['redis-api']);
  const attention = await readExpertiseMap(VIEWER, PROJECT, { view: 'topics', area: 'api', attention: true });
  assert.equal(attention.matched, 1, 'attention applies inside the area');
  assert.equal(attention.topics[0].risk, 'single-expert');
  const sorted = await readExpertiseMap(VIEWER, PROJECT, { view: 'topics', area: 'api', sort: 'topic' });
  assert.deepEqual(sorted.topics.map((row) => row.topic), [...sorted.topics.map((row) => row.topic)].sort());
  const wide = await readExpertiseMap(VIEWER, PROJECT, { view: 'topics', area: 'api', pageSize: 20 });
  assert.equal(wide.topics.length, 12, 'Rows=20 reaches past the 10-row page inside the filter');
  const people = await readExpertiseMap(VIEWER, PROJECT, { view: 'people', area: 'api' });
  assert.equal(people.area, '', 'the people view has no area filter of its own');
  const areasView = await readExpertiseMap(VIEWER, PROJECT, { view: 'areas' });
  assert.equal(all.cards.riskiestArea.value, 'web', 'Topics view computes Riskiest area from proven areas');
  assert.equal(areasView.cards.riskiestArea.value, 'web', 'Areas view computes matching Riskiest area');
  assert.equal(people.cards.riskiestArea.value, 'web', 'People view keeps matching Riskiest area card');
  assert.equal(people.cards.riskiestArea.subline, '3 of 3 topics at risk \u00b7 3 single-expert');
});

test('areas: a 2,200-row read pins ONE runId \u2014 a generation published mid-read never splices the pages', async (t) => {
  const f = fixture(t);
  const first = await openRun();
  const topicNames = Array.from({ length: 110 }, (_, index) => `bulk-${String(index).padStart(3, '0')}`);
  for (let index = 0; index < topicNames.length; index += 1) {
    const list = Array.from({ length: 20 }, (_, j) => issue(1000 + index * 20 + j, `acct-g${j % 4}`, { components: ['gen1'] }));
    await seedTopic(topicNames[index], list, { runId: first.runId });
  }
  await publishRun(first.runId, { checkedCount: 110 });

  const second = await openRun();
  for (let index = 0; index < topicNames.length; index += 1) {
    const list = Array.from({ length: 20 }, (_, j) => issue(1000 + index * 20 + j, `acct-g${j % 4}`, { components: ['gen2'] }));
    await seedTopic(topicNames[index], list, { runId: second.runId });
  }
  let checkSelects = 0;
  let swapped = false;
  const realPrepare = (await import('@forge/sql')).default.prepare;
  const { default: sql } = await import('@forge/sql');
  t.mock.method(sql, 'prepare', (statement) => {
    const prepared = realPrepare(statement);
    const wrap = (run) => async () => {
      if (/FROM expertise_checks c/.test(statement) && !swapped) {
        swapped = true;
        await store.publishCheckRun({ runId: second.runId, checkedCount: 110, now: new Date(Date.now() + 60000).toISOString() });
        await store.publishCheckRows({
          installationId: INSTALLATION, projectKey: PROJECT, viewerAccountId: VIEWER.accountId, runId: second.runId,
        });
      }
      const result = await run();
      if (/FROM expertise_checks c/.test(statement)) checkSelects += 1;
      return result;
    };
    return {
      execute: wrap(() => prepared.execute()),
      bindParams: (...params) => ({ execute: wrap(() => prepared.bindParams(...params).execute()) }),
    };
  });

  const map = await readExpertiseMap(VIEWER, PROJECT, { view: 'topics', pageSize: 20, sort: 'topic' });
  assert.ok(swapped, 'the probe really published a second generation mid-read');
  assert.ok(checkSelects >= 2, 'the snapshot read really paged');
  assert.equal(map.state, 'done');
  assert.equal(map.topicsCovered, 98);
  assert.equal(map.recheckLimited, 12);
  assert.ok(map.topics.length > 0);
  assert.ok(map.topics.every((row) => row.area === 'gen2'),
    `mixed generations: ${JSON.stringify(map.topics.map((row) => [row.topic, row.area]))}`);
  assert.deepEqual(map.areaOptions, [{ area: 'gen2', count: 98 }],
    'the aggregates cover one generation only — never a gen1/gen2 mix');

  const areas = await readExpertiseMap(VIEWER, PROJECT, { view: 'areas', pageSize: 20 });
  assert.equal(areas.matched, 1);
  assert.deepEqual(areas.areas.map((entry) => [entry.area, entry.topics]), [['gen2', 110]]);
});

test('areas: the detail and impact modals pin the published generation for every chunk too', async (t) => {
  const f = fixture(t);
  const run = await openRun();
  await seedTopic('redis', Array.from({ length: 25 }, (_, j) => issue(500 + j, `acct-m${j % 3}`)), { runId: run.runId });
  await seedTopic('search', [issue(600, 'acct-m0')], { runId: run.runId });
  await publishRun(run.runId, { checkedCount: 2 });
  const detail = await readTopicDetail(VIEWER, PROJECT, keyOf('redis'));
  assert.equal(detail.state, 'done');
  assert.equal(detail.topic.evidence.length, 25);
  const impact = await readTopicImpact(VIEWER, PROJECT, 'acct-m0');
  assert.equal(impact.state, 'done');
  assert.deepEqual(impact.person.topics.map((row) => row.topic).sort(), ['redis', 'search']);
});

test('areas: a mixed-case topic name hits the cache saved under its lowercased key', async (t) => {
  const f = fixture(t);
  f.llm.verdicts = { 'Mixed-Case': 'Data' };
  const run = await openRun();
  await seedTopic('Mixed-Case', [issue(1, 'acct-a')], { runId: run.runId });
  await publishRun(run.runId);
  const first = await readExpertiseMap(VIEWER, PROJECT, { view: 'topics' });
  assert.equal(first.topics[0].area, 'Data');
  assert.equal(selectAll(f.db, 'expertise_areas')[0].topic_name, 'mixed-case');
  const second = await readExpertiseMap(VIEWER, PROJECT, { view: 'topics' });
  assert.equal(second.topics[0].area, 'Data');
  assert.equal(f.llm.calls.length, 1, 'the second read used the cache, not the model');
});

test('areas: a pinned generation swept mid-read restarts the whole read on the current one', async (t) => {
  const f = fixture(t);
  const first = await openRun();
  await seedTopic('redis', [issue(1, 'acct-a', { components: ['gen1'] })], { runId: first.runId });
  await seedTopic('search', [issue(2, 'acct-b', { components: ['gen1'] })], { runId: first.runId });
  await publishRun(first.runId, { checkedCount: 2 });
  const second = await openRun();
  await seedTopic('redis', [issue(1, 'acct-a', { components: ['gen2'] })], { runId: second.runId });
  await seedTopic('search', [issue(2, 'acct-b', { components: ['gen2'] })], { runId: second.runId });
  await seedTopic('billing', [issue(3, 'acct-c', { components: ['gen2'] })], { runId: second.runId });
  let swapped = false;
  const realPrepare = (await import('@forge/sql')).default.prepare;
  const { default: sql } = await import('@forge/sql');
  t.mock.method(sql, 'prepare', (statement) => {
    const prepared = realPrepare(statement);
    const wrap = (run) => async () => {
      if (/FROM expertise_checks c/.test(statement) && !swapped) {
        swapped = true;
        await store.publishCheckRun({ runId: second.runId, checkedCount: 3, now: new Date(Date.now() + 60000).toISOString() });
        await store.publishCheckRows({
          installationId: INSTALLATION, projectKey: PROJECT, viewerAccountId: VIEWER.accountId, runId: second.runId,
        });
        await store.sweepCheckedRun({
          installationId: INSTALLATION, projectKey: PROJECT, viewerAccountId: VIEWER.accountId, runId: second.runId,
        });
      }
      return run();
    };
    return {
      execute: wrap(() => prepared.execute()),
      bindParams: (...params) => ({ execute: wrap(() => prepared.bindParams(...params).execute()) }),
    };
  });
  const map = await readExpertiseMap(VIEWER, PROJECT, { view: 'areas', pageSize: 20 });
  assert.ok(swapped);
  assert.equal(map.state, 'done');
  assert.deepEqual(map.areas.map((entry) => [entry.area, entry.topics]), [['gen2', 3]]);
  assert.equal(map.checkedAt, (await store.loadCheckRun(second.runId)).completedAt,
    'the metadata describes the generation the rows came from');
});

test('areas: an Impact modal whose pinned generation is swept between SQL pages re-reads whole', async (t) => {
  const f = fixture(t);
  const first = await openRun();
  const topicNames = Array.from({ length: 110 }, (_, index) => `imp-${String(index).padStart(3, '0')}`);
  const gen1Rows = Array.from({ length: 20 }, (_, j) => issue(1000 + j, 'acct-m0', { components: ['gen1'] }));
  const gen2Rows = Array.from({ length: 20 }, (_, j) => issue(1000 + j, j === 0 ? 'acct-m1' : 'acct-m0', { components: ['gen2'] }));
  for (const name of topicNames) await seedTopic(name, gen1Rows, { runId: first.runId });
  await publishRun(first.runId, { checkedCount: 110 });
  const second = await openRun();
  for (const name of topicNames) await seedTopic(name, gen2Rows, { runId: second.runId });
  let checkSelects = 0;
  let swept = false;
  const realPrepare = (await import('@forge/sql')).default.prepare;
  const { default: sql } = await import('@forge/sql');
  t.mock.method(sql, 'prepare', (statement) => {
    const prepared = realPrepare(statement);
    const wrap = (run) => async () => {
      const result = await run();
      if (/FROM expertise_checks c/.test(statement)) {
        checkSelects += 1;
        if (checkSelects === 1 && !swept) {
          swept = true;
          await store.publishCheckRun({ runId: second.runId, checkedCount: 110, now: new Date(Date.now() + 60000).toISOString() });
          await store.publishCheckRows({
            installationId: INSTALLATION, projectKey: PROJECT, viewerAccountId: VIEWER.accountId, runId: second.runId,
          });
          await store.sweepCheckedRun({
            installationId: INSTALLATION, projectKey: PROJECT, viewerAccountId: VIEWER.accountId, runId: second.runId,
          });
        }
      }
      return result;
    };
    return {
      execute: wrap(() => prepared.execute()),
      bindParams: (...params) => ({ execute: wrap(() => prepared.bindParams(...params).execute()) }),
    };
  });
  const impact = await readTopicImpact(VIEWER, PROJECT, 'acct-m0');
  assert.ok(swept, 'gen2 published and swept gen1 between modal pages');
  assert.ok(checkSelects >= 3, 'the modal snapshot paged, hit the sweep, and restarted');
  assert.equal(impact.state, 'done');
  assert.equal(impact.person.topics.length, 40, 'the modal cap over the WHOLE current generation');
  assert.ok(impact.person.topics.every((row) => row.backup?.accountId === 'acct-m1'),
    `expected gen2 backup on every topic: ${JSON.stringify(impact.person.topics.slice(0, 3))}`);
});

test('areas: a failed loadAreaMappings degrades to the LLM/Other path, never an unavailable map', async (t) => {
  const f = fixture(t);
  f.llm.verdicts = { billing: 'Data' };
  const run = await openRun();
  await seedTopic('billing', [issue(1, 'acct-a')], { runId: run.runId });
  await seedTopic('mystery', [issue(2, 'acct-b')], { runId: run.runId });
  await publishRun(run.runId, { checkedCount: 2 });
  const realPrepare = (await import('@forge/sql')).default.prepare;
  const { default: sql } = await import('@forge/sql');
  t.mock.method(sql, 'prepare', (statement) => {
    if (/FROM expertise_areas/.test(statement)) {
      const fail = async () => { throw new Error('sql down'); };
      return { execute: fail, bindParams: () => ({ execute: fail }) };
    }
    return realPrepare(statement);
  });
  const map = await readExpertiseMap(VIEWER, PROJECT, { view: 'topics' });
  assert.equal(map.state, 'done');
  assert.deepEqual(Object.fromEntries(map.topics.map((row) => [row.topic, row.area])),
    { billing: 'Data', mystery: 'Other' });
});

test('areas: saveAreaMappings keeps each mapping\u2019s llm:<model> provenance', async (t) => {
  const f = fixture(t);
  const listHash = store.areaListHash(['Backend', 'Data']);
  await store.saveAreaMappings({
    installationId: INSTALLATION, listHash,
    mappings: [
      { topicName: 'billing', area: 'Data', computedAs: 'llm:model-a' },
      { topicName: 'search', area: 'Backend', computedAs: 'llm:model-b' },
    ],
  });
  const rows = selectAll(f.db, 'expertise_areas');
  assert.deepEqual(rows.map((row) => [row.topic_name, row.computed_as]).sort(),
    [['billing', 'llm:model-a'], ['search', 'llm:model-b']]);
});

test('areas: a case-only list edit keeps the cache reachable and re-spells the area', async (t) => {
  const f = fixture(t);
  await store.saveSettings(INSTALLATION, { ...defaultSettings(), areas: ['data', 'Backend'] }, 'acct-admin');
  f.llm.verdicts = { billing: 'data' };
  const run = await openRun();
  await seedTopic('billing', [issue(1, 'acct-a')], { runId: run.runId });
  await publishRun(run.runId);
  const first = await readExpertiseMap(VIEWER, PROJECT, { view: 'topics' });
  assert.equal(first.topics[0].area, 'data');
  await store.saveSettings(INSTALLATION, { ...defaultSettings(), areas: ['Data', 'Backend'] }, 'acct-admin');
  const second = await readExpertiseMap(VIEWER, PROJECT, { view: 'topics' });
  assert.equal(second.topics[0].area, 'Data', 'the list\u2019s new spelling wins');
  assert.equal(f.llm.calls.length, 1, 'no second model pass for a case-only edit');
});

test('areas: the Areas tab answers topic pagination from the checked set', async (t) => {
  const f = fixture(t);
  const run = await openRun();
  await seedTopic('redis', [issue(1, 'acct-a')], { runId: run.runId });
  await publishRun(run.runId);
  const map = await readExpertiseMap(VIEWER, PROJECT, { view: 'areas' });
  assert.equal(map.state, 'done');
  assert.equal(map.matched, 1, 'the topic count, not 0 areas');
  assert.equal(map.from, 1);
  assert.equal(map.to, 1);
  assert.deepEqual(map.areas.map(({ area, topics }) => [area, topics]), [['Other', 1]]);
});

test('areas: a selected area that left the universe is still answered, with a zero-count option path', async (t) => {
  const f = fixture(t);
  const run = await openRun();
  await seedTopic('redis', [issue(1, 'acct-a', { components: ['api'] })], { runId: run.runId });
  await publishRun(run.runId);
  const map = await readExpertiseMap(VIEWER, PROJECT, { view: 'topics', area: 'gone' });
  assert.equal(map.state, 'done');
  assert.equal(map.area, 'gone');
  assert.equal(map.matched, 0);
  assert.deepEqual(map.topics, []);
  assert.deepEqual(map.areaOptions, [{ area: 'api', count: 1 }], 'the universe is the checked set, not the filter');
});

test('areas: a generation published AND swept between SQL pages never shrinks the map silently', async (t) => {
  const f = fixture(t);
  const first = await openRun();
  const topicNames = Array.from({ length: 110 }, (_, index) => `bulk-${String(index).padStart(3, '0')}`);
  for (let index = 0; index < topicNames.length; index += 1) {
    const list = Array.from({ length: 20 }, (_, j) => issue(1000 + index * 20 + j, `acct-g${j % 4}`, { components: ['gen1'] }));
    await seedTopic(topicNames[index], list, { runId: first.runId });
  }
  await publishRun(first.runId, { checkedCount: 110 });
  const second = await openRun();
  for (let index = 0; index < topicNames.length; index += 1) {
    const list = Array.from({ length: 20 }, (_, j) => issue(1000 + index * 20 + j, `acct-g${j % 4}`, { components: ['gen2'] }));
    await seedTopic(topicNames[index], list, { runId: second.runId });
  }
  let checkSelects = 0;
  let swept = false;
  const realPrepare = (await import('@forge/sql')).default.prepare;
  const { default: sql } = await import('@forge/sql');
  t.mock.method(sql, 'prepare', (statement) => {
    const prepared = realPrepare(statement);
    const wrap = (run) => async () => {
      const result = await run();
      if (/FROM expertise_checks c/.test(statement)) {
        checkSelects += 1;
        if (checkSelects === 1 && !swept) {
          swept = true;
          await store.publishCheckRun({ runId: second.runId, checkedCount: 110, now: new Date(Date.now() + 60000).toISOString() });
          await store.publishCheckRows({
            installationId: INSTALLATION, projectKey: PROJECT, viewerAccountId: VIEWER.accountId, runId: second.runId,
          });
          await store.sweepCheckedRun({
            installationId: INSTALLATION, projectKey: PROJECT, viewerAccountId: VIEWER.accountId, runId: second.runId,
          });
        }
      }
      return result;
    };
    return {
      execute: wrap(() => prepared.execute()),
      bindParams: (...params) => ({ execute: wrap(() => prepared.bindParams(...params).execute()) }),
    };
  });
  const map = await readExpertiseMap(VIEWER, PROJECT, { view: 'areas', pageSize: 20 });
  assert.ok(swept, 'gen2 published and swept gen1 between pages');
  assert.ok(checkSelects >= 3, 'the read paged, hit the sweep, and restarted');
  assert.equal(map.state, 'done');
  assert.equal(map.partial, false);
  assert.equal(map.truncated, false);
  assert.equal(map.topicsCovered, 110);
  assert.deepEqual(map.areas.map((entry) => [entry.area, entry.topics]), [['gen2', 110]]);
  assert.equal(map.checkedAt, (await store.loadCheckRun(second.runId)).completedAt);
});

test('areas: detail and impact modals restart onto the current generation when their pinned run is swept mid-read', async (t) => {
  const f = fixture(t);
  const first = await openRun();
  await seedTopic('redis', [issue(1, 'acct-a', { components: ['gen1'] })], { runId: first.runId });
  await publishRun(first.runId, { checkedCount: 1 });
  const second = await openRun();
  await seedTopic('redis', [issue(1, 'acct-a', { components: ['gen2'] }), issue(2, 'acct-b', { components: ['gen2'] })], { runId: second.runId });
  let swept = false;
  const realPrepare = (await import('@forge/sql')).default.prepare;
  const { default: sql } = await import('@forge/sql');
  t.mock.method(sql, 'prepare', (statement) => {
    const prepared = realPrepare(statement);
    const wrap = (run) => async () => {
      if (/FROM expertise_checks c/.test(statement) && !swept) {
        swept = true;
        await store.publishCheckRun({ runId: second.runId, checkedCount: 1, now: new Date(Date.now() + 60000).toISOString() });
        await store.publishCheckRows({
          installationId: INSTALLATION, projectKey: PROJECT, viewerAccountId: VIEWER.accountId, runId: second.runId,
        });
        await store.sweepCheckedRun({
          installationId: INSTALLATION, projectKey: PROJECT, viewerAccountId: VIEWER.accountId, runId: second.runId,
        });
      }
      return run();
    };
    return {
      execute: wrap(() => prepared.execute()),
      bindParams: (...params) => ({ execute: wrap(() => prepared.bindParams(...params).execute()) }),
    };
  });
  const detail = await readTopicDetail(VIEWER, PROJECT, keyOf('redis'));
  assert.ok(swept);
  assert.equal(detail.state, 'done');
  assert.equal(detail.topic.evidence.length, 2);

  const third = await openRun();
  await seedTopic('redis', [issue(1, 'acct-a', { components: ['gen3'] })], { runId: third.runId });
  await seedTopic('search', [issue(3, 'acct-a', { components: ['gen3'] })], { runId: third.runId });
  let impactSwept = false;
  t.mock.method(sql, 'prepare', (statement) => {
    const prepared = realPrepare(statement);
    const wrap = (run) => async () => {
      if (/FROM expertise_checks c/.test(statement) && !impactSwept) {
        impactSwept = true;
        await store.publishCheckRun({ runId: third.runId, checkedCount: 2, now: new Date(Date.now() + 120000).toISOString() });
        await store.publishCheckRows({
          installationId: INSTALLATION, projectKey: PROJECT, viewerAccountId: VIEWER.accountId, runId: third.runId,
        });
        await store.sweepCheckedRun({
          installationId: INSTALLATION, projectKey: PROJECT, viewerAccountId: VIEWER.accountId, runId: third.runId,
        });
      }
      return run();
    };
    return {
      execute: wrap(() => prepared.execute()),
      bindParams: (...params) => ({ execute: wrap(() => prepared.bindParams(...params).execute()) }),
    };
  });
  const impact = await readTopicImpact(VIEWER, PROJECT, 'acct-a');
  assert.ok(impactSwept);
  assert.equal(impact.state, 'done');
  assert.deepEqual(impact.person.topics.map((row) => row.topic).sort(), ['redis', 'search']);
});

test('areas: double supersession (2,200 rows swept between pages of both attempts) never returns an empty complete map on Areas, Topics, People or Impact', async (t) => {
  fixture(t);
  const topicNames = Array.from({ length: 110 }, (_, index) => `double-${String(index).padStart(3, '0')}`);
  await markInitialBuildComplete();
  await store.upsertIndexTopics(topicNames.map((topic) => ({
    topicKey: keyOf(topic), installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    label: labelOf(topic), topic, computedAs: 'app', source: 'jira-rest', generation: 3,
  })));
  let genClock = Date.now();
  async function publishGeneration(n) {
    const run = await openRun();
    const now = new Date(genClock += 1000).toISOString();
    const template = Array.from({ length: 20 }, (_, j) => issue(5000 + j, `acct-g${j % 4}`, { components: [`gen${n}`] }));
    const checkedRows = [];
    for (const topic of topicNames) {
      const topicKey = keyOf(topic);
      for (const item of template) {
        checkedRows.push({
          installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
          viewerAccountId: VIEWER.accountId, runId: run.runId, topicKey,
          evidenceId: item.evidenceId, kind: item.kind, issueKey: item.issueKey || null,
          checkedAt: now, issueCreatedAt: null, input: item.input, stage: 'staging',
        });
      }
    }
    await store.stampChecked(checkedRows);
    await store.publishCheckRun({ runId: run.runId, checkedCount: topicNames.length, now });
    await store.publishCheckRows({
      installationId: INSTALLATION, projectKey: PROJECT, viewerAccountId: VIEWER.accountId, runId: run.runId,
    });
    await store.sweepCheckedRun({
      installationId: INSTALLATION, projectKey: PROJECT, viewerAccountId: VIEWER.accountId, runId: run.runId,
    });
    return run;
  }

  let genNum = 1;
  await publishGeneration(genNum);

  const { default: sql } = await import('@forge/sql');
  const realPrepare = sql.prepare;
  let swaps = 0;
  let selected = 0;
  let rowCounts = [];
  let active = false;
  t.mock.method(sql, 'prepare', (statement) => {
    const prepared = realPrepare(statement);
    const wrap = (run) => async () => {
      const result = await run();
      if (active && /FROM expertise_checks c/.test(statement)) {
        selected += 1;
        rowCounts.push(result.rows.length);
      }
      if (active && /^SELECT run_id, started_at FROM expertise_check_runs/.test(statement)
        && selected === swaps + 1 && swaps < 2) {
        swaps += 1;
        genNum += 1;
        await publishGeneration(genNum);
      }
      return result;
    };
    return {
      execute: wrap(() => prepared.execute()),
      bindParams: (...params) => ({ execute: wrap(() => prepared.bindParams(...params).execute()) }),
    };
  });

  for (const view of ['areas', 'topics', 'people']) {
    swaps = 0;
    selected = 0;
    rowCounts = [];
    active = true;
    const exhausted = await readExpertiseMap(VIEWER, PROJECT, { view });
    active = false;
    assert.equal(swaps, 2, `${view}: both attempts hit a sweep`);
    assert.deepEqual(rowCounts, [2000, 2000], `${view}: both attempts read a 2,000-row page before being swept`);
    assert.equal(exhausted.state, 'checking', `${view}: exhausted retry must never present an empty 'done' map`);
    assert.equal(exhausted.partial, true, `${view}: incomplete snapshot stays marked partial`);
    assert.equal(exhausted.truncated, true, `${view}: incomplete snapshot stays marked truncated`);
    assert.equal(exhausted.refreshing, true, `${view}: signals checking/refresh in progress`);
  }

  const settledAreas = await readExpertiseMap(VIEWER, PROJECT, { view: 'areas' });
  assert.equal(settledAreas.state, 'done');
  assert.equal(settledAreas.partial, false);
  assert.equal(settledAreas.truncated, false);
  assert.equal(settledAreas.topicsCovered, 110);
  assert.deepEqual(settledAreas.areas.map((entry) => [entry.area, entry.topics]), [[`gen${genNum}`, 110]]);

  swaps = 0;
  selected = 0;
  rowCounts = [];
  active = true;
  const exhaustedImpact = await readTopicImpact(VIEWER, PROJECT, 'acct-g0');
  active = false;
  assert.equal(swaps, 2, 'impact: both attempts hit a sweep');
  assert.deepEqual(rowCounts, [2000, 2000], 'impact: both attempts read a 2,000-row page before being swept');
  assert.equal(exhaustedImpact.state, 'unavailable', 'impact: exhausted retry must not claim the person is gone');
  assert.equal(exhaustedImpact.person, null);
  assert.equal(exhaustedImpact.partial, true);
  assert.equal(exhaustedImpact.truncated, true);

  const settledImpact = await readTopicImpact(VIEWER, PROJECT, 'acct-g0');
  assert.equal(settledImpact.state, 'done');
  assert.equal(settledImpact.person.topics.length, 40);
});

test('areas: double supersession on the detail modal returns unavailable, never gone', async (t) => {
  fixture(t);
  const first = await openRun();
  await seedTopic('redis', [issue(1, 'acct-a', { components: ['gen1'] })], { runId: first.runId });
  await publishRun(first.runId, { checkedCount: 1 });

  const { default: sql } = await import('@forge/sql');
  const realPrepare = sql.prepare;
  let swaps = 0;
  t.mock.method(sql, 'prepare', (statement) => {
    const prepared = realPrepare(statement);
    const wrap = (run) => async () => {
      if (/FROM expertise_checks c/.test(statement) && swaps < 2) {
        swaps += 1;
        const next = await openRun();
        await seedTopic('redis', [issue(1, 'acct-a', { components: [`gen${swaps + 1}`] })], { runId: next.runId });
        await store.publishCheckRun({ runId: next.runId, checkedCount: 1, now: new Date(Date.now() + swaps * 60000).toISOString() });
        await store.publishCheckRows({
          installationId: INSTALLATION, projectKey: PROJECT, viewerAccountId: VIEWER.accountId, runId: next.runId,
        });
        await store.sweepCheckedRun({
          installationId: INSTALLATION, projectKey: PROJECT, viewerAccountId: VIEWER.accountId, runId: next.runId,
        });
      }
      return run();
    };
    return {
      execute: wrap(() => prepared.execute()),
      bindParams: (...params) => ({ execute: wrap(() => prepared.bindParams(...params).execute()) }),
    };
  });

  const detail = await readTopicDetail(VIEWER, PROJECT, keyOf('redis'));
  assert.equal(swaps, 2, 'both modal attempts hit a sweep');
  assert.equal(detail.state, 'unavailable', 'exhausted retry must not claim the topic is gone');
  assert.equal(detail.topic, null);
  assert.equal(detail.partial, true);
  assert.equal(detail.truncated, true);

  const settled = await readTopicDetail(VIEWER, PROJECT, keyOf('redis'));
  assert.equal(settled.state, 'done');
  assert.equal(settled.topic.evidence.length, 1);
});
