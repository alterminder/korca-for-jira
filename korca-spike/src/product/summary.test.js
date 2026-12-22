import test from 'node:test';
import assert from 'node:assert/strict';
import { HOT_FRAGILE_MIN_RECENT, accordionToggleLabel, candidateLabel, candidateSetChanged, checkedStatusLabel, compareImpactTopics, compareTopicsByUrgency, dedupePulls, defaultExpandedExperts, evidenceCountsText, expertToggleLabel, hasVisibleEvidence, isExpertExpanded, keyPerson, matchesSearch, mergeExpandedExperts, needsAttention, nextAccordionOpen, pageFromIndex, pageNumbers, panelStatusLabel, personExposure, personTopicCounts, personTopicsSortKey, pollDecision, pullSource, riskRank, riskiestArea, selectedFilterLabel, suggestedExpertsHeading, summariseAreas, summariseMap, toggleExpertExpanded, topSharePercent } from './summary.js';

function row(topic, { risk = null, busFactor = 0, status = 'ok', topShare = 0, experts = [], recentIssues = 0 } = {}) {
  return { topic, label: `korca-topic-${topic}`, status, risk, busFactor, topShare, experts, recentIssues };
}

function expert(accountId, score, displayName = null) {
  return displayName ? { accountId, score, displayName } : { accountId, score };
}

const alice = expert('account-alice', 3);
const bob = expert('account-bob', 2);

test('summariseMap: empty map yields dash, zero counts and no key person', () => {
  const summary = summariseMap([], null);
  assert.equal(summary.trackRecord.value, '\u2014');
  assert.equal(summary.trackRecord.subline, 'No resolved issues analysed yet');
  assert.equal(summary.atRisk.value, '0 of 0 topics');
  assert.equal(summary.atRisk.subline, `0 hot \u00b7 ${HOT_FRAGILE_MIN_RECENT}+ new in 30 days`);
  assert.equal(summary.atRisk.total, 0);
  assert.equal(summary.atRisk.hot, 0);
  assert.equal(summary.keyPerson.accountId, null);
  assert.equal(summary.keyPerson.displayName, null);
  assert.equal(summary.keyPerson.subline, 'Knowledge is spread');
  assert.deepEqual(summary.riskiestArea, {
    area: null, value: 'None', subline: 'No area at risk', atRisk: 0, topics: 0, single: 0,
  });
  assert.equal(summary.hotAndFragile, undefined, 'the old hot-and-fragile fourth card is removed');
});

test('summariseMap: Fragile denominator excludes both unavailable and no-evidence rows, matching summariseAreas', () => {
  const topics = [
    row('solo', { risk: 'single-expert', busFactor: 1, experts: [alice], recentIssues: HOT_FRAGILE_MIN_RECENT }),
    row('hidden', {
      risk: 'single-expert', busFactor: 1, status: 'unavailable', experts: [bob], recentIssues: 4,
    }),
    row('no-evidence', { experts: [], recentIssues: 5 }),
    row('shared', { busFactor: 3, experts: [alice, bob] }),
  ];
  const summary = summariseMap(topics, null);
  assert.equal(summary.atRisk.value, '1 of 2 topics');
  assert.equal(summary.atRisk.total, 2, 'only evidenced, available rows enter M');
  assert.equal(summary.atRisk.count, 1);
  assert.equal(summary.atRisk.hot, 1);
  assert.equal(summary.atRisk.subline, `1 hot \u00b7 ${HOT_FRAGILE_MIN_RECENT}+ new in 30 days`);
  assert.equal(summary.keyPerson.accountId, 'account-alice');
  assert.equal(summary.keyPerson.count, 1);
  const areaTotal = summariseAreas(topics.map((t) => ({ ...t, area: 'Backend' })))
    .reduce((sum, entry) => sum + entry.topics, 0);
  assert.equal(summary.atRisk.total, areaTotal);
});

test('summariseMap: risk split, hot count, key person displayName and top-1 percentage', () => {
  const aliceNamed = expert('account-alice', 3, 'Alice');
  const bobNamed = expert('account-bob', 2, 'Bob');
  const topics = [
    row('solo-a', { risk: 'single-expert', busFactor: 1, experts: [aliceNamed], recentIssues: HOT_FRAGILE_MIN_RECENT }),
    row('solo-b', { risk: 'single-expert', busFactor: 1, experts: [bobNamed], recentIssues: 1 }),
    row('lead', {
      risk: 'concentrated', busFactor: 2, experts: [aliceNamed, bobNamed], recentIssues: HOT_FRAGILE_MIN_RECENT,
    }),
    row('shared', { busFactor: 4, experts: [bobNamed, aliceNamed] }),
    row('empty', {}),
  ];
  const summary = summariseMap(topics, { total: 3, top1: 1, top3: 2 });
  assert.equal(summary.trackRecord.value, '33%');
  assert.equal(summary.trackRecord.subline, '#1 suggestion resolved 1 of 3 issues \u00b7 top 3: 2 of 3');
  assert.equal(summary.atRisk.value, '3 of 4 topics');
  assert.equal(summary.atRisk.total, 4);
  assert.equal(summary.atRisk.single, 2);
  assert.equal(summary.atRisk.concentrated, 1);
  assert.equal(summary.atRisk.hot, 2);
  assert.equal(summary.atRisk.subline, `2 hot \u00b7 ${HOT_FRAGILE_MIN_RECENT}+ new in 30 days`);
  assert.equal(summary.keyPerson.accountId, 'account-alice');
  assert.equal(summary.keyPerson.displayName, 'Alice');
  assert.equal(summary.keyPerson.count, 1);
  assert.equal(summary.keyPerson.subline, 'Single expert in 1 topic \u00b7 backup in 1');
});

test('summariseMap: hot subline needs three recent issues and covers concentrated too', () => {
  const hot = (risk, recentIssues, busFactor = 1) => row('t', {
    risk, busFactor, experts: busFactor === 1 ? [alice] : [alice, bob], recentIssues,
  });
  const hotCount = (risk, recentIssues, busFactor = 1) => summariseMap([hot(risk, recentIssues, busFactor)], null)
    .atRisk.hot;
  assert.equal(hotCount('single-expert', HOT_FRAGILE_MIN_RECENT - 1), 0, 'one issue short of three is not hot');
  assert.equal(hotCount('single-expert', HOT_FRAGILE_MIN_RECENT), 1);
  assert.equal(hotCount('concentrated', HOT_FRAGILE_MIN_RECENT, 2), 1,
    'ADR-028 names concentrated risk too: a leader with three recent issues is fragile as anyone');
  assert.equal(hotCount('concentrated', HOT_FRAGILE_MIN_RECENT - 1, 2), 0);
  assert.equal(hotCount(null, HOT_FRAGILE_MIN_RECENT, 4), 0, 'shared knowledge is never hot and fragile');
});

test('topSharePercent: rounds valid topShare to integer percent and returns null when underivable', () => {
  assert.equal(topSharePercent({ topShare: 1 }), 100);
  assert.equal(topSharePercent({ topShare: 0.836 }), 84);
  assert.equal(topSharePercent({ topShare: 0.554 }), 55);
  assert.equal(topSharePercent({ topShare: 0 }), null);
  assert.equal(topSharePercent({ topShare: -0.2 }), null);
  assert.equal(topSharePercent({ topShare: NaN }), null);
  assert.equal(topSharePercent({}), null);
  assert.equal(topSharePercent(null), null);
});

test('keyPerson: most only-them topics wins outright', () => {
  const topics = [
    row('a1', { risk: 'single-expert', busFactor: 1, experts: [alice] }),
    row('a2', { risk: 'single-expert', busFactor: 1, experts: [alice] }),
    row('b1', { risk: 'single-expert', busFactor: 1, experts: [bob] }),
  ];
  assert.deepEqual(keyPerson(topics), { accountId: 'account-alice', only: 2, backed: 0 });
});

test('keyPerson: ties on only-them count break by more #1 in concentrated topics', () => {
  const topics = [
    row('a1', { risk: 'single-expert', busFactor: 1, experts: [alice] }),
    row('b1', { risk: 'single-expert', busFactor: 1, experts: [bob] }),
    row('lead', { risk: 'concentrated', busFactor: 2, experts: [bob, alice] }),
    row('shared-lead', { busFactor: 2, experts: [alice, bob] }),
  ];
  assert.equal(keyPerson(topics).accountId, 'account-bob');
});

test('keyPerson: still tied breaks by fewer backup topics (spread thin loses)', () => {
  const topics = [
    row('a1', { risk: 'single-expert', busFactor: 1, experts: [alice] }),
    row('b1', { risk: 'single-expert', busFactor: 1, experts: [bob] }),
    row('s1', { busFactor: 3, experts: [expert('account-carol', 4), alice, bob] }),
    row('s2', { busFactor: 2, experts: [expert('account-carol', 4), alice] }),
  ];
  const pick = keyPerson(topics);
  assert.equal(pick.accountId, 'account-bob');
  assert.equal(pick.backed, 1, 'Bob backs up s1 only');
});

test('keyPerson: fully tied breaks deterministically by account id, whatever the row order', () => {
  const topics = [
    row('b1', { risk: 'single-expert', busFactor: 1, experts: [bob] }),
    row('a1', { risk: 'single-expert', busFactor: 1, experts: [alice] }),
  ];
  assert.equal(keyPerson(topics).accountId, 'account-alice');
  assert.equal(keyPerson([...topics].reverse()).accountId, 'account-alice');
});

test('keyPerson: unavailable rows never count and a map with no sole expert has no key person', () => {
  assert.equal(keyPerson([
    row('hidden', { risk: 'single-expert', busFactor: 1, status: 'unavailable', experts: [alice] }),
    row('shared', { busFactor: 2, experts: [alice, bob] }),
  ]), null);
  assert.equal(keyPerson([]), null);
  assert.equal(keyPerson(null), null);
});

test('summariseMap: the key-person card names the sole-expert holder with the backup count', () => {
  const topics = [
    row('solo', { risk: 'single-expert', busFactor: 1, experts: [alice] }),
    row('backed', { risk: 'concentrated', busFactor: 2, experts: [bob, alice] }),
  ];
  const summary = summariseMap(topics, null);
  assert.equal(summary.keyPerson.accountId, 'account-alice');
  assert.equal(summary.keyPerson.count, 1);
  assert.equal(summary.keyPerson.subline, 'Single expert in 1 topic \u00b7 backup in 1');
});

test('summariseMap: no sole-expert topic means no key person even with experts present', () => {
  const summary = summariseMap([row('shared', { busFactor: 2, experts: [alice, bob] })], null);
  assert.equal(summary.atRisk.value, '0 of 1 topics');
  assert.equal(summary.keyPerson.accountId, null);
  assert.equal(summary.keyPerson.displayName, null);
  assert.equal(summary.keyPerson.subline, 'Knowledge is spread');
});

test('pageNumbers: [1..N] from the server page count, clamped to at least one page', () => {
  assert.deepEqual(pageNumbers(1), [1]);
  assert.deepEqual(pageNumbers(4), [1, 2, 3, 4]);
  assert.deepEqual(pageNumbers(0), [1]);
  assert.deepEqual(pageNumbers(undefined), [1]);
  assert.deepEqual(pageNumbers(2.9), [1, 2]);
});

test('pageFromIndex: 0-based selection maps to the 1-based server page, clamped both ends', () => {
  assert.equal(pageFromIndex(0, 4), 1);
  assert.equal(pageFromIndex(1, 4), 2);
  assert.equal(pageFromIndex(3, 4), 4);
  assert.equal(pageFromIndex(9, 4), 4);
  assert.equal(pageFromIndex(-2, 4), 1);
  assert.equal(pageFromIndex(0, 0), 1);
});

test('selectedFilterLabel: the current value\u2019s label, first option for a vanished value', () => {
  const options = [{ value: 'urgency', label: 'Most urgent' }, { value: 'topic', label: 'Topic A-Z' }];
  assert.equal(selectedFilterLabel(options, 'topic'), 'Topic A-Z');
  assert.equal(selectedFilterLabel([{ value: '', label: 'All areas' }], ''), 'All areas');
  assert.equal(selectedFilterLabel(options, 'gone'), 'Most urgent');
  assert.equal(selectedFilterLabel(options, undefined), 'Most urgent');
  assert.equal(selectedFilterLabel([], 'x'), '');
  assert.equal(selectedFilterLabel(undefined, 'x'), '');
});

test('summariseMap: capped track record keeps the latest-99 disclosure', () => {
  const summary = summariseMap([], { total: 99, top1: 40, top3: 70, capped: true });
  assert.equal(summary.trackRecord.value, '40%');
  assert.equal(summary.trackRecord.subline, '#1 suggestion resolved 40 of 99 issues \u00b7 top 3: 70 of 99 (latest 99)');
});

test('summariseMap: singular issue in Suggestion accuracy subline when total is 1', () => {
  const hit = summariseMap([], { total: 1, top1: 1, top3: 1 });
  assert.equal(hit.trackRecord.value, '100%');
  assert.equal(hit.trackRecord.subline, '#1 suggestion resolved 1 of 1 issue \u00b7 top 3: 1 of 1');
  const miss = summariseMap([], { total: 1, top1: 0, top3: 1 });
  assert.equal(miss.trackRecord.value, '0%');
  assert.equal(miss.trackRecord.subline, '#1 suggestion resolved 0 of 1 issue \u00b7 top 3: 1 of 1');
});

test('summariseMap: a zero-total track record reads as no analysis yet', () => {
  const summary = summariseMap([], { total: 0, top1: 0, top3: 0 });
  assert.equal(summary.trackRecord.value, '\u2014');
  assert.equal(summary.trackRecord.subline, 'No resolved issues analysed yet');
});

test('riskRank: single expert > concentrated > shared > no evidence > unavailable', () => {
  const single = row('a', { risk: 'single-expert', busFactor: 1, experts: [alice] });
  const concentrated = row('b', { risk: 'concentrated', busFactor: 2, experts: [alice, bob] });
  const shared = row('c', { busFactor: 2, experts: [alice, bob] });
  const empty = row('d', {});
  const unavailable = row('e', { status: 'unavailable', risk: 'single-expert', busFactor: 1, experts: [alice] });
  const ranks = [single, concentrated, shared, empty, unavailable].map(riskRank);
  assert.deepEqual(ranks, [4, 3, 2, 1, 0]);
  assert.ok(riskRank(null) === 0);
});

test('compareTopicsByUrgency: risk first, then bus factor ascending, then topic name', () => {
  const topics = [
    row('z-shared', { busFactor: 2, experts: [alice, bob] }),
    row('no-evidence', {}),
    row('solo-wide', { risk: 'single-expert', busFactor: 1, experts: [alice] }),
    row('lead', { risk: 'concentrated', busFactor: 3, experts: [alice, bob] }),
    row('unavailable', { status: 'unavailable' }),
    row('a-shared', { busFactor: 2, experts: [alice, bob] }),
    row('lead-tight', { risk: 'concentrated', busFactor: 2, experts: [bob, alice] }),
  ];
  const ordered = [...topics].sort(compareTopicsByUrgency).map(({ topic }) => topic);
  assert.deepEqual(ordered, [
    'solo-wide', 'lead-tight', 'lead', 'a-shared', 'z-shared', 'no-evidence', 'unavailable',
  ]);
});

