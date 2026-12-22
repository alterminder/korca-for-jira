import test from 'node:test';
import assert from 'node:assert/strict';
import { DOC_CONTRIBUTOR_WEIGHT, DOC_CREATOR_WEIGHT, PR_AUTHOR_WEIGHT, RANKING_VERSION, normaliseTerm, rankCandidates, recencyWeight, similarity } from './rank.js';
import { extractKeywords } from './jira.js';
import * as rankingModule from './rank.js';

test('rank-v5 candidate bytes remain fixed across mixed credit, deduplication, ties and the top-three cap', () => {
  const ranking = rankCandidates({
    rankingInputs: [
      input({ evidenceId: 'e1', similarity: 1, resolvedAt: '2026-11-18T00:00:00Z' }),
      input({ evidenceId: 'duplicate', resolverAccountId: 'acct-b', similarity: 1, resolvedAt: '2026-11-18T00:00:00Z' }),
      ...['b', 'c', 'd'].map((id, index) => input({ evidenceId: `e${index + 2}`, issueKey: `KORCA-${index + 4}`, resolverAccountId: `acct-${id}`, similarity: 0.25, resolvedAt: '2026-11-18T00:00:00Z' })),
      prInput({ accountId: 'acct-a', evidenceId: 'pr:one', resolvedAt: '2026-11-18T00:00:00Z' }),
      prInput({ accountId: 'acct-a', evidenceId: 'pr:duplicate', resolvedAt: '2026-11-18T00:00:00Z' }),
      input({ resolverAccountId: 'not-assignable', issueKey: 'KORCA-99' }),
    ],
    assignableAccountIds: ['acct-a', 'acct-b', 'acct-c', 'acct-d'], now: NOW,
  });
  assert.equal(JSON.stringify(ranking), '{"status":"recommend","candidates":[{"accountId":"acct-a","score":1.25,"evidenceIds":["e1","pr:one"],"reasons":["resolved KORCA-3 (similar: redis)","authored PR \'Document Redis reconnect behaviour\' on KORCA-3"]},{"accountId":"acct-b","score":0.25,"evidenceIds":["e2"],"reasons":["resolved KORCA-4 (similar: redis)"]},{"accountId":"acct-c","score":0.25,"evidenceIds":["e3"],"reasons":["resolved KORCA-5 (similar: redis)"]}],"rankingVersion":"rank-v5"}');
});

for (const [name, weights, assignable, expected] of [
  ['single expert', [1], ['acct-0'], { people: 1, topShare: 1, singleExpert: true, backup: null }],
  ['threshold inclusive', [1, 0.25], ['acct-0', 'acct-1'], { people: 2, topShare: 0.8, singleExpert: true, backup: 'acct-1' }],
  ['below threshold', [1, 0.5], ['acct-0', 'acct-1'], { people: 2, topShare: 2 / 3, singleExpert: false, backup: 'acct-1' }],
  ['assignability', [1, 0.5], ['acct-1'], { people: 1, topShare: 1, singleExpert: true, backup: null }],
  ['all people beyond top three', [1, 0.5, 0.25, 0.25], ['acct-0', 'acct-1', 'acct-2', 'acct-3'], { people: 4, topShare: 0.5, singleExpert: false, backup: 'acct-1' }],
  ['abstention', [], [], { people: 0, topShare: 0, singleExpert: false, backup: null }],
]) {
  test(`concentration: ${name}`, () => {
    assert.equal(typeof rankingModule.knowledgeConcentration, 'function');
    const result = rankingModule.knowledgeConcentration({
      rankingInputs: weights.map((weight, i) => input({ evidenceId: `e${i}`, issueKey: `KORCA-${i}`, resolverAccountId: `acct-${i}`, similarity: weight, resolvedAt: '2026-11-18T00:00:00Z' })),
      assignableAccountIds: assignable, now: NOW,
    });
    assert.deepEqual({ people: result.concentration.people, topShare: result.concentration.topShare, singleExpert: result.singleExpert, backup: result.backup?.accountId || null }, expected);
  });
}

