import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import sql, { migrationRunner } from '@forge/sql';
import * as store from './store.js';
import { consumeAnalysisJobWith } from './handlers.js';

sql.prepare = sql.default.prepare;

function fakeSql(t) {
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
  return db;
}

const attemptKey = 'test-delivery';
const job = {
  jobKey: 'install-1|10073|v1', installationId: 'install-1', cloudId: 'cloud-1',
  issueId: '10073', issueVersion: 'v1', actorAccountId: 'acct-a', computedAs: 'acct-a', attemptKey,
};
const snapshot = (key, evidence) => ({
  jobKey: key, issueId: job.issueId, computedAs: 'acct-a', evidence,
  rankingInputs: [], rankingVersion: 'rank-v1', collectedAt: '2026-11-17T00:00:00Z', freshnessVersion: '2026-11-16T23:59:00.000Z', truncated: false,
});

function seedJob(db, key, status) {
  db.prepare('INSERT INTO product_jobs (job_key, status, attempt_key) VALUES (?, ?, ?)').run(key, status, attemptKey);
}

function statusOf(db, key) {
  return db.prepare('SELECT status FROM product_jobs WHERE job_key = ?').get(key)?.status;
}

test('migrations: a rejected pass retries and concurrent callers share the successful pass', async (t) => {
  fakeSql(t);
  let attempts = 0;
  t.mock.method(migrationRunner, 'run', async () => {
    attempts += 1;
    if (attempts === 1) throw new Error('transient migration failure');
    return [];
  });
  await assert.rejects(store.runProductMigrations(), /transient migration failure/);
  await Promise.all([store.runProductMigrations(), store.runProductMigrations(), store.runProductMigrations()]);
  await store.claimJob(job);
  await store.markJobPendingEvidence(job.jobKey, job.computedAs, attemptKey);
  await store.saveSnapshot(snapshot(job.jobKey, []), attemptKey);
  assert.equal(attempts, 2);
  assert.deepEqual(migrationRunner.getEnqueued().map(({ name }) => name).sort(), [
    'v001_spike_results', 'v002_product_jobs', 'v003_product_snapshots', 'v004_product_explanations',
    'v005_explanation_reservations', 'v006_product_assignment_actions', 'v007_snapshot_freshness',
    'v008_snapshot_pr_context', 'v009_active_analysis', 'v010_active_analysis_unique', 'v011_analysis_budget',
    'v012_delivery_leases', 'v013_expertise_scans', 'v014_expertise_budget', 'v015_outcomes',
    'v016_korca_settings', 'v017_expertise_topics', 'v018_expertise_evidence', 'v019_expertise_areas',
    'v020_expertise_index_state', 'v021_expertise_checks', 'v022_expertise_check_runs',
    'v023_expertise_sql_admission', 'v024_expertise_index_issues', 'v025_expertise_check_inputs',
    'v026a_expertise_check_drop_lookup',
    'v027_expertise_check_invalidations', 'v028_expertise_names', 'v029_index_input_version',
    'v030_index_incremental_state', 'v031_index_full_sweep_started_at', 'v032_backfill_last_full_sweep',
    'v033_expertise_index_tombstones', 'v034_tombstone_pending_cleanup', 'v035_index_auto_build', 'v036_index_build_failure',
  ]);
});

test('migrations: active-issue index survives a retry after its DDL succeeds', async (t) => {
  t.mock.method(migrationRunner, 'run', async () => []);
  await store.runProductMigrations();
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE product_jobs (job_key TEXT PRIMARY KEY, active_issue_key TEXT)');
  const { statement } = migrationRunner.getEnqueued().find(({ name }) => name === 'v010_active_analysis_unique');
  db.exec(statement);
  db.exec(statement);
  db.prepare('INSERT INTO product_jobs VALUES (?, ?)').run('job-1', 'issue-1');
  assert.throws(() => db.prepare('INSERT INTO product_jobs VALUES (?, ?)').run('job-2', 'issue-1'), /UNIQUE constraint/);
  db.prepare('INSERT INTO product_jobs VALUES (?, ?)').run('settled-1', null);
  db.prepare('INSERT INTO product_jobs VALUES (?, ?)').run('settled-2', null);
});