test('needsAttention: only single-expert and concentrated rows qualify', () => {
  assert.ok(needsAttention(row('a', { risk: 'single-expert', busFactor: 1, experts: [alice] })));
  assert.ok(needsAttention(row('b', { risk: 'concentrated', busFactor: 2, experts: [alice, bob] })));
  assert.ok(!needsAttention(row('c', { busFactor: 2, experts: [alice, bob] })));
  assert.ok(!needsAttention(row('d', {})));
  assert.ok(!needsAttention(row('e', { status: 'unavailable', risk: 'single-expert' })));
  assert.ok(!needsAttention(null));
});

const carol = expert('account-carol', 1);

test('personExposure: empty map yields no people', () => {
  assert.deepEqual(personExposure([]), []);
  assert.deepEqual(personExposure(null), []);
  assert.deepEqual(personExposure(undefined), []);
});

test('personExposure: sole, lead and contributor counts are split correctly', () => {
  const topics = [
    row('solo', { risk: 'single-expert', busFactor: 1, experts: [alice] }),
    row('lead', { risk: 'concentrated', busFactor: 2, experts: [alice, bob] }),
    row('shared', { busFactor: 3, experts: [expert('account-bob', 5), expert('account-alice', 2), carol] }),
  ];
  const people = personExposure(topics);
  const byId = Object.fromEntries(people.map((person) => [person.accountId, person]));
  assert.equal(byId['account-alice'].sole, 1);
  assert.equal(byId['account-alice'].leads, 2);
  assert.equal(byId['account-alice'].contributes, 1);
  assert.equal(byId['account-bob'].sole, 0);
  assert.equal(byId['account-bob'].leads, 1);
  assert.equal(byId['account-bob'].contributes, 1);
  assert.equal(byId['account-carol'].sole, 0);
  assert.equal(byId['account-carol'].leads, 0);
  assert.equal(byId['account-carol'].contributes, 1);
});

test('personExposure: exposure is high for a sole expert, medium for a backed leader, low for a contributor', () => {
  const topics = [
    row('solo', { risk: 'single-expert', busFactor: 1, experts: [alice] }),
    row('lead', { risk: 'concentrated', busFactor: 2, experts: [bob, carol] }),
    row('shared', { busFactor: 3, experts: [alice, bob, carol] }),
  ];
  const people = personExposure(topics);
  const byId = Object.fromEntries(people.map((person) => [person.accountId, person]));
  assert.equal(byId['account-alice'].exposure, 'high');
  assert.equal(byId['account-bob'].exposure, 'medium');
  assert.equal(byId['account-carol'].exposure, 'low');
});

test('personExposure: a leader whose only topics are sole is high, not medium', () => {
  const topics = [
    row('solo-a', { risk: 'single-expert', busFactor: 1, experts: [alice] }),
    row('solo-b', { risk: 'single-expert', busFactor: 1, experts: [alice] }),
  ];
  const [person] = personExposure(topics);
  assert.equal(person.sole, 2);
  assert.equal(person.leads, 2);
  assert.equal(person.exposure, 'high');
});

test('personExposure: the backup is the NEXT expert in the topic list', () => {
  const topics = [
    row('team', { busFactor: 3, experts: [alice, bob, carol] }),
  ];
  const people = personExposure(topics);
  const byId = Object.fromEntries(people.map((person) => [person.accountId, person]));
  assert.deepEqual(byId['account-alice'].topics[0].backup, { accountId: 'account-bob', displayName: null, score: 2 });
  assert.equal(byId['account-alice'].topics[0].rank, 1);
  assert.deepEqual(byId['account-bob'].topics[0].backup, { accountId: 'account-carol', displayName: null, score: 1 });
  assert.equal(byId['account-bob'].topics[0].rank, 2);
  assert.deepEqual(byId['account-carol'].topics[0].backup, { accountId: 'account-alice', displayName: null, score: 3 });
  assert.equal(byId['account-carol'].topics[0].rank, 3);
});

test('personExposure: carries the viewer-resolved displayName onto the person and the backup', () => {
  const topics = [
    row('team', {
      busFactor: 2,
      experts: [
        { accountId: 'account-alice', displayName: 'Alice A', score: 3 },
        { accountId: 'account-bob', displayName: 'Bob B', score: 2 },
      ],
    }),
  ];
  const people = personExposure(topics);
  const byId = Object.fromEntries(people.map((person) => [person.accountId, person]));
  assert.equal(byId['account-alice'].displayName, 'Alice A');
  assert.equal(byId['account-bob'].displayName, 'Bob B');
  assert.deepEqual(byId['account-alice'].topics[0].backup, { accountId: 'account-bob', displayName: 'Bob B', score: 2 });
});

test('personExposure: a last-displayed non-leader backs up to the remaining top expert', () => {
  const topics = [
    row('billing', { risk: 'concentrated', busFactor: 2, experts: [expert('account-greg', 8), bob] }),
  ];
  const people = personExposure(topics);
  const bobRow = people.find((person) => person.accountId === 'account-bob');
  assert.deepEqual(bobRow.topics[0].backup, { accountId: 'account-greg', displayName: null, score: 8 });
  assert.equal(bobRow.topics[0].busFactorAfter, 1);
  assert.equal(bobRow.topics[0].riskAfter, 'single-expert');
});

test('personExposure: a sole expert has no backup and a bus factor after of zero', () => {
  const topics = [
    row('solo', { risk: 'single-expert', busFactor: 1, experts: [alice] }),
  ];
  const [person] = personExposure(topics);
  const detail = person.topics[0];
  assert.equal(detail.backup, null);
  assert.equal(detail.busFactorAfter, 0);
  assert.equal(detail.riskAfter, 'no-one');
});

test('personExposure: bus factor after is max(busFactor - 1, 0) and counts hidden experts', () => {
  const topics = [
    row('wide', { busFactor: 5, experts: [alice, bob, carol] }),
  ];
  const people = personExposure(topics);
  for (const person of people) {
    assert.equal(person.topics[0].busFactorAfter, 4);
  }
});

test('personExposure: risk after re-applies the concentration rule when all experts are visible', () => {
  const topics = [
    row('two', { risk: 'concentrated', busFactor: 2, experts: [expert('account-alice', 9), expert('account-bob', 1)] }),
    row('three', { busFactor: 3, experts: [expert('account-alice', 6), expert('account-bob', 2), expert('account-carol', 2)] }),
  ];
  const people = personExposure(topics);
  const aliceRow = people.find((person) => person.accountId === 'account-alice');
  const two = aliceRow.topics.find((detail) => detail.topic === 'two');
  const three = aliceRow.topics.find((detail) => detail.topic === 'three');
  assert.equal(two.riskAfter, 'single-expert');
  assert.equal(three.riskAfter, 'shared');
});

test('personExposure: risk after stays concentrated when the remaining leader still holds >= 80%', () => {
  const topics = [
    row('keep', { busFactor: 3, experts: [expert('account-bob', 9), expert('account-alice', 1), expert('account-carol', 1)] }),
  ];
  const people = personExposure(topics);
  const alice = people.find((person) => person.accountId === 'account-alice');
  assert.equal(alice.topics[0].riskAfter, 'concentrated');
});

test('personExposure: risk after keeps the current risk when hidden experts remain', () => {
  const topics = [
    row('hidden-concentrated', { risk: 'concentrated', busFactor: 4, experts: [alice, bob] }),
    row('hidden-shared', { busFactor: 4, experts: [alice, bob] }),
  ];
  const people = personExposure(topics);
  const aliceRow = people.find((person) => person.accountId === 'account-alice');
  const concentrated = aliceRow.topics.find((detail) => detail.topic === 'hidden-concentrated');
  const shared = aliceRow.topics.find((detail) => detail.topic === 'hidden-shared');
  assert.equal(concentrated.riskAfter, 'concentrated');
  assert.equal(shared.riskAfter, 'shared');
});

test('personExposure: unavailable rows are excluded entirely', () => {
  const topics = [
    row('solo', { risk: 'single-expert', busFactor: 1, experts: [alice] }),
    row('hidden', { risk: 'single-expert', busFactor: 1, status: 'unavailable', experts: [bob] }),
  ];
  const people = personExposure(topics);
  assert.deepEqual(people.map((person) => person.accountId), ['account-alice']);
});

test('personExposure: default sort is sole desc, then leads desc, then accountId', () => {
  const topics = [
    row('dave-solo', { risk: 'single-expert', busFactor: 1, experts: [expert('account-dave', 1)] }),
    row('alice-lead-1', { busFactor: 2, experts: [alice, bob] }),
    row('alice-lead-2', { busFactor: 2, experts: [alice, carol] }),
    row('bob-lead', { busFactor: 2, experts: [bob, carol] }),
    row('carol-contributes', { busFactor: 2, experts: [bob, carol] }),
  ];
  const people = personExposure(topics);
  assert.deepEqual(people.map((person) => person.accountId), [
    'account-dave', 'account-alice', 'account-bob', 'account-carol',
  ]);
});

test('personExposure: sole-count ties are broken by leads, then accountId deterministically', () => {
  const topics = [
    row('alice-solo', { risk: 'single-expert', busFactor: 1, experts: [alice] }),
    row('bob-solo', { risk: 'single-expert', busFactor: 1, experts: [bob] }),
    row('alice-leads', { busFactor: 2, experts: [alice, bob] }),
  ];
  const people = personExposure(topics);
  assert.deepEqual(people.map((person) => person.accountId), ['account-alice', 'account-bob']);
  assert.equal(people[0].sole, 1);
  assert.equal(people[0].leads, 2);
  assert.equal(people[1].sole, 1);
  assert.equal(people[1].leads, 1);
});

test('personExposure: a person appearing in several topics gets one detail per topic in input order', () => {
  const topics = [
    row('z-topic', { busFactor: 2, experts: [alice, bob] }),
    row('a-topic', { risk: 'single-expert', busFactor: 1, experts: [alice] }),
  ];
  const [person] = personExposure(topics);
  assert.equal(person.accountId, 'account-alice');
  assert.deepEqual(person.topics.map((detail) => detail.topic), ['z-topic', 'a-topic']);
  assert.equal(person.topics[0].score, 3);
  assert.equal(person.topics[1].riskAfter, 'no-one');
});

test('evidenceCountsText: singular units stay singular, plurals add an s', () => {
  assert.equal(evidenceCountsText({ issues: 1, prs: 1, docs: 1 }), '1\u00a0issue \u00b7 1\u00a0PR \u00b7 1\u00a0doc');
  assert.equal(evidenceCountsText({ issues: 2, prs: 2, docs: 2 }), '2\u00a0issues \u00b7 2\u00a0PRs \u00b7 2\u00a0docs');
  assert.equal(evidenceCountsText({ issues: 0, prs: 0, docs: 0 }), '0\u00a0issues \u00b7 0\u00a0PRs \u00b7 0\u00a0docs');
});

test('evidenceCountsText: mixed counts and a missing/partial object read cleanly', () => {
  assert.equal(evidenceCountsText({ issues: 3, prs: 1, docs: 0 }), '3\u00a0issues \u00b7 1\u00a0PR \u00b7 0\u00a0docs');
  assert.equal(evidenceCountsText({}), '0\u00a0issues \u00b7 0\u00a0PRs \u00b7 0\u00a0docs');
  assert.equal(evidenceCountsText(null), '0\u00a0issues \u00b7 0\u00a0PRs \u00b7 0\u00a0docs');
  assert.equal(evidenceCountsText({ issues: 'nope', prs: 2 }), '0\u00a0issues \u00b7 2\u00a0PRs \u00b7 0\u00a0docs');
});

function pull(id, issueKey, extra = {}) {
  return {
    id,
    issueKey,
    title: `PR ${id}`,
    url: `https://bitbucket.example/pull-requests/${id}`,
    status: 'OPEN',
    counted: false,
    ...extra,
  };
}

test('dedupePulls: the same PR linked from two issues renders once', () => {
  const pulls = dedupePulls([pull('pr-1', 'KORCA-3'), pull('pr-1', 'KORCA-5')]);
  assert.equal(pulls.length, 1);
  assert.equal(pulls[0].issueKey, 'KORCA-3');
});

test('dedupePulls: distinct PRs survive in first-seen order', () => {
  const pulls = dedupePulls([pull('pr-2', 'KORCA-4'), pull('pr-1', 'KORCA-3'), pull('pr-2', 'KORCA-9')]);
  assert.deepEqual(pulls.map(({ id }) => id), ['pr-2', 'pr-1']);
});

test('dedupePulls: a counted copy wins, whichever order the copies arrive in', () => {
  assert.equal(dedupePulls([pull('pr-1', 'KORCA-3'), pull('pr-1', 'KORCA-5', { counted: true })])[0].counted, true);
  assert.equal(dedupePulls([pull('pr-1', 'KORCA-3', { counted: true }), pull('pr-1', 'KORCA-5')])[0].counted, true);
  assert.equal(dedupePulls([pull('pr-1', 'KORCA-3'), pull('pr-1', 'KORCA-5')])[0].counted, false);
});

test('dedupePulls: the first non-empty title/url/status is kept across copies', () => {
  const pulls = dedupePulls([
    { id: 'pr-1', issueKey: 'KORCA-3', counted: true },
    { id: 'pr-1', issueKey: 'KORCA-5', title: 'Fix redis timeout', url: 'https://x/1', status: 'MERGED' },
  ]);
  assert.deepEqual(pulls, [{
    id: 'pr-1',
    issueKey: 'KORCA-3',
    counted: true,
    title: 'Fix redis timeout',
    url: 'https://x/1',
    status: 'MERGED',
  }]);
});

test('dedupePulls: id-less rows fall back to url, and rows with neither stay separate', () => {
  const pulls = dedupePulls([
    { url: 'https://x/9', issueKey: 'KORCA-3', title: 'Same PR' },
    { url: 'https://x/9', issueKey: 'KORCA-4', title: 'Same PR' },
    { issueKey: 'KORCA-5', title: 'No identity at all' },
    { issueKey: 'KORCA-6', title: 'Also no identity' },
  ]);
  assert.equal(pulls.length, 3);
  assert.deepEqual(pulls.map(({ issueKey }) => issueKey), ['KORCA-3', 'KORCA-5', 'KORCA-6']);
});

test('dedupePulls: empty input and falsy entries read as an empty list', () => {
  assert.deepEqual(dedupePulls(null), []);
  assert.deepEqual(dedupePulls([]), []);
  assert.deepEqual(dedupePulls([null, undefined]), []);
});

test('dedupePulls: the payload rows are copied, never mutated', () => {
  const first = pull('pr-1', 'KORCA-3');
  const second = pull('pr-1', 'KORCA-5', { counted: true });
  const input = [first, second];
  const pulls = dedupePulls(input);
  assert.equal(input.length, 2);
  assert.equal(first.counted, false);
  assert.equal(second.counted, true);
  assert.notEqual(pulls[0], first);
});

test('pullSource: names the three connectors the app ingests', () => {
  assert.equal(pullSource('https://github.com/acme/widget/pull-requests/12'), 'GitHub');
  assert.equal(pullSource('https://bitbucket.org/acme/widget/pull-requests/3'), 'Bitbucket');
  assert.equal(pullSource('https://gitlab.com/acme/widget/-/merge_requests/7'), 'GitLab');
});