test('concentration counts mapped PR-only experts and ignores duplicate supports and uncredited inputs', () => {
  assert.equal(typeof rankingModule.knowledgeConcentration, 'function');
  const result = rankingModule.knowledgeConcentration({
    rankingInputs: [prInput(), prInput({ evidenceId: 'pr:duplicate' }), input({ similarity: 0.1 })],
    assignableAccountIds: ['acct-a', 'acct-b'], now: NOW,
  });
  assert.deepEqual(result.concentration, { people: 1, topShare: 1, evidenceCount: 1 });
  assert.equal(result.singleExpert, true);
});

const NOW = Date.parse('2026-11-18T00:00:00Z');
const RECENT = '2026-11-17T00:00:00Z';
const AGED = '2026-05-22T00:00:00Z';

const input = (over) => ({
  evidenceId: 'resolved-issue:KORCA-3',
  resolverAccountId: 'acct-a',
  similarity: 0.5,
  resolvedAt: RECENT,
  issueKey: 'KORCA-3',
  matchedTerms: ['redis'],
  ...over,
});

const prInput = (over) => ({
  kind: 'pr-author',
  evidenceId: 'pr:pr-1@KORCA-3#acct-b',
  accountId: 'acct-b',
  similarity: 0.5,
  resolvedAt: RECENT,
  issueKey: 'KORCA-3',
  title: 'Document Redis reconnect behaviour',
  ...over,
});

const docInput = (over) => ({
  kind: 'doc-author',
  evidenceId: 'doc:1441960#acct-c',
  accountId: 'acct-c',
  role: 'creator',
  pageId: '1441960',
  title: 'Redis reconnect runbook',
  url: 'https://korca.atlassian.net/wiki/spaces/KORCADOCS/pages/1441960',
  similarity: 0.5,
  modifiedAt: RECENT,
  ...over,
});

test('a doc creator earns 0.3 and each other contributor 0.15 of the resolution weight (ADR-025)', () => {
  const ranking = rankCandidates({
    rankingInputs: [
      input({ resolverAccountId: 'acct-a' }),
      docInput({ accountId: 'acct-a', evidenceId: 'doc:1441960#acct-a' }),
      docInput({ accountId: 'acct-b', evidenceId: 'doc:1441960#acct-b', role: 'contributor' }),
    ],
    assignableAccountIds: ['acct-a', 'acct-b'],
    now: NOW,
  });
  assert.equal(ranking.status, 'recommend');
  const weight = recencyWeight(RECENT, NOW);
  const alice = ranking.candidates.find((c) => c.accountId === 'acct-a');
  const bob = ranking.candidates.find((c) => c.accountId === 'acct-b');
  assert.ok(Math.abs(alice.score - (0.5 * weight + DOC_CREATOR_WEIGHT * 0.5 * weight)) < 1e-12);
  assert.ok(Math.abs(bob.score - DOC_CONTRIBUTOR_WEIGHT * 0.5 * weight) < 1e-12);
  assert.deepEqual(bob.evidenceIds, ['doc:1441960#acct-b']);
  assert.deepEqual(bob.reasons, ["contributed to runbook 'Redis reconnect runbook'"]);
  assert.ok(alice.reasons.includes("authored runbook 'Redis reconnect runbook'"));
  assert.deepEqual(alice.evidenceIds, ['doc:1441960#acct-a', 'resolved-issue:KORCA-3']);
});