test('snapshot: the first evidence write wins even while both consumers are pending', async (t) => {
  const db = fakeSql(t);
  seedJob(db, job.jobKey, 'pending-evidence');
  await store.saveSnapshot(snapshot(job.jobKey, [{ id: 'original' }]), attemptKey);
  await store.saveSnapshot(snapshot(job.jobKey, [{ id: 'replacement' }]), attemptKey);
  assert.deepEqual((await store.loadSnapshot(job.jobKey)).evidence, [{ id: 'original' }]);
});

test('snapshot: scoring inputs and PR context are persisted in one first-write-wins snapshot', async (t) => {
  const db = fakeSql(t);
  seedJob(db, job.jobKey, 'pending-evidence');
  const first = {
    ...snapshot(job.jobKey, [{ id: 'e1' }]),
    rankingInputs: [{ evidenceId: 'e1', resolverAccountId: 'acct-a', issueKey: 'KORCA-3' }],
    prContext: { status: 'unavailable' },
  };
  const second = {
    ...snapshot(job.jobKey, [{ id: 'e2' }]),
    rankingInputs: [{ kind: 'pr-author', evidenceId: 'pr:pr-1@KORCA-3#acct-b', accountId: 'acct-b', issueKey: 'KORCA-3' }],
    prContext: { status: 'ok', pulls: [{ id: 'pr-1', issueKey: 'KORCA-3' }], truncated: false },
  };
  await store.saveSnapshot(first, attemptKey);
  await store.saveSnapshot(second, attemptKey);
  const loaded = await store.loadSnapshot(job.jobKey);
  assert.deepEqual(loaded.rankingInputs, first.rankingInputs);
  assert.deepEqual(loaded.prContext, first.prContext);
});

test('snapshot: a settled job cannot acquire new evidence', async (t) => {
  const db = fakeSql(t);
  for (const status of ['received', 'ranked', 'failed']) {
    const key = `job-${status}`;
    seedJob(db, key, status);
    await store.saveSnapshot(snapshot(key, [{ id: 'late' }]), attemptKey);
    assert.equal(await store.loadSnapshot(key), null);
  }
});

test('explanation: only ranked jobs reserve an attempt and the first result wins', async (t) => {
  const db = fakeSql(t);
  const now = Date.parse('2026-11-17T00:00:00Z');
  for (const status of ['received', 'pending-evidence', 'explained', 'failed']) {
    const key = `job-${status}`;
    seedJob(db, key, status);
    assert.equal(await store.claimExplanation(key, 'KORCA-27', 'owner-a', now, attemptKey), false);
  }
  seedJob(db, job.jobKey, 'ranked');
  const claims = await Promise.all([
    store.claimExplanation(job.jobKey, 'KORCA-27', 'owner-a', now, attemptKey),
    store.claimExplanation(job.jobKey, 'KORCA-27', 'owner-b', now, attemptKey),
  ]);
  assert.equal(claims.filter(Boolean).length, 1);
  const original = { status: 'AVAILABLE', summary: 'Original', sourceIds: ['jira-1'],
    boundTo: { rankingVersion: 'rank-v2', candidateAccountIds: ['acct-a'] } };
  await store.saveExplanation({ jobKey: job.jobKey, explanation: original, attemptToken: 'owner-b', now }, attemptKey);
  assert.equal(await store.loadExplanation(job.jobKey), null);
  await store.saveExplanation({ jobKey: job.jobKey, explanation: original, attemptToken: 'owner-a', now }, attemptKey);
  await store.saveExplanation({ jobKey: job.jobKey, explanation: { status: 'EXPLANATION_UNAVAILABLE', reason: 'late twin' },
    attemptToken: 'owner-b', now: now + 120001 }, attemptKey);
  assert.deepEqual(await store.loadExplanation(job.jobKey), original);
});