test('pullSource: host is matched case-insensitively, with port and path ignored', () => {
  assert.equal(pullSource('https://GitHub.COM:443/Acme/Widget/pull/1'), 'GitHub');
});

test('pullSource: an unknown host gets no tag rather than a raw hostname', () => {
  assert.equal(pullSource('https://git.example.com/acme/widget/-/merge_requests/1'), null);
  assert.equal(pullSource('https://notgithub.com.acme.test/pull/1'), null);
});

test('pullSource: a missing or unparseable url gets no tag', () => {
  assert.equal(pullSource(undefined), null);
  assert.equal(pullSource(''), null);
  assert.equal(pullSource('github.com/acme/widget/pull/1'), null);
});

test('pullSource: a non-http scheme is not a connector, however host-shaped its body looks', () => {
  assert.equal(pullSource('javascript://github.com/%0aalert(1)'), null);
  assert.equal(pullSource('javascript:github.com/a/b'), null);
  assert.equal(pullSource('data:text/html;base64,aHR0cHM6Ly9naXRodWIuY29tL2EvYg=='), null);
  assert.equal(pullSource('file:///github.com/a/b'), null);
});

test('pullSource: a malformed authority gets no tag', () => {
  assert.equal(pullSource('https://github.com:garbage/x'), null);
  assert.equal(pullSource('https://'), null);
  assert.equal(pullSource('https://:443/x'), null);
  assert.equal(pullSource('not a url'), null);
});

test('pullSource: only the real host counts, not the userinfo in front of it', () => {
  assert.equal(pullSource('https://github.com@127.0.0.1/pull/1'), null);
  const withUserinfo = new URL('https://github.com/acme/widget/pull/1');
  withUserinfo.username = 'x';
  assert.equal(pullSource(withUserinfo.href), 'GitHub');
});

test('pullSource: a connector subdomain and an explicit port keep the tag', () => {
  assert.equal(pullSource('https://gist.github.com/acme/1'), 'GitHub');
  assert.equal(pullSource('https://github.com:8080/acme/widget/pull/1'), 'GitHub');
  assert.equal(pullSource('https://github.com.evil.test/acme/1'), null);
});

function searchRow(topic, names) {
  return row(topic, { experts: names.map((name, index) => ({ accountId: `account-${index}`, displayName: name, score: 1 })) });
}

test('matchesSearch: matches the topic name case-insensitively', () => {
  const topicRow = searchRow('authentication', ['Bob']);
  assert.ok(matchesSearch(topicRow, 'auth'));
  assert.ok(matchesSearch(topicRow, 'AUTH'));
  assert.ok(matchesSearch(topicRow, 'Authentication'));
  assert.ok(!matchesSearch(topicRow, 'billing'));
});

test('matchesSearch: matches any displayed expert name, not just the top one', () => {
  const topicRow = searchRow('billing', ['Alice', 'Carol Mendes']);
  assert.ok(matchesSearch(topicRow, 'carol'));
  assert.ok(matchesSearch(topicRow, 'MENDES'));
  assert.ok(!matchesSearch(topicRow, 'dave'));
});

test('matchesSearch: an empty or whitespace query matches everything', () => {
  const topicRow = searchRow('redis', ['Alice']);
  assert.ok(matchesSearch(topicRow, ''));
  assert.ok(matchesSearch(topicRow, '   '));
  assert.ok(matchesSearch(topicRow, undefined));
  assert.ok(matchesSearch(topicRow, null));
  assert.ok(!matchesSearch(null, 'redis'));
});

test('matchesSearch: an unresolved (null) display name never matches or throws', () => {
  const topicRow = row('redis', { experts: [{ accountId: 'account-x', displayName: null, score: 1 }] });
  assert.ok(!matchesSearch(topicRow, 'null'));
  assert.ok(matchesSearch(topicRow, 'redis'));
});

test('personTopicCounts: the top-expert count excludes sole topics so nothing double counts', () => {
  assert.deepEqual(personTopicCounts({ sole: 2, leads: 5, contributes: 1 }), { only: 2, top: 3, backup: 1 });
  assert.deepEqual(personTopicCounts({ sole: 0, leads: 4, contributes: 0 }), { only: 0, top: 4, backup: 0 });
  assert.deepEqual(personTopicCounts({ sole: 2, leads: 1, contributes: -1 }), { only: 2, top: 0, backup: 0 });
  assert.deepEqual(personTopicCounts(null), { only: 0, top: 0, backup: 0 });
});

test('personTopicsSortKey: sole outranks top expert, which outranks backup', () => {
  const sole = { sole: 1, leads: 1, contributes: 0 };
  const top = { sole: 0, leads: 3, contributes: 0 };
  const backup = { sole: 0, leads: 0, contributes: 50 };
  assert.ok(personTopicsSortKey(sole) > personTopicsSortKey(top));
  assert.ok(personTopicsSortKey(top) > personTopicsSortKey(backup));
  assert.equal(personTopicsSortKey({ sole: 2, leads: 5, contributes: 1 }), 2 * 1e6 + 3 * 1e3 + 1);
});

test('compareImpactTopics: sorts by severity (no-one > single-expert > concentrated > shared), then rank, then topic name', () => {
  const entries = [
    { topic: 'zeta-shared', rank: 1, riskAfter: 'shared' },
    { topic: 'alpha-shared', rank: 1, riskAfter: 'shared' },
    { topic: 'conc-rank2', rank: 2, riskAfter: 'concentrated' },
    { topic: 'conc-rank1', rank: 1, riskAfter: 'concentrated' },
    { topic: 'single-b', rank: 1, riskAfter: 'single-expert' },
    { topic: 'single-a', rank: 1, riskAfter: 'single-expert' },
    { topic: 'single-rank2', rank: 2, riskAfter: 'single-expert' },
    { topic: 'orphan-b', rank: 1, riskAfter: 'no-one' },
    { topic: 'orphan-a', rank: 1, riskAfter: 'no-one' },
  ];
  const ordered = [...entries].sort(compareImpactTopics).map((entry) => entry.topic);
  assert.deepEqual(ordered, [
    'orphan-a',
    'orphan-b',
    'single-a',
    'single-b',
    'single-rank2',
    'conc-rank1',
    'conc-rank2',
    'alpha-shared',
    'zeta-shared',
  ]);
});

test('pollDecision: never schedules a poll while a read is already in flight', () => {
  assert.deepEqual(pollDecision({
    state: 'checking', awaiting: false, reading: true, now: 1000, pollUntil: 180000,
  }), { action: 'wait' });
  assert.deepEqual(pollDecision({
    state: 'checking', awaiting: false, reading: false, now: 1000, pollUntil: 180000,
  }), { action: 'schedule', delayMs: 5000, mode: 'full' });
  assert.deepEqual(pollDecision({
    state: 'done', awaiting: true, reading: false, checkedAt: '2026-11-22T08:00:00.000Z',
    checkedBefore: '2026-11-22T08:00:00.000Z', askedAt: Date.parse('2026-11-22T08:01:00.000Z'),
    now: 2000, pollUntil: 180000,
  }), { action: 'schedule', delayMs: 5000, mode: 'status' });
});

test('pollDecision: building polls full reads and stops at the deadline', () => {
  assert.deepEqual(pollDecision({
    state: 'building', reading: false, now: 1000, pollUntil: 180000,
  }), { action: 'schedule', delayMs: 5000, mode: 'full' });
  assert.deepEqual(pollDecision({
    state: 'building', reading: true, now: 1000, pollUntil: 180000,
  }), { action: 'wait' });
  assert.deepEqual(pollDecision({
    state: 'building', reading: false, now: 180000, pollUntil: 180000,
  }), { action: 'expired' });
  assert.deepEqual(pollDecision({ state: 'empty', now: 1000, pollUntil: 180000 }), { action: 'idle' });
  assert.deepEqual(pollDecision({ state: 'build-failed', now: 1000, pollUntil: 180000 }), { action: 'idle' });
});

test('pollDecision: settles when checkedAt moves past the pre-click snapshot or expires at deadline', () => {
  assert.deepEqual(pollDecision({
    state: 'done', awaiting: true, reading: false, checkedAt: '2026-11-22T08:02:00.000Z',
    checkedBefore: '2026-11-22T08:00:00.000Z', askedAt: Date.parse('2026-11-22T08:05:00.000Z'),
    now: 2000, pollUntil: 180000,
  }), { action: 'settled' }, 'a new checkedAt settles even under client/server clock skew');
  assert.deepEqual(pollDecision({
    state: 'checking', awaiting: true, reading: false, now: 180000, pollUntil: 180000,
  }), { action: 'expired' });
  assert.deepEqual(pollDecision({
    state: 'done', awaiting: false, reading: false, now: 1000, pollUntil: 180000,
  }), { action: 'idle' });
});

test('T4f P2-1: ExpertiseMap polling deadline never renews on subsequent checking responses', async () => {
  const fs = await import('node:fs');
  const { createRequire } = await import('node:module');
  const req = createRequire(new URL('../../package.json', import.meta.url));
  const React = req('react');
  const { act, create } = req('react-test-renderer');
  const source = fs.readFileSync(new URL('../frontend/ExpertiseMap.jsx', import.meta.url), 'utf8');
  const prefix = source.slice(source.indexOf('const ExpertiseMap = () => {'), source.indexOf('  const setView ='));
  let clock = 1700000000000;
  const start = clock;
  let id = 0;
  const timers = new Map();
  const later = (fn, delay) => { id += 1; timers.set(id, { at: clock + delay, fn }); return id; };
  const cancel = (timerId) => timers.delete(timerId);
  let reads = 0;
  const invoke = (name) => {
    if (name === 'readKorcaAdmin') return Promise.resolve({ admin: false });
    reads += 1;
    return new Promise((resolve) => later(() => resolve({ state: 'checking', topics: [] }), 6000));
  };
  class FakeDate extends Date { static now() { return clock; } }
  const Component = new Function(
    'React', 'invoke', 'pollDecision', 'MAP_PAGE_SIZE', 'setTimeout', 'clearTimeout', 'Date',
    `const { useEffect, useRef, useState } = React;\n${prefix}\nreturn null; }; return ExpertiseMap;`,
  )(React, invoke, pollDecision, 10, later, cancel, FakeDate);
  let tree;
  await act(async () => { tree = create(React.createElement(Component)); });
  let steps = 0;
  while (timers.size && steps < 200) {
    steps += 1;
    const next = [...timers.values()].sort((a, b) => a.at - b.at)[0];
    if (next.at > start + 600000) break;
    clock = next.at;
    const due = [...timers].filter(([, x]) => x.at <= clock);
    await act(async () => {
      for (const [timerId, x] of due) {
        timers.delete(timerId);
        x.fn();
      }
      await Promise.resolve();
    });
  }
  await act(async () => { tree.unmount(); });
  assert.ok(reads <= 18, `3-minute polling deadline must stop reads before 10 minutes (got ${reads} reads)`);
  assert.equal(timers.size, 0, 'no polling timer left scheduled after deadline expires');
});

const areaRow = (topic, area, opts = {}) => ({ ...row(topic, opts), area });

test('summariseAreas: bands partition the topics, at-risk is single+concentrated, most single-expert first', () => {
  const rows = [
    areaRow('a1', 'Backend', { risk: 'single-expert', busFactor: 1, experts: [alice] }),
    areaRow('a2', 'Backend', { risk: 'concentrated', busFactor: 2, topShare: 0.9, experts: [alice, bob] }),
    areaRow('a3', 'Backend', { busFactor: 2, experts: [bob, alice] }),
    areaRow('d1', 'Data', { risk: 'single-expert', busFactor: 1, experts: [bob] }),
    areaRow('d2', 'Data', { risk: 'single-expert', busFactor: 1, experts: [alice] }),
    areaRow('s1', 'Security', { busFactor: 3, experts: [alice, bob] }),
  ];
  const summary = summariseAreas(rows);
  assert.deepEqual(summary.map((entry) => entry.area), ['Data', 'Backend', 'Security'],
    'single-expert count first: Data (2 single) before Backend (1 single, 2 at-risk) before Security (0)');
  const backend = summary.find((entry) => entry.area === 'Backend');
  assert.equal(backend.topics, 3);
  assert.equal(backend.single, 1);
  assert.equal(backend.concentrated, 1);
  assert.equal(backend.shared, 1);
  assert.equal(backend.atRisk, 2);
  assert.deepEqual(backend.topPeople.map((person) => [person.accountId, person.topics]),
    [['account-alice', 2], ['account-bob', 1]]);
});

test('summariseAreas: unavailable and expert-less rows never count; ties break by name; order ignores row order', () => {
  const rows = [
    areaRow('hidden', 'Data', { risk: 'single-expert', status: 'unavailable', experts: [alice] }),
    areaRow('empty', 'Data', { experts: [] }),
    areaRow('zeta', 'Zeta', { risk: 'single-expert', busFactor: 1, experts: [alice] }),
    areaRow('alpha', 'Alpha', { risk: 'single-expert', busFactor: 1, experts: [bob] }),
    { topic: 'no-area', experts: [alice] },
  ];
  const forward = summariseAreas(rows);
  const backward = summariseAreas([...rows].reverse());
  assert.deepEqual(forward, backward, 'the order never depends on row order');
  assert.deepEqual(forward.map((entry) => entry.area), ['Alpha', 'Zeta'], 'equal risk breaks alphabetically');
  assert.deepEqual(summariseAreas([]), []);
  assert.deepEqual(summariseAreas(null), []);
});

test('riskiestArea: empty, no-area, unavailable and all-shared rows yield None / No area at risk', () => {
  const none = { area: null, value: 'None', subline: 'No area at risk', atRisk: 0, topics: 0, single: 0 };
  assert.deepEqual(riskiestArea([]), none);
  assert.deepEqual(riskiestArea(null), none);
  assert.deepEqual(riskiestArea([
    areaRow('shared-1', 'Platform', { busFactor: 3, experts: [alice, bob] }),
    areaRow('hidden', 'Backend', { risk: 'single-expert', status: 'unavailable', experts: [alice] }),
    areaRow('empty', 'Data', { risk: 'single-expert', experts: [] }),
    row('no-area', { risk: 'single-expert', busFactor: 1, experts: [alice] }),
  ]), none);
});

test('riskiestArea: most at-risk topics wins first (even against more single-expert topics)', () => {
  const rows = [
    areaRow('b1', 'Backend', { risk: 'single-expert', busFactor: 1, experts: [alice] }),
    areaRow('b2', 'Backend', { risk: 'concentrated', busFactor: 2, experts: [alice, bob] }),
    areaRow('b3', 'Backend', { risk: 'concentrated', busFactor: 2, experts: [bob, alice] }),
    areaRow('b4', 'Backend', { busFactor: 3, experts: [alice, bob] }),
    areaRow('d1', 'Data', { risk: 'single-expert', busFactor: 1, experts: [alice] }),
    areaRow('d2', 'Data', { risk: 'single-expert', busFactor: 1, experts: [bob] }),
  ];
  assert.deepEqual(riskiestArea(rows), {
    area: 'Backend',
    value: 'Backend',
    subline: '3 of 4 topics at risk \u00b7 1 single-expert',
    atRisk: 3,
    topics: 4,
    single: 1,
  });
  assert.deepEqual(summariseMap(rows, null).riskiestArea, riskiestArea(rows));
});