test('doc credit alone creates a candidate; unassignable, unmapped and below-threshold doc inputs never score', () => {
  const docOnly = rankCandidates({ rankingInputs: [docInput()], assignableAccountIds: ['acct-c'], now: NOW });
  assert.equal(docOnly.status, 'recommend');
  assert.deepEqual(docOnly.candidates[0].reasons, ["authored runbook 'Redis reconnect runbook'"]);
  const expected = DOC_CREATOR_WEIGHT * 0.5 * recencyWeight(RECENT, NOW);
  assert.ok(Math.abs(docOnly.candidates[0].score - expected) < 1e-12);
  assert.equal(rankCandidates({ rankingInputs: [docInput()], assignableAccountIds: ['acct-x'], now: NOW }).status, 'abstain');
  assert.equal(rankCandidates({ rankingInputs: [docInput({ similarity: 0.19 })], assignableAccountIds: ['acct-c'], now: NOW }).status, 'abstain');
  assert.equal(rankCandidates({ rankingInputs: [docInput({ accountId: null })], assignableAccountIds: ['acct-c'], now: NOW }).status, 'abstain');
});

test('two doc inputs for the same person on the same page count once, on another page again (ADR-025)', () => {
  const ranking = rankCandidates({
    rankingInputs: [docInput(), docInput({ role: 'contributor' })],
    assignableAccountIds: ['acct-c'], now: NOW,
  });
  assert.equal(ranking.candidates.length, 1);
  const expected = DOC_CREATOR_WEIGHT * 0.5 * recencyWeight(RECENT, NOW);
  assert.ok(Math.abs(ranking.candidates[0].score - expected) < 1e-12);
  assert.deepEqual(ranking.candidates[0].evidenceIds, ['doc:1441960#acct-c']);
  const other = rankCandidates({
    rankingInputs: [docInput(), docInput({ pageId: '999', evidenceId: 'doc:999#acct-c' })],
    assignableAccountIds: ['acct-c'], now: NOW,
  });
  assert.equal(other.candidates[0].evidenceIds.length, 2);
});

test('doc recency uses the page last-modified half-life and concentration counts doc-only experts', () => {
  const aged = rankCandidates({
    rankingInputs: [docInput({ modifiedAt: AGED })], assignableAccountIds: ['acct-c'], now: NOW,
  });
  const expected = DOC_CREATOR_WEIGHT * 0.5 * 0.5;
  assert.ok(Math.abs(aged.candidates[0].score - expected) < 1e-12);
  const result = rankingModule.knowledgeConcentration({
    rankingInputs: [docInput()], assignableAccountIds: ['acct-c'], now: NOW,
  });
  assert.deepEqual(result.concentration, { people: 1, topShare: 1, evidenceCount: 1 });
  assert.equal(result.singleExpert, true);
});

test('a mapped PR author adds exactly half the resolution weight (ADR-024)', () => {
  const ranking = rankCandidates({
    rankingInputs: [input({ resolverAccountId: 'acct-a' }), prInput({ accountId: 'acct-a', evidenceId: 'pr:pr-1@KORCA-3#acct-a' })],
    assignableAccountIds: ['acct-a'],
    now: NOW,
  });
  assert.equal(ranking.status, 'recommend');
  assert.equal(ranking.candidates.length, 1);
  const weight = recencyWeight(RECENT, NOW);
  const expected = 0.5 * weight + PR_AUTHOR_WEIGHT * 0.5 * weight;
  assert.ok(Math.abs(ranking.candidates[0].score - expected) < 1e-12);
  assert.deepEqual(ranking.candidates[0].evidenceIds, ['pr:pr-1@KORCA-3#acct-a', 'resolved-issue:KORCA-3']);
  assert.deepEqual(ranking.candidates[0].reasons.sort(), [
    "authored PR 'Document Redis reconnect behaviour' on KORCA-3",
    'resolved KORCA-3 (similar: redis)',
  ]);
});

test('a PR-only author is a candidate at half weight and a third-party author never scores', () => {
  const prOnly = rankCandidates({
    rankingInputs: [prInput()],
    assignableAccountIds: ['acct-b'],
    now: NOW,
  });
  assert.equal(prOnly.status, 'recommend');
  const expected = PR_AUTHOR_WEIGHT * 0.5 * recencyWeight(RECENT, NOW);
  assert.ok(Math.abs(prOnly.candidates[0].score - expected) < 1e-12);
  assert.deepEqual(prOnly.candidates[0].evidenceIds, ['pr:pr-1@KORCA-3#acct-b']);
  const unmapped = rankCandidates({
    rankingInputs: [prInput({ accountId: null })],
    assignableAccountIds: ['acct-b'],
    now: NOW,
  });
  assert.equal(unmapped.status, 'abstain');
  assert.deepEqual(unmapped.candidates, []);
});