test('explanation: SQL permits nonowner finalization only after the durable reservation expires', async (t) => {
  const db = fakeSql(t);
  seedJob(db, job.jobKey, 'ranked');
  const now = Date.parse('2026-11-17T00:00:00Z');
  await store.claimExplanation(job.jobKey, 'KORCA-27', 'owner-a', now, attemptKey);
  const interrupted = { status: 'EXPLANATION_UNAVAILABLE', reason: 'interrupted' };
  await store.saveExplanation({ jobKey: job.jobKey, explanation: interrupted, attemptToken: 'owner-b', now: now + 120000 }, attemptKey);
  assert.equal(await store.loadExplanation(job.jobKey), null);
  await store.saveExplanation({ jobKey: job.jobKey, explanation: interrupted, attemptToken: 'owner-b', now: now + 120001 }, attemptKey);
  assert.deepEqual(await store.loadExplanation(job.jobKey), interrupted);
  await store.saveExplanation({ jobKey: job.jobKey, explanation: { status: 'AVAILABLE' }, attemptToken: 'owner-a', now: now + 120002 }, attemptKey);
  assert.deepEqual(await store.loadExplanation(job.jobKey), interrupted);
});

test('explanation: only ranked jobs move to explained and late transitions cannot regress them', async (t) => {
  const db = fakeSql(t);
  for (const status of ['received', 'pending-evidence', 'failed', 'ranked']) {
    const key = `job-${status}`;
    seedJob(db, key, status);
    await store.markJobExplained(key, attemptKey);
    assert.equal(statusOf(db, key), status === 'ranked' ? 'explained' : status);
  }
  await store.markJobFailed('job-ranked', 'late failure', attemptKey);
  await store.markJobPendingEvidence('job-ranked', 'acct-a', attemptKey);
  await store.markJobRanked('job-ranked', attemptKey);
  assert.equal(statusOf(db, 'job-ranked'), 'explained');
});

test('snapshot: load returns the first evidence and input snapshot for explanation recovery', async (t) => {
  const db = fakeSql(t);
  seedJob(db, job.jobKey, 'pending-evidence');
  const original = snapshot(job.jobKey, [{ id: 'original' }]);
  await store.saveSnapshot(original, attemptKey);
  assert.deepEqual(await store.loadSnapshot(job.jobKey), original);
  assert.equal(await store.loadSnapshot('absent'), null);
});

test('consumer: an in-flight twin finishing after explained cannot change the stored evidence', async (t) => {
  const db = fakeSql(t);
  const entered = Promise.withResolvers();
  const released = Promise.withResolvers();
  const deps = {
    ...store,
    readIssue: async () => ({ key: 'KORCA-27', updatedAt: '2026-11-17T00:00:00.000Z' }),
    collectPrContext: async () => null,
    collectDocContext: async () => null,
    filterAssignable: async () => [],
    rank: () => ({ status: 'abstain', candidates: [] }),
    explain: async () => ({ status: 'NOT_NEEDED' }),
    now: () => Date.now(),
    log: () => {},
  };
  const event = { body: job };
  const twin = consumeAnalysisJobWith({
    ...deps,
    collectEvidence: async () => {
      entered.resolve();
      await released.promise;
      return { evidence: [{ id: 'late' }], rankingInputs: [], truncated: false };
    },
  }, event);
  await entered.promise;
  try {
    db.prepare('UPDATE product_jobs SET updated_at = ?').run(new Date(Date.now() - 120001).toISOString());
    await consumeAnalysisJobWith({
      ...deps,
      collectEvidence: async () => ({ evidence: [{ id: 'original' }], rankingInputs: [], truncated: false }),
    }, event);
    assert.equal(statusOf(db, job.jobKey), 'explained');
  } finally {
    released.resolve();
    await twin;
  }
  assert.deepEqual((await store.loadSnapshot(job.jobKey)).evidence, [{ id: 'original' }]);
});