test('riskiestArea: ties break by more single-expert, then higher at-risk share, then name A-Z', () => {
  const tieSingle = [
    areaRow('a1', 'Alpha', { risk: 'single-expert', busFactor: 1, experts: [alice] }),
    areaRow('a2', 'Alpha', { risk: 'concentrated', busFactor: 2, experts: [alice, bob] }),
    areaRow('z1', 'Zeta', { risk: 'single-expert', busFactor: 1, experts: [alice] }),
    areaRow('z2', 'Zeta', { risk: 'single-expert', busFactor: 1, experts: [bob] }),
    areaRow('z3', 'Zeta', { busFactor: 3, experts: [alice, bob] }),
  ];
  assert.equal(riskiestArea(tieSingle).value, 'Zeta');
  assert.equal(riskiestArea(tieSingle).subline, '2 of 3 topics at risk \u00b7 2 single-expert');

  const tieShare = [
    areaRow('a1', 'Alpha', { risk: 'single-expert', busFactor: 1, experts: [alice] }),
    areaRow('a2', 'Alpha', { risk: 'concentrated', busFactor: 2, experts: [alice, bob] }),
    areaRow('a3', 'Alpha', { busFactor: 3, experts: [alice, bob] }),
    areaRow('a4', 'Alpha', { busFactor: 3, experts: [alice, bob] }),
    areaRow('z1', 'Zeta', { risk: 'single-expert', busFactor: 1, experts: [alice] }),
    areaRow('z2', 'Zeta', { risk: 'concentrated', busFactor: 2, experts: [bob, alice] }),
  ];
  assert.equal(riskiestArea(tieShare).value, 'Zeta');
  assert.equal(riskiestArea(tieShare).subline, '2 of 2 topics at risk \u00b7 1 single-expert');

  const tieAlpha = [
    areaRow('z1', 'Zeta', { risk: 'single-expert', busFactor: 1, experts: [alice] }),
    areaRow('z2', 'Zeta', { busFactor: 2, experts: [alice, bob] }),
    areaRow('a1', 'Alpha', { risk: 'single-expert', busFactor: 1, experts: [bob] }),
    areaRow('a2', 'Alpha', { busFactor: 2, experts: [bob, alice] }),
  ];
  assert.equal(riskiestArea(tieAlpha).value, 'Alpha');
  assert.equal(riskiestArea([...tieAlpha].reverse()).value, 'Alpha');
  assert.equal(riskiestArea(tieAlpha).subline, '1 of 2 topics at risk \u00b7 1 single-expert');
});

test('T8: checkedStatusLabel renders "Checked for you at <time> · refreshing…" while refreshing', () => {
  assert.equal(checkedStatusLabel({ checkedAt: 'Nov 22, 2026, 7:15 PM', refreshing: true }),
    'Checked for you at Nov 22, 2026, 7:15 PM \u00b7 refreshing\u2026');
  assert.equal(checkedStatusLabel({ checkedAt: 'Nov 22, 2026, 7:15 PM', refreshing: false }),
    'Checked for you at Nov 22, 2026, 7:15 PM');
  assert.equal(checkedStatusLabel({ checkedAt: 'Nov 22, 2026, 7:15 PM', legacy: true, refreshing: true }),
    'First-run scan: Nov 22, 2026, 7:15 PM');
  assert.equal(checkedStatusLabel({ checkedAt: null, refreshing: true }), 'Checking your access again now\u2026');
  assert.equal(checkedStatusLabel({ checkedAt: null, refreshing: false }), null);
});

test('T8: pollDecision polls status while state=done and refreshing=true, settles on new checkedAt, stops at deadline', () => {
  const oldAt = '2026-11-22T08:00:00.000Z';
  const newAt = '2026-11-22T11:00:00.000Z';
  assert.deepEqual(pollDecision({
    state: 'done', awaiting: false, refreshing: true, reading: false,
    checkedAt: oldAt, checkedBefore: oldAt, askedAt: 1000, now: 2000, pollUntil: 180000,
  }), { action: 'schedule', delayMs: 5000, mode: 'status' });
  assert.deepEqual(pollDecision({
    state: 'done', awaiting: false, refreshing: true, reading: false,
    checkedAt: newAt, checkedBefore: oldAt, askedAt: 1000, now: 2000, pollUntil: 180000,
  }), { action: 'settled' });
  assert.deepEqual(pollDecision({
    state: 'done', awaiting: false, refreshing: true, reading: false,
    checkedAt: oldAt, checkedBefore: oldAt, askedAt: 1000, now: 180000, pollUntil: 180000,
  }), { action: 'expired' });
});

test('T8: ExpertiseMap polls boundedly on stale-while-refreshing and refreshes in place when published', async () => {
  const fs = await import('node:fs');
  const { createRequire } = await import('node:module');
  const req = createRequire(new URL('../../package.json', import.meta.url));
  const React = req('react');
  const { act, create } = req('react-test-renderer');
  const source = fs.readFileSync(new URL('../frontend/ExpertiseMap.jsx', import.meta.url), 'utf8');
  const prefix = source.slice(source.indexOf('const ExpertiseMap = () => {'), source.indexOf('  const setView ='));

  const runScenario = async (publishAfterPolls) => {
    let clock = 1700000000000;
    const start = clock;
    let id = 0;
    const timers = new Map();
    const later = (fn, delay) => { id += 1; timers.set(id, { at: clock + delay, fn }); return id; };
    const cancel = (timerId) => timers.delete(timerId);
    let fullReads = 0;
    let statusReads = 0;
    const oldAt = '2026-11-22T08:00:00.000Z';
    const newAt = '2026-11-22T11:00:00.000Z';
    const invoke = (name, args) => {
      if (name === 'readKorcaAdmin') return Promise.resolve({ admin: false });
      if (args?.statusOnly) {
        statusReads += 1;
        const done = publishAfterPolls != null && statusReads >= publishAfterPolls;
        return Promise.resolve({ state: 'status', refreshing: !done, checkedAt: done ? newAt : oldAt });
      }
      fullReads += 1;
      const done = publishAfterPolls != null && statusReads >= publishAfterPolls;
      return Promise.resolve({
        state: 'done', refreshing: !done, stale: !done, checkedAt: done ? newAt : oldAt, topics: [],
      });
    };
    class FakeDate extends Date { static now() { return clock; } }
    const Component = new Function(
      'React', 'invoke', 'pollDecision', 'MAP_PAGE_SIZE', 'setTimeout', 'clearTimeout', 'Date',
      `const { useEffect, useRef, useState } = React;\n${prefix}\nreturn null; }; return ExpertiseMap;`,
    )(React, invoke, pollDecision, 10, later, cancel, FakeDate);
    let tree;
    await act(async () => { tree = create(React.createElement(Component)); });
    let steps = 0;
    while (timers.size && steps < 200) {
      steps += 1;
      const next = [...timers.values()].sort((a, b) => a.at - b.at)[0];
      if (next.at > start + 600000) break;
      clock = next.at;
      const due = [...timers].filter(([, x]) => x.at <= clock);
      await act(async () => {
        for (const [timerId, x] of due) {
          timers.delete(timerId);
          x.fn();
        }
        await Promise.resolve();
      });
    }
    await act(async () => { tree.unmount(); });
    return { fullReads, statusReads, remainingTimers: timers.size };
  };

  const refreshed = await runScenario(3);
  assert.equal(refreshed.statusReads, 3, 'polls statusOnly until published');
  assert.equal(refreshed.fullReads, 2, 'initial stale read + one in-place refresh after publish');
  assert.equal(refreshed.remainingTimers, 0, 'polling stops once refreshed');

  const bounded = await runScenario(null);
  assert.equal(bounded.fullReads, 1, 'statusOnly polling never repeats heavy full reads while refreshing');
  assert.ok(bounded.statusReads >= 1 && bounded.statusReads <= 36, `bounded within 3 minutes (got ${bounded.statusReads})`);
  assert.equal(bounded.remainingTimers, 0, 'no polling timer left scheduled after deadline');
});

async function compileFrontend(relPath) {
  const fs = await import('node:fs');
  const { createRequire } = await import('node:module');
  const req = createRequire(new URL('../../package.json', import.meta.url));
  const parser = req('@babel/parser');
  const traverse = req('@babel/traverse').default;
  const t = req('@babel/types');
  const generate = req('@babel/generator').default;
  const React = req('react');
  const ast = parser.parse(fs.readFileSync(new URL(relPath, import.meta.url), 'utf8'), { sourceType: 'module', plugins: ['jsx'] });
  traverse(ast, {
    ImportDeclaration(p) { p.remove(); },
    ExportNamedDeclaration(p) { p.replaceWith(p.node.declaration); },
    JSXElement: {
      exit(p) {
        const n = p.node;
        const name = n.openingElement.name;
        const type = /^[a-z]/.test(name.name) ? t.stringLiteral(name.name) : t.identifier(name.name);
        const attrs = n.openingElement.attributes.map((a) => (a.type === 'JSXSpreadAttribute'
          ? t.spreadElement(a.argument)
          : t.objectProperty(t.stringLiteral(a.name.name), !a.value ? t.booleanLiteral(true)
            : a.value.type === 'JSXExpressionContainer' ? a.value.expression : a.value)));
        const children = n.children.flatMap((c) => (c.type === 'JSXText'
          ? (c.value.trim() ? [t.stringLiteral(c.value.replace(/\s+/g, ' '))] : [])
          : c.type === 'JSXExpressionContainer'
            ? (c.expression.type === 'JSXEmptyExpression' ? [] : [c.expression])
            : [c]));
        p.replaceWith(t.callExpression(t.memberExpression(t.identifier('React'), t.identifier('createElement')),
          [type, t.objectExpression(attrs), ...children]));
      },
    },
  });
  return { code: generate(ast).code, React, req };
}

const UI_KIT_NAMES = ['Badge', 'Box', 'Button', 'DynamicTable', 'EmptyState', 'Heading', 'HorizontalStackBarChart',
  'Icon', 'Inline', 'Label', 'Lozenge', 'Modal', 'ModalBody', 'ModalFooter', 'ModalHeader', 'ModalTitle',
  'ModalTransition', 'Pagination', 'Pressable', 'SectionMessage', 'Select', 'Spinner', 'Stack', 'Text',
  'Textfield', 'Toggle', 'Tooltip', 'User'];

function uiKitStubs() {
  return Object.fromEntries(UI_KIT_NAMES.map((name) => [name, name]));
}

test('T10 review P1: the shared SettingControls module mounts no root; the map imports it, not the admin entry', async () => {
  const fs = await import('node:fs');
  const { code, React, req } = await compileFrontend('../frontend/SettingControls.jsx');
  const { act, create } = req('react-test-renderer');
  const { ForgeReconciler } = req(new URL('../../node_modules/@forge/react/out/reconciler.js', import.meta.url).pathname);
  const captures = [];
  const prevSelf = globalThis.self;
  globalThis.self = { __bridge: { callBridge(command, data) { if (command === 'reconcile') captures.push(data.forgeDoc); } } };
  try {
    const exported = new Function('React', ...UI_KIT_NAMES, `${code}\nreturn { SettingToggle };`)(React, ...UI_KIT_NAMES.map((n) => n));
    let tree;
    await act(async () => {
      tree = create(React.createElement(exported.SettingToggle, { id: 'x', label: 'L', description: 'D', checked: true, disabled: false, onChange() {} }));
    });
    assert.equal(captures.length, 0, 'importing/rendering the shared module must not call ForgeReconciler.render');
    assert.equal(tree.root.findByType('Toggle').props.isChecked, true);
    await act(async () => { tree.unmount(); });
  } finally {
    globalThis.self = prevSelf;
  }
  const mapSource = fs.readFileSync(new URL('../frontend/ExpertiseMap.jsx', import.meta.url), 'utf8');
  const adminSource = fs.readFileSync(new URL('../frontend/AdminSettings.jsx', import.meta.url), 'utf8');
  assert.match(mapSource, /import \{ SettingToggle \} from '\.\/SettingControls\.jsx';/);
  assert.ok(!/from '\.\/AdminSettings\.jsx'/.test(mapSource), 'the map must not import the admin entry file (its module-level render mounts a second root)');
  assert.match(adminSource, /import \{ SettingToggle \} from '\.\/SettingControls\.jsx';/);
  assert.match(adminSource, /ForgeReconciler\.render\(<AdminSettings \/>\);/, 'the admin entry keeps its own single render call');
});

test('T10 review P2: reopening settings resets the form and disables Save until the fresh read succeeds', async () => {
  const { code, React, req } = await compileFrontend('../frontend/ExpertiseMap.jsx');
  const { act, create } = req('react-test-renderer');
  const summary = await import('./summary.js');
  const settings = await import('./settings.js');
  const original = { ...settings.defaultSettings() };
  const pending = [];
  const writes = [];
  let readCount = 0;
  const invoke = (name, payload) => {
    if (name === 'readKorcaMapSettings') {
      readCount += 1;
      if (readCount === 1) return Promise.resolve({ state: 'ok', admin: true, settings: original });
      return new Promise((resolve) => pending.push(resolve));
    }
    if (name === 'listKorcaSpaces') return Promise.resolve({ state: 'unavailable' });
    if (name === 'saveKorcaSettings') { writes.push(payload); return Promise.resolve({ state: 'ok', settings: payload }); }
    throw new Error(name);
  };
  const deps = {
    React, useEffect: React.useEffect, useRef: React.useRef, useState: React.useState,
    ForgeReconciler: { render() {} }, invoke, ...summary, ...settings, ...uiKitStubs(),
    Popup: ({ isOpen, content, trigger }) => React.createElement(React.Fragment, null, trigger(), isOpen ? content() : null),
    SettingToggle: (props) => React.createElement('Toggle', props),
  };
  const Component = new Function(...Object.keys(deps), `${code}\nreturn SettingsPopup;`)(...Object.values(deps));
  const props = { open: true, onOpenChange() {}, map: { sourceFlags: original }, onSaved() {} };
  let tree;
  await act(async () => { tree = create(React.createElement(Component, props)); });
  const prToggle = () => tree.root.findAllByType('Toggle').find((n) => n.props.id === 'map-settings-pr');
  const saveButton = () => tree.root.findAllByType('Button').find((n) => {
    const c = n.props.children;
    return c === 'Save' || (Array.isArray(c) && c.includes('Save'));
  });
  await act(async () => { prToggle().props.onChange({ target: { checked: false } }); });
  await act(async () => { tree.update(React.createElement(Component, { ...props, open: false })); });
  await act(async () => { tree.update(React.createElement(Component, { ...props, open: true })); });
  assert.equal(pending.length, 1, 'the second opening started its own read');
  assert.equal(saveButton(), undefined, 'no Save button while the fresh read runs');
  assert.equal(prToggle().props.checked, true, 'the form was reset to the read-only flags, not the previous edit');
  assert.equal(prToggle().props.disabled, true, 'editing is disabled while the fresh read runs');
  assert.ok(tree.root.findAllByType('Spinner').length > 0, 'a spinner shows while the fresh read runs');
  assert.equal(writes.length, 0, 'nothing can be submitted before the fresh read');
  const fresh = { ...original, pullRequestsEnabled: false };
  await act(async () => { pending[0]({ state: 'ok', admin: true, settings: fresh }); });
  const save2 = saveButton();
  assert.equal(save2.props.isDisabled, false);
  assert.equal(prToggle().props.checked, false, 'the form shows the fresh read, not the previous opening');
  await act(async () => { await save2.props.onClick(); });
  assert.equal(writes.length, 1);
  assert.equal(writes[0].pullRequestsEnabled, false, 'Save submits the fresh values');
  await act(async () => { tree.unmount(); });
});