test('two PRs from the same person on the same issue count once (ADR-024)', () => {
  const ranking = rankCandidates({
    rankingInputs: [
      prInput({ evidenceId: 'pr:pr-1@KORCA-3#acct-b' }),
      prInput({ evidenceId: 'pr:pr-2@KORCA-3#acct-b', title: 'Follow-up' }),
    ],
    assignableAccountIds: ['acct-b'],
    now: NOW,
  });
  const expected = PR_AUTHOR_WEIGHT * 0.5 * recencyWeight(RECENT, NOW);
  assert.equal(ranking.candidates.length, 1);
  assert.ok(Math.abs(ranking.candidates[0].score - expected) < 1e-12);
  assert.deepEqual(ranking.candidates[0].evidenceIds, ['pr:pr-1@KORCA-3#acct-b']);
  assert.equal(ranking.candidates[0].reasons.length, 1);
});

test('a pr-author input counts once per person per issue, but on other issues again', () => {
  const ranking = rankCandidates({
    rankingInputs: [
      prInput({ evidenceId: 'pr:pr-1@KORCA-3#acct-b' }),
      prInput({ evidenceId: 'pr:pr-2@KORCA-4#acct-b', issueKey: 'KORCA-4', similarity: 0.4 }),
    ],
    assignableAccountIds: ['acct-b'],
    now: NOW,
  });
  assert.equal(ranking.candidates.length, 1);
  assert.deepEqual(ranking.candidates[0].evidenceIds, ['pr:pr-1@KORCA-3#acct-b', 'pr:pr-2@KORCA-4#acct-b']);
});

test('similarity is Jaccard overlap on term sets', () => {
  assert.equal(similarity(['redis', 'reconnect'], ['redis', 'client', 'reconnect']), 2 / 3);
  assert.equal(similarity([], []), 0);
  assert.equal(similarity(['a'], ['b']), 0);
});

test('similarity matches conservative plurals and possessives without damaging roots', () => {
  for (const [root, variant] of [
    ['cache', 'caches'], ['case', 'cases'], ['database', 'databases'],
    ['burst', 'BURSTS'], ['policy', 'policies'], ['retry', 'retries'], ['client', "client's"],
  ]) {
    assert.equal(similarity([root], [variant]), 1, `${root}/${variant}`);
    assert.equal(similarity([variant], [root]), 1, `${variant}/${root}`);
  }
  assert.equal(similarity(['burst', 'bursts'], ['burst']), 1);
});

test('normalisation is consistent: a word and its inflections share one stem', () => {
  for (const [a, b] of [['redis', 'redis'], ['class', 'classes'], ['string', 'strings'], ['cache', 'caches']]) {
    assert.equal(normaliseTerm(a), normaliseTerm(b), `${a}/${b}`);
  }
});

test('T11 stemming folds inflections and maps synonym families (Porter stems, T11c)', () => {
  for (const [a, b] of [
    ['bursts', 'burst'], ['policies', 'policy'], ['caches', 'cache'],
    ['retrying', 'retry'], ['retried', 'retry'], ['timeouts', 'timeout'], ['TIMEOUT', 'timeout'],
  ]) {
    assert.equal(similarity([a], [b]), 1, `${a}/${b}`);
  }
  assert.equal(normaliseTerm('failed'), 'error');
  assert.equal(normaliseTerm('slowly'), 'perf');
  assert.equal(similarity(['handlers'], ['handler']), 1);
  assert.equal(similarity(['bus'], ['buses']), 0);
  assert.equal(similarity(['class'], ['classes']), 1);
});

