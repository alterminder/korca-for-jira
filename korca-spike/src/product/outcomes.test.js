import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import api from '@forge/api';
import sql, { migrationRunner } from '@forge/sql';
import { load } from 'js-yaml';
import * as store from './store.js';
import { onIssueResolvedWith } from './handlers.js';
import { rankCandidates } from './rank.js';
import { readTrackRecord } from './expertise.js';
import {
  matchFromRanking, outcomeMatchText, resolutionFromEvent,
  trackRecordFrom, trackRecordMessage,
} from './outcomes.js';
import { defaultSettings } from './settings.js';

sql.prepare ||= sql.default.prepare;
api.asUser ||= api.default.asUser;

const scope = { installationId: 'install-1', cloudId: 'cloud-1' };
const context = { installContext: 'install-1', cloudId: 'cloud-1' };
const RESOLVED_AT = '2026-11-17T00:00:00.000Z';

function outcomeFixture(t) {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE product_jobs (
    job_key TEXT PRIMARY KEY, installation_id TEXT, cloud_id TEXT, issue_id TEXT,
    issue_version TEXT, computed_as TEXT, status TEXT, created_at TEXT, updated_at TEXT,
    error_message TEXT, active_issue_key TEXT UNIQUE, attempt_key TEXT,
    lease_revision INTEGER NOT NULL DEFAULT 0, published INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE product_snapshots (
    job_key TEXT PRIMARY KEY, issue_id TEXT, computed_as TEXT, evidence_json TEXT,
    ranking_inputs_json TEXT, ranking_version TEXT, collected_at TEXT, truncated INTEGER,
    freshness_version TEXT, pr_context_json TEXT
  );
  CREATE TABLE product_explanations (
    job_key TEXT PRIMARY KEY, issue_key TEXT, explanation_json TEXT, owner_token TEXT, reserved_at INTEGER
  );
  CREATE TABLE product_assignment_actions (
    action_id TEXT PRIMARY KEY, installation_id TEXT, cloud_id TEXT, actor_id TEXT,
    request_id TEXT, issue_id TEXT, account_id TEXT, prior_assignee TEXT, result_json TEXT, created_at TEXT
  );
  CREATE TABLE product_outcomes (
    outcome_id TEXT PRIMARY KEY, installation_id TEXT, cloud_id TEXT, project_key TEXT,
    issue_key TEXT, issue_id TEXT, changelog_id TEXT, resolver_account_id TEXT, resolved_at TEXT,
    suggested_top1 TEXT, suggested_top3_json TEXT, resolver_rank INTEGER,
    match_top1 INTEGER NOT NULL, match_top3 INTEGER NOT NULL, approved_account_id TEXT,
    ranking_version TEXT, created_at TEXT,
    UNIQUE (installation_id, issue_id, changelog_id)
  );
  CREATE TABLE korca_settings (
    installation_id TEXT PRIMARY KEY, settings_json TEXT NOT NULL,
    updated_by TEXT NOT NULL, updated_at TEXT NOT NULL
  )`);
  t.after(() => db.close());
  t.mock.method(migrationRunner, 'run', async () => []);
  t.mock.method(sql, 'prepare', (statement) => ({
    bindParams: (...params) => ({ execute: async () => {
      const query = db.prepare(statement.replace('ON DUPLICATE KEY UPDATE', 'ON CONFLICT DO UPDATE SET'));
      if (statement.trim().startsWith('SELECT')) return { rows: query.all(...params) };
      const table = statement.match(/(?:INSERT INTO|UPDATE|DELETE FROM)\s+(\w+)/)[1];
      const before = JSON.stringify(db.prepare(`SELECT * FROM ${table}`).all());
      const changed = query.run(...params).changes;
      const after = JSON.stringify(db.prepare(`SELECT * FROM ${table}`).all());
      return { rows: { affectedRows: before === after ? 0 : changed } };
    } }),
  }));
  const logs = [];
  t.mock.method(console, 'log', (tag, details) => logs.push([tag, JSON.parse(details)]));
  return { db, logs };
}

function seedAnalysedIssue(db, issueId = '10073') {
  const jobKey = `install-1|${issueId}|v1`;
  const evidence = [
    { id: 'e1', key: 'KORCA-3', issueId: '20003', kind: 'resolved-issue', resolverAccountId: 'acct-a' },
    { id: 'e2', key: 'KORCA-4', issueId: '20004', kind: 'resolved-issue', resolverAccountId: 'acct-b' },
  ];
  const rankingInputs = [
    { evidenceId: 'e1', issueKey: 'KORCA-3', resolverAccountId: 'acct-a', similarity: 1, resolvedAt: RESOLVED_AT, matchedTerms: ['redis'] },
    { evidenceId: 'e2', issueKey: 'KORCA-4', resolverAccountId: 'acct-b', similarity: 0.5, resolvedAt: RESOLVED_AT, matchedTerms: ['redis'] },
  ];
  db.prepare(`INSERT INTO product_jobs (job_key, installation_id, cloud_id, issue_id, issue_version, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(jobKey, scope.installationId, scope.cloudId, issueId, RESOLVED_AT, 'explained', RESOLVED_AT, RESOLVED_AT);
  db.prepare(`INSERT INTO product_snapshots (job_key, issue_id, evidence_json, ranking_inputs_json, ranking_version, collected_at, truncated, freshness_version)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(jobKey, issueId, JSON.stringify(evidence), JSON.stringify(rankingInputs), 'rank-v5', RESOLVED_AT, 0, RESOLVED_AT);
}

function depsFor(allowlist = ['acct-a', 'acct-b']) {
  return {
    runMigrations: store.runProductMigrations,
    hasOutcome: store.hasOutcome,
    loadLatestSnapshot: store.loadLatestSnapshot,
    loadSettings: async () => defaultSettings(),
    enqueueIndexResolution: async () => ({ id: 'index-event-push' }),
    filterDocPagesBySpaces: async (actorAccountId, pageIds) => new Set(pageIds),
    filterAssignable: async (actorAccountId, issueKey, accountIds) => accountIds.filter((id) => allowlist.includes(id)),
    rank: rankCandidates,
    loadApprovedAccount: store.loadApprovedAccount,
    recordOutcome: store.recordOutcome,
    now: () => Date.parse('2026-11-18T00:00:00Z'),
    log: (tag, details) => console.log(tag, JSON.stringify(details)),
  };
}

function resolvedEvent({ changelogId = 'cl-1', actor = 'acct-a', updated = RESOLVED_AT, to = '5', category = 'done', items, issueId = '10073', issueKey = 'KORCA-27' } = {}) {
  return {
    eventType: 'avi:jira:updated:issue',
    atlassianId: actor,
    timestamp: String(Date.parse(updated || RESOLVED_AT)),
    issue: {
      id: issueId, key: issueKey,
      fields: {
        ...(updated ? { updated } : {}),
        project: { key: 'KORCA' },
        status: { id: '5', statusCategory: { key: category } },
      },
    },
    changelog: { id: changelogId, items: items || [{ field: 'status', fieldId: 'status', from: '3', to }] },
  };
}

function outcomeRows(db) {
  return db.prepare('SELECT * FROM product_outcomes ORDER BY created_at, outcome_id').all();
}

test('detection: a changelog status change into the done category is a resolution', () => {
  assert.deepEqual(resolutionFromEvent(resolvedEvent()), {
    issueId: '10073', issueKey: 'KORCA-27', projectKey: 'KORCA', changelogId: 'cl-1', resolvedAt: RESOLVED_AT,
  });
});

test('detection: a non-done category is never a resolution', () => {
  assert.equal(resolutionFromEvent(resolvedEvent({ category: 'indeterminate' })), null);
  assert.equal(resolutionFromEvent(resolvedEvent({ category: 'new' })), null);
});

test('detection: an update without a status change is not a resolution', () => {
  assert.equal(resolutionFromEvent(resolvedEvent({ items: [{ field: 'assignee', to: 'acct-b' }] })), null);
  assert.equal(resolutionFromEvent(resolvedEvent({ items: [] })), null);
});

test('detection: a status change to a different status than the current one is not this resolution', () => {
  assert.equal(resolutionFromEvent(resolvedEvent({ to: '6' })), null);
});

test('detection: a fieldId-only status item still counts', () => {
  const event = resolvedEvent({ items: [{ fieldId: 'status', from: '3', to: '5' }] });
  assert.equal(resolutionFromEvent(event)?.changelogId, 'cl-1');
});

test('detection: missing changelog id, wrong event type or missing timestamp record nothing', () => {
  const noChangelog = resolvedEvent();
  delete noChangelog.changelog.id;
  assert.equal(resolutionFromEvent(noChangelog), null);
  assert.equal(resolutionFromEvent({ ...resolvedEvent(), eventType: 'avi:jira:created:issue' }), null);
  const noTime = resolvedEvent({ updated: null });
  delete noTime.timestamp;
  assert.equal(resolutionFromEvent(noTime), null);
  assert.equal(resolutionFromEvent(null), null);
});

test('detection: the root epoch-millisecond timestamp is the resolvedAt fallback', () => {
  const event = resolvedEvent({ updated: null });
  assert.equal(resolutionFromEvent(event)?.resolvedAt, RESOLVED_AT);
});

test('match: top-1, top-3 and outside outcomes are distinguished', () => {
  const ranking = { candidates: [{ accountId: 'acct-a' }, { accountId: 'acct-b' }, { accountId: 'acct-c' }] };
  assert.deepEqual(matchFromRanking(ranking, 'acct-a'), {
    suggestedTop1: 'acct-a', suggestedTop3: ['acct-a', 'acct-b', 'acct-c'], resolverRank: 1, matchTop1: true, matchTop3: true,
  });
  assert.equal(matchFromRanking(ranking, 'acct-b').resolverRank, 2);
  assert.equal(matchFromRanking(ranking, 'acct-b').matchTop1, false);
  assert.equal(matchFromRanking(ranking, 'acct-c').matchTop3, true);
  assert.deepEqual(matchFromRanking(ranking, 'acct-x'), {
    suggestedTop1: 'acct-a', suggestedTop3: ['acct-a', 'acct-b', 'acct-c'], resolverRank: null, matchTop1: false, matchTop3: false,
  });
  assert.deepEqual(matchFromRanking({ candidates: [] }, 'acct-a'), {
    suggestedTop1: null, suggestedTop3: [], resolverRank: null, matchTop1: false, matchTop3: false,
  });
});

test('wording: each match case reads correctly and never names a suggested account', () => {
  assert.equal(outcomeMatchText({ matchTop1: true, matchTop3: true, resolverRank: 1 }), 'Korca\u2019s #1 suggestion \u2713');
  assert.equal(outcomeMatchText({ matchTop1: false, matchTop3: true, resolverRank: 2 }), 'in Korca\u2019s top 3 (#2)');
  assert.equal(outcomeMatchText({ matchTop1: false, matchTop3: false, resolverRank: null }), 'not among Korca\u2019s suggestions');
});

test('track record: counts aggregate and a capped record discloses its scope', () => {
  assert.deepEqual(trackRecordFrom([
    { matchTop1: true, matchTop3: true },
    { matchTop1: false, matchTop3: true },
  ]), { total: 2, top1: 1, top3: 2 });
  assert.equal(trackRecordMessage({ total: 0, top1: 0, top3: 0 }), null);
  assert.equal(trackRecordMessage(null), null);
  assert.equal(trackRecordMessage({ total: 3, top1: 2, top3: 3 }),
    'Korca track record: top-1 matched 2 of 3 resolved issues \u00b7 top-3 3 of 3');
  assert.equal(trackRecordMessage({ total: 99, top1: 40, top3: 60, capped: true }),
    'Korca track record (latest 99 resolved issues): top-1 matched 40 of 99 resolved issues \u00b7 top-3 60 of 99');
});

test('outcome: the top-1 resolver is recorded from the stored snapshot with the suggestion audit', async (t) => {
  const f = outcomeFixture(t);
  seedAnalysedIssue(f.db);
  const result = await onIssueResolvedWith(depsFor(), resolvedEvent(), context);
  assert.deepEqual(result, { outcome: 'recorded', resolverRank: 1 });
  const rows = outcomeRows(f.db);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].installation_id, 'install-1');
  assert.equal(rows[0].cloud_id, 'cloud-1');
  assert.equal(rows[0].project_key, 'KORCA');
  assert.equal(rows[0].issue_key, 'KORCA-27');
  assert.equal(rows[0].issue_id, '10073');
  assert.equal(rows[0].changelog_id, 'cl-1');
  assert.equal(rows[0].resolver_account_id, 'acct-a');
  assert.equal(rows[0].resolved_at, RESOLVED_AT);
  assert.equal(rows[0].suggested_top1, 'acct-a');
  assert.deepEqual(JSON.parse(rows[0].suggested_top3_json), ['acct-a', 'acct-b']);
  assert.equal(rows[0].resolver_rank, 1);
  assert.equal(rows[0].match_top1, 1);
  assert.equal(rows[0].match_top3, 1);
  assert.equal(rows[0].approved_account_id, null);
  assert.equal(rows[0].ranking_version, 'rank-v5');
});

test('T11c outcome records the SNAPSHOT ranking version, not the current constant', async (t) => {
  const f = outcomeFixture(t);
  seedAnalysedIssue(f.db);
  f.db.prepare('UPDATE product_snapshots SET ranking_version = ?').run('rank-v4');
  const result = await onIssueResolvedWith(depsFor(), resolvedEvent(), context);
  assert.deepEqual(result, { outcome: 'recorded', resolverRank: 1 });
  assert.equal(outcomeRows(f.db)[0].ranking_version, 'rank-v4');
});

test('outcome: a redelivered resolution is a no-op', async (t) => {
  const f = outcomeFixture(t);
  seedAnalysedIssue(f.db);
  await onIssueResolvedWith(depsFor(), resolvedEvent(), context);
  const again = await onIssueResolvedWith(depsFor(), resolvedEvent(), context);
  assert.deepEqual(again, { outcome: 'skipped', reason: 'duplicate' });
  assert.equal(outcomeRows(f.db).length, 1);
});

test('outcome: a different resolver records rank 2 and reopen-then-resolve writes a new newest row', async (t) => {
  const f = outcomeFixture(t);
  seedAnalysedIssue(f.db);
  await onIssueResolvedWith(depsFor(), resolvedEvent(), context);
  const second = await onIssueResolvedWith(depsFor(), resolvedEvent({ changelogId: 'cl-2', actor: 'acct-b' }), context);
  assert.deepEqual(second, { outcome: 'recorded', resolverRank: 2 });
  assert.equal(outcomeRows(f.db).length, 2);
  const third = await onIssueResolvedWith(depsFor(),
    resolvedEvent({ changelogId: 'cl-3', updated: '2026-11-18T00:00:00.000Z' }), context);
  assert.deepEqual(third, { outcome: 'recorded', resolverRank: 1 });
  assert.equal(outcomeRows(f.db).length, 3);
  const latest = await store.loadLatestOutcome(scope, '10073');
  assert.equal(latest.resolverAccountId, 'acct-a');
  assert.equal(latest.resolverRank, 1);
  assert.equal(latest.resolvedAt, '2026-11-18T00:00:00.000Z');
});

test('outcome: no actor or a malformed actor records nothing', async (t) => {
  const f = outcomeFixture(t);
  seedAnalysedIssue(f.db);
  assert.deepEqual(await onIssueResolvedWith(depsFor(), resolvedEvent({ actor: null }), context),
    { outcome: 'skipped', reason: 'no-actor' });
  assert.deepEqual(await onIssueResolvedWith(depsFor(), resolvedEvent({ actor: 'bad actor!' }), context),
    { outcome: 'skipped', reason: 'invalid-actor' });
  assert.equal(outcomeRows(f.db).length, 0);
});

test('outcome: an unanalysed issue (no snapshot) records nothing', async (t) => {
  const f = outcomeFixture(t);
  assert.deepEqual(await onIssueResolvedWith(depsFor(), resolvedEvent(), context),
    { outcome: 'skipped', reason: 'no-snapshot' });
  assert.equal(outcomeRows(f.db).length, 0);
});

test('index: the resolution write is queued as its own job and the outcome path never runs it', async (t) => {
  const f = outcomeFixture(t);
  seedAnalysedIssue(f.db);
  const bodies = [];
  const deps = {
    ...depsFor(),
    enqueueIndexResolution: async (body) => { bodies.push(body); return { id: 'push-1' }; },
    indexResolution: async () => { throw new Error('INDEX_WRITE_AWAITED'); },
  };
  assert.deepEqual(await onIssueResolvedWith(deps, resolvedEvent(), context),
    { outcome: 'recorded', resolverRank: 1 },
    'the outcome path never runs the index job itself');
  assert.deepEqual(bodies, [{
    issueId: '10073', issueKey: 'KORCA-27', projectKey: 'KORCA', changelogId: 'cl-1',
    resolvedAt: RESOLVED_AT, installationId: 'install-1', cloudId: 'cloud-1', actorAccountId: 'acct-a',
  }]);
  const rows = outcomeRows(f.db);
  assert.equal(rows.length, 1, 'a queued index job did not cost the outcome row');
  assert.equal(rows[0].changelog_id, 'cl-1');
  const rejected = { ...depsFor(), enqueueIndexResolution: () => Promise.reject(new Error('QUEUE_UNAVAILABLE')) };
  assert.deepEqual(await onIssueResolvedWith(rejected, resolvedEvent({ changelogId: 'cl-2' }), context),
    { outcome: 'recorded', resolverRank: 1 });
  assert.ok(f.logs.some(([tag]) => tag === 'KORCA_INDEX_SKIPPED'));
  assert.equal(outcomeRows(f.db).length, 2);
  const unanalysed = { ...depsFor(), enqueueIndexResolution: (body) => { bodies.push(body); return Promise.resolve({ id: 'push-2' }); } };
  assert.deepEqual(await onIssueResolvedWith(unanalysed, resolvedEvent({ issueId: '10099', changelogId: 'cl-3' }), context),
    { outcome: 'skipped', reason: 'no-snapshot' });
  assert.equal(bodies.length, 2);
  assert.equal(bodies[1].issueKey, 'KORCA-27');
});

test('index handoff: every return path waits for the queue delivery to finish', async (t) => {
  const f = outcomeFixture(t);
  seedAnalysedIssue(f.db);
  const make = () => {
    const state = { started: 0, delivered: 0 };
    const deps = {
      ...depsFor(),
      enqueueIndexResolution: () => {
        state.started += 1;
        return new Promise((resolve) => {
          setTimeout(() => { state.delivered += 1; resolve({ id: 'push' }); }, 5);
        });
      },
    };
    return { state, deps };
  };
  const first = make();
  const run = onIssueResolvedWith(first.deps, resolvedEvent(), context);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(first.state.started, 1, 'the hand-off starts before the outcome path decides');
  assert.equal(first.state.delivered, 0);
  const result = await run;
  assert.deepEqual(result, { outcome: 'recorded', resolverRank: 1 });
  assert.equal(first.state.delivered, 1, 'the handler returned only after the push completed');
  const second = make();
  assert.deepEqual(await onIssueResolvedWith(second.deps,
    resolvedEvent({ issueId: '10099', changelogId: 'cl-9' }), context),
  { outcome: 'skipped', reason: 'no-snapshot' });
  assert.equal(second.state.delivered, 1, 'an early return is not an escape from the hand-off');
  const third = make();
  assert.deepEqual(await onIssueResolvedWith(third.deps,
    resolvedEvent({ changelogId: 'cl-1' }), context),
  { outcome: 'skipped', reason: 'duplicate' });
  assert.equal(third.state.delivered, 1, 'the duplicate path keeps the queued index job');
  assert.equal(outcomeRows(f.db).length, 1, 'the awaited hand-off changed no outcome row');
});

test('outcome: a non-resolution update records nothing', async (t) => {
  const f = outcomeFixture(t);
  seedAnalysedIssue(f.db);
  assert.deepEqual(await onIssueResolvedWith(depsFor(), resolvedEvent({ category: 'indeterminate' }), context),
    { outcome: 'skipped', reason: 'not-a-resolution' });
  assert.equal(outcomeRows(f.db).length, 0);
});

test('outcome: a resolver outside the suggestions is recorded unmatched', async (t) => {
  const f = outcomeFixture(t);
  seedAnalysedIssue(f.db);
  const result = await onIssueResolvedWith(depsFor(), resolvedEvent({ actor: 'acct-x' }), context);
  assert.deepEqual(result, { outcome: 'recorded', resolverRank: null });
  const rows = outcomeRows(f.db);
  assert.equal(rows[0].resolver_rank, null);
  assert.equal(rows[0].match_top1, 0);
  assert.equal(rows[0].match_top3, 0);
  assert.equal(rows[0].suggested_top1, 'acct-a');
});

test('outcome: the assignable allowlist gates the comparison, same as the panel', async (t) => {
  const f = outcomeFixture(t);
  seedAnalysedIssue(f.db);
  const result = await onIssueResolvedWith(depsFor(['acct-a']), resolvedEvent({ actor: 'acct-b' }), context);
  assert.deepEqual(result, { outcome: 'recorded', resolverRank: null });
  const rows = outcomeRows(f.db);
  assert.deepEqual(JSON.parse(rows[0].suggested_top3_json), ['acct-a']);
  assert.equal(rows[0].match_top3, 0);
});

test('outcome: a verified Korca approval is linked; denied or uncertain actions are not', async (t) => {
  const f = outcomeFixture(t);
  seedAnalysedIssue(f.db);
  const insert = f.db.prepare(`INSERT INTO product_assignment_actions
    (action_id, installation_id, cloud_id, actor_id, request_id, issue_id, account_id, result_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  insert.run('a-1', 'install-1', 'cloud-1', 'viewer-1', 'r-1', '10073', 'acct-b', JSON.stringify({ result: 'assigned' }), '2026-11-17T01:00:00.000Z');
  insert.run('a-2', 'install-1', 'cloud-1', 'viewer-1', 'r-2', '10073', 'acct-a', JSON.stringify({ result: 'denied' }), '2026-11-17T02:00:00.000Z');
  insert.run('a-3', 'install-1', 'cloud-1', 'viewer-1', 'r-3', '10073', 'acct-a', null, '2026-11-17T03:00:00.000Z');
  assert.equal(await store.loadApprovedAccount(scope, '10073'), 'acct-b');
  await onIssueResolvedWith(depsFor(), resolvedEvent(), context);
  assert.equal(outcomeRows(f.db)[0].approved_account_id, 'acct-b');
});

test('outcome: the panel read returns only viewer-safe fields, never the stored suggestions', async (t) => {
  const f = outcomeFixture(t);
  seedAnalysedIssue(f.db);
  await onIssueResolvedWith(depsFor(), resolvedEvent({ actor: 'acct-b', changelogId: 'cl-9' }), context);
  const latest = await store.loadLatestOutcome(scope, '10073');
  assert.deepEqual(latest, {
    resolverAccountId: 'acct-b', resolverRank: 2, matchTop1: false, matchTop3: true, resolvedAt: RESOLVED_AT,
  });
  assert.equal(await store.loadLatestOutcome(scope, 'absent'), null);
});

function trackClient(t, { visible = null, status = 200, incomplete = false } = {}) {
  const calls = [];
  t.mock.method(api, 'asUser', () => ({
    requestJira: async (path, options) => {
      const body = JSON.parse(options.body);
      calls.push(body);
      if (status !== 200) return { ok: false, status };
      const requested = [...body.jql.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
      const keys = visible ? requested.filter((key) => visible.includes(key)) : requested;
      return { ok: true, json: async () => ({
        isLast: !incomplete, ...(incomplete ? { nextPageToken: 'token' } : {}), issues: keys.map((key) => ({ key })),
      }) };
    },
  }));
  return calls;
}

async function seedOutcome(issueId, issueKey, changelogId, match, resolvedAt = RESOLVED_AT) {
  await store.recordOutcome({
    ...scope, projectKey: 'KORCA', issueKey, issueId, changelogId,
    resolverAccountId: 'acct-a', resolvedAt,
    suggestedTop1: 'acct-a', suggestedTop3: ['acct-a', 'acct-b'],
    resolverRank: match.resolverRank, matchTop1: match.matchTop1, matchTop3: match.matchTop3,
    approvedAccountId: null, rankingVersion: 'rank-v5',
  });
}

test('track record: only viewer-visible issues count, newest outcome per issue', async (t) => {
  const f = outcomeFixture(t);
  await seedOutcome('90', 'KORCA-90', 'cl-90', { resolverRank: 1, matchTop1: true, matchTop3: true });
  await seedOutcome('91', 'KORCA-91', 'cl-91', { resolverRank: 2, matchTop1: false, matchTop3: true });
  await seedOutcome('92', 'KORCA-92', 'cl-92', { resolverRank: null, matchTop1: false, matchTop3: false });
  await seedOutcome('90', 'KORCA-90', 'cl-90b', { resolverRank: null, matchTop1: false, matchTop3: false }, '2026-11-18T00:00:00.000Z');
  const calls = trackClient(t, { visible: ['KORCA-90', 'KORCA-91'] });
  assert.deepEqual(await readTrackRecord({ ...scope, accountId: 'viewer-1' }, 'KORCA'), { total: 2, top1: 0, top3: 1, capped: false });
  assert.equal(calls.length, 1);
  for (const key of ['KORCA-90', 'KORCA-91', 'KORCA-92']) assert.ok(calls[0].jql.includes(`"${key}"`));
  assert.equal(f.logs.length, 0);
});

test('track record: a failed or incomplete visibility check hides the counts', async (t) => {
  const f = outcomeFixture(t);
  await seedOutcome('90', 'KORCA-90', 'cl-90', { resolverRank: 1, matchTop1: true, matchTop3: true });
  trackClient(t, { status: 503 });
  assert.equal(await readTrackRecord({ ...scope, accountId: 'viewer-1' }, 'KORCA'), null);
});

test('track record: an incomplete JQL page hides the counts', async (t) => {
  const f = outcomeFixture(t);
  await seedOutcome('90', 'KORCA-90', 'cl-90', { resolverRank: 1, matchTop1: true, matchTop3: true });
  trackClient(t, { incomplete: true });
  assert.equal(await readTrackRecord({ ...scope, accountId: 'viewer-1' }, 'KORCA'), null);
});

test('track record: more than 99 distinct issues counts the latest 99 and discloses the cap', async (t) => {
  const f = outcomeFixture(t);
  for (let i = 0; i < 105; i += 1) {
    await seedOutcome(String(9000 + i), `KORCA-${9000 + i}`, `cl-${i}`,
      { resolverRank: 1, matchTop1: true, matchTop3: true },
      new Date(Date.UTC(2026, 0, 1 + i)).toISOString());
  }
  const calls = trackClient(t);
  const record = await readTrackRecord({ ...scope, accountId: 'viewer-1' }, 'KORCA');
  assert.deepEqual(record, { total: 99, top1: 99, top3: 99, capped: true });
  assert.equal(trackRecordMessage(record),
    'Korca track record (latest 99 resolved issues): top-1 matched 99 of 99 resolved issues · top-3 99 of 99');
  assert.equal(calls.length, 1);
  assert.ok(calls[0].jql.includes('"KORCA-9104"'));
  assert.ok(calls[0].jql.includes('"KORCA-9006"'));
  assert.ok(!calls[0].jql.includes('"KORCA-9005"'));
  assert.equal(outcomeRows(f.db).length, 105);
});

test('track record: 304 rows over 76 issues still counts all 76 (dedup before limit)', async (t) => {
  const f = outcomeFixture(t);
  for (let i = 0; i < 75; i += 1) {
    for (let r = 0; r < 4; r += 1) {
      await seedOutcome(String(9100 + i), `KORCA-${9100 + i}`, `cl-${i}-${r}`,
        { resolverRank: 1, matchTop1: true, matchTop3: true },
        new Date(Date.UTC(2026, 0, 10 + i * 4 + r)).toISOString());
    }
  }
  for (let r = 0; r < 4; r += 1) {
    await seedOutcome('9000', 'KORCA-9000', `cl-old-${r}`,
      { resolverRank: null, matchTop1: false, matchTop3: false },
      new Date(Date.UTC(2026, 0, 1 + r)).toISOString());
  }
  const calls = trackClient(t);
  assert.deepEqual(await readTrackRecord({ ...scope, accountId: 'viewer-1' }, 'KORCA'),
    { total: 76, top1: 75, top3: 75, capped: false });
  assert.equal(calls.length, 1);
  assert.ok(calls[0].jql.includes('"KORCA-9000"'));
  assert.equal(outcomeRows(f.db).length, 304);
});

test('track record: no outcomes means no line and no JQL read', async (t) => {
  outcomeFixture(t);
  const calls = trackClient(t);
  assert.equal(await readTrackRecord({ ...scope, accountId: 'viewer-1' }, 'KORCA'), null);
  assert.equal(calls.length, 0);
});

test('outcome: the stored suggestion is re-ranked with CURRENT settings (PRs off drops a PR-only candidate)', async (t) => {
  const f = outcomeFixture(t);
  seedAnalysedIssue(f.db);
  const prInput = { kind: 'pr-author', evidenceId: 'pr:pr-1@KORCA-3#acct-c', accountId: 'acct-c',
    issueKey: 'KORCA-3', similarity: 0.5, resolvedAt: RESOLVED_AT, title: 'Fix' };
  const stored = JSON.parse(f.db.prepare('SELECT ranking_inputs_json FROM product_snapshots').get().ranking_inputs_json);
  f.db.prepare('UPDATE product_snapshots SET ranking_inputs_json = ?').run(JSON.stringify([...stored, prInput]));
  const allowlist = ['acct-a', 'acct-b', 'acct-c'];
  const top3 = (changelogId) => JSON.parse(f.db.prepare('SELECT suggested_top3_json FROM product_outcomes WHERE changelog_id = ?').get(changelogId).suggested_top3_json);

  await onIssueResolvedWith(depsFor(allowlist), resolvedEvent({ changelogId: 'cl-on' }), context);
  assert.ok(top3('cl-on').includes('acct-c'));

  const offDeps = { ...depsFor(allowlist), loadSettings: async () => ({ ...defaultSettings(), pullRequestsEnabled: false }) };
  await onIssueResolvedWith(offDeps, resolvedEvent({ changelogId: 'cl-off' }), context);
  assert.deepEqual(top3('cl-off'), ['acct-a', 'acct-b']);
});

test('manifest: the resolution trigger, filter and handler are wired', () => {
  const manifest = load(readFileSync(new URL('../../manifest.yml', import.meta.url), 'utf8'));
  const trigger = manifest.modules.trigger.find(({ key }) => key === 'issue-resolved-trigger');
  assert.deepEqual(trigger.events, ['avi:jira:updated:issue']);
  assert.equal(trigger.function, 'onIssueResolved');
  assert.match(trigger.filter.expression, /statusCategory\.key == 'done'/);
  assert.match(trigger.filter.expression, /changelog/);
  const fn = manifest.modules.function.find(({ key }) => key === 'onIssueResolved');
  assert.equal(fn.handler, 'index.onIssueResolved');
});