test('T10 review P2: the pager ignores clicks while a view switch read is in flight', async () => {
  const { code, React, req } = await compileFrontend('../frontend/ExpertiseMap.jsx');
  const { act, create } = req('react-test-renderer');
  const summary = await import('./summary.js');
  const settings = await import('./settings.js');
  const requests = [];
  const initial = {
    state: 'done', view: 'topics', topics: [], people: [], matched: 50,
    page: 1, pages: 5, pageSize: 10, from: 1, to: 10, cards: summary.summariseMap([], null),
    areaOptions: [], sourceFlags: settings.defaultSettings(),
  };
  const invoke = (name, payload) => {
    if (name === 'readKorcaAdmin') return Promise.resolve({ admin: false });
    if (name === 'readExpertiseMap') {
      requests.push(payload);
      return requests.length === 1 ? Promise.resolve(initial) : new Promise(() => {});
    }
    return Promise.resolve({ state: 'unavailable' });
  };
  const deps = {
    React, useEffect: React.useEffect, useRef: React.useRef, useState: React.useState,
    ForgeReconciler: { render() {} }, invoke, ...summary, ...settings, ...uiKitStubs(),
    Popup: ({ isOpen, content, trigger }) => React.createElement(React.Fragment, null, trigger(), isOpen ? content() : null),
    SettingToggle: (props) => React.createElement('Toggle', props),
  };
  const Component = new Function(...Object.keys(deps), `${code}\nreturn ExpertiseMap;`)(...Object.values(deps));
  let tree;
  await act(async () => { tree = create(React.createElement(Component)); });
  const peopleSegment = tree.root.findAllByType('Pressable').find((n) => n.findAllByType('Text').some((x) => x.props.children === 'People'));
  await act(async () => { peopleSegment.props.onClick(); });
  assert.deepEqual(requests.at(-1), { view: 'people', query: '', attention: false, sort: 'urgency', page: 1, pageSize: 10, area: '' });
  const pager = tree.root.findByType('Pagination');
  assert.deepEqual(pager.props.pages, [1, 2, 3, 4, 5], 'the old pager still shows Topics bounds while People loads');
  await act(async () => { pager.props.onChange(5); });
  assert.equal(requests.length, 2, 'a click on the stale pager while loading sends no request');
  await act(async () => { tree.unmount(); });
});

test('T10e P2: a late save from an earlier opening never replaces the reopened draft', async () => {
  const { code, React, req } = await compileFrontend('../frontend/ExpertiseMap.jsx');
  const { act, create } = req('react-test-renderer');
  const summary = await import('./summary.js');
  const settings = await import('./settings.js');
  const original = { ...settings.defaultSettings() };
  const reads = [];
  const writes = [];
  let savedCalls = 0;
  const invoke = (name, payload) => {
    if (name === 'readKorcaMapSettings') return new Promise((resolve) => reads.push(resolve));
    if (name === 'listKorcaSpaces') return Promise.resolve({ state: 'unavailable' });
    if (name === 'saveKorcaSettings') {
      const entry = { payload, settle: null };
      entry.promise = new Promise((resolve) => { entry.settle = resolve; });
      writes.push(entry);
      return entry.promise;
    }
    throw new Error(name);
  };
  const deps = {
    React, useEffect: React.useEffect, useRef: React.useRef, useState: React.useState,
    ForgeReconciler: { render() {} }, invoke, ...summary, ...settings, ...uiKitStubs(),
    Popup: ({ isOpen, content, trigger }) => React.createElement(React.Fragment, null, trigger(), isOpen ? content() : null),
    SettingToggle: (props) => React.createElement('Toggle', props),
  };
  const Component = new Function(...Object.keys(deps), `${code}\nreturn SettingsPopup;`)(...Object.values(deps));
  const props = { open: true, onOpenChange() {}, map: { sourceFlags: original }, onSaved() { savedCalls += 1; } };
  let tree;
  await act(async () => { tree = create(React.createElement(Component, props)); });
  const prToggle = () => tree.root.findAllByType('Toggle').find((n) => n.props.id === 'map-settings-pr');
  const saveButton = () => tree.root.findAllByType('Button').find((n) => {
    const c = n.props.children;
    return c === 'Save' || c === 'Saving\u2026' || (Array.isArray(c) && (c.includes('Save') || c.includes('Saving\u2026')));
  });
  await act(async () => { reads[0]({ state: 'ok', admin: true, settings: original }); });
  await act(async () => { prToggle().props.onChange({ target: { checked: false } }); });
  await act(async () => { saveButton().props.onClick(); });
  assert.equal(writes.length, 1);
  assert.equal(writes[0].payload.pullRequestsEnabled, false);
  await act(async () => { tree.update(React.createElement(Component, { ...props, open: false })); });
  await act(async () => { tree.update(React.createElement(Component, { ...props, open: true })); });
  assert.equal(reads.length, 1, 'the fresh read waits for the earlier save to settle');
  assert.equal(prToggle().props.disabled, true, 'the reopened popup stays read-only while the earlier save is in flight');
  assert.ok(saveButton() === undefined || saveButton().props.isDisabled, 'no enabled Save while the earlier save is in flight');
  assert.ok(JSON.stringify(tree.toJSON()).includes('Saving'), 'the panel says Saving\u2026');
  const savedSettings = { ...original, pullRequestsEnabled: false };
  await act(async () => { writes[0].settle({ state: 'ok', settings: savedSettings }); });
  assert.equal(reads.length, 2, 'the fresh read starts once the earlier save settles');
  assert.equal(savedCalls, 1, 'the settled save still refreshes the map');
  await act(async () => { reads[1]({ state: 'ok', admin: true, settings: savedSettings }); });
  await act(async () => { prToggle().props.onChange({ target: { checked: true } }); });
  await act(async () => { saveButton().props.onClick(); });
  assert.equal(writes.length, 2);
  assert.equal(writes[1].payload.pullRequestsEnabled, true);
  await act(async () => { tree.update(React.createElement(Component, { ...props, open: false })); });
  await act(async () => { tree.update(React.createElement(Component, { ...props, open: true })); });
  assert.equal(reads.length, 2, 'opening 3 waits for opening 2\u2019s in-flight save');
  assert.ok(JSON.stringify(tree.toJSON()).includes('Saving'), 'opening 3 shows Saving\u2026');
  await act(async () => { writes[1].settle({ state: 'ok', settings: writes[1].payload }); });
  assert.equal(reads.length, 3, 'opening 3 reads after the save settles');
  await act(async () => { reads[2]({ state: 'ok', admin: true, settings: writes[1].payload }); });
  await act(async () => { prToggle().props.onChange({ target: { checked: false } }); });
  assert.equal(prToggle().props.checked, false, 'opening 3 draft is editable');
  assert.equal(prToggle().props.disabled, false);
  assert.equal(savedCalls, 2, 'only the two real saves refreshed the map');
  assert.equal(writes.length, 2, 'no extra write was sent');
  assert.ok(!JSON.stringify(tree.toJSON()).includes('Settings saved'), 'no stale success notice leaks into the new opening');
  await act(async () => { tree.unmount(); });
});

test('panelStatusLabel: maps every panel.js status value to plain words', () => {
  assert.equal(panelStatusLabel('recommend'), 'Recommended');
  assert.equal(panelStatusLabel('ambiguous'), 'Close candidates');
  assert.equal(panelStatusLabel('abstain'), 'No suggestion');
  assert.equal(panelStatusLabel('failed'), 'Analysis did not complete');
  assert.equal(panelStatusLabel('not-analysed'), 'Not analysed');
  assert.equal(panelStatusLabel('pending'), 'Pending');
  assert.equal(panelStatusLabel('limit'), 'Limit reached');
  assert.equal(panelStatusLabel('unavailable'), 'Unavailable');
  assert.equal(panelStatusLabel('no-access'), 'No access');
  assert.equal(panelStatusLabel('custom-state'), 'custom-state');
  assert.equal(panelStatusLabel(''), 'Unavailable');
  assert.equal(panelStatusLabel(null), 'Unavailable');
  assert.equal(panelStatusLabel(undefined), 'Unavailable');
});

test('suggestedExpertsHeading, accordionToggleLabel and expertToggleLabel: accessible disclosure labels', () => {
  assert.equal(suggestedExpertsHeading([]), 'Suggested experts (0)');
  assert.equal(suggestedExpertsHeading([{ accountId: 'a' }]), 'Suggested experts (1)');
  assert.equal(suggestedExpertsHeading([{ accountId: 'a' }, { accountId: 'b' }, { accountId: 'c' }]), 'Suggested experts (3)');
  assert.equal(suggestedExpertsHeading([{ accountId: 'a' }, { accountId: 'b' }, { accountId: 'c' }, { accountId: 'd' }]), 'Suggested experts (3)');
  assert.equal(suggestedExpertsHeading(null), 'Suggested experts (0)');

  assert.equal(accordionToggleLabel(true), 'Collapse suggested experts');
  assert.equal(accordionToggleLabel(false), 'Expand suggested experts');

  assert.equal(candidateLabel({ accountId: 'acct-1', displayName: 'Greg' }, 0), 'Greg');
  assert.equal(candidateLabel({ accountId: 'acct-1', pulls: [{ author: { accountId: 'acct-1', name: 'Greg P' } }] }, 0), 'Greg P');
  assert.equal(candidateLabel({ accountId: 'acct-1', pulls: [{ author: { accountId: 'other', name: 'Other' } }] }, 0), 'acct-1');
  assert.equal(candidateLabel({}, 1), 'expert 2');

  assert.equal(expertToggleLabel({ accountId: 'acct-1', displayName: 'Greg' }, true, 0), 'Hide evidence for Greg');
  assert.equal(expertToggleLabel({ accountId: 'acct-1', displayName: 'Greg' }, false, 0), 'Show evidence for Greg');
});

test('defaultExpandedExperts, mergeExpandedExperts, isExpertExpanded and toggleExpertExpanded', () => {
  const candidates = [
    { accountId: 'account-greg', score: 1.09 },
    { accountId: 'account-alice', score: 0.64 },
    { accountId: 'account-daisy', score: 0.49 },
    { accountId: 'account-extra', score: 0.1 },
  ];
  const initial = defaultExpandedExperts(candidates);
  assert.deepEqual(initial, {
    'account-greg': true,
    'account-alice': false,
    'account-daisy': false,
  });
  assert.equal(isExpertExpanded(initial, 'account-greg', 0), true);
  assert.equal(isExpertExpanded(initial, 'account-alice', 1), false);
  assert.equal(isExpertExpanded(initial, 'account-daisy', 2), false);
  assert.equal(isExpertExpanded({}, 'account-greg', 0), true);
  assert.equal(isExpertExpanded({}, 'account-alice', 1), false);
  assert.equal(isExpertExpanded(null, 'account-greg', 0), true);
  assert.equal(isExpertExpanded(null, 'account-alice', 1), false);
  assert.deepEqual(defaultExpandedExperts(null), {});
  assert.deepEqual(defaultExpandedExperts([null, {}]), {});

  const afterOpen2 = toggleExpertExpanded(initial, 'account-alice', 1);
  assert.equal(initial['account-alice'], false, 'previous state map is not mutated');
  assert.equal(isExpertExpanded(afterOpen2, 'account-greg', 0), true);
  assert.equal(isExpertExpanded(afterOpen2, 'account-alice', 1), true);
  const afterClose1 = toggleExpertExpanded(afterOpen2, 'account-greg', 0);
  assert.equal(isExpertExpanded(afterClose1, 'account-greg', 0), false);
  assert.equal(isExpertExpanded(afterClose1, 'account-alice', 1), true);

  const mergedSameLead = mergeExpandedExperts(afterClose1, [
    { accountId: 'account-greg', score: 1.09 },
    { accountId: 'account-alice', score: 0.64 },
    { accountId: 'account-bob', score: 0.3 },
  ]);
  assert.deepEqual(mergedSameLead, {
    'account-greg': false,
    'account-alice': true,
    'account-bob': false,
  });
  const mergedNewLead = mergeExpandedExperts(afterClose1, [
    { accountId: 'account-carol', score: 1.5 },
    { accountId: 'account-greg', score: 1.09 },
    { accountId: 'account-alice', score: 0.64 },
  ]);
  assert.deepEqual(mergedNewLead, {
    'account-carol': true,
    'account-greg': false,
    'account-alice': true,
  });
});

test('candidateSetChanged, nextAccordionOpen and hasVisibleEvidence', () => {
  const setA = [{ accountId: 'a' }, { accountId: 'b' }];
  const setA2 = [{ accountId: 'a' }, { accountId: 'b' }];
  const setB = [{ accountId: 'b' }, { accountId: 'a' }];
  assert.equal(candidateSetChanged(setA, setA2), false);
  assert.equal(candidateSetChanged(setA, setB), true);
  assert.equal(candidateSetChanged(null, setA), true);
  assert.equal(candidateSetChanged([], setA), true);
  assert.equal(nextAccordionOpen(false, setA, setA2), false, 'unchanged candidate set preserves user collapse');
  assert.equal(nextAccordionOpen(false, setA, setB), true, 'changed candidate set resets accordionOpen to true');

  assert.equal(hasVisibleEvidence(null), false);
  assert.equal(hasVisibleEvidence({ accountId: 'a', evidence: [], pulls: [], docs: [] }), false);
  assert.equal(hasVisibleEvidence({ accountId: 'a', evidence: [{ key: 'K-1' }], pulls: [], docs: [] }), true);
  assert.equal(hasVisibleEvidence({ accountId: 'a', evidence: [], pulls: [{ id: '1' }], docs: [] }), true);
  assert.equal(hasVisibleEvidence({ accountId: 'a', evidence: [], pulls: [], docs: [{ pageId: '1' }] }), true);
});