test('T11 synonyms: timeout/time out/timed out, retries/retry and the map pairs score as one term', () => {
  for (const [a, b] of [
    ['timeout', 'time out'], ['timeout', 'timed out'], ['timeouts', 'timeout'],
    ['retries', 'retry'], ['retried', 'retry'],
    ['payment', 'checkout'], ['payment', 'billing charge'],
    ['auth', 'authentication'], ['login', 'sign-in'],
    ['db', 'database'], ['perf', 'performance'], ['slow', 'latency'],
    ['error', 'failure'], ['failing', 'error'],
  ]) {
    assert.equal(similarity([a], [b]), 1, `${a}/${b}`);
    assert.equal(similarity([b], [a]), 1, `${b}/${a}`);
  }
  const kw = (s) => extractKeywords(s);
  assert.equal(similarity(kw('Payment timed out'), kw('checkout timeouts')), 1);
});

test('T11 the E04 pair scores higher than an unrelated recent Redis issue; stopwords and short stems ignored', () => {
  const kw = (s) => extractKeywords(s);
  const target = kw('Payment requests time out during Redis retry bursts');
  const close = kw('Payment timeout spans API and Redis retry budgets');
  const noise = kw('Redis cluster failover drill');
  assert.ok(similarity(target, close) > similarity(target, noise));
  assert.equal(similarity(['a', 'to', 'of'], ['a', 'to', 'of']), 0);
  assert.equal(similarity(['io'], ['io']), 0);
  assert.equal(similarity(target, close), similarity(target, close));
  assert.equal(similarity(target, close), similarity(close, target));
});

test('T11b: short and irregular words normalise consistently on both sides', () => {
  for (const [a, b] of [
    ['user', 'users'], ['need', 'needed'],
    ['tier', 'tiers'], ['layer', 'layers'], ['string', 'strings'],
    ['handler', 'handlers'], ['retrying', 'retry'],
  ]) {
    assert.equal(similarity([a], [b]), 1, `${a}/${b}`);
  }
  assert.notEqual(normaliseTerm('fly'), normaliseTerm('flies'));
  assert.notEqual(normaliseTerm('dry'), normaliseTerm('dried'));
  assert.equal(normaliseTerm('failed'), 'error');
});

test('T11b: undoubling never breaks ss/ll/zz/ff; silent-e is consistent', () => {
  assert.equal(normaliseTerm('processing'), normaliseTerm('process'));
  assert.equal(normaliseTerm('missed'), normaliseTerm('miss'));
  assert.equal(normaliseTerm('calling'), normaliseTerm('call'));
  assert.equal(normaliseTerm('passing'), normaliseTerm('pass'));
  assert.equal(normaliseTerm('shared'), normaliseTerm('share'));
  assert.equal(normaliseTerm('running'), 'run');
  assert.equal(normaliseTerm('caching'), normaliseTerm('cache'));
});

test('T11b: timer/timing/apply are NOT synonyms of timeout/app', () => {
  assert.equal(normaliseTerm('timer'), 'timer');
  assert.notEqual(normaliseTerm('timing'), 'timeout');
  assert.notEqual(normaliseTerm('timed'), 'timeout');
  assert.equal(similarity(['applying'], ['apply']), 1);
  assert.equal(similarity(['applied'], ['apply']), 1);
  assert.equal(normaliseTerm('timed out'), 'timeout');
  assert.equal(normaliseTerm('time out'), 'timeout');
  assert.equal(similarity(['timed out'], ['timeout']), 1);
  assert.equal(similarity(['timer'], ['timeout']), 0);
  assert.equal(similarity(['apply'], ['app']), 0);
});