test('T12 OwnerPanel: separate chevron Pressables (no User/Text inside button), merge/reset on refresh, empty-evidence guard, and legacy concentration guard', async () => {
  const { code: egCode, React, req } = await compileFrontend('../frontend/EvidenceGroups.jsx');
  const { code: panelCode } = await compileFrontend('../frontend/OwnerPanel.jsx');
  const { act, create } = req('react-test-renderer');
  const summary = await import('./summary.js');
  const links = await import('./links.js');
  const outcomes = await import('./outcomes.js');
  const egExports = new Function(
    'React', ...UI_KIT_NAMES, 'Link', 'dedupePulls', 'evidenceCountsText', 'pullSource', 'siteOrigin', 'safeHttpUrl',
    `${egCode}\nreturn { PersonIdentity, PersonEvidenceGroups, PersonEvidence };`,
  )(React, ...UI_KIT_NAMES, 'Link', summary.dedupePulls, summary.evidenceCountsText, summary.pullSource, links.siteOrigin, links.safeHttpUrl);

  let currentPanel = {
    state: 'recommend',
    issueKey: 'KORCA-30',
    stale: true,
    staleReason: 'ranking-version',
    singleExpert: true,
    concentration: { people: 2, topShare: 0.85 },
    backup: { accountId: 'account-alice' },
    explanation: { summary: 'Greg resolved the directly related payment timeout issue.' },
    sources: 'Evidence sources: Jira issues · pull requests · Confluence (all visible spaces)',
    candidates: [
      {
        accountId: 'account-greg',
        score: 1.09,
        evidence: [{ key: 'KORCA-21', webUrl: 'https://korca.atlassian.net/browse/KORCA-21' }],
        pulls: [{
          id: '1', issueKey: 'KORCA-21', title: 'KORCA-21 Fix', url: 'https://bitbucket.org/acme/repo/pull-requests/1',
          status: 'OPEN', counted: true, author: { accountId: 'account-greg', name: 'Greg' },
        }],
        docs: [{ pageId: '1540097', title: 'Runbook: Duplicate ledger entries', url: 'https://korca.atlassian.net/wiki/spaces/K/pages/1540097', role: 'creator' }],
      },
      {
        accountId: 'account-alice',
        score: 0.64,
        evidence: [{ key: 'KORCA-8', webUrl: 'https://korca.atlassian.net/browse/KORCA-8' }],
        pulls: [],
        docs: [],
      },
      {
        accountId: 'account-daisy',
        score: 0.49,
        evidence: [],
        pulls: [],
        docs: [],
      },
    ],
  };
  const invoke = (name) => {
    if (name === 'readOwnerPanel' || name === 'analyseOwner') return Promise.resolve(currentPanel);
    throw new Error(name);
  };
  const deps = {
    React, useEffect: React.useEffect, useRef: React.useRef, useState: React.useState,
    ForgeReconciler: { render() {} }, invoke, ...summary, ...outcomes, ...egExports, ...uiKitStubs(),
    Link: 'Link',
    Popup: ({ isOpen, content, trigger }) => React.createElement(React.Fragment, null, trigger(), isOpen ? content() : null),
  };
  const OwnerPanel = new Function(...Object.keys(deps), `${panelCode}\nreturn OwnerPanel;`)(...Object.values(deps));
  let tree;
  await act(async () => { tree = create(React.createElement(OwnerPanel)); });

  const headings = tree.root.findAllByType('Heading').map((h) => h.props.children);
  assert.deepEqual(headings, [], 'no AI explanation, Evidence or Suggested owner headings render');
  const lozenges = tree.root.findAllByType('Lozenge').map((l) => l.props.children);
  assert.equal(lozenges[0], 'Recommended');

  const pressables = () => tree.root.findAllByType('Pressable');
  assert.equal(pressables().length, 4, '1 accordion chevron + 3 expert chevron toggles');
  for (const btn of pressables()) {
    assert.equal(btn.findAllByType('User').length, 0, 'Pressable must never wrap an interactive <User> chip');
    assert.equal(btn.findAllByType('Text').length, 0, 'Pressable must never wrap a <Text> (<p>) element');
  }
  const iconLabels = () => pressables().map((btn) => btn.findByType('Icon').props.label);
  const iconGlyphs = () => pressables().map((btn) => btn.findByType('Icon').props.glyph);
  const iconSizes = () => pressables().map((btn) => btn.findByType('Icon').props.size);
  assert.deepEqual(iconLabels(), [
    'Collapse suggested experts',
    'Hide evidence for Greg',
    'Show evidence for account-alice',
    'Show evidence for account-daisy',
  ]);
  assert.deepEqual(iconGlyphs(), ['chevron-down', 'chevron-down', 'chevron-right', 'chevron-right'],
    'T13: open accordion and expanded card use chevron-down; collapsed cards use chevron-right');
  assert.deepEqual(iconSizes(), ['medium', 'small', 'small', 'small'],
    'T13: accordion header chevron uses medium size while per-expert chevrons stay small');

  const assignButtons = () => tree.root.findAllByType('Button').filter((b) => b.props.children === 'Assign');
  assert.equal(assignButtons().length, 1, 'only the expanded #1 card renders an Assign button initially');
  assert.equal(assignButtons()[0].props.appearance, 'primary', 'Assign button uses primary appearance');
  const json0 = JSON.stringify(tree.toJSON());
  assert.ok(json0.includes('KORCA-21'), '#1 evidence is visible by default');
  assert.ok(!json0.includes('KORCA-8'), '#2 evidence is collapsed by default');

  const staleMsg = 'Analysed with an older Korca version; analyse again for current results.';
  const idxStatus = json0.indexOf('Recommended');
  const idxExplain = json0.indexOf('Greg resolved the directly related payment timeout issue.');
  const idxAccordion = json0.indexOf('Suggested experts (3)');
  const idxSources = json0.indexOf('Evidence sources:');
  const idxStale = json0.indexOf(staleMsg);
  const idxAnalyse = json0.indexOf('Analyse this issue');
  const idxConcentration = json0.indexOf('Possible backup:');
  assert.ok(!json0.includes('AI explanation'), 'AI explanation heading is removed');
  assert.ok(!json0.includes('Refresh suggestions'), 'when stale, only Analyse this issue renders');
  assert.equal(json0.split(staleMsg).length - 1, 1, 'stale note appears only once');
  assert.ok(
    idxStatus < idxExplain && idxExplain < idxAccordion && idxAccordion < idxSources
      && idxSources < idxStale && idxStale < idxAnalyse && idxAnalyse < idxConcentration,
    'panel sections render in exact top-to-bottom order with stale note directly after sources',
  );
  const staleTextNode = tree.root.findAllByType('Text').find((t) => t.props.children === staleMsg);
  assert.ok(staleTextNode, 'stale note renders as Text');
  assert.equal(staleTextNode.props.size, 'small');
  assert.equal(staleTextNode.props.color, 'color.text.subtle');

  await act(async () => { pressables()[2].props.onClick(); });
  assert.equal(assignButtons().length, 2, '#1 and #2 both show Assign when #2 is expanded');
  assert.ok(JSON.stringify(tree.toJSON()).includes('KORCA-8'), '#2 evidence appears when expanded');

  await act(async () => { pressables()[3].props.onClick(); });
  assert.ok(JSON.stringify(tree.toJSON()).includes('No visible evidence'), '#3 shows No visible evidence when all groups are empty');
  assert.equal(assignButtons().length, 2, '#3 hides Assign when it has no visible evidence');

  await act(async () => { pressables()[1].props.onClick(); });
  assert.equal(iconLabels()[1], 'Show evidence for Greg');
  const analyseBtn = () => tree.root.findAllByType('Button').find((b) => b.props.children === 'Analyse this issue');
  const refreshBtn = () => tree.root.findAllByType('Button').find((b) => b.props.children === 'Refresh suggestions');
  await act(async () => { await analyseBtn().props.onClick(); });
  assert.equal(iconLabels()[1], 'Show evidence for Greg', 'Greg stays closed across re-analysis');
  assert.equal(iconLabels()[2], 'Hide evidence for account-alice', 'Alice stays open across re-analysis');

  await act(async () => { pressables()[0].props.onClick(); });
  assert.equal(pressables().length, 1);
  assert.equal(iconLabels()[0], 'Expand suggested experts');
  assert.deepEqual(iconGlyphs(), ['chevron-right']);
  const closedJson = JSON.stringify(tree.toJSON());
  assert.ok(!closedJson.includes('Evidence sources:'), 'closed accordion hides sources');
  assert.ok(!closedJson.includes(staleMsg), 'closed accordion hides stale note with footer');
  assert.ok(!closedJson.includes('Analyse this issue'), 'closed accordion hides footer button');

  await act(async () => { pressables()[0].props.onClick(); });
  currentPanel = {
    state: 'ambiguous',
    issueKey: 'KORCA-30',
    stale: false,
    singleExpert: true,
    candidates: [
      currentPanel.candidates[1],
      currentPanel.candidates[0],
    ],
  };
  await act(async () => { await analyseBtn().props.onClick(); });
  assert.equal(tree.root.findAllByType('Lozenge')[0].props.children, 'Close candidates');
  assert.equal(pressables().length, 3, 'accordion stays open with updated candidate set');
  assert.deepEqual(iconLabels(), [
    'Collapse suggested experts',
    'Hide evidence for account-alice',
    'Show evidence for Greg',
  ]);
  const freshJson = JSON.stringify(tree.toJSON());
  assert.ok(freshJson.includes('is the only person with credited evidence'),
    'missing concentration object on legacy snapshot falls back safely without blanking the panel');
  assert.ok(Boolean(refreshBtn()) && !analyseBtn(), 'when fresh, only Refresh suggestions renders');
  assert.ok(!freshJson.includes('Evidence') && !freshJson.includes('Suggestions use visible similar issues'),
    'when explanation is absent, neither Evidence heading nor fallback sentence renders');

  currentPanel = {
    state: 'abstain',
    issueKey: 'KORCA-30',
    stale: false,
    sources: 'Evidence sources: Jira issues',
    candidates: [],
  };
  await act(async () => { await refreshBtn().props.onClick(); });
  assert.equal(pressables().length, 0, 'no accordion rendered when candidates list is empty');
  const emptyJson = JSON.stringify(tree.toJSON());
  assert.ok(emptyJson.includes('Evidence sources: Jira issues'), 'sources render outside when no candidates');
  assert.ok(Boolean(refreshBtn()) && !analyseBtn(), 'fresh no-candidates fallback shows only Refresh suggestions');
  await act(async () => { tree.unmount(); });
});

test('T20 OwnerPanel: outcome info Popup and single footer action across stale, not-analysed, failed, limit and fresh states', async () => {
  const { code: egCode, React, req } = await compileFrontend('../frontend/EvidenceGroups.jsx');
  const { code: panelCode } = await compileFrontend('../frontend/OwnerPanel.jsx');
  const { act, create } = req('react-test-renderer');
  const summary = await import('./summary.js');
  const links = await import('./links.js');
  const outcomes = await import('./outcomes.js');
  const egExports = new Function(
    'React', ...UI_KIT_NAMES, 'Link', 'dedupePulls', 'evidenceCountsText', 'pullSource', 'siteOrigin', 'safeHttpUrl',
    `${egCode}\nreturn { PersonIdentity, PersonEvidenceGroups, PersonEvidence };`,
  )(React, ...UI_KIT_NAMES, 'Link', summary.dedupePulls, summary.evidenceCountsText, summary.pullSource, links.siteOrigin, links.safeHttpUrl);

  const renderPanel = async (payload) => {
    const invoke = () => Promise.resolve(payload);
    const deps = {
      React, useEffect: React.useEffect, useRef: React.useRef, useState: React.useState,
      ForgeReconciler: { render() {} }, invoke, ...summary, ...outcomes, ...egExports, ...uiKitStubs(),
      Link: 'Link',
      Popup: ({ isOpen, content, trigger }) => React.createElement(React.Fragment, null, trigger(), isOpen ? content() : null),
    };
    const OwnerPanel = new Function(...Object.keys(deps), `${panelCode}\nreturn OwnerPanel;`)(...Object.values(deps));
    let tree;
    await act(async () => { tree = create(React.createElement(OwnerPanel)); });
    return tree;
  };

  const resolvedTree = await renderPanel({
    state: 'recommend',
    issueKey: 'KORCA-164',
    stale: false,
    explanation: null,
    outcome: { resolverAccountId: 'account-greg', resolverRank: 1, matchTop1: true, matchTop3: true },
    candidates: [{ accountId: 'account-greg', score: 1.5, evidence: [{ key: 'KORCA-1' }], pulls: [], docs: [] }],
  });
  const closedJson = JSON.stringify(resolvedTree.toJSON());
  assert.ok(closedJson.includes('Resolved by'), 'outcome line renders');
  assert.ok(!closedJson.includes('This resolution now counts as evidence for future similar issues.'),
    'future-evidence sentence is hidden until the outcome info Popup is opened');
  assert.ok(!closedJson.includes('AI explanation') && !closedJson.includes('Evidence')
    && !closedJson.includes('Suggestions use visible similar issues'), 'no explanation renders nothing above accordion');
  const infoTrigger = resolvedTree.root.findAllByType('Pressable')
    .find((p) => p.findAllByType('Icon').some((i) => i.props.label === 'About this outcome'));
  assert.ok(infoTrigger, 'outcome line ends with an info Pressable labelled "About this outcome"');
  assert.equal(infoTrigger.findByType('Icon').props.glyph, 'information-circle');
  await act(async () => { infoTrigger.props.onClick(); });
  assert.ok(
    JSON.stringify(resolvedTree.toJSON()).includes('This resolution now counts as evidence for future similar issues.'),
    'clicking the info icon opens the Popup with the future-evidence sentence',
  );
  await act(async () => { resolvedTree.unmount(); });

  const footerActions = (tree) => tree.root.findAllByType('Button')
    .map((b) => b.props.children)
    .filter((label) => label === 'Refresh suggestions' || label === 'Analyse this issue');

  for (const [label, payload, expected] of [
    ['stale with candidates', { state: 'recommend', stale: true, freshnessVersion: '2026-11-24T10:00:00Z', candidates: [{ accountId: 'a', score: 1, evidence: [], pulls: [], docs: [] }] }, ['Analyse this issue']],
    ['fresh with candidates', { state: 'recommend', stale: false, candidates: [{ accountId: 'a', score: 1, evidence: [], pulls: [], docs: [] }] }, ['Refresh suggestions']],
    ['not-analysed (no candidates)', { state: 'not-analysed', stale: false, candidates: [] }, ['Analyse this issue']],
    ['failed (no candidates)', { state: 'failed', stale: false, candidates: [] }, ['Analyse this issue']],
    ['limit (no candidates)', { state: 'limit', stale: false, candidates: [] }, ['Analyse this issue']],
    ['pending (no candidates)', { state: 'pending', stale: false, candidates: [] }, ['Refresh suggestions']],
  ]) {
    const t = await renderPanel(payload);
    assert.deepEqual(footerActions(t), expected, `${label}: shows exactly one footer action`);
    if (payload.stale) {
      const staleJson = JSON.stringify(t.toJSON());
      assert.equal(staleJson.split('; the issue has changed since.').length - 1, 1, 'stale notice renders once');
    }
    await act(async () => { t.unmount(); });
  }

  const staleCases = [
    [
      'accordion footer with sources (timestamp stale)',
      {
        state: 'recommend',
        stale: true,
        freshnessVersion: '2026-11-24T10:00:00Z',
        sources: 'Sources: Jira · Pull requests · Confluence',
        candidates: [{ accountId: 'a', score: 1, evidence: [], pulls: [], docs: [] }],
      },
      '; the issue has changed since.',
    ],
    [
      'accordion footer without sources (version stale)',
      {
        state: 'recommend',
        stale: true,
        staleReason: 'ranking-version',
        candidates: [{ accountId: 'a', score: 1, evidence: [], pulls: [], docs: [] }],
      },
      'Analysed with an older Korca version; analyse again for current results.',
    ],
    [
      'no-candidates fallback with sources (timestamp stale)',
      {
        state: 'abstain',
        stale: true,
        freshnessVersion: '2026-11-24T10:00:00Z',
        sources: 'Sources: Jira · Pull requests · Confluence',
        candidates: [],
      },
      '; the issue has changed since.',
    ],
    [
      'no-candidates fallback without sources (version stale)',
      {
        state: 'abstain',
        stale: true,
        staleReason: 'ranking-version',
        candidates: [],
      },
      'Analysed with an older Korca version; analyse again for current results.',
    ],
  ];
  for (const [label, payload, snippet] of staleCases) {
    const t = await renderPanel(payload);
    const json = JSON.stringify(t.toJSON());
    assert.equal(json.split(snippet).length - 1, 1, `${label}: stale text appears exactly once`);
    const staleIdx = json.indexOf(snippet);
    const analyseIdx = json.indexOf('Analyse this issue');
    assert.ok(staleIdx > -1 && staleIdx < analyseIdx, `${label}: stale text precedes Analyse this issue`);
    if (payload.sources) {
      const sourcesIdx = json.indexOf(payload.sources);
      assert.ok(sourcesIdx > -1 && sourcesIdx < staleIdx, `${label}: stale text comes after sources text`);
    }
    const staleNode = t.root.findAllByType('Text').find((node) => String(node.props.children || '').includes(snippet));
    assert.ok(staleNode, `${label}: stale note renders as Text`);
    assert.equal(staleNode.props.size, 'small', `${label}: stale note uses size="small"`);
    assert.equal(staleNode.props.color, 'color.text.subtle', `${label}: stale note uses color.text.subtle`);
    assert.deepEqual(footerActions(t), ['Analyse this issue'], `${label}: Analyse this issue logic unchanged`);
    await act(async () => { t.unmount(); });
  }
});

test('T18 ExpertiseMap: Topics/Areas/People segments, 4 plain non-clickable cards, area click -> filtered Topics, taller filters', async () => {
  const { code, React, req } = await compileFrontend('../frontend/ExpertiseMap.jsx');
  const { act, create } = req('react-test-renderer');
  const summary = await import('./summary.js');
  const settings = await import('./settings.js');
  const requests = [];

  const topicRows = [
    {
      topicKey: 'k-auth',
      topic: 'Authentication',
      label: 'korca-topic-authentication',
      status: 'recommend',
      risk: 'single-expert',
      busFactor: 1,
      topShare: 1,
      recentIssues: 4,
      area: 'Identity',
      experts: [{
        accountId: 'acct-alice',
        displayName: 'Alice',
        score: 4.5,
        counts: { issues: 3, prs: 2, docs: 1 },
      }],
      notes: [],
    },
    {
      topicKey: 'k-redis',
      topic: 'Redis',
      label: 'korca-topic-redis',
      status: 'recommend',
      risk: null,
      busFactor: 4,
      topShare: 0,
      recentIssues: 0,
      area: 'Platform',
      experts: [
        { accountId: 'acct-bob', displayName: 'Bob', score: 3.25, counts: { issues: 2, prs: 1, docs: 0 } },
        { accountId: 'acct-carol', displayName: 'Carol', score: 1.5, counts: { issues: 1, prs: 0, docs: 0 } },
        { accountId: 'acct-dan', displayName: 'Dan', score: 0.5, counts: { issues: 1, prs: 0, docs: 0 } },
      ],
      notes: [],
    },
  ];
  const cardsWithKey = summary.summariseMap(topicRows, { total: 10, top1: 8, top3: 9 });
  const areaList = summary.summariseAreas(topicRows);
  const areaChart = [{ area: 'Identity', risk: 'single-expert', topics: 1 }, { area: 'Platform', risk: 'shared', topics: 1 }];

  const invoke = (name, payload) => {
    if (name === 'readKorcaAdmin') return Promise.resolve({ admin: false });
    if (name === 'readExpertiseMap') {
      requests.push(payload);
      if (payload.view === 'areas') {
        return Promise.resolve({
          state: 'done', view: 'areas', query: '', attention: false, sort: payload.sort, area: '',
          page: 1, pages: 1, pageSize: 10, from: 1, to: areaList.length, matched: areaList.length,
          topics: [], people: [], areas: areaList, areaChart,
          areaOptions: [{ area: 'Identity', count: 1 }, { area: 'Platform', count: 1 }],
          cards: cardsWithKey, sourceFlags: settings.defaultSettings(),
        });
      }
      const filtered = topicRows.filter((r) => (!payload.area || r.area === payload.area)
        && (!payload.attention || summary.needsAttention(r)));
      return Promise.resolve({
        state: 'done', view: payload.view || 'topics', query: payload.query || '', attention: Boolean(payload.attention),
        sort: payload.sort || 'urgency', area: payload.area || '',
        page: 1, pages: 1, pageSize: 10, from: filtered.length ? 1 : 0, to: filtered.length, matched: filtered.length,
        topics: filtered, people: [], areas: [], areaChart: [],
        areaOptions: [{ area: 'Identity', count: 1 }, { area: 'Platform', count: 1 }],
        cards: cardsWithKey, sourceFlags: settings.defaultSettings(),
      });
    }
    return Promise.resolve({ state: 'unavailable' });
  };

  const deps = {
    React, useEffect: React.useEffect, useRef: React.useRef, useState: React.useState,
    ForgeReconciler: { render() {} }, invoke, ...summary, ...settings, ...uiKitStubs(),
    Popup: ({ isOpen, content, trigger }) => React.createElement(React.Fragment, null, trigger(), isOpen ? content() : null),
    SettingToggle: (props) => React.createElement('Toggle', props),
    scoreBadge: (score) => React.createElement('Badge', null, score.toFixed(2)),
    PersonEvidence: () => React.createElement('Box', null),
  };
  const Component = new Function(...Object.keys(deps), `${code}\nreturn ExpertiseMap;`)(...Object.values(deps));

  let tree;
  await act(async () => { tree = create(React.createElement(Component)); });

  const segmentPressables = () => tree.root.findAllByType('Pressable')
    .filter((p) => p.findAllByType('Text').some((t) => ['Topics', 'Areas', 'People', 'Distribution'].includes(t.props.children)));
  assert.deepEqual(
    segmentPressables().map((p) => p.findByType('Text').props.children),
    ['Topics', 'Areas', 'People'],
  );

  const serialize = (value) => JSON.stringify(value, (key, val) => (key === '_owner' || key === '_store' ? undefined : val));

  const allButtons = () => tree.root.findAllByType('Button');
  const buttonWithText = (text) => allButtons().find((b) => String(b.props.children || '').trim() === text
    || (Array.isArray(b.props.children) && b.props.children.some((c) => String(c || '').trim() === text))
    || b.findAllByType('Text').some((t) => String(t.props.children || '').trim() === text));
  const jsonTopics = serialize(tree.toJSON());
  const idxAccuracy = jsonTopics.indexOf('Suggestion accuracy');
  const idxFragile = jsonTopics.indexOf('Fragile topics');
  const idxKey = jsonTopics.indexOf('Key person');
  const idxRiskiest = jsonTopics.indexOf('Riskiest area');
  assert.ok(idxAccuracy >= 0 && idxAccuracy < idxFragile && idxFragile < idxKey && idxKey < idxRiskiest,
    'four summary cards render in exact order: Suggestion accuracy, Fragile topics, Key person, Riskiest area');
  assert.ok(!jsonTopics.includes('Track record'), 'old Track record title is replaced by Suggestion accuracy');
  assert.ok(jsonTopics.includes('#1 suggestion resolved 8 of 10 issues \u00b7 top 3: 9 of 10'),
    'Suggestion accuracy renders the plain subline');
  assert.ok(
    jsonTopics.includes('When an issue is resolved, Korca checks whether the person who resolved it was its #1 (or a top-3) suggestion. Counts only resolved issues you can see.'),
    'Suggestion accuracy renders its info tooltip',
  );
  assert.ok(jsonTopics.includes('1 of 2 topics'));
  assert.ok(jsonTopics.includes('1 hot \u00b7 3+ new in 30 days'));
  assert.ok(jsonTopics.includes('Identity'));
  assert.ok(jsonTopics.includes('1 of 1 topics at risk \u00b7 1 single-expert'));
  assert.ok(jsonTopics.includes('Counts only topics with checked evidence'), 'Fragile topics keeps its info tooltip');
  assert.equal(buttonWithText('Show topics needing attention'), undefined, 'Fragile topics card has no link');
  assert.equal(buttonWithText('If Alice leaves'), undefined, 'Key person card has no link');
  assert.ok(!jsonTopics.includes('See resolved issues'), 'Suggestion accuracy is not clickable');

  assert.equal(buttonWithText('Group: Topic'), undefined, 'Group dropdown is removed');
  const sortBtn = buttonWithText('Most urgent');
  assert.ok(sortBtn);
  assert.equal(sortBtn.props.spacing, undefined, 'sort dropdown trigger uses default spacing');
  const rowsSelect = tree.root.findByType('Select');
  assert.equal(rowsSelect.props.spacing, 'compact', 'pager Rows Select stays compact');

  assert.equal(tree.root.findAllByType('HorizontalStackBarChart').length, 0, 'no chart at topic level');
  const topicsTable = tree.root.findByType('DynamicTable');
  assert.deepEqual(topicsTable.props.head.cells.map((c) => c.content), [
    'Topic', 'Top expert', 'Other experts', 'Evidence', 'Active (30 d)', 'Risk', 'View',
  ]);
  const tableJson = serialize(topicsTable.props.rows);
  assert.ok(tableJson.includes('\u00b7 100%'), 'valid topShare renders as rounded percentage');
  assert.ok(tableJson.includes('3.25'), 'missing/zero topShare falls back to score badge');

  const attentionToggle = tree.root.findAllByType('Toggle').find((t) => t.props.id === 'needs-attention-only');
  await act(async () => { attentionToggle.props.onChange({ target: { checked: true } }); });
  assert.equal(requests.at(-1).attention, true);

  const areasSegment = segmentPressables().find((p) => p.findByType('Text').props.children === 'Areas');
  await act(async () => { areasSegment.props.onClick(); });
  assert.equal(requests.at(-1).view, 'areas', 'clicking Areas segment requests areas view');
  assert.equal(requests.at(-1).attention, false, 'switching views resets attention filter');
  assert.equal(requests.at(-1).page, 1);
  assert.equal(tree.root.findAllByType('Textfield').length, 0, 'search is hidden on Areas view');
  assert.equal(tree.root.findAllByType('HorizontalStackBarChart').length, 1, 'Riskiest areas chart renders on Areas view');
  const areasTable = tree.root.findByType('DynamicTable');
  assert.deepEqual(areasTable.props.head.cells.map((c) => c.content), ['Area', 'Topics', 'At risk', 'Top people']);
  assert.ok(serialize(areasTable.props.rows).includes('1 of 1'), 'At risk column formats as "N of M"');

  const identityCellButton = areasTable.props.rows[0].cells[0].content;
  assert.equal(identityCellButton.props.children, 'Identity');
  await act(async () => { identityCellButton.props.onClick(); });
  assert.equal(requests.at(-1).view, 'topics', 'clicking area name switches to Topics view');
  assert.equal(requests.at(-1).area, 'Identity', 'filtered to the clicked area');
  assert.equal(requests.at(-1).attention, false);
  assert.equal(tree.root.findAllByType('Textfield').length, 1, 'Topics filters reappear');

  await act(async () => { tree.unmount(); });
});

test('T18 ExpertiseMap: empty-risk map renders None for Key person and Riskiest area with no links', async () => {
  const { code, React, req } = await compileFrontend('../frontend/ExpertiseMap.jsx');
  const { act, create } = req('react-test-renderer');
  const summary = await import('./summary.js');
  const settings = await import('./settings.js');
  const sharedRows = [
    areaRow('shared', 'Platform', { busFactor: 2, topShare: 0.6, experts: [expert('acct-a', 3, 'Alice'), expert('acct-b', 2, 'Bob')] }),
  ];
  const cards = summary.summariseMap(sharedRows, null);
  const invoke = (name) => {
    if (name === 'readKorcaAdmin') return Promise.resolve({ admin: false });
    return Promise.resolve({
      state: 'done', view: 'topics', query: '', attention: false, sort: 'urgency', area: '',
      page: 1, pages: 1, pageSize: 10, from: 1, to: 1, matched: 1,
      topics: sharedRows, people: [], areas: [], areaChart: [], areaOptions: [],
      cards, sourceFlags: settings.defaultSettings(),
    });
  };
  const deps = {
    React, useEffect: React.useEffect, useRef: React.useRef, useState: React.useState,
    ForgeReconciler: { render() {} }, invoke, ...summary, ...settings, ...uiKitStubs(),
    Popup: ({ isOpen, content, trigger }) => React.createElement(React.Fragment, null, trigger(), isOpen ? content() : null),
    SettingToggle: (props) => React.createElement('Toggle', props),
    scoreBadge: (score) => React.createElement('Badge', null, score.toFixed(2)),
    PersonEvidence: () => React.createElement('Box', null),
  };
  const Component = new Function(...Object.keys(deps), `${code}\nreturn ExpertiseMap;`)(...Object.values(deps));
  let tree;
  await act(async () => { tree = create(React.createElement(Component)); });
  const json = JSON.stringify(tree.toJSON(), (key, val) => (key === '_owner' || key === '_store' ? undefined : val));
  assert.ok(json.includes('Knowledge is spread'));
  assert.ok(json.includes('No area at risk'));
  assert.ok(!json.includes('leaves') && !json.includes('Show topics needing attention'));
  await act(async () => { tree.unmount(); });
});