test('T11c Porter stemming folds the review word list', () => {
  for (const [a, b] of [
    ['users', 'user'], ['orders', 'order'], ['crashed', 'crash'], ['fetched', 'fetch'],
    ['triggered', 'trigger'], ['rendered', 'render'],
    ['processes', 'process'], ['fixes', 'fix'], ['shared', 'share'], ['caching', 'cache'],
    ['missed', 'miss'], ['calling', 'call'], ['passing', 'pass'], ['running', 'run'],
    ['string', 'strings'], ['bursts', 'burst'], ['policies', 'policy'],
    ['retries', 'retry'], ['retried', 'retry'], ['retrying', 'retry'],
    ['applying', 'apply'], ['applied', 'apply'], ['handlers', 'handler'],
  ]) {
    assert.equal(similarity([a], [b]), 1, `${a}/${b}`);
    assert.equal(similarity([b], [a]), 1, `${b}/${a}`);
  }
  assert.ok(normaliseTerm('speed').length >= 4);
  assert.equal(similarity(['speed'], ['speeds']), 1);
  assert.notEqual(normaliseTerm('embed'), normaliseTerm('embedded'));
  assert.notEqual(normaliseTerm('exceed'), normaliseTerm('exceeded'));
  const distinct = new Set(['timer', 'timing', 'timeout'].map(normaliseTerm));
  assert.equal(distinct.size, 3);
  assert.equal(similarity(['timer'], ['timeout']), 0);
  assert.equal(similarity(['apply'], ['app']), 0);
  for (const [a, b] of [
    ['timeout', 'time out'], ['timeout', 'timed out'],
    ['payment', 'checkout'], ['payment', 'billing charge'], ['payment', 'billing charges'],
    ['auth', 'authentication'], ['login', 'sign-in'], ['login', 'sign in'],
    ['db', 'database'], ['perf', 'performance'], ['slow', 'latency'],
    ['error', 'failure'], ['failing', 'error'], ['fails', 'error'],
  ]) {
    assert.equal(similarity([a], [b]), 1, `${a}/${b}`);
    assert.equal(similarity([b], [a]), 1, `${b}/${a}`);
  }
});

test('T11d short technical words survive without Porter stripping and raw-word length filtering keeps short stems', () => {
  for (const word of [
    'ios', 'aws', 'sms', 'dns', 'gps', 'k8s', 'api', 'ui', 'db', 'id',
    'ci', 'cd', 'sso', 'jwt', 'cpu', 'gpu', 'ram', 'url', 'sql', 'ux', 'vpn',
    'pr', 'js', 's3', 'qa', 'ai', 'ml', 'os', 'ts', 'go',
  ]) {
    assert.equal(similarity([word], [word]), 1, `${word} must survive`);
  }
  for (const [a, b] of [['key', 'keys'], ['day', 'days'], ['use', 'uses'], ['use', 'used'], ['uses', 'used'], ['id', 'ids']]) {
    assert.equal(similarity([a], [b]), 1, `${a}/${b} must match`);
  }
  const kw = (s) => extractKeywords(s);
  assert.ok(
    similarity(kw('iOS crash'), kw('Android crash')) < similarity(kw('iOS crash'), kw('iOS UI crash')),
    'iOS crash must be closer to iOS UI crash than to Android crash',
  );
});