test('T19 ExpertiseMap: consistent single-expert wording and 4-column severity-sorted Impact modal', async () => {
  const { code, React, req } = await compileFrontend('../frontend/ExpertiseMap.jsx');
  const { act, create } = req('react-test-renderer');
  const summary = await import('./summary.js');
  const settings = await import('./settings.js');
  const serialize = (value) => JSON.stringify(value, (key, val) => (key === '_owner' || key === '_store' ? undefined : val));

  const topicRows = [
    areaRow('auth', 'Identity', {
      risk: 'single-expert', busFactor: 1, topShare: 1, experts: [expert('acct-bob', 4, 'Bob')],
    }),
  ];
  const cards = summary.summariseMap(topicRows, null);
  const peopleList = [{
    accountId: 'acct-bob', displayName: 'Bob', sole: 1, leads: 2, contributes: 1, exposure: 'high', topics: [],
  }];
  const impactPayload = {
    state: 'done',
    changed: false,
    truncated: false,
    person: {
      accountId: 'acct-bob',
      displayName: 'Bob',
      topics: [
        { topicKey: 'k-shared', topic: 'Redis', rank: 2, score: 1.5, backup: { accountId: 'acct-alice', displayName: 'Alice' }, busFactorAfter: 2, riskAfter: 'shared' },
        { topicKey: 'k-conc', topic: 'Billing', rank: 1, score: 4.0, backup: { accountId: 'acct-greg', displayName: 'Greg' }, busFactorAfter: 2, riskAfter: 'concentrated' },
        { topicKey: 'k-single-2', topic: 'Telemetry', rank: 2, score: 1.0, backup: { accountId: 'acct-carol', displayName: 'Carol' }, busFactorAfter: 1, riskAfter: 'single-expert' },
        { topicKey: 'k-single-1', topic: 'Archive', rank: 1, score: 3.0, backup: { accountId: 'acct-greg', displayName: 'Greg' }, busFactorAfter: 1, riskAfter: 'single-expert' },
        { topicKey: 'k-orphan', topic: 'Authentication', rank: 1, score: 4.7, backup: null, busFactorAfter: 0, riskAfter: 'no-one' },
      ],
    },
  };
  const invoke = (name, payload) => {
    if (name === 'readKorcaAdmin') return Promise.resolve({ admin: false });
    if (name === 'readTopicImpact') return Promise.resolve(impactPayload);
    if (payload?.view === 'people') {
      return Promise.resolve({
        state: 'done', view: 'people', query: '', attention: false, sort: 'urgency', area: '',
        page: 1, pages: 1, pageSize: 10, from: 1, to: 1, matched: 1,
        topics: [], people: peopleList, areas: [], areaChart: [], areaOptions: [],
        cards, sourceFlags: settings.defaultSettings(),
      });
    }
    return Promise.resolve({
      state: 'done', view: 'topics', query: '', attention: false, sort: 'urgency', area: '',
      page: 1, pages: 1, pageSize: 10, from: 1, to: 1, matched: 1,
      topics: topicRows, people: [], areas: [], areaChart: [], areaOptions: [],
      cards, sourceFlags: settings.defaultSettings(),
    });
  };
  const deps = {
    React, useEffect: React.useEffect, useRef: React.useRef, useState: React.useState,
    ForgeReconciler: { render() {} }, invoke, ...summary, ...settings, ...uiKitStubs(),
    Popup: ({ isOpen, content, trigger }) => React.createElement(React.Fragment, null, trigger(), isOpen ? content() : null),
    SettingToggle: (props) => React.createElement('Toggle', props),
    scoreBadge: (score) => React.createElement('Badge', null, score.toFixed(2)),
    PersonEvidence: () => React.createElement('Box', null),
  };
  const Component = new Function(...Object.keys(deps), `${code}\nreturn ExpertiseMap;`)(...Object.values(deps));

  let tree;
  await act(async () => { tree = create(React.createElement(Component)); });

  const initialJson = serialize(tree.toJSON());
  assert.ok(initialJson.includes('Single expert in 1 topic \u00b7 backup in 0'));
  assert.ok(!initialJson.includes('Only expert in'));

  const peopleSegment = tree.root.findAllByType('Pressable')
    .find((p) => p.findAllByType('Text').some((t) => t.props.children === 'People'));
  await act(async () => { peopleSegment.props.onClick(); });
  const peopleJson = serialize(tree.toJSON());
  assert.ok(peopleJson.includes('1 single expert'), 'People badge uses "single expert"');
  assert.ok(peopleJson.includes('Single expert: nobody else has evidence.'), 'People legend uses "Single expert"');
  assert.ok(!peopleJson.includes('only them') && !peopleJson.includes('Only them'));

  const peopleTable = tree.root.findByType('DynamicTable');
  const impactBtn = peopleTable.props.rows[0].cells[3].content;
  await act(async () => { await impactBtn.props.onClick(); });

  const tables = tree.root.findAllByType('DynamicTable');
  const modalTable = tables.find((t) => t.props.head.cells.some((c) => c.content === 'Risk after'));
  assert.ok(modalTable, 'Impact modal renders DynamicTable with Risk after column');
  assert.deepEqual(
    modalTable.props.head.cells.map((c) => c.content),
    ['Topic', 'Their rank', 'Risk after', 'Backup'],
  );
  assert.deepEqual(
    modalTable.props.rows.map((r) => r.cells[0].key),
    ['Authentication', 'Archive', 'Telemetry', 'Billing', 'Redis'],
    'rows sorted by severity (no-one, single-expert #1, single-expert #2, concentrated, shared)',
  );
  const riskLabels = modalTable.props.rows.map((r) => serialize(r.cells[2].content));
  assert.ok(riskLabels[0].includes('no one left'));
  assert.ok(riskLabels[1].includes('single expert'));
  assert.ok(riskLabels[2].includes('single expert'));
  assert.ok(riskLabels[3].includes('concentrated'));
  assert.ok(riskLabels[4].includes('shared'));
  assert.ok(serialize(modalTable.props.rows[0].cells[3].content).includes('\u2014'), 'orphaned topic shows subtle dash in Backup');
  assert.ok(serialize(modalTable.props.rows[1].cells[3].content).includes('acct-greg'), 'backed topic shows User in Backup');

  await act(async () => { tree.unmount(); });
});

test('T23 ExpertiseMap: no empty-state text while Areas, People or Topics is loading; empty text appears once loaded with zero rows', async () => {
  const { code, React, req } = await compileFrontend('../frontend/ExpertiseMap.jsx');
  const { act, create } = req('react-test-renderer');
  const summary = await import('./summary.js');
  const settings = await import('./settings.js');
  const serialize = (value) => JSON.stringify(value, (key, val) => (key === '_owner' || key === '_store' ? undefined : val));

  const topicRows = [
    areaRow('auth', 'Identity', {
      risk: 'single-expert', busFactor: 1, topShare: 1, experts: [expert('acct-bob', 4, 'Bob')],
    }),
  ];
  const cards = summary.summariseMap(topicRows, null);
  const basePayload = {
    state: 'done', query: '', attention: false, sort: 'urgency', area: '',
    page: 1, pages: 1, pageSize: 10, from: 0, to: 0, matched: 0,
    topics: [], people: [], areas: [], areaChart: [], areaOptions: [],
    cards, sourceFlags: settings.defaultSettings(),
  };

  let pendingResolve = null;
  let deferNextRead = false;
  const invoke = (name, payload) => {
    if (name === 'readKorcaAdmin') return Promise.resolve({ admin: false });
    if (name === 'readExpertiseMap') {
      if (deferNextRead) {
        deferNextRead = false;
        return new Promise((resolve) => { pendingResolve = resolve; });
      }
      return Promise.resolve({
        ...basePayload, view: payload?.view || 'topics', from: 1, to: 1, matched: 1, topics: topicRows,
      });
    }
    return Promise.resolve({ state: 'unavailable' });
  };
  const deps = {
    React, useEffect: React.useEffect, useRef: React.useRef, useState: React.useState,
    ForgeReconciler: { render() {} }, invoke, ...summary, ...settings, ...uiKitStubs(),
    Popup: ({ isOpen, content, trigger }) => React.createElement(React.Fragment, null, trigger(), isOpen ? content() : null),
    SettingToggle: (props) => React.createElement('Toggle', props),
    scoreBadge: (score) => React.createElement('Badge', null, score.toFixed(2)),
    PersonEvidence: () => React.createElement('Box', null),
  };
  const Component = new Function(...Object.keys(deps), `${code}\nreturn ExpertiseMap;`)(...Object.values(deps));

  let tree;
  await act(async () => { tree = create(React.createElement(Component)); });
  const segmentFor = (label) => tree.root.findAllByType('Pressable')
    .find((p) => p.findAllByType('Text').some((t) => t.props.children === label));

  deferNextRead = true;
  await act(async () => { segmentFor('Areas').props.onClick(); });
  const areasLoadingJson = serialize(tree.toJSON());
  assert.ok(!areasLoadingJson.includes('No topic in your checked evidence has an area and credited experts to chart.'),
    'Areas chart empty text must not appear while Areas is loading');
  assert.ok(!areasLoadingJson.includes('No topic in your checked evidence maps to an area yet.'),
    'Areas table empty text must not appear while Areas is loading');
  assert.equal(tree.root.findByType('DynamicTable').props.isLoading, true, 'Areas table shows spinner while loading');
  assert.equal(tree.root.findByType('DynamicTable').props.emptyView, undefined);

  await act(async () => { pendingResolve({ ...basePayload, view: 'areas' }); });
  const areasEmptyJson = serialize(tree.toJSON());
  assert.ok(areasEmptyJson.includes('No topic in your checked evidence has an area and credited experts to chart.'),
    'Areas chart empty text appears once loading finishes with zero chartable areas');
  assert.equal(tree.root.findByType('DynamicTable').props.isLoading, false);
  assert.equal(tree.root.findByType('DynamicTable').props.emptyView, 'No topic in your checked evidence maps to an area yet.');

  deferNextRead = true;
  await act(async () => { segmentFor('People').props.onClick(); });
  assert.equal(tree.root.findByType('DynamicTable').props.isLoading, true);
  assert.equal(tree.root.findByType('DynamicTable').props.emptyView, undefined);
  assert.ok(!serialize(tree.toJSON()).includes('No people with credited evidence.'),
    'People empty text must not appear while loading');
  await act(async () => { pendingResolve({ ...basePayload, view: 'people' }); });
  assert.equal(tree.root.findByType('DynamicTable').props.isLoading, false);
  assert.equal(tree.root.findByType('DynamicTable').props.emptyView, 'No people with credited evidence.');

  deferNextRead = true;
  await act(async () => { segmentFor('Topics').props.onClick(); });
  assert.equal(tree.root.findByType('DynamicTable').props.isLoading, true);
  assert.equal(tree.root.findByType('DynamicTable').props.emptyView, undefined);
  assert.ok(!serialize(tree.toJSON()).includes('No topics in your checked evidence.'),
    'Topics empty text must not appear while loading');
  await act(async () => { pendingResolve({ ...basePayload, view: 'topics' }); });
  assert.equal(tree.root.findByType('DynamicTable').props.isLoading, false);
  assert.equal(tree.root.findByType('DynamicTable').props.emptyView, 'No topics in your checked evidence.');

  deferNextRead = true;
  await act(async () => { segmentFor('Areas').props.onClick(); });
  assert.ok(!serialize(tree.toJSON()).includes('No topic in your checked evidence has an area and credited experts to chart.'));
  assert.equal(tree.root.findAllByType('HorizontalStackBarChart').length, 0);
  const populatedAreas = summary.summariseAreas(topicRows);
  await act(async () => {
    pendingResolve({
      ...basePayload,
      view: 'areas',
      from: 1,
      to: 1,
      matched: 1,
      areas: populatedAreas,
      areaChart: [{ area: 'Identity', risk: 'single-expert', topics: 1 }],
    });
  });
  assert.equal(tree.root.findAllByType('HorizontalStackBarChart').length, 1);
  assert.ok(!serialize(tree.toJSON()).includes('No topic in your checked evidence has an area and credited experts to chart.'));

  await act(async () => { tree.unmount(); });
});

test('T23 ExpertiseMap: late Refresh response or error after a view switch is ignored and never leaves the spinner stuck', async () => {
  const { code, React, req } = await compileFrontend('../frontend/ExpertiseMap.jsx');
  const { act, create } = req('react-test-renderer');
  const summary = await import('./summary.js');
  const settings = await import('./settings.js');
  const serialize = (value) => JSON.stringify(value, (key, val) => (key === '_owner' || key === '_store' ? undefined : val));

  const topicRows = [
    areaRow('auth', 'Identity', {
      risk: 'single-expert', busFactor: 1, topShare: 1, experts: [expert('acct-bob', 4, 'Bob')],
    }),
  ];
  const cards = summary.summariseMap(topicRows, null);
  const basePayload = {
    state: 'done', query: '', attention: false, sort: 'urgency', area: '',
    page: 1, pages: 1, pageSize: 10, from: 0, to: 0, matched: 0,
    topics: [], people: [], areas: [], areaChart: [], areaOptions: [],
    cards, sourceFlags: settings.defaultSettings(),
  };

  let nextDeferred = null;
  let deferReads = false;
  const invoke = (name, payload) => {
    if (name === 'readKorcaAdmin') return Promise.resolve({ admin: false });
    if (name === 'readExpertiseMap') {
      if (deferReads) {
        deferReads = false;
        return new Promise((resolve, reject) => { nextDeferred = { resolve, reject }; });
      }
      if (payload?.view === 'areas') {
        return Promise.resolve({ ...basePayload, view: 'areas' });
      }
      return Promise.resolve({
        ...basePayload, view: payload?.view || 'topics', from: 1, to: 1, matched: 1, topics: topicRows,
      });
    }
    return Promise.resolve({ state: 'unavailable' });
  };
  const deps = {
    React, useEffect: React.useEffect, useRef: React.useRef, useState: React.useState,
    ForgeReconciler: { render() {} }, invoke, ...summary, ...settings, ...uiKitStubs(),
    Popup: ({ isOpen, content, trigger }) => React.createElement(React.Fragment, null, trigger(), isOpen ? content() : null),
    SettingToggle: (props) => React.createElement('Toggle', props),
    scoreBadge: (score) => React.createElement('Badge', null, score.toFixed(2)),
    PersonEvidence: () => React.createElement('Box', null),
  };
  const Component = new Function(...Object.keys(deps), `${code}\nreturn ExpertiseMap;`)(...Object.values(deps));

  let tree;
  await act(async () => { tree = create(React.createElement(Component)); });
  const segmentFor = (label) => tree.root.findAllByType('Pressable')
    .find((p) => p.findAllByType('Text').some((t) => t.props.children === label));
  const refreshBtn = () => tree.root.findAllByType('Button').find((b) => b.props.children === 'Refresh');

  deferReads = true;
  let refreshPromise;
  await act(async () => { refreshPromise = refreshBtn().props.onClick(); });
  const staleTopicsRefresh = nextDeferred;
  assert.ok(staleTopicsRefresh, 'Topics Refresh is in flight');

  await act(async () => { segmentFor('Areas').props.onClick(); });
  assert.equal(tree.root.findByType('DynamicTable').props.isLoading, false, 'Areas read has settled');
  assert.ok(serialize(tree.toJSON()).includes('No topic in your checked evidence has an area and credited experts to chart.'));

  await act(async () => {
    staleTopicsRefresh.resolve({
      ...basePayload, view: 'topics', from: 1, to: 1, matched: 1, topics: topicRows,
    });
    await refreshPromise;
  });
  assert.equal(tree.root.findByType('DynamicTable').props.isLoading, false, 'stale Topics Refresh must not re-stick the spinner');
  assert.equal(tree.root.findByType('DynamicTable').props.emptyView, 'No topic in your checked evidence maps to an area yet.');
  assert.ok(serialize(tree.toJSON()).includes('No topic in your checked evidence has an area and credited experts to chart.'));
  assert.equal(refreshBtn().props.isDisabled, false, 'Refresh button re-enables after stale request finishes');

  deferReads = true;
  await act(async () => { refreshPromise = refreshBtn().props.onClick(); });
  const staleAreasReject = nextDeferred;
  await act(async () => { segmentFor('Topics').props.onClick(); });
  assert.equal(tree.root.findByType('DynamicTable').props.isLoading, false);
  assert.equal(tree.root.findByType('DynamicTable').props.rows.length, 1);

  await act(async () => {
    staleAreasReject.reject(new Error('network timeout'));
    await refreshPromise;
  });
  assert.equal(tree.root.findByType('DynamicTable').props.isLoading, false, 'stale rejected Refresh must not re-stick spinner');
  assert.equal(tree.root.findByType('DynamicTable').props.rows.length, 1, 'stale rejected Refresh must not overwrite active Topics view');
  assert.equal(refreshBtn().props.isDisabled, false);

  await act(async () => { tree.unmount(); });
});