test('T11d synonym folding is keyed on exact words and listed-variant Porter stems, never on common-word stems', () => {
  const kw = (s) => extractKeywords(s);
  assert.notEqual(normaliseTerm('perform'), normaliseTerm('performance'));
  assert.notEqual(normaliseTerm('performed'), normaliseTerm('performance'));
  assert.notEqual(normaliseTerm('performing'), normaliseTerm('performance'));
  assert.equal(similarity(kw('Performing migration on database'), ['performance']), 0);
  assert.equal(similarity(kw('Performing migration on database'), ['perf']), 0);
  assert.notEqual(normaliseTerm('bill'), 'payment');
  assert.notEqual(normaliseTerm('bills'), 'payment');
  assert.notEqual(normaliseTerm('billed'), 'payment');
  assert.notEqual(normaliseTerm('charge'), 'payment');
  assert.notEqual(normaliseTerm('charged'), 'payment');
  assert.equal(similarity(kw('Bill of materials export'), ['payment']), 0);
  assert.equal(normaliseTerm('billing'), 'payment');
  assert.equal(normaliseTerm('checkout'), 'payment');
  assert.equal(normaliseTerm('checkouts'), 'payment');
  assert.equal(normaliseTerm('payments'), 'payment');
  for (const word of ['performance', 'slow', 'slowly', 'slowed', 'slowing', 'slows', 'latency']) {
    assert.equal(normaliseTerm(word), 'perf', `${word} must fold to perf`);
  }
  for (const word of ['error', 'failure', 'fail', 'fails', 'failed', 'failing', 'failings']) {
    assert.equal(normaliseTerm(word), 'error', `${word} must fold to error`);
  }
  assert.equal(similarity(['billing'], ['payment']), 1);
  assert.equal(similarity(['checkout'], ['payment']), 1);
  assert.equal(similarity(['slowed'], ['perf']), 1);
  assert.equal(similarity(['slowing'], ['slow']), 1);
  assert.equal(similarity(['failings'], ['failing']), 1);
  assert.equal(similarity(['failings'], ['fail']), 1);
  assert.equal(similarity(['latency'], ['perf']), 1);
});

test('T11e log-in phrase family folds to auth (not log) and timing out folds to timeout', () => {
  const kw = (s) => extractKeywords(s);
  for (const phrase of ['log in', 'logged in', 'logging in', 'log on', 'logs in']) {
    assert.equal(normaliseTerm(phrase), 'auth', `${phrase} must fold to auth`);
  }
  assert.ok(similarity(kw('Users cannot log in'), kw('Login page broken')) > 0);
  assert.equal(similarity(kw('Users cannot log in'), kw('Logging pipeline drops events')), 0);
  assert.equal(normaliseTerm('timing out'), 'timeout');
  assert.equal(similarity(kw('Checkout request timing out'), kw('Checkout request timeout')), 1);
});

test('resolver credit only: candidates come solely from done-transition actors', () => {
  const ranking = rankCandidates({
    rankingInputs: [input({ resolverAccountId: 'acct-a' })],
    assignableAccountIds: ['acct-a', 'acct-b'],
    now: NOW,
  });
  assert.equal(ranking.status, 'recommend');
  assert.deepEqual(ranking.candidates.map((c) => c.accountId), ['acct-a']);
  assert.equal(ranking.rankingVersion, RANKING_VERSION);
  assert.match(ranking.candidates[0].reasons[0], /resolved KORCA-3 \(similar: redis\)/);
});

test('the current assignee or reporter alone never creates a candidate', () => {
  const ranking = rankCandidates({
    rankingInputs: [],
    assignableAccountIds: ['assignee-acct', 'reporter-acct'],
    now: NOW,
  });
  assert.equal(ranking.status, 'abstain');
  assert.deepEqual(ranking.candidates, []);
});

test('the same evidence issue is counted once per resolver', () => {
  const ranking = rankCandidates({
    rankingInputs: [
      input({ evidenceId: 'resolved-issue:KORCA-3:1', issueKey: 'KORCA-3' }),
      input({ evidenceId: 'resolved-issue:KORCA-3:2', issueKey: 'KORCA-3' }),
    ],
    assignableAccountIds: ['acct-a'],
    now: NOW,
  });
  assert.equal(ranking.candidates.length, 1);
  const expected = 0.5 * recencyWeight(RECENT, NOW);
  assert.ok(Math.abs(ranking.candidates[0].score - expected) < 1e-12);
  assert.equal(ranking.candidates[0].evidenceIds.length, 1);
});

test('abstain when there are no inputs or all are below the threshold', () => {
  const below = rankCandidates({
    rankingInputs: [input({ similarity: 0.19 })],
    assignableAccountIds: ['acct-a'],
    now: NOW,
  });
  assert.equal(below.status, 'abstain');
  const atThreshold = rankCandidates({
    rankingInputs: [input({ similarity: 0.2 })],
    assignableAccountIds: ['acct-a'],
    now: NOW,
  });
  assert.equal(atThreshold.status, 'recommend');
  const custom = rankCandidates({
    rankingInputs: [input({ similarity: 0.3 })],
    assignableAccountIds: ['acct-a'],
    now: NOW,
    minSimilarity: 0.5,
  });
  assert.equal(custom.status, 'abstain');
});

test('unassignable accounts are excluded', () => {
  const ranking = rankCandidates({
    rankingInputs: [input({ resolverAccountId: 'acct-x' })],
    assignableAccountIds: ['acct-a', 'acct-b'],
    now: NOW,
  });
  assert.equal(ranking.status, 'abstain');
});

test('ambiguous when the runner-up is within 0.8x of the top score', () => {
  const close = rankCandidates({
    rankingInputs: [
      input({ resolverAccountId: 'acct-a', issueKey: 'KORCA-3', evidenceId: 'e1' }),
      input({ resolverAccountId: 'acct-b', issueKey: 'KORCA-4', evidenceId: 'e2', similarity: 0.45 }),
    ],
    assignableAccountIds: ['acct-a', 'acct-b'],
    now: NOW,
  });
  assert.equal(close.status, 'ambiguous');
  assert.equal(close.candidates.length, 2);
  const clear = rankCandidates({
    rankingInputs: [
      input({ resolverAccountId: 'acct-a', issueKey: 'KORCA-3', evidenceId: 'e1', similarity: 0.6 }),
      input({ resolverAccountId: 'acct-b', issueKey: 'KORCA-4', evidenceId: 'e2', similarity: 0.2 }),
    ],
    assignableAccountIds: ['acct-a', 'acct-b'],
    now: NOW,
  });
  assert.equal(clear.status, 'recommend');
});

test('recency weighting halves the score every 180 days', () => {
  assert.equal(recencyWeight(AGED, NOW), 0.5);
  assert.equal(recencyWeight(RECENT, NOW), 0.5 ** (1 / 180));
  const ranking = rankCandidates({
    rankingInputs: [
      input({ resolverAccountId: 'acct-old', issueKey: 'KORCA-3', evidenceId: 'e1', resolvedAt: AGED }),
      input({ resolverAccountId: 'acct-new', issueKey: 'KORCA-4', evidenceId: 'e2', resolvedAt: RECENT }),
    ],
    assignableAccountIds: ['acct-old', 'acct-new'],
    now: NOW,
  });
  assert.deepEqual(ranking.candidates.map((c) => c.accountId), ['acct-new', 'acct-old']);
});

test('ordering is deterministic: score first, accountId breaks ties', () => {
  const inputs = [
    input({ resolverAccountId: 'acct-z', issueKey: 'KORCA-3', evidenceId: 'e1' }),
    input({ resolverAccountId: 'acct-a', issueKey: 'KORCA-4', evidenceId: 'e2' }),
    input({ resolverAccountId: 'acct-m', issueKey: 'KORCA-5', evidenceId: 'e3' }),
  ];
  const one = rankCandidates({ rankingInputs: inputs, assignableAccountIds: ['acct-a', 'acct-m', 'acct-z'], now: NOW });
  const other = rankCandidates({ rankingInputs: [...inputs].reverse(), assignableAccountIds: ['acct-z', 'acct-m', 'acct-a'], now: NOW });
  assert.deepEqual(one, other);
  assert.deepEqual(one.candidates.map((c) => c.accountId), ['acct-a', 'acct-m', 'acct-z']);
  assert.equal(one.status, 'ambiguous');
  const four = rankCandidates({
    rankingInputs: ['acct-a', 'acct-b', 'acct-c', 'acct-d'].map((accountId, i) => input({
      resolverAccountId: accountId, issueKey: `KORCA-${i}`, evidenceId: `e${i}`, similarity: 0.4 - i * 0.05,
    })),
    assignableAccountIds: ['acct-a', 'acct-b', 'acct-c', 'acct-d'],
    now: NOW,
  });
  assert.equal(four.candidates.length, 3);
});
