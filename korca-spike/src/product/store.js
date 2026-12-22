import { createHash, randomUUID } from 'node:crypto';
import sql, { migrationRunner } from '@forge/sql';
import { ALLOWED_PREDECESSORS, deriveJobKey, JOB_STATUS } from './jobs.js';
import { RANKING_VERSION } from './rank.js';
import { TRACK_RECORD_ISSUE_CAP } from './outcomes.js';
import { defaultSettings, normaliseSettings, unavailableSettings } from './settings.js';

export const EXPLANATION_RESERVATION_MS = 120000;
export const JOB_LEASE_TIMEOUT_MS = 120000;

const createJobsTable = `CREATE TABLE IF NOT EXISTS product_jobs (
  job_key VARCHAR(255) PRIMARY KEY,
  installation_id VARCHAR(255) NOT NULL,
  cloud_id VARCHAR(128) NOT NULL,
  issue_id VARCHAR(64) NOT NULL,
  issue_version VARCHAR(64) NOT NULL,
  computed_as VARCHAR(128),
  status VARCHAR(32) NOT NULL,
  error_message TEXT,
  created_at VARCHAR(32) NOT NULL,
  updated_at VARCHAR(32) NOT NULL,
  INDEX issue_lookup (issue_id)
)`;

const createSnapshotsTable = `CREATE TABLE IF NOT EXISTS product_snapshots (
  job_key VARCHAR(255) PRIMARY KEY,
  issue_id VARCHAR(64) NOT NULL,
  computed_as VARCHAR(128),
  evidence_json MEDIUMTEXT NOT NULL,
  ranking_inputs_json MEDIUMTEXT NOT NULL,
  ranking_version VARCHAR(32) NOT NULL,
  collected_at VARCHAR(32) NOT NULL,
  truncated TINYINT(1) NOT NULL
)`;

const createExplanationsTable = `CREATE TABLE IF NOT EXISTS product_explanations (
  job_key VARCHAR(255) PRIMARY KEY,
  issue_key VARCHAR(64),
  explanation_json MEDIUMTEXT
)`;

const createAssignmentActionsTable = `CREATE TABLE IF NOT EXISTS product_assignment_actions (
  action_id VARCHAR(36) PRIMARY KEY,
  installation_id VARCHAR(255) NOT NULL,
  cloud_id VARCHAR(128) NOT NULL,
  actor_id VARCHAR(128) NOT NULL,
  request_id VARCHAR(128) NOT NULL,
  issue_id VARCHAR(64) NOT NULL,
  account_id VARCHAR(128) NOT NULL,
  prior_assignee VARCHAR(128),
  result_json TEXT,
  created_at VARCHAR(32) NOT NULL,
  UNIQUE KEY approval_request (installation_id, actor_id, request_id)
)`;

const createResults = `CREATE TABLE IF NOT EXISTS spike_results (
  id VARCHAR(36) PRIMARY KEY,
  actor_id VARCHAR(128) NOT NULL,
  issue_id VARCHAR(128) NOT NULL,
  observed_at VARCHAR(32) NOT NULL,
  result_json MEDIUMTEXT NOT NULL,
  INDEX actor_issue (actor_id, issue_id)
)`;

let migrationsPromise;

export function runProductMigrations() {
  migrationsPromise ||= migrationRunner
    .enqueue('v001_spike_results', createResults)
    .enqueue('v002_product_jobs', createJobsTable)
    .enqueue('v003_product_snapshots', createSnapshotsTable)
    .enqueue('v004_product_explanations', createExplanationsTable)
    .enqueue('v005_explanation_reservations', `ALTER TABLE product_explanations
      ADD COLUMN IF NOT EXISTS owner_token VARCHAR(36),
      ADD COLUMN IF NOT EXISTS reserved_at BIGINT NOT NULL DEFAULT 0`)
    .enqueue('v006_product_assignment_actions', createAssignmentActionsTable)
    .enqueue('v007_snapshot_freshness', `ALTER TABLE product_snapshots
      ADD COLUMN IF NOT EXISTS freshness_version VARCHAR(32)`)
    .enqueue('v008_snapshot_pr_context', `ALTER TABLE product_snapshots
      ADD COLUMN IF NOT EXISTS pr_context_json MEDIUMTEXT`)
    .enqueue('v009_active_analysis', `ALTER TABLE product_jobs
      ADD COLUMN IF NOT EXISTS active_issue_key VARCHAR(64)`)
    .enqueue('v010_active_analysis_unique', `CREATE UNIQUE INDEX IF NOT EXISTS active_analysis_issue ON product_jobs (active_issue_key)`)
    .enqueue('v011_analysis_budget', `CREATE TABLE IF NOT EXISTS product_analysis_budget (
      installation_id VARCHAR(255) NOT NULL,
      hour_bucket BIGINT NOT NULL,
      admissions INT NOT NULL,
      PRIMARY KEY (installation_id, hour_bucket)
    )`)
    .enqueue('v012_delivery_leases', `ALTER TABLE product_jobs
      ADD COLUMN IF NOT EXISTS attempt_key VARCHAR(36),
      ADD COLUMN IF NOT EXISTS lease_revision BIGINT NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS published TINYINT(1) NOT NULL DEFAULT 0`)
    .enqueue('v013_expertise_scans', `CREATE TABLE IF NOT EXISTS expertise_scans (
      scan_key VARCHAR(255) PRIMARY KEY,
      installation_id VARCHAR(255) NOT NULL,
      cloud_id VARCHAR(128) NOT NULL,
      project_key VARCHAR(64) NOT NULL,
      viewer_account_id VARCHAR(128) NOT NULL,
      status VARCHAR(32) NOT NULL,
      error_message TEXT,
      result_json MEDIUMTEXT,
      created_at VARCHAR(32) NOT NULL,
      updated_at VARCHAR(32) NOT NULL,
      attempt_key VARCHAR(36),
      lease_revision BIGINT NOT NULL DEFAULT 0,
      published TINYINT(1) NOT NULL DEFAULT 0,
      active_scan_key VARCHAR(64),
      UNIQUE KEY active_expertise_scan (active_scan_key),
      INDEX expertise_viewer_lookup (installation_id, cloud_id, project_key, viewer_account_id)
    )`)
    .enqueue('v014_expertise_budget', `ALTER TABLE product_analysis_budget
      ADD COLUMN IF NOT EXISTS expertise_admissions INT NOT NULL DEFAULT 0`)
    .enqueue('v015_outcomes', `CREATE TABLE IF NOT EXISTS product_outcomes (
      outcome_id VARCHAR(36) PRIMARY KEY,
      installation_id VARCHAR(255) NOT NULL,
      cloud_id VARCHAR(128) NOT NULL,
      project_key VARCHAR(64) NOT NULL,
      issue_key VARCHAR(64) NOT NULL,
      issue_id VARCHAR(64) NOT NULL,
      changelog_id VARCHAR(64) NOT NULL,
      resolver_account_id VARCHAR(128) NOT NULL,
      resolved_at VARCHAR(32) NOT NULL,
      suggested_top1 VARCHAR(128),
      suggested_top3_json TEXT NOT NULL,
      resolver_rank INT,
      match_top1 TINYINT(1) NOT NULL,
      match_top3 TINYINT(1) NOT NULL,
      approved_account_id VARCHAR(128),
      ranking_version VARCHAR(32) NOT NULL,
      created_at VARCHAR(32) NOT NULL,
      UNIQUE KEY outcome_resolution (installation_id, issue_id, changelog_id),
      INDEX outcome_project (installation_id, cloud_id, project_key)
    )`)
    .enqueue('v016_korca_settings', `CREATE TABLE IF NOT EXISTS korca_settings (
      installation_id VARCHAR(255) PRIMARY KEY,
      settings_json TEXT NOT NULL,
      updated_by VARCHAR(128) NOT NULL,
      updated_at VARCHAR(32) NOT NULL
    )`)
    .enqueue('v017_expertise_topics', `CREATE TABLE IF NOT EXISTS expertise_topics (
      topic_key VARCHAR(64) NOT NULL,
      installation_id VARCHAR(255) NOT NULL,
      cloud_id VARCHAR(128) NOT NULL,
      project_key VARCHAR(64) NOT NULL,
      label VARCHAR(255) NOT NULL,
      topic VARCHAR(255) NOT NULL,
      computed_as VARCHAR(128) NOT NULL,
      source VARCHAR(32) NOT NULL,
      seen_generation BIGINT NOT NULL DEFAULT 0,
      indexed_at VARCHAR(32) NOT NULL,
      created_at VARCHAR(32) NOT NULL,
      updated_at VARCHAR(32) NOT NULL,
      PRIMARY KEY (topic_key),
      UNIQUE KEY expertise_topic_label (installation_id, project_key, label),
      INDEX expertise_topic_project (installation_id, project_key)
    )`)
    .enqueue('v018_expertise_evidence', `CREATE TABLE IF NOT EXISTS expertise_evidence (
      evidence_key VARCHAR(64) NOT NULL,
      installation_id VARCHAR(255) NOT NULL,
      cloud_id VARCHAR(128) NOT NULL,
      project_key VARCHAR(64) NOT NULL,
      topic_key VARCHAR(64) NOT NULL,
      kind VARCHAR(32) NOT NULL,
      evidence_id VARCHAR(255) NOT NULL,
      account_id VARCHAR(128),
      issue_key VARCHAR(64),
      ref_key VARCHAR(255) NOT NULL,
      input_json MEDIUMTEXT NOT NULL,
      computed_as VARCHAR(128) NOT NULL,
      source VARCHAR(32) NOT NULL,
      issue_updated_at VARCHAR(32),
      resolved_at VARCHAR(32),
      seen_generation BIGINT NOT NULL DEFAULT 0,
      created_at VARCHAR(32) NOT NULL,
      updated_at VARCHAR(32) NOT NULL,
      PRIMARY KEY (evidence_key),
      UNIQUE KEY expertise_evidence_identity (installation_id, topic_key, evidence_id),
      INDEX expertise_evidence_project (installation_id, project_key, kind),
      INDEX expertise_evidence_issue (installation_id, project_key, issue_key)
    )`)
    .enqueue('v019_expertise_areas', `CREATE TABLE IF NOT EXISTS expertise_areas (
      area_key VARCHAR(64) NOT NULL,
      installation_id VARCHAR(255) NOT NULL,
      topic_name VARCHAR(255) NOT NULL,
      area_list_hash VARCHAR(64) NOT NULL,
      area VARCHAR(64) NOT NULL,
      computed_as VARCHAR(128) NOT NULL,
      created_at VARCHAR(32) NOT NULL,
      updated_at VARCHAR(32) NOT NULL,
      PRIMARY KEY (area_key),
      UNIQUE KEY expertise_area_lookup (installation_id, topic_name, area_list_hash)
    )`)
    .enqueue('v020_expertise_index_state', `CREATE TABLE IF NOT EXISTS expertise_index_state (
      installation_id VARCHAR(255) NOT NULL,
      cloud_id VARCHAR(128) NOT NULL,
      project_key VARCHAR(64) NOT NULL,
      generation BIGINT NOT NULL DEFAULT 0,
      cursor_generation BIGINT NOT NULL DEFAULT 0,
      cursor_token VARCHAR(255),
      cursor_last_key VARCHAR(64),
      cursor_pages INT NOT NULL DEFAULT 0,
      cursor_issues INT NOT NULL DEFAULT 0,
      cursor_expires_at VARCHAR(32),
      terminal_reached TINYINT(1) NOT NULL DEFAULT 0,
      source_cursor_topic VARCHAR(255),
      pr_rotation_key VARCHAR(64),
      last_actor_account_id VARCHAR(128),
      last_run_at VARCHAR(32),
      last_completion_at VARCHAR(32),
      computed_as VARCHAR(128),
      created_at VARCHAR(32) NOT NULL,
      updated_at VARCHAR(32) NOT NULL,
      PRIMARY KEY (installation_id, project_key),
      INDEX expertise_index_projects (installation_id)
    )`)
    .enqueue('v021_expertise_checks', `CREATE TABLE IF NOT EXISTS expertise_checks (
      check_key VARCHAR(64) NOT NULL,
      installation_id VARCHAR(255) NOT NULL,
      cloud_id VARCHAR(128) NOT NULL,
      project_key VARCHAR(64) NOT NULL,
      viewer_account_id VARCHAR(128) NOT NULL,
      run_id VARCHAR(36) NOT NULL,
      topic_key VARCHAR(64) NOT NULL,
      evidence_id VARCHAR(255) NOT NULL,
      kind VARCHAR(32) NOT NULL,
      issue_key VARCHAR(64),
      component VARCHAR(64),
      issue_created_at VARCHAR(32),
      checked_at VARCHAR(32) NOT NULL,
      PRIMARY KEY (check_key),
      UNIQUE KEY expertise_check_lookup (installation_id, project_key, viewer_account_id, topic_key, evidence_id),
      INDEX expertise_check_run (installation_id, project_key, viewer_account_id, run_id)
    )`)
    .enqueue('v022_expertise_check_runs', `CREATE TABLE IF NOT EXISTS expertise_check_runs (
      run_id VARCHAR(36) NOT NULL,
      installation_id VARCHAR(255) NOT NULL,
      cloud_id VARCHAR(128) NOT NULL,
      project_key VARCHAR(64) NOT NULL,
      viewer_account_id VARCHAR(128) NOT NULL,
      status VARCHAR(32) NOT NULL,
      stage_key VARCHAR(64),
      cursor_json MEDIUMTEXT,
      partial TINYINT(1) NOT NULL DEFAULT 0,
      checked_count INT NOT NULL DEFAULT 0,
      error_message TEXT,
      computed_as VARCHAR(128) NOT NULL,
      expires_at VARCHAR(32),
      started_at VARCHAR(32) NOT NULL,
      completed_at VARCHAR(32),
      updated_at VARCHAR(32) NOT NULL,
      PRIMARY KEY (run_id),
      UNIQUE KEY expertise_check_active (stage_key),
      INDEX expertise_check_viewer (installation_id, project_key, viewer_account_id, started_at)
    )`)
    .enqueue('v023_expertise_sql_admission', `CREATE TABLE IF NOT EXISTS expertise_sql_admission (
      installation_id VARCHAR(255) NOT NULL,
      slot_key VARCHAR(64) NOT NULL DEFAULT '',
      lease_owner VARCHAR(36),
      lease_class VARCHAR(32),
      lease_expires_at VARCHAR(32),
      lease_revision BIGINT NOT NULL DEFAULT 0,
      exec_minute BIGINT NOT NULL DEFAULT 0,
      exec_milliseconds INT NOT NULL DEFAULT 0,
      dml_second BIGINT NOT NULL DEFAULT 0,
      dml_statements INT NOT NULL DEFAULT 0,
      rebuild_last_admitted_at BIGINT NOT NULL DEFAULT 0,
      updated_at VARCHAR(32) NOT NULL,
      PRIMARY KEY (installation_id, slot_key)
    )`)
    .enqueue('v024_expertise_index_issues', `CREATE TABLE IF NOT EXISTS expertise_index_issues (
      installation_id VARCHAR(255) NOT NULL,
      project_key VARCHAR(64) NOT NULL,
      issue_key VARCHAR(32) NOT NULL,
      created_day VARCHAR(10) NOT NULL,
      issue_updated_at VARCHAR(32),
      seen_generation BIGINT NOT NULL DEFAULT 0,
      created_at VARCHAR(32) NOT NULL,
      updated_at VARCHAR(32) NOT NULL,
      PRIMARY KEY (installation_id, project_key, issue_key)
    )`)
    .enqueue('v025_expertise_check_inputs', `ALTER TABLE expertise_checks
      ADD COLUMN IF NOT EXISTS input_json MEDIUMTEXT,
      ADD COLUMN IF NOT EXISTS stage VARCHAR(16) NOT NULL DEFAULT 'published'`)
    .enqueue('v026a_expertise_check_drop_lookup', 'ALTER TABLE expertise_checks DROP INDEX expertise_check_lookup')
    .enqueue('v027_expertise_check_invalidations', `CREATE TABLE IF NOT EXISTS expertise_check_invalidations (
      invalidation_key VARCHAR(64) NOT NULL,
      installation_id VARCHAR(255) NOT NULL,
      cloud_id VARCHAR(128) NOT NULL,
      project_key VARCHAR(64) NOT NULL,
      viewer_account_id VARCHAR(128) NOT NULL,
      topic_key VARCHAR(64) NOT NULL,
      evidence_id VARCHAR(255) NOT NULL,
      revision BIGINT NOT NULL,
      created_at VARCHAR(32) NOT NULL,
      PRIMARY KEY (invalidation_key),
      UNIQUE KEY expertise_invalidation_lookup (installation_id, project_key, viewer_account_id, topic_key, evidence_id),
      INDEX expertise_invalidation_viewer (installation_id, project_key, viewer_account_id, revision)
    )`)
    .enqueue('v028_expertise_names', `CREATE TABLE IF NOT EXISTS expertise_names (
      name_key VARCHAR(64) NOT NULL,
      installation_id VARCHAR(255) NOT NULL,
      project_key VARCHAR(64) NOT NULL,
      viewer_account_id VARCHAR(128) NOT NULL,
      account_id VARCHAR(128) NOT NULL,
      display_name VARCHAR(255) NOT NULL,
      resolved_at VARCHAR(32) NOT NULL,
      PRIMARY KEY (name_key),
      UNIQUE KEY expertise_name_lookup (installation_id, project_key, viewer_account_id, account_id)
    )`)
    .enqueue('v029_index_input_version', `ALTER TABLE expertise_index_issues
      ADD COLUMN IF NOT EXISTS input_version INT NOT NULL DEFAULT 0`)
    .enqueue('v030_index_incremental_state', `ALTER TABLE expertise_index_state
      ADD COLUMN IF NOT EXISTS last_full_sweep_at VARCHAR(32),
      ADD COLUMN IF NOT EXISTS last_incremental_start_at VARCHAR(32),
      ADD COLUMN IF NOT EXISTS incremental_cursor_json TEXT`)
    .enqueue('v031_index_full_sweep_started_at', `ALTER TABLE expertise_index_state
      ADD COLUMN IF NOT EXISTS full_sweep_started_at VARCHAR(32)`)
    .enqueue('v032_backfill_last_full_sweep', `UPDATE expertise_index_state
      SET last_full_sweep_at = last_completion_at,
          last_incremental_start_at = COALESCE(last_incremental_start_at, last_completion_at)
      WHERE last_full_sweep_at IS NULL
        AND terminal_reached = 1
        AND last_completion_at IS NOT NULL`)
    .enqueue('v033_expertise_index_tombstones', `CREATE TABLE IF NOT EXISTS expertise_index_tombstones (
      installation_id VARCHAR(255) NOT NULL,
      project_key VARCHAR(64) NOT NULL,
      issue_key VARCHAR(32) NOT NULL,
      deleted_generation BIGINT NOT NULL DEFAULT 0,
      deleted_at VARCHAR(32) NOT NULL,
      PRIMARY KEY (installation_id, project_key, issue_key)
    )`)
    .enqueue('v034_tombstone_pending_cleanup', `ALTER TABLE expertise_index_tombstones
      ADD COLUMN IF NOT EXISTS pending_cleanup TINYINT(1) NOT NULL DEFAULT 0`)
    .enqueue('v035_index_auto_build', `ALTER TABLE expertise_index_state
      ADD COLUMN IF NOT EXISTS last_auto_build_at VARCHAR(32)`)
    .enqueue('v036_index_build_failure', `ALTER TABLE expertise_index_state
      ADD COLUMN IF NOT EXISTS last_failure_code VARCHAR(64),
      ADD COLUMN IF NOT EXISTS last_failure_at VARCHAR(32)`)
    .run().catch((error) => {
      migrationsPromise = undefined;
      throw error;
    });
  return migrationsPromise;
}

function activeIssueKey(job) {
  return createHash('sha256').update(JSON.stringify([job.installationId, job.cloudId, job.issueId])).digest('hex');
}

export async function loadSettingsRow(installationId) {
  const result = await sql.prepare(
    'SELECT settings_json, updated_by, updated_at FROM korca_settings WHERE installation_id = ?',
  ).bindParams(installationId).execute();
  const row = result.rows[0];
  if (!row) return null;
  return {
    settings: normaliseSettings(JSON.parse(row.settings_json)),
    updatedBy: row.updated_by,
    updatedAt: row.updated_at,
  };
}

export async function loadSettings(installationId) {
  if (typeof installationId !== 'string' || !installationId) return defaultSettings();
  try {
    const row = await loadSettingsRow(installationId);
    return row ? row.settings : defaultSettings();
  } catch {
    console.log('KORCA_SETTINGS_READ', JSON.stringify({ code: 'read-failed' }));
    return unavailableSettings();
  }
}

export async function saveSettings(installationId, settings, updatedBy) {
  const now = new Date().toISOString();
  const json = JSON.stringify(normaliseSettings(settings));
  await sql.prepare(
    `INSERT INTO korca_settings (installation_id, settings_json, updated_by, updated_at) VALUES (?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE settings_json = ?, updated_by = ?, updated_at = ?`,
  ).bindParams(installationId, json, updatedBy, now, json, updatedBy, now).execute();
  return now;
}

async function abandonExpiredJobs(viewer, issueId) {
  const expired = await sql.prepare(
    `SELECT job_key, status, updated_at, attempt_key FROM product_jobs
     WHERE installation_id = ? AND cloud_id = ? AND issue_id = ?
     AND status IN (?, ?, ?) AND updated_at < ?`,
  ).bindParams(viewer.installationId, viewer.cloudId, issueId,
    JOB_STATUS.RECEIVED, JOB_STATUS.PENDING_EVIDENCE, JOB_STATUS.RANKED,
    new Date(Date.now() - 15 * 60 * 1000).toISOString()).execute();
  for (const row of expired.rows) {
    await sql.prepare(
      `UPDATE product_jobs SET status = ?, error_message = ?, active_issue_key = NULL, updated_at = ?
       WHERE job_key = ? AND status = ? AND updated_at = ?
       AND (attempt_key = ? OR (attempt_key IS NULL AND ? IS NULL))`,
    ).bindParams(JOB_STATUS.FAILED, 'abandoned', new Date().toISOString(), row.job_key, row.status, row.updated_at,
      row.attempt_key, row.attempt_key).execute();
  }
}

export async function claimAnalysisBudget(installationId) {
  const budget = await sql.prepare(
    `INSERT INTO product_analysis_budget (installation_id, hour_bucket, admissions) VALUES (?, ?, 1)
     ON DUPLICATE KEY UPDATE admissions = IF(admissions < 20, admissions + 1, admissions)`,
  ).bindParams(installationId, Math.floor(Date.now() / 3600000)).execute();
  return budget.rows.affectedRows !== 0;
}

export async function reserveAnalysisJob(job, { manual = false } = {}) {
  await abandonExpiredJobs(job, job.issueId);
  const active = await sql.prepare(
    `SELECT status, published FROM product_jobs WHERE installation_id = ? AND cloud_id = ? AND issue_id = ?
     AND status IN (?, ?, ?) LIMIT 1`,
  ).bindParams(job.installationId, job.cloudId, job.issueId,
    JOB_STATUS.RECEIVED, JOB_STATUS.PENDING_EVIDENCE, JOB_STATUS.RANKED).execute();
  if (active.rows.length) return { claimed: false, status: active.rows[0].status, published: Boolean(active.rows[0].published) };
  const previous = await sql.prepare(
    `SELECT j.job_key, j.status, j.published, s.ranking_version FROM product_jobs j
     LEFT JOIN product_snapshots s ON s.job_key = j.job_key
     WHERE j.installation_id = ? AND j.cloud_id = ? AND j.issue_id = ? AND j.issue_version = ?
     ORDER BY j.created_at DESC, j.job_key DESC LIMIT 1`,
  ).bindParams(job.installationId, job.cloudId, job.issueId, job.issueVersion).execute();
  let attemptId;
  if (previous.rows.length) {
    const versionMismatch = manual && previous.rows[0].ranking_version != null
      && previous.rows[0].ranking_version !== RANKING_VERSION;
    if (!versionMismatch && (!manual || previous.rows[0].status !== JOB_STATUS.FAILED)) {
      return { claimed: false, status: previous.rows[0].status, published: Boolean(previous.rows[0].published) };
    }
    attemptId = randomUUID();
    await sql.prepare(
      'UPDATE product_jobs SET active_issue_key = NULL WHERE job_key = ? AND status NOT IN (?, ?, ?)',
    ).bindParams(previous.rows[0].job_key,
      JOB_STATUS.RECEIVED, JOB_STATUS.PENDING_EVIDENCE, JOB_STATUS.RANKED).execute();
  }
  const jobKey = deriveJobKey({ ...job, attemptId });
  const now = new Date().toISOString();
  const key = activeIssueKey(job);
  const inserted = await sql.prepare(
    `INSERT INTO product_jobs
       (job_key, installation_id, cloud_id, issue_id, issue_version, computed_as, status, created_at, updated_at, active_issue_key)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE job_key = job_key`,
  ).bindParams(jobKey, job.installationId, job.cloudId, job.issueId, job.issueVersion,
    job.computedAs, JOB_STATUS.RECEIVED, now, now, key).execute();
  if (inserted.rows.affectedRows !== 1) {
    const result = await sql.prepare('SELECT status, published FROM product_jobs WHERE job_key = ? OR active_issue_key = ?')
      .bindParams(jobKey, key).execute();
    return { claimed: false, status: result.rows[0]?.status ?? null, published: Boolean(result.rows[0]?.published) };
  }
  if (manual) {
    try {
      // Forge SQL has single-statement transactions; only the issue-claim winner spends quota before publishing.
      if (!await claimAnalysisBudget(job.installationId)) {
        await releaseAnalysisReservation(jobKey);
        return { claimed: false, status: 'limit' };
      }
    } catch (error) {
      await releaseAnalysisReservation(jobKey);
      throw error;
    }
  }
  return { claimed: true, status: JOB_STATUS.RECEIVED, jobKey, ...(attemptId ? { attemptId } : {}) };
}

export async function releaseAnalysisReservation(jobKey) {
  await sql.prepare('DELETE FROM product_jobs WHERE job_key = ? AND status = ? AND published = 0 AND attempt_key IS NULL')
    .bindParams(jobKey, JOB_STATUS.RECEIVED).execute();
}

export async function markJobPublished(jobKey) {
  await sql.prepare('UPDATE product_jobs SET published = 1 WHERE job_key = ?')
    .bindParams(jobKey).execute();
}

export async function claimJob(job) {
  const now = new Date().toISOString();
  await sql.prepare(
    `INSERT INTO product_jobs
       (job_key, installation_id, cloud_id, issue_id, issue_version, computed_as, status, created_at, updated_at, active_issue_key)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE job_key = job_key`,
  )
    .bindParams(
      job.jobKey, job.installationId, job.cloudId, job.issueId, job.issueVersion,
      job.computedAs, JOB_STATUS.RECEIVED, now, now, activeIssueKey(job),
    )
    .execute();
  await sql.prepare(
    `UPDATE product_jobs SET attempt_key = ?, updated_at = ?, published = 1
     WHERE job_key = ? AND status IN (?, ?, ?)
     AND (attempt_key IS NULL OR updated_at < ?)`,
  ).bindParams(job.attemptKey, now, job.jobKey, JOB_STATUS.RECEIVED, JOB_STATUS.PENDING_EVIDENCE, JOB_STATUS.RANKED,
    new Date(Date.now() - JOB_LEASE_TIMEOUT_MS).toISOString()).execute();
  const result = await sql.prepare('SELECT status, attempt_key FROM product_jobs WHERE job_key = ?')
    .bindParams(job.jobKey).execute();
  return { status: result.rows[0]?.status ?? null, claimed: result.rows[0]?.attempt_key === job.attemptKey };
}

export async function renewJobLease(jobKey, attemptKey, status) {
  // The revision makes a same-millisecond renewal count as an affected row.
  const result = await sql.prepare(
    `UPDATE product_jobs SET updated_at = ?, lease_revision = lease_revision + 1
     WHERE job_key = ? AND attempt_key = ? AND status = ?`,
  ).bindParams(new Date().toISOString(), jobKey, attemptKey, status).execute();
  return result.rows.affectedRows === 1;
}

export async function releaseJobLease(jobKey, attemptKey) {
  await sql.prepare('UPDATE product_jobs SET attempt_key = NULL WHERE job_key = ? AND attempt_key = ?')
    .bindParams(jobKey, attemptKey).execute();
}

async function transitionJob(jobKey, attemptKey, toStatus, extraColumns = [], extraValues = []) {
  const predecessors = ALLOWED_PREDECESSORS[toStatus];
  const columns = ['status = ?', ...extraColumns, 'updated_at = ?'];
  if ([JOB_STATUS.EXPLAINED, JOB_STATUS.FAILED].includes(toStatus)) columns.push('active_issue_key = NULL');
  const values = [toStatus, ...extraValues, new Date().toISOString(), jobKey, attemptKey, ...predecessors];
  const result = await sql.prepare(
    `UPDATE product_jobs SET ${columns.join(', ')} WHERE job_key = ? AND attempt_key = ? AND status IN (${predecessors.map(() => '?').join(', ')})`,
  ).bindParams(...values).execute();
  return result.rows.affectedRows === 1;
}

export async function markJobPendingEvidence(jobKey, computedAs, attemptKey) {
  return transitionJob(jobKey, attemptKey, JOB_STATUS.PENDING_EVIDENCE, ['computed_as = ?'], [computedAs]);
}

export async function markJobRanked(jobKey, attemptKey) {
  return transitionJob(jobKey, attemptKey, JOB_STATUS.RANKED);
}

export async function markJobExplained(jobKey, attemptKey) {
  return transitionJob(jobKey, attemptKey, JOB_STATUS.EXPLAINED);
}

export async function markJobFailed(jobKey, errorMessage, attemptKey) {
  return transitionJob(jobKey, attemptKey, JOB_STATUS.FAILED, ['error_message = ?'], [
    String(errorMessage || 'Unknown error').slice(0, 2000),
  ]);
}

export async function saveSnapshot(snapshot, attemptKey) {
  await sql.prepare(
    `INSERT INTO product_snapshots
       (job_key, issue_id, computed_as, evidence_json, ranking_inputs_json, ranking_version, collected_at, truncated, freshness_version, pr_context_json)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM product_jobs
     WHERE job_key = ? AND status = ? AND attempt_key = ?
     ON DUPLICATE KEY UPDATE job_key = product_snapshots.job_key`,
  )
    .bindParams(
      snapshot.jobKey,
      snapshot.issueId,
      snapshot.computedAs,
      JSON.stringify(snapshot.evidence || []),
      JSON.stringify(snapshot.rankingInputs || []),
      snapshot.rankingVersion,
      snapshot.collectedAt,
      snapshot.truncated ? 1 : 0,
      snapshot.freshnessVersion,
      snapshot.prContext ? JSON.stringify(snapshot.prContext) : null,
      snapshot.jobKey,
      JOB_STATUS.PENDING_EVIDENCE,
      attemptKey,
    )
    .execute();
}

export async function loadSnapshot(jobKey) {
  const result = await sql.prepare('SELECT * FROM product_snapshots WHERE job_key = ?')
    .bindParams(jobKey).execute();
  const row = result.rows[0];
  if (!row) return null;
  return {
    jobKey: row.job_key,
    issueId: row.issue_id,
    computedAs: row.computed_as,
    evidence: JSON.parse(row.evidence_json),
    rankingInputs: JSON.parse(row.ranking_inputs_json),
    rankingVersion: row.ranking_version,
    freshnessVersion: row.freshness_version,
    collectedAt: row.collected_at,
    truncated: Boolean(row.truncated),
    ...(row.pr_context_json ? { prContext: JSON.parse(row.pr_context_json) } : {}),
  };
}

export async function claimExplanation(jobKey, issueKey, attemptToken, now, attemptKey) {
  const result = await sql.prepare(
    `INSERT INTO product_explanations (job_key, issue_key, owner_token, reserved_at, explanation_json)
     SELECT ?, ?, ?, ?, NULL FROM product_jobs WHERE job_key = ? AND status = ? AND attempt_key = ?
     ON DUPLICATE KEY UPDATE job_key = product_explanations.job_key`,
  ).bindParams(jobKey, issueKey || null, attemptToken, now, jobKey, JOB_STATUS.RANKED, attemptKey).execute();
  return result.rows.affectedRows === 1;
}

export async function saveExplanation({ jobKey, issueKey, explanation, attemptToken, now }, attemptKey) {
  await sql.prepare(
    `UPDATE product_explanations SET explanation_json = ?, issue_key = COALESCE(issue_key, ?)
     WHERE job_key = ? AND explanation_json IS NULL AND (owner_token = ? OR reserved_at < ?)
     AND EXISTS (SELECT 1 FROM product_jobs WHERE job_key = ? AND attempt_key = ? AND status = ?)`,
  ).bindParams(JSON.stringify(explanation), issueKey || null, jobKey, attemptToken, now - EXPLANATION_RESERVATION_MS,
    jobKey, attemptKey, JOB_STATUS.RANKED).execute();
}

export async function loadExplanationReservation(jobKey) {
  const result = await sql.prepare('SELECT owner_token, reserved_at FROM product_explanations WHERE job_key = ?')
    .bindParams(jobKey).execute();
  const row = result.rows[0];
  return row ? { ownerToken: row.owner_token, reservedAt: Number(row.reserved_at) } : null;
}

export async function loadExplanationIssueKey(jobKey) {
  const result = await sql.prepare('SELECT issue_key FROM product_explanations WHERE job_key = ?')
    .bindParams(jobKey).execute();
  return result.rows[0]?.issue_key || null;
}

export async function loadExplanation(jobKey) {
  const result = await sql.prepare('SELECT explanation_json FROM product_explanations WHERE job_key = ?')
    .bindParams(jobKey).execute();
  const value = result.rows[0]?.explanation_json;
  return value ? JSON.parse(value) : null;
}

export async function loadLatestJobStatus(viewer, issueId) {
  await abandonExpiredJobs(viewer, issueId);
  const result = await sql.prepare(
    `SELECT status FROM product_jobs
     WHERE installation_id = ? AND cloud_id = ? AND issue_id = ?
     ORDER BY created_at DESC, job_key DESC LIMIT 1`,
  ).bindParams(viewer.installationId, viewer.cloudId, issueId).execute();
  return result.rows[0]?.status ?? null;
}

export async function loadLatestSnapshot(viewer, issueId) {
  const result = await sql.prepare(
    `SELECT s.*, j.installation_id, j.cloud_id, j.issue_version, e.explanation_json
     FROM product_snapshots s JOIN product_jobs j ON j.job_key = s.job_key
     LEFT JOIN product_explanations e ON e.job_key = s.job_key
     WHERE j.installation_id = ? AND j.cloud_id = ? AND j.issue_id = ?
     ORDER BY s.collected_at DESC, s.job_key DESC LIMIT 1`,
  ).bindParams(viewer.installationId, viewer.cloudId, issueId).execute();
  const row = result.rows[0];
  if (!row) return null;
  return {
    jobKey: row.job_key,
    installationId: row.installation_id,
    cloudId: row.cloud_id,
    issueId: row.issue_id,
    issueVersion: row.issue_version,
    evidence: JSON.parse(row.evidence_json),
    rankingInputs: JSON.parse(row.ranking_inputs_json),
    rankingVersion: row.ranking_version,
    freshnessVersion: row.freshness_version,
    explanation: row.explanation_json ? JSON.parse(row.explanation_json) : null,
    prContext: row.pr_context_json ? JSON.parse(row.pr_context_json) : null,
  };
}

export async function loadAssignment(viewer, requestId) {
  const result = await sql.prepare(
    `SELECT * FROM product_assignment_actions
     WHERE installation_id = ? AND cloud_id = ? AND actor_id = ? AND request_id = ?`,
  ).bindParams(viewer.installationId, viewer.cloudId, viewer.accountId, requestId).execute();
  const row = result.rows[0];
  return row ? {
    actionId: row.action_id,
    issueId: row.issue_id,
    accountId: row.account_id,
    result: row.result_json ? JSON.parse(row.result_json) : null,
  } : null;
}

export async function reserveAssignment(viewer, issueId, input, priorAssigneeAccountId) {
  const actionId = randomUUID();
  await sql.prepare(
    `INSERT INTO product_assignment_actions
       (action_id, installation_id, cloud_id, actor_id, request_id, issue_id, account_id, prior_assignee, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE action_id = action_id`,
  ).bindParams(actionId, viewer.installationId, viewer.cloudId, viewer.accountId,
    input.requestId, issueId, input.accountId, priorAssigneeAccountId, new Date().toISOString()).execute();
  const action = await loadAssignment(viewer, input.requestId);
  if (!action) throw new Error('UNAVAILABLE');
  return { ...action, claimed: action.actionId === actionId };
}

export async function recordAssignmentResult(viewer, result) {
  const update = await sql.prepare(
    `UPDATE product_assignment_actions SET result_json = ?
     WHERE action_id = ? AND installation_id = ? AND cloud_id = ? AND actor_id = ? AND result_json IS NULL`,
  ).bindParams(JSON.stringify(result), result.actionId, viewer.installationId, viewer.cloudId, viewer.accountId).execute();
  if (update.rows.affectedRows !== 1) throw new Error('UNAVAILABLE');
}

export async function recordOutcome(outcome) {
  const inserted = await sql.prepare(
    `INSERT INTO product_outcomes
       (outcome_id, installation_id, cloud_id, project_key, issue_key, issue_id, changelog_id,
        resolver_account_id, resolved_at, suggested_top1, suggested_top3_json, resolver_rank,
        match_top1, match_top3, approved_account_id, ranking_version, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE outcome_id = outcome_id`,
  ).bindParams(
    randomUUID(), outcome.installationId, outcome.cloudId, outcome.projectKey, outcome.issueKey,
    outcome.issueId, outcome.changelogId, outcome.resolverAccountId, outcome.resolvedAt,
    outcome.suggestedTop1, JSON.stringify(outcome.suggestedTop3 || []), outcome.resolverRank,
    outcome.matchTop1 ? 1 : 0, outcome.matchTop3 ? 1 : 0, outcome.approvedAccountId,
    outcome.rankingVersion, new Date().toISOString(),
  ).execute();
  return inserted.rows.affectedRows === 1;
}

export async function hasOutcome(viewer, issueId, changelogId) {
  const result = await sql.prepare(
    `SELECT outcome_id FROM product_outcomes
     WHERE installation_id = ? AND cloud_id = ? AND issue_id = ? AND changelog_id = ? LIMIT 1`,
  ).bindParams(viewer.installationId, viewer.cloudId, issueId, changelogId).execute();
  return result.rows.length > 0;
}

export async function loadLatestOutcome(viewer, issueId) {
  const result = await sql.prepare(
    `SELECT resolver_account_id, resolver_rank, match_top1, match_top3, resolved_at
     FROM product_outcomes
     WHERE installation_id = ? AND cloud_id = ? AND issue_id = ?
     ORDER BY resolved_at DESC, created_at DESC, outcome_id DESC LIMIT 1`,
  ).bindParams(viewer.installationId, viewer.cloudId, issueId).execute();
  const row = result.rows[0];
  if (!row) return null;
  return {
    resolverAccountId: row.resolver_account_id,
    resolverRank: row.resolver_rank == null ? null : Number(row.resolver_rank),
    matchTop1: Boolean(row.match_top1),
    matchTop3: Boolean(row.match_top3),
    resolvedAt: row.resolved_at,
  };
}

export async function loadProjectOutcomes(viewer, projectKey) {
  const result = await sql.prepare(
    `SELECT issue_id, issue_key, match_top1, match_top3, resolved_at, created_at, outcome_id FROM (
       SELECT issue_id, issue_key, match_top1, match_top3, resolved_at, created_at, outcome_id,
         ROW_NUMBER() OVER (PARTITION BY issue_id ORDER BY resolved_at DESC, created_at DESC, outcome_id DESC) AS rn
       FROM product_outcomes
       WHERE installation_id = ? AND cloud_id = ? AND project_key = ?
     ) AS latest WHERE rn = 1
     ORDER BY resolved_at DESC, created_at DESC, outcome_id DESC LIMIT ${TRACK_RECORD_ISSUE_CAP + 1}`,
  ).bindParams(viewer.installationId, viewer.cloudId, projectKey).execute();
  return result.rows.map((row) => ({
    issueId: row.issue_id,
    issueKey: row.issue_key,
    matchTop1: Boolean(row.match_top1),
    matchTop3: Boolean(row.match_top3),
    resolvedAt: row.resolved_at,
  }));
}

export async function loadApprovedAccount(viewer, issueId) {
  const result = await sql.prepare(
    `SELECT account_id, result_json FROM product_assignment_actions
     WHERE installation_id = ? AND cloud_id = ? AND issue_id = ?
     ORDER BY created_at DESC, action_id DESC LIMIT 20`,
  ).bindParams(viewer.installationId, viewer.cloudId, issueId).execute();
  for (const row of result.rows) {
    if (!row.result_json) continue;
    const parsed = JSON.parse(row.result_json);
    if (parsed?.result === 'assigned') return row.account_id;
  }
  return null;
}

export const INDEX_DML_BATCH_ROWS = 100;

export function chunkRows(rows, size = INDEX_DML_BATCH_ROWS) {
  const chunks = [];
  for (let start = 0; start < rows.length; start += size) chunks.push(rows.slice(start, start + size));
  return chunks;
}

function insertBatch(table, columns, rows, updateClause) {
  const placeholders = rows.map(() => `(${columns.map(() => '?').join(', ')})`).join(', ');
  return sql.prepare(
    `INSERT INTO ${table} (${columns.join(', ')}) VALUES ${placeholders}` +
    ` ON DUPLICATE KEY UPDATE ${updateClause}`,
  ).bindParams(...rows.flat());
}

function insertFencedBatch(table, columns, rows, updateClause) {
  const firstRow = `SELECT ${columns.map((col) => `? AS ${col}`).join(', ')}`;
  const restRows = rows.slice(1).map(() => `SELECT ${columns.map(() => '?').join(', ')}`);
  const derived = [firstRow, ...restRows].join(' UNION ALL ');
  const selectCols = columns.map((col) => `src.${col}`).join(', ');
  return sql.prepare(
    `INSERT INTO ${table} (${columns.join(', ')})`
    + ` SELECT ${selectCols} FROM (${derived}) AS src`
    + ' WHERE NOT EXISTS (SELECT 1 FROM expertise_index_tombstones t'
    + ' WHERE t.installation_id = src.installation_id'
    + ' AND t.project_key = src.project_key'
    + ' AND t.issue_key = src.issue_key'
    + ' AND t.deleted_generation >= src.seen_generation)'
    + ` ON DUPLICATE KEY UPDATE ${updateClause}`,
  ).bindParams(...rows.flat());
}

async function runStatement(statement, budget = null) {
  if (!budget) return statement.execute();
  const spent = await budget.charge(1, () => statement.execute());
  if (spent.status !== 'ok') throw new Error(spent.reason || 'SQL_ADMISSION');
  return spent.value;
}

// Forge SQL rejects a statement whose LIMIT is a bound parameter outright, so
// the page size is narrowed to a plain integer and written into the text.
// Anything that is not a positive whole number asks for one row: a caller with
// a bad page size gets a small honest read rather than an unbounded one.
function sqlLimit(value) {
  const size = Math.trunc(Number(value));
  return Number.isFinite(size) && size > 0 ? Math.min(size, 5000) : 1;
}

async function writeBatches(table, columns, rows, updateClause, budget = null, { fenceTombstones = false } = {}) {
  let statements = 0;
  let affected = 0;
  const build = fenceTombstones ? insertFencedBatch : insertBatch;
  for (const chunk of chunkRows(rows)) {
    const result = await runStatement(build(table, columns, chunk, updateClause), budget);
    statements += 1;
    affected += result?.rows?.affectedRows ?? 0;
  }
  return { statements, affected };
}

// seen_generation is assigned LAST because MySQL evaluates the SET list left to
// right, so the column comparisons above must still see the stored stamp, while
// standard SQL (what the sqlite test fakes run) reads the pre-update row for
// every assignment. created_at is left out so the first writer's date stands.
function generationGuard(table, columns) {
  const guarded = columns
    .filter((column) => column !== 'seen_generation' && column !== 'created_at')
    .map((column) => `${column} = IF(VALUES(seen_generation) >= ${table}.seen_generation,`
      + ` VALUES(${column}), ${table}.${column})`);
  guarded.push('seen_generation = IF(VALUES(seen_generation) >= '
    + `${table}.seen_generation, VALUES(seen_generation), ${table}.seen_generation)`);
  return guarded.join(', ');
}

const indexTopicColumns = ['topic_key', 'installation_id', 'cloud_id', 'project_key', 'label', 'topic',
  'computed_as', 'source', 'seen_generation', 'indexed_at', 'created_at', 'updated_at'];
const indexEvidenceColumns = ['evidence_key', 'installation_id', 'cloud_id', 'project_key', 'topic_key',
  'kind', 'evidence_id', 'account_id', 'issue_key', 'ref_key', 'input_json', 'computed_as', 'source',
  'issue_updated_at', 'resolved_at', 'seen_generation', 'created_at', 'updated_at'];
const indexMembershipColumns = ['installation_id', 'project_key', 'issue_key', 'created_day',
  'issue_updated_at', 'input_version', 'seen_generation', 'created_at', 'updated_at'];

export function indexTopicKey({ installationId, projectKey, label }) {
  return createHash('sha256').update(JSON.stringify(['topic', installationId, projectKey, label])).digest('hex');
}

export function indexEvidenceKey({ installationId, topicKey, evidenceId }) {
  return createHash('sha256').update(JSON.stringify(['evidence', installationId, topicKey, evidenceId])).digest('hex');
}

const indexStateColumns = 'installation_id, cloud_id, project_key, generation, cursor_generation,'
  + ' cursor_token, cursor_last_key, cursor_pages, cursor_issues, cursor_expires_at, terminal_reached,'
  + ' source_cursor_topic, pr_rotation_key, last_actor_account_id, last_run_at,'
  + ' last_completion_at, full_sweep_started_at, last_full_sweep_at, last_incremental_start_at,'
  + ' incremental_cursor_json, computed_as, last_auto_build_at, last_failure_code, last_failure_at';

function parseIncrementalCursor(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function mapIndexState(row) {
  if (!row) return null;
  return {
    installationId: row.installation_id,
    cloudId: row.cloud_id,
    projectKey: row.project_key,
    generation: Number(row.generation),
    cursorGeneration: Number(row.cursor_generation),
    cursorToken: row.cursor_token,
    cursorLastKey: row.cursor_last_key,
    cursorPages: Number(row.cursor_pages),
    cursorIssues: Number(row.cursor_issues),
    cursorExpiresAt: row.cursor_expires_at,
    terminalReached: Boolean(row.terminal_reached),
    sourceCursorTopic: row.source_cursor_topic,
    prRotationKey: row.pr_rotation_key,
    lastActorAccountId: row.last_actor_account_id,
    lastRunAt: row.last_run_at,
    lastCompletionAt: row.last_completion_at,
    fullSweepStartedAt: row.full_sweep_started_at || null,
    lastFullSweepAt: row.last_full_sweep_at || null,
    lastIncrementalStartAt: row.last_incremental_start_at || null,
    incrementalCursor: parseIncrementalCursor(row.incremental_cursor_json),
    computedAs: row.computed_as,
    lastAutoBuildAt: row.last_auto_build_at || null,
    lastFailureCode: row.last_failure_code || null,
    lastFailureAt: row.last_failure_at || null,
  };
}

export async function loadIndexState(installationId, projectKey, budget = null) {
  const result = await runStatement(sql.prepare(
    `SELECT ${indexStateColumns} FROM expertise_index_state`
    + ' WHERE installation_id = ? AND project_key = ?',
  ).bindParams(installationId, projectKey), budget);
  return mapIndexState(result.rows[0] || null);
}

export async function markIndexBuildFailure({ installationId, projectKey, code, now }) {
  await sql.prepare(
    `UPDATE expertise_index_state
       SET last_failure_code = ?, last_failure_at = ?, updated_at = ?
       WHERE installation_id = ? AND project_key = ?`,
  ).bindParams(code, code ? now : null, now, installationId, projectKey).execute();
}

export async function claimAutoBuildAdmission({ installationId, projectKey, admittedBefore, now }) {
  const result = await sql.prepare(
    `UPDATE expertise_index_state
       SET last_auto_build_at = ?, updated_at = ?
       WHERE installation_id = ? AND project_key = ?
         AND (last_auto_build_at IS NULL OR last_auto_build_at <= ?)`,
  ).bindParams(now, now, installationId, projectKey, admittedBefore).execute();
  return result.rows.affectedRows === 1;
}

export async function isIndexedProject(installationId, projectKey) {
  const result = await sql.prepare(
    'SELECT 1 AS present FROM expertise_index_state WHERE installation_id = ? AND project_key = ? LIMIT 1',
  ).bindParams(installationId, projectKey).execute();
  return result.rows.length > 0;
}

export async function listIndexedProjects(limit = 200) {
  const result = await sql.prepare(
    `SELECT installation_id, cloud_id, project_key FROM expertise_index_state`
    + ` ORDER BY installation_id, project_key LIMIT ${sqlLimit(limit)}`,
  ).execute();
  return result.rows.map((row) => ({
    installationId: row.installation_id, cloudId: row.cloud_id, projectKey: row.project_key,
  }));
}

export async function ensureIndexState({
  installationId, cloudId, projectKey, computedAs, actorAccountId = null,
}) {
  const now = new Date().toISOString();
  const actor = typeof actorAccountId === 'string' && actorAccountId !== '' ? actorAccountId : null;
  await sql.prepare(
    `INSERT INTO expertise_index_state
       (installation_id, cloud_id, project_key, generation, cursor_generation,
        last_actor_account_id, computed_as, created_at, updated_at)
     VALUES (?, ?, ?, 0, 0, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       last_actor_account_id = IF(? IS NOT NULL, ?, expertise_index_state.last_actor_account_id)`,
  ).bindParams(
    installationId, cloudId, projectKey, actor, computedAs, now, now,
    actor, actor,
  ).execute();
  return loadIndexState(installationId, projectKey);
}

export async function bumpIndexGenerationForEvent({
  installationId, cloudId, projectKey, actorAccountId, computedAs, budget = null,
}) {
  const now = new Date().toISOString();
  const actor = typeof actorAccountId === 'string' && actorAccountId !== '' ? actorAccountId : null;
  await runStatement(sql.prepare(
    `INSERT INTO expertise_index_state
       (installation_id, cloud_id, project_key, generation, cursor_generation,
        last_actor_account_id, computed_as, created_at, updated_at)
     VALUES (?, ?, ?, 1, 0, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       last_actor_account_id = IF(? IS NOT NULL, ?, expertise_index_state.last_actor_account_id),
       computed_as = ?,
       generation = expertise_index_state.generation + 1,
       updated_at = ?`,
  ).bindParams(
    installationId, cloudId, projectKey, actor, computedAs, now, now,
    actor, actor, computedAs, now,
  ), budget);
  const result = await runStatement(sql.prepare(
    'SELECT generation FROM expertise_index_state WHERE installation_id = ? AND project_key = ?',
  ).bindParams(installationId, projectKey), budget);
  return result.rows.length ? Number(result.rows[0].generation) : null;
}

// cursor_generation is assigned BEFORE generation because MySQL evaluates the
// SET list left to right (the right-hand side must still be the pre-pass value)
// while standard SQL reads the old row for both — either way the two land equal.
export async function startIndexPass({
  installationId, projectKey, resume, computedAs, startedAt = null, budget = null,
}) {
  const now = new Date().toISOString();
  const sweepStartedAt = startedAt || now;
  if (resume) {
    await runStatement(sql.prepare(
      'UPDATE expertise_index_state SET last_run_at = ?, computed_as = ?, updated_at = ?,'
      + ' last_failure_code = NULL, last_failure_at = NULL'
      + ' WHERE installation_id = ? AND project_key = ?',
    ).bindParams(now, computedAs, now, installationId, projectKey), budget);
    const state = await loadIndexState(installationId, projectKey, budget);
    return { generation: state ? state.cursorGeneration : 0, resumed: true, state };
  }
  await runStatement(sql.prepare(
    `UPDATE expertise_index_state
       SET cursor_generation = generation + 1,
           generation = generation + 1,
           cursor_token = NULL, cursor_last_key = NULL, cursor_pages = 0, cursor_issues = 0,
           terminal_reached = 0,
           full_sweep_started_at = ?,
           incremental_cursor_json = NULL,
           last_failure_code = NULL, last_failure_at = NULL,
           last_run_at = ?, computed_as = ?, updated_at = ?
       WHERE installation_id = ? AND project_key = ?`,
  ).bindParams(sweepStartedAt, now, computedAs, now, installationId, projectKey), budget);
  const state = await loadIndexState(installationId, projectKey, budget);
  return { generation: state ? state.cursorGeneration : 0, resumed: false, state };
}

export async function saveIndexCursor({
  installationId, projectKey, generation, token, lastKey, pages, issues, terminal, expiresAt, completedAt,
  sourceCursorTopic, prRotationKey, fullSweepCompletedAt = null, incrementalStartAt = null, budget = null,
}) {
  const now = new Date().toISOString();
  const result = await runStatement(sql.prepare(
    `UPDATE expertise_index_state
       SET cursor_token = ?, cursor_last_key = ?, cursor_pages = ?, cursor_issues = ?, terminal_reached = ?,
           cursor_expires_at = ?,
           source_cursor_topic = IF(? IS NULL, expertise_index_state.source_cursor_topic, ?),
           pr_rotation_key = IF(? IS NULL, expertise_index_state.pr_rotation_key, ?),
           last_completion_at = IF(? IS NULL, expertise_index_state.last_completion_at, ?),
           last_full_sweep_at = IF(? IS NULL, expertise_index_state.last_full_sweep_at, ?),
           last_incremental_start_at = IF(? IS NULL, expertise_index_state.last_incremental_start_at, ?),
           updated_at = ?
       WHERE installation_id = ? AND project_key = ? AND cursor_generation = ? AND generation = ?`,
  ).bindParams(
    token, lastKey, Number(pages), Number(issues), terminal ? 1 : 0, expiresAt,
    sourceCursorTopic || null, sourceCursorTopic || '',
    prRotationKey || null, prRotationKey || '',
    completedAt || null, completedAt || now,
    fullSweepCompletedAt || null, fullSweepCompletedAt || now,
    incrementalStartAt || null, incrementalStartAt || now,
    now,
    installationId, projectKey, Number(generation), Number(generation),
  ), budget);
  return result.rows.affectedRows === 1;
}

export async function startIncrementalPass({ installationId, projectKey, cursor, computedAs, budget = null }) {
  const now = new Date().toISOString();
  await runStatement(sql.prepare(
    `UPDATE expertise_index_state
       SET generation = generation + 1,
           incremental_cursor_json = ?,
           last_failure_code = NULL, last_failure_at = NULL,
           last_run_at = ?, computed_as = ?, updated_at = ?
       WHERE installation_id = ? AND project_key = ?`,
  ).bindParams(cursor ? JSON.stringify(cursor) : null, now, computedAs, now, installationId, projectKey), budget);
  const state = await loadIndexState(installationId, projectKey, budget);
  return { generation: state ? state.generation : 0, state };
}

export async function saveIncrementalCursor({ installationId, projectKey, cursor, budget = null }) {
  const now = new Date().toISOString();
  const result = await runStatement(sql.prepare(
    `UPDATE expertise_index_state
       SET incremental_cursor_json = ?, updated_at = ?
       WHERE installation_id = ? AND project_key = ?`,
  ).bindParams(cursor ? JSON.stringify(cursor) : null, now, installationId, projectKey), budget);
  return result.rows.affectedRows === 1;
}

export async function completeIncrementalPass({ installationId, projectKey, startedAt, completedAt, budget = null }) {
  const now = completedAt || new Date().toISOString();
  const result = await runStatement(sql.prepare(
    `UPDATE expertise_index_state
       SET last_incremental_start_at = ?, incremental_cursor_json = NULL,
           updated_at = ?
       WHERE installation_id = ? AND project_key = ?`,
  ).bindParams(startedAt, now, installationId, projectKey), budget);
  return result.rows.affectedRows === 1;
}

export async function saveSourceRotation({
  installationId, projectKey, sourceCursorTopic = null, prRotationKey = null, budget = null,
}) {
  const now = new Date().toISOString();
  const result = await runStatement(sql.prepare(
    `UPDATE expertise_index_state
       SET source_cursor_topic = IF(? IS NULL, expertise_index_state.source_cursor_topic, ?),
           pr_rotation_key = IF(? IS NULL, expertise_index_state.pr_rotation_key, ?),
           updated_at = ?
       WHERE installation_id = ? AND project_key = ?`,
  ).bindParams(
    sourceCursorTopic || null, sourceCursorTopic || '',
    prRotationKey || null, prRotationKey || '',
    now, installationId, projectKey,
  ), budget);
  return result.rows.affectedRows === 1;
}

export async function upsertIndexTopics(rows, budget = null) {
  const now = new Date().toISOString();
  const values = rows.map((row) => [
    row.topicKey, row.installationId, row.cloudId, row.projectKey, row.label,
    row.topic || row.label, row.computedAs, row.source, Number(row.generation),
    row.indexedAt || now, now, now,
  ]);
  return writeBatches('expertise_topics', indexTopicColumns, values,
    generationGuard('expertise_topics', indexTopicColumns), budget);
}

export async function upsertIndexEvidence(rows, budget = null) {
  const now = new Date().toISOString();
  const values = rows.map((row) => {
    const topicKey = row.topicKey;
    const evidenceId = row.evidenceId;
    return [
      row.evidenceKey || indexEvidenceKey({ installationId: row.installationId, topicKey, evidenceId }),
      row.installationId, row.cloudId, row.projectKey, topicKey, row.kind, evidenceId,
      row.accountId || null, row.issueKey || null, row.refKey,
      JSON.stringify(row.input || {}), row.computedAs, row.source,
      row.issueUpdatedAt || null, row.resolvedAt || null, Number(row.generation), now, now,
    ];
  });
  return writeBatches('expertise_evidence', indexEvidenceColumns, values,
    generationGuard('expertise_evidence', indexEvidenceColumns), budget, { fenceTombstones: true });
}

export async function loadIndexedIssueFacts({ installationId, projectKey, issueKeys, budget = null }) {
  const facts = new Map();
  for (const chunk of chunkRows(issueKeys)) {
    const placeholders = chunk.map(() => '?').join(', ');
    const result = await runStatement(sql.prepare(
      'SELECT issue_key, created_day, issue_updated_at, input_version, seen_generation'
      + ' FROM expertise_index_issues'
      + ' WHERE installation_id = ? AND project_key = ?'
      + ` AND issue_key IN (${placeholders})`,
    ).bindParams(installationId, projectKey, ...chunk), budget);
    for (const row of result.rows) {
      facts.set(row.issue_key, {
        issueUpdatedAt: row.issue_updated_at,
        createdDay: row.created_day,
        inputVersion: Number(row.input_version) || 0,
        seenGeneration: Number(row.seen_generation),
      });
    }
  }
  return facts;
}

export async function markIndexIssuesConfirmed({ installationId, projectKey, issues, generation, budget = null }) {
  const now = new Date().toISOString();
  const byStamp = new Map();
  for (const issue of issues) {
    if (!issue?.issueKey || !issue.updatedAt) continue;
    const keys = byStamp.get(issue.updatedAt) || [];
    keys.push(issue.issueKey);
    byStamp.set(issue.updatedAt, keys);
  }
  let statements = 0;
  for (const [updatedAt, keys] of byStamp) {
    for (const chunk of chunkRows(keys)) {
      const placeholders = chunk.map(() => '?').join(', ');
      await runStatement(sql.prepare(
        'UPDATE expertise_evidence SET seen_generation = IF(? > seen_generation, ?, seen_generation), updated_at = ?'
        + ' WHERE installation_id = ? AND project_key = ? AND issue_updated_at = ?'
        + ` AND issue_key IN (${placeholders})`,
      ).bindParams(Number(generation), Number(generation), now, installationId, projectKey, updatedAt, ...chunk), budget);
      statements += 1;
    }
  }
  return { updatedGroups: byStamp.size, statements };
}

export async function indexIssuesVisited({ installationId, projectKey, generation, issues, budget = null }) {
  const now = new Date().toISOString();
  const rows = issues
    .filter((issue) => issue?.issueKey && issue.createdDay)
    .map((issue) => [
      installationId, projectKey, issue.issueKey, issue.createdDay,
      issue.updatedAt || null, Number(issue.inputVersion) || 0, Number(generation), now, now,
    ]);
  return writeBatches('expertise_index_issues', indexMembershipColumns, rows,
    generationGuard('expertise_index_issues', indexMembershipColumns), budget, { fenceTombstones: true });
}

export async function touchIndexTopicsSeen({ installationId, projectKey, topicKeys, generation, budget = null }) {
  const now = new Date().toISOString();
  let statements = 0;
  for (const chunk of chunkRows(topicKeys)) {
    const placeholders = chunk.map(() => '?').join(', ');
    await runStatement(sql.prepare(
      'UPDATE expertise_topics SET seen_generation = IF(? > seen_generation, ?, seen_generation),'
      + ` updated_at = ? WHERE installation_id = ? AND project_key = ? AND topic_key IN (${placeholders})`,
    ).bindParams(Number(generation), Number(generation), now, installationId, projectKey, ...chunk), budget);
    statements += 1;
  }
  return statements;
}

export async function deleteStaleIndexRows({ installationId, projectKey, issueKeys, generation, budget = null }) {
  let deleted = 0;
  let pullRequestsDeleted = 0;
  let statements = 0;
  for (const chunk of chunkRows(issueKeys)) {
    const placeholders = chunk.map(() => '?').join(', ');
    const stale = "installation_id = ? AND project_key = ?"
      + ` AND kind = 'resolved-issue' AND issue_key IN (${placeholders}) AND seen_generation < ?`;
    const params = [installationId, projectKey, ...chunk, Number(generation)];
    const departed = 'e.installation_id = ? AND e.project_key = ?'
      + ` AND e.kind = 'resolved-issue' AND e.issue_key IN (${placeholders}) AND e.seen_generation < ?`
      + ' AND NOT EXISTS (SELECT 1 FROM expertise_evidence s'
      + '                        WHERE s.installation_id = e.installation_id AND s.project_key = e.project_key'
      + `                        AND s.kind = 'resolved-issue' AND s.issue_key = e.issue_key AND s.topic_key = e.topic_key`
      + '                        AND s.seen_generation >= ?)';
    const held = await runStatement(sql.prepare(`SELECT e.issue_key, e.topic_key FROM expertise_evidence e WHERE ${departed}`).bindParams(...params, Number(generation)), budget);
    statements += 1;
    const pairs = held.rows.map((row) => ({ issueKey: row.issue_key, topicKey: row.topic_key }));
    if (pairs.length) {
      const orphaned = await reconcileIndexPullRequests({ installationId, projectKey, pairs, generation, budget });
      pullRequestsDeleted += orphaned.deleted;
      statements += orphaned.statements;
    }
    const result = await runStatement(sql.prepare(`DELETE FROM expertise_evidence WHERE ${stale}`).bindParams(...params), budget);
    deleted += Number(result.rows.affectedRows || 0);
    statements += 1;
  }
  return { deleted, pullRequestsDeleted, statements };
}

export async function hasIndexedIssueEvidence({ installationId, projectKey, issueKey, budget = null }) {
  const result = await runStatement(sql.prepare(
    'SELECT 1 AS present FROM expertise_evidence'
    + ' WHERE installation_id = ? AND project_key = ? AND issue_key = ? LIMIT 1',
  ).bindParams(installationId, projectKey, issueKey), budget);
  return result.rows.length > 0;
}

export async function recordIndexTombstone({
  installationId, projectKey, issueKey, generation, pendingCleanup = null, budget = null,
}) {
  const gen = Number(generation);
  const now = new Date().toISOString();
  const pending = pendingCleanup === true ? 1 : 0;
  const pendingUpdate = pendingCleanup === true
    ? '1'
    : (pendingCleanup === false
      ? 'IF(VALUES(deleted_generation) >= expertise_index_tombstones.deleted_generation,'
        + ' 0, expertise_index_tombstones.pending_cleanup)'
      : 'expertise_index_tombstones.pending_cleanup');
  await runStatement(sql.prepare(
    `INSERT INTO expertise_index_tombstones
       (installation_id, project_key, issue_key, deleted_generation, deleted_at, pending_cleanup)
     VALUES (?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       deleted_at = IF(VALUES(deleted_generation) >= expertise_index_tombstones.deleted_generation,
         VALUES(deleted_at), expertise_index_tombstones.deleted_at),
       pending_cleanup = ${pendingUpdate},
       deleted_generation = IF(VALUES(deleted_generation) >= expertise_index_tombstones.deleted_generation,
         VALUES(deleted_generation), expertise_index_tombstones.deleted_generation)`,
  ).bindParams(installationId, projectKey, issueKey, gen, now, pending), budget);
  return 1;
}

export async function recordPendingRemoval({ installationId, projectKey, issueKey }) {
  const state = await loadIndexState(installationId, projectKey);
  const fenceGen = state ? Math.max(state.generation || 0, state.cursorGeneration || 0) : 0;
  return recordIndexTombstone({
    installationId, projectKey, issueKey, generation: fenceGen, pendingCleanup: true,
  });
}

export async function drainPendingRemovals({ installationId, projectKey, generation, limit = 200, budget = null }) {
  const result = await runStatement(sql.prepare(
    'SELECT issue_key FROM expertise_index_tombstones'
    + ' WHERE installation_id = ? AND project_key = ? AND pending_cleanup = 1'
    + ` ORDER BY issue_key LIMIT ${sqlLimit(limit)}`,
  ).bindParams(installationId, projectKey), budget);
  let statements = 1;
  let removed = 0;
  for (const row of result.rows) {
    const out = await removeIndexIssue({
      installationId, projectKey, issueKey: row.issue_key, generation, hasMembership: true, budget,
    });
    statements += out.statements;
    if (out.evidenceDeleted > 0 || out.membershipDeleted > 0) removed += 1;
  }
  return { pending: result.rows.length, removed, statements };
}

export async function removeIndexIssue({
  installationId, projectKey, issueKey, generation, hasMembership = true, budget = null,
}) {
  let statements = 0;
  let evidenceDeleted = 0;
  let membershipDeleted = 0;
  const gen = Number(generation);
  statements += await recordIndexTombstone({
    installationId, projectKey, issueKey, generation: gen, pendingCleanup: null, budget,
  });
  const held = await runStatement(sql.prepare(
    'SELECT DISTINCT topic_key FROM expertise_evidence'
    + ' WHERE installation_id = ? AND project_key = ? AND issue_key = ? AND seen_generation <= ?',
  ).bindParams(installationId, projectKey, issueKey, gen), budget);
  statements += 1;
  const topicKeys = held.rows.map((row) => row.topic_key).filter(Boolean);
  if (topicKeys.length) {
    const ev = await runStatement(sql.prepare(
      'DELETE FROM expertise_evidence'
      + ' WHERE installation_id = ? AND project_key = ? AND issue_key = ? AND seen_generation <= ?',
    ).bindParams(installationId, projectKey, issueKey, gen), budget);
    evidenceDeleted = Number(ev.rows.affectedRows || 0);
    statements += 1;
  }
  if (hasMembership || topicKeys.length) {
    const mem = await runStatement(sql.prepare(
      'DELETE FROM expertise_index_issues'
      + ' WHERE installation_id = ? AND project_key = ? AND issue_key = ? AND seen_generation <= ?',
    ).bindParams(installationId, projectKey, issueKey, gen), budget);
    membershipDeleted = Number(mem.rows.affectedRows || 0);
    statements += 1;
  }
  await runStatement(sql.prepare(
    'UPDATE expertise_index_tombstones SET pending_cleanup = 0'
    + ' WHERE installation_id = ? AND project_key = ? AND issue_key = ?'
    + ' AND deleted_generation <= ? AND pending_cleanup = 1',
  ).bindParams(installationId, projectKey, issueKey, gen), budget);
  statements += 1;
  return { evidenceDeleted, membershipDeleted, topicsDeleted: 0, statements };
}

export async function reconcileIndexPullRequests({ installationId, projectKey, pairs, generation, budget = null }) {
  let deleted = 0;
  let statements = 0;
  for (const chunk of chunkRows(pairs)) {
    const placeholders = chunk.map(() => '(?, ?)').join(', ');
    const result = await runStatement(sql.prepare(
      "DELETE FROM expertise_evidence WHERE installation_id = ? AND project_key = ?"
      + ` AND kind = 'pr-author' AND (issue_key, topic_key) IN (${placeholders}) AND seen_generation < ?`,
    ).bindParams(installationId, projectKey, ...chunk.flatMap((pair) => [pair.issueKey, pair.topicKey]), Number(generation)), budget);
    deleted += Number(result.rows.affectedRows || 0);
    statements += 1;
  }
  return { deleted, statements };
}

export async function sweepIndexRows({ installationId, projectKey, generation, budget = null }) {
  const departed = await runStatement(sql.prepare(
    'SELECT issue_key FROM expertise_index_issues WHERE installation_id = ? AND project_key = ?'
    + ' AND seen_generation < ?',
  ).bindParams(installationId, projectKey, Number(generation)), budget);
  let pullRequests = 0;
  let statements = 1;
  for (const chunk of chunkRows(departed.rows.map((row) => row.issue_key))) {
    const placeholders = chunk.map(() => '?').join(', ');
    const dropped = await runStatement(sql.prepare(
      "DELETE FROM expertise_evidence WHERE installation_id = ? AND project_key = ?"
      + ` AND kind = 'pr-author' AND issue_key IN (${placeholders}) AND seen_generation <= ?`,
    ).bindParams(installationId, projectKey, ...chunk, Number(generation)), budget);
    pullRequests += Number(dropped.rows.affectedRows || 0);
    statements += 1;
  }
  const evidence = await runStatement(sql.prepare(
    "DELETE FROM expertise_evidence WHERE installation_id = ? AND project_key = ?"
    + " AND kind = 'resolved-issue' AND seen_generation < ?",
  ).bindParams(installationId, projectKey, Number(generation)), budget);
  const topics = await runStatement(sql.prepare(
    'DELETE FROM expertise_topics WHERE installation_id = ? AND project_key = ? AND seen_generation < ?',
  ).bindParams(installationId, projectKey, Number(generation)), budget);
  const membership = await runStatement(sql.prepare(
    'DELETE FROM expertise_index_issues WHERE installation_id = ? AND project_key = ? AND seen_generation < ?',
  ).bindParams(installationId, projectKey, Number(generation)), budget);
  await runStatement(sql.prepare(
    'DELETE FROM expertise_index_tombstones WHERE installation_id = ? AND project_key = ?'
    + ' AND deleted_generation < ? AND pending_cleanup = 0',
  ).bindParams(installationId, projectKey, Number(generation)), budget);
  return {
    deleted: Number(evidence.rows.affectedRows || 0) + Number(topics.rows.affectedRows || 0),
    pullRequestsDeleted: pullRequests,
    membershipDropped: Number(membership.rows.affectedRows || 0),
    statements: statements + 4,
  };
}

export async function sweepIndexRunbooks({ installationId, projectKey, topicKeys, generation, budget = null }) {
  let deleted = 0;
  let statements = 0;
  for (const chunk of chunkRows(topicKeys)) {
    const placeholders = chunk.map(() => '?').join(', ');
    const result = await runStatement(sql.prepare(
      "DELETE FROM expertise_evidence WHERE installation_id = ? AND project_key = ?"
      + ` AND kind = 'doc-author' AND seen_generation < ? AND topic_key IN (${placeholders})`,
    ).bindParams(installationId, projectKey, Number(generation), ...chunk), budget);
    deleted += Number(result.rows.affectedRows || 0);
    statements += 1;
  }
  return { deleted, statements };
}

export async function loadIndexTopics({ installationId, projectKey, after, limit = 500, budget = null }) {
  const where = ['installation_id = ?', 'project_key = ?'];
  const params = [installationId, projectKey];
  if (after) {
    where.push('topic_key > ?');
    params.push(after);
  }
  const result = await runStatement(sql.prepare(
    'SELECT topic_key, label, topic, source, seen_generation FROM expertise_topics'
    + ` WHERE ${where.join(' AND ')} ORDER BY topic_key LIMIT ${sqlLimit(limit)}`,
  ).bindParams(...params), budget);
  return result.rows.map((row) => ({
    topicKey: row.topic_key,
    label: row.label,
    topic: row.topic,
    source: row.source,
    seenGeneration: Number(row.seen_generation),
  }));
}

export async function loadIndexEvidence({
  installationId, projectKey, kind, topicKey, after, limit = 200, budget = null,
}) {
  const where = ['installation_id = ?', 'project_key = ?', 'kind = ?'];
  const params = [installationId, projectKey, kind];
  if (topicKey) {
    where.push('topic_key = ?');
    params.push(topicKey);
  }
  if (after) {
    where.push('evidence_key > ?');
    params.push(after);
  }
  const result = await runStatement(sql.prepare(
    'SELECT evidence_key, topic_key, kind, evidence_id, account_id, issue_key, ref_key,'
    + ' input_json, computed_as, source, issue_updated_at, resolved_at, seen_generation'
    + ` FROM expertise_evidence WHERE ${where.join(' AND ')}`
    + ` ORDER BY evidence_key LIMIT ${sqlLimit(limit)}`,
  ).bindParams(...params), budget);
  return result.rows.map((row) => ({
    evidenceKey: row.evidence_key,
    topicKey: row.topic_key,
    kind: row.kind,
    evidenceId: row.evidence_id,
    accountId: row.account_id,
    issueKey: row.issue_key,
    refKey: row.ref_key,
    input: row.input_json ? JSON.parse(row.input_json) : {},
    computedAs: row.computed_as,
    source: row.source,
    issueUpdatedAt: row.issue_updated_at,
    resolvedAt: row.resolved_at,
    seenGeneration: Number(row.seen_generation),
  }));
}

export async function loadIndexEvidenceForTopics({
  installationId, projectKey, topicKeys, limit = 3000, budget = null,
}) {
  const rows = [];
  for (const chunk of chunkRows(topicKeys, 20)) {
    const result = await runStatement(sql.prepare(
      'SELECT evidence_key, topic_key, kind, evidence_id, account_id, issue_key, ref_key,'
      + ' input_json, computed_as, source, issue_updated_at, resolved_at, seen_generation'
      + ' FROM expertise_evidence WHERE installation_id = ? AND project_key = ?'
      + ` AND topic_key IN (${chunk.map(() => '?').join(', ')})`
      + ` ORDER BY topic_key, evidence_key LIMIT ${sqlLimit(limit)}`,
    ).bindParams(installationId, projectKey, ...chunk), budget);
    for (const row of result.rows) {
      rows.push({
        evidenceKey: row.evidence_key,
        topicKey: row.topic_key,
        kind: row.kind,
        evidenceId: row.evidence_id,
        accountId: row.account_id,
        issueKey: row.issue_key,
        refKey: row.ref_key,
        input: row.input_json ? JSON.parse(row.input_json) : {},
        computedAs: row.computed_as,
        source: row.source,
        issueUpdatedAt: row.issue_updated_at,
        resolvedAt: row.resolved_at,
        seenGeneration: Number(row.seen_generation),
      });
    }
  }
  return rows;
}

export async function loadIndexCounters({ installationId, projectKey, fromDay }) {
  const result = await sql.prepare(
    'SELECT created_day AS day_bucket, COUNT(*) AS done_created_count FROM expertise_index_issues'
    + ' WHERE installation_id = ? AND project_key = ? AND created_day >= ? GROUP BY created_day ORDER BY created_day',
  ).bindParams(installationId, projectKey, fromDay).execute();
  return result.rows.map((row) => ({
    dayBucket: row.day_bucket,
    doneCreatedCount: Number(row.done_created_count),
  }));
}

export async function registerIndexedProjects({ computedAs = 'app', limit = 200 } = {}) {
  const found = await sql.prepare(
    `SELECT DISTINCT s.installation_id, s.cloud_id, s.project_key FROM expertise_scans s
      WHERE s.installation_id <> '' AND s.cloud_id <> '' AND s.project_key <> ''
        AND NOT EXISTS (SELECT 1 FROM expertise_index_state t
                        WHERE t.installation_id = s.installation_id AND t.project_key = s.project_key)
      ORDER BY s.installation_id, s.project_key LIMIT ${sqlLimit(limit)}`,
  ).execute();
  if (!found.rows.length) return 0;
  const now = new Date().toISOString();
  const result = await insertBatch('expertise_index_state',
    ['installation_id', 'cloud_id', 'project_key', 'generation', 'cursor_generation', 'computed_as', 'created_at', 'updated_at'],
    found.rows.map((row) => [row.installation_id, row.cloud_id, row.project_key, 0, 0, computedAs, now, now]),
    'installation_id = expertise_index_state.installation_id').execute();
  return Number(result.rows.affectedRows || 0);
}

export const CHECK_TTL_MS = 60 * 60 * 1000;
export const CHECK_STALE_MAX_MS = 24 * 60 * 60 * 1000;
export const CHECK_ABANDON_MS = 15 * 60 * 1000;

export function checkStageKey({ installationId, projectKey, viewerAccountId }) {
  return createHash('sha256')
    .update(JSON.stringify(['stage', installationId, projectKey, viewerAccountId])).digest('hex');
}

export function checkRowKey({ installationId, projectKey, viewerAccountId, runId, topicKey, evidenceId }) {
  return createHash('sha256')
    .update(JSON.stringify(['check', installationId, projectKey, viewerAccountId, runId, topicKey, evidenceId])).digest('hex');
}

const checkColumns = ['check_key', 'installation_id', 'cloud_id', 'project_key', 'viewer_account_id',
  'run_id', 'topic_key', 'evidence_id', 'kind', 'issue_key', 'component', 'issue_created_at', 'checked_at',
  'input_json', 'stage'];
const checkUpdateClause = 'cloud_id = VALUES(cloud_id), kind = VALUES(kind),'
  + ' issue_key = VALUES(issue_key), component = VALUES(component),'
  + ' issue_created_at = VALUES(issue_created_at), checked_at = VALUES(checked_at),'
  + ' input_json = VALUES(input_json), stage = VALUES(stage)';

export async function stampChecked(rows, budget = null) {
  const now = new Date().toISOString();
  const values = rows.map((row) => [
    row.checkKey || checkRowKey(row), row.installationId, row.cloudId, row.projectKey,
    row.viewerAccountId, row.runId, row.topicKey, row.evidenceId, row.kind,
    row.issueKey || null, row.component || null, row.issueCreatedAt || null, row.checkedAt || now,
    row.input === undefined || row.input === null ? null : JSON.stringify(row.input),
    row.stage || 'published',
  ]);
  return writeBatches('expertise_checks', checkColumns, values, checkUpdateClause, budget);
}

export async function publishCheckRows({ installationId, projectKey, viewerAccountId, runId, budget = null }) {
  const result = await runStatement(sql.prepare(
    "UPDATE expertise_checks SET stage = 'published'"
    + ' WHERE installation_id = ? AND project_key = ? AND viewer_account_id = ? AND run_id = ?'
      + " AND stage = 'staging'",
  ).bindParams(installationId, projectKey, viewerAccountId, runId), budget);
  return result?.rows?.affectedRows ?? 0;
}

export async function dropCheckedEvidence({
  installationId, projectKey, viewerAccountId, topicKey, evidenceIds = null, kind = null, budget = null,
}) {
  const where = ['installation_id = ?', 'project_key = ?', 'viewer_account_id = ?', 'topic_key = ?'];
  const params = [installationId, projectKey, viewerAccountId, topicKey];
  if (kind) {
    where.push('kind = ?');
    params.push(kind);
  }
  let statements = 0;
  let deleted = 0;
  const chunks = evidenceIds ? chunkRows(evidenceIds) : [null];
  for (const chunk of chunks) {
    if (!chunk) {
      const result = await runStatement(sql.prepare(
        `DELETE FROM expertise_checks WHERE ${where.join(' AND ')}`,
      ).bindParams(...params), budget);
      statements += 1;
      deleted += result?.rows?.affectedRows ?? 0;
      continue;
    }
    for (const piece of chunkRows(chunk, 50)) {
      const result = await runStatement(sql.prepare(
        `DELETE FROM expertise_checks WHERE ${where.join(' AND ')}`
        + ` AND evidence_id IN (${piece.map(() => '?').join(', ')})`,
      ).bindParams(...params, ...piece), budget);
      statements += 1;
      deleted += result?.rows?.affectedRows ?? 0;
    }
  }
  return { statements, deleted };
}

export async function sweepCheckedRun({ installationId, projectKey, viewerAccountId, runId, budget = null }) {
  const result = await runStatement(sql.prepare(
    'DELETE FROM expertise_checks'
    + ' WHERE installation_id = ? AND project_key = ? AND viewer_account_id = ? AND run_id <> ?',
  ).bindParams(installationId, projectKey, viewerAccountId, runId), budget);
  return result?.rows?.affectedRows ?? 0;
}

export function checkInvalidationKey({ installationId, projectKey, viewerAccountId, topicKey, evidenceId }) {
  return createHash('sha256')
    .update(JSON.stringify(['invalidate', installationId, projectKey, viewerAccountId, topicKey, evidenceId])).digest('hex');
}

export async function recordCheckedRevocations({
  installationId, cloudId, projectKey, viewerAccountId, entries, revision, budget = null,
}) {
  const active = await runStatement(sql.prepare(
    'SELECT started_at FROM expertise_check_runs WHERE stage_key = ?',
  ).bindParams(checkStageKey({ installationId, projectKey, viewerAccountId })), budget);
  const activeStartedAt = active.rows[0]?.started_at ? Date.parse(active.rows[0].started_at) : 0;
  const effectiveRevision = Math.max(Number(revision), activeStartedAt ? activeStartedAt + 1 : 0);
  const createdAt = new Date(effectiveRevision).toISOString();
  const values = [];
  for (const entry of entries) {
    for (const evidenceId of entry.evidenceIds) {
      values.push([
        checkInvalidationKey({ installationId, projectKey, viewerAccountId, topicKey: entry.topicKey, evidenceId }),
        installationId, cloudId, projectKey, viewerAccountId, entry.topicKey, evidenceId,
        effectiveRevision, createdAt,
      ]);
    }
  }
  if (values.length) {
    await writeBatches('expertise_check_invalidations',
      ['invalidation_key', 'installation_id', 'cloud_id', 'project_key', 'viewer_account_id',
        'topic_key', 'evidence_id', 'revision', 'created_at'],
      values,
      'revision = IF(VALUES(revision) > expertise_check_invalidations.revision, VALUES(revision), expertise_check_invalidations.revision),'
      + ' created_at = IF(VALUES(revision) > expertise_check_invalidations.revision, VALUES(created_at), expertise_check_invalidations.created_at)',
      budget);
  }
  let dropped = 0;
  for (const entry of entries) {
    const deleted = await dropCheckedEvidence({
      installationId, projectKey, viewerAccountId, topicKey: entry.topicKey,
      evidenceIds: entry.evidenceIds, budget,
    });
    dropped += deleted.deleted;
  }
  return { revoked: values.length, dropped };
}

export async function pruneInvalidatedCheckedRows({
  installationId, projectKey, viewerAccountId, runId, afterRevision, budget = null,
}) {
  const result = await runStatement(sql.prepare(
    'DELETE FROM expertise_checks'
    + ' WHERE installation_id = ? AND project_key = ? AND viewer_account_id = ? AND run_id = ?'
    + ' AND EXISTS (SELECT 1 FROM expertise_check_invalidations i'
    + '  WHERE i.installation_id = expertise_checks.installation_id'
    + '    AND i.project_key = expertise_checks.project_key'
    + '    AND i.viewer_account_id = expertise_checks.viewer_account_id'
    + '    AND i.topic_key = expertise_checks.topic_key'
    + '    AND i.evidence_id = expertise_checks.evidence_id'
    + '    AND i.revision > ?)',
  ).bindParams(installationId, projectKey, viewerAccountId, runId, Number(afterRevision)), budget);
  return result?.rows?.affectedRows ?? 0;
}

export async function carryForwardCheckedRows({
  installationId, projectKey, viewerAccountId, fromRunId, toRunId, budget = null,
}) {
  if (!fromRunId || fromRunId === toRunId) return 0;
  const fromRun = await loadCheckRun(fromRunId);
  if (!fromRun) return 0;
  const existing = await runStatement(sql.prepare(
    'SELECT topic_key, evidence_id FROM expertise_checks'
    + ' WHERE installation_id = ? AND project_key = ? AND viewer_account_id = ? AND run_id = ?',
  ).bindParams(installationId, projectKey, viewerAccountId, toRunId), budget);
  const already = new Set(existing.rows.map((row) => `${row.topic_key}|${row.evidence_id}`));
  const previous = await runStatement(sql.prepare(
    'SELECT c.cloud_id, c.topic_key, c.evidence_id, c.kind, c.issue_key, c.component,'
    + ' c.issue_created_at, c.checked_at, c.input_json'
    + ' FROM expertise_checks c'
    + ' WHERE c.installation_id = ? AND c.project_key = ? AND c.viewer_account_id = ? AND c.run_id = ?'
    + ' AND NOT EXISTS (SELECT 1 FROM expertise_check_invalidations i'
    + '  WHERE i.installation_id = c.installation_id AND i.project_key = c.project_key'
    + '    AND i.viewer_account_id = c.viewer_account_id'
    + '    AND i.topic_key = c.topic_key AND i.evidence_id = c.evidence_id'
    + '    AND i.created_at > ?)',
  ).bindParams(installationId, projectKey, viewerAccountId, fromRunId, fromRun.startedAt), budget);
  const carry = [];
  for (const row of previous.rows) {
    if (already.has(`${row.topic_key}|${row.evidence_id}`)) continue;
    carry.push({
      installationId,
      cloudId: row.cloud_id,
      projectKey,
      viewerAccountId,
      runId: toRunId,
      topicKey: row.topic_key,
      evidenceId: row.evidence_id,
      kind: row.kind,
      issueKey: row.issue_key,
      component: row.component,
      issueCreatedAt: row.issue_created_at,
      checkedAt: row.checked_at,
      input: row.input_json ? JSON.parse(row.input_json) : null,
      stage: 'staging',
    });
  }
  if (!carry.length) return 0;
  await stampChecked(carry, budget);
  return carry.length;
}

export async function loadCheckRevocations({
  installationId, projectKey, viewerAccountId, topicKeys, afterRevision = 0, limit = 2000, budget = null,
}) {
  const byTopic = new Map();
  if (!topicKeys.length) return byTopic;
  for (const chunk of chunkRows(topicKeys, 20)) {
    const result = await runStatement(sql.prepare(
      'SELECT topic_key, evidence_id FROM expertise_check_invalidations'
      + ' WHERE installation_id = ? AND project_key = ? AND viewer_account_id = ?'
      + ` AND topic_key IN (${chunk.map(() => '?').join(', ')}) AND revision > ?`
      + ` LIMIT ${sqlLimit(limit)}`,
    ).bindParams(installationId, projectKey, viewerAccountId, ...chunk.map(String), Number(afterRevision)), budget);
    for (const row of result.rows) {
      if (!byTopic.has(row.topic_key)) byTopic.set(row.topic_key, new Set());
      byTopic.get(row.topic_key).add(row.evidence_id);
    }
  }
  return byTopic;
}

export async function hasCheckRevocations({
  installationId, projectKey, viewerAccountId, afterRevision = 0, budget = null,
}) {
  const result = await runStatement(sql.prepare(
    'SELECT 1 AS fenced FROM expertise_check_invalidations'
    + ' WHERE installation_id = ? AND project_key = ? AND viewer_account_id = ?'
    + ' AND revision > ? LIMIT 1',
  ).bindParams(installationId, projectKey, viewerAccountId, Number(afterRevision)), budget);
  return result.rows.length > 0;
}

export async function clearSupersededRevocations({
  installationId, projectKey, viewerAccountId, notAfter, budget = null,
}) {
  const result = await runStatement(sql.prepare(
    'DELETE FROM expertise_check_invalidations'
    + ' WHERE installation_id = ? AND project_key = ? AND viewer_account_id = ? AND revision <= ?',
  ).bindParams(installationId, projectKey, viewerAccountId, Number(notAfter)), budget);
  return result?.rows?.affectedRows ?? 0;
}

export function checkedNameKey({ installationId, projectKey, viewerAccountId, accountId }) {
  return createHash('sha256')
    .update(JSON.stringify(['name', installationId, projectKey, viewerAccountId, accountId])).digest('hex').slice(0, 64);
}

export async function saveCheckedNames({ installationId, projectKey, viewerAccountId, names, budget = null }) {
  const resolvedAt = new Date().toISOString();
  const values = [...names].filter(([, displayName]) => displayName).map(([accountId, displayName]) => [
    checkedNameKey({ installationId, projectKey, viewerAccountId, accountId }),
    installationId, projectKey, viewerAccountId, accountId, String(displayName).slice(0, 255), resolvedAt,
  ]);
  if (!values.length) return { written: 0, statements: 0 };
  const written = await writeBatches('expertise_names',
    ['name_key', 'installation_id', 'project_key', 'viewer_account_id', 'account_id', 'display_name', 'resolved_at'],
    values, 'display_name = VALUES(display_name), resolved_at = VALUES(resolved_at)', budget);
  return { written: values.length, statements: written.statements };
}

export async function loadCheckedNames({
  installationId, projectKey, viewerAccountId, limit = 500, pages = 10, budget = null,
}) {
  const names = new Map();
  let cursor = null;
  for (let page = 0; page < pages; page += 1) {
    const where = ['installation_id = ?', 'project_key = ?', 'viewer_account_id = ?'];
    const params = [installationId, projectKey, viewerAccountId];
    if (cursor) {
      where.push('account_id > ?');
      params.push(cursor);
    }
    const result = await runStatement(sql.prepare(
      `SELECT account_id, display_name FROM expertise_names WHERE ${where.join(' AND ')}`
      + ' ORDER BY account_id' + ` LIMIT ${sqlLimit(limit)}`,
    ).bindParams(...params), budget);
    for (const row of result.rows) names.set(row.account_id, row.display_name);
    if (result.rows.length < limit) break;
    cursor = result.rows[result.rows.length - 1].account_id;
  }
  return names;
}

export function areaListHash(areaList) {
  return createHash('sha256')
    .update(JSON.stringify((areaList || []).map((name) => String(name).toLowerCase())))
    .digest('hex').slice(0, 64);
}

export function areaMappingKey({ installationId, topicName, listHash }) {
  return createHash('sha256')
    .update(JSON.stringify(['area', installationId, areaTopicNameKey(topicName), listHash]))
    .digest('hex').slice(0, 64);
}

// The one stored spelling of a topic name: lowercased THEN cut to the column
// width. Save and load must normalise identically — TiDB's utf8mb4_bin
// collation is case-sensitive, so a lookup in the original spelling would
// never hit the lowercased row (T5c finding 1).
export function areaTopicNameKey(name) {
  return String(name ?? '').toLowerCase().slice(0, 255);
}

export async function loadAreaMappings({
  installationId, topicNames, listHash, budget = null,
}) {
  const found = new Map();
  const names = [...new Set((topicNames || [])
    .filter((name) => typeof name === 'string' && name)
    .map(areaTopicNameKey))];
  for (const chunk of chunkRows(names)) {
    const placeholders = chunk.map(() => '?').join(', ');
    const result = await runStatement(sql.prepare(
      'SELECT topic_name, area FROM expertise_areas'
      + ` WHERE installation_id = ? AND area_list_hash = ? AND topic_name IN (${placeholders})`,
    ).bindParams(installationId, listHash, ...chunk), budget);
    for (const row of result.rows) found.set(areaTopicNameKey(row.topic_name), row.area);
  }
  return found;
}

export async function saveAreaMappings({
  installationId, listHash, mappings, computedAs = 'llm', budget = null,
}) {
  const now = new Date().toISOString();
  const values = (mappings || []).map((mapping) => [
    areaMappingKey({ installationId, topicName: mapping.topicName, listHash }),
    installationId,
    areaTopicNameKey(mapping.topicName),
    listHash,
    String(mapping.area).slice(0, 64),
    String(mapping.computedAs || computedAs).slice(0, 128),
    now, now,
  ]);
  if (!values.length) return { written: 0, statements: 0 };
  const written = await writeBatches('expertise_areas',
    ['area_key', 'installation_id', 'topic_name', 'area_list_hash', 'area', 'computed_as', 'created_at', 'updated_at'],
    values, 'area = VALUES(area), computed_as = VALUES(computed_as), updated_at = VALUES(updated_at)', budget);
  return { written: values.length, statements: written.statements };
}

let checkRunSeq = 0;
function nextCheckRunId() {
  checkRunSeq = (checkRunSeq + 1) & 0xfff;
  const ts = Date.now().toString(16).padStart(12, '0');
  const seq = checkRunSeq.toString(16).padStart(3, '0');
  const rand = randomUUID().replace(/-/g, '').slice(16);
  return `${ts.slice(0, 8)}-${ts.slice(8, 12)}-7${seq}-${rand.slice(0, 4)}-${rand.slice(4, 16)}`;
}

export async function reserveCheckRun({ installationId, cloudId, projectKey, viewerAccountId, computedAs }) {
  const now = new Date().toISOString();
  const stageKey = checkStageKey({ installationId, projectKey, viewerAccountId });
  await abandonStaleCheckRuns({ installationId, projectKey, viewerAccountId, now });
  const runId = nextCheckRunId();
  const inserted = await sql.prepare(
    `INSERT INTO expertise_check_runs
       (run_id, installation_id, cloud_id, project_key, viewer_account_id, status, stage_key,
        partial, checked_count, computed_as, started_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'pending', ?, 0, 0, ?, ?, ?)
     ON DUPLICATE KEY UPDATE run_id = expertise_check_runs.run_id`,
  ).bindParams(runId, installationId, cloudId, projectKey, viewerAccountId, stageKey,
    computedAs, now, now).execute();
  if (inserted.rows.affectedRows === 1) return { claimed: true, runId, status: 'pending' };
  const existing = await sql.prepare(
    'SELECT run_id, status, started_at, cursor_json, partial, checked_count FROM expertise_check_runs'
    + ' WHERE stage_key = ?',
  ).bindParams(stageKey).execute();
  const row = existing.rows[0];
  return {
    claimed: false,
    runId: row?.run_id || null,
    status: row?.status || 'pending',
    startedAt: row?.started_at || null,
    cursor: row?.cursor_json ? JSON.parse(row.cursor_json) : null,
  };
}

async function abandonStaleCheckRuns({ installationId, projectKey, viewerAccountId, now }) {
  const cutoff = new Date(Date.parse(now) - CHECK_ABANDON_MS).toISOString();
  const result = await sql.prepare(
    `UPDATE expertise_check_runs
       SET status = 'failed', error_message = 'CHECK_RUN_ABANDONED', stage_key = NULL, updated_at = ?
     WHERE installation_id = ? AND project_key = ? AND viewer_account_id = ?
       AND status = 'pending' AND stage_key IS NOT NULL AND updated_at < ?`,
  ).bindParams(now, installationId, projectKey, viewerAccountId, cutoff).execute();
  return result.rows.affectedRows || 0;
}

export async function saveCheckCursor({ runId, cursor, checkedCount = 0, partial = false, budget = null }) {
  const result = await runStatement(sql.prepare(
    'UPDATE expertise_check_runs SET cursor_json = ?, checked_count = ?, partial = ?, updated_at = ?'
    + " WHERE run_id = ? AND status = 'pending'",
  ).bindParams(cursor ? JSON.stringify(cursor) : null, Number(checkedCount),
    partial ? 1 : 0, new Date().toISOString(), runId), budget);
  return result.rows.affectedRows === 1;
}

function mapCheckRun(row) {
  if (!row) return null;
  return {
    runId: row.run_id,
    installationId: row.installation_id,
    cloudId: row.cloud_id,
    projectKey: row.project_key,
    viewerAccountId: row.viewer_account_id,
    computedAs: row.computed_as,
    status: row.status,
    startedAt: row.started_at,
    updatedAt: row.updated_at || row.started_at,
    completedAt: row.completed_at,
    checkedAt: row.completed_at || row.updated_at,
    expiresAt: row.expires_at,
    partial: Boolean(row.partial),
    checkedCount: Number(row.checked_count),
    error: row.error_message,
    cursor: row.cursor_json ? JSON.parse(row.cursor_json) : null,
  };
}

export async function loadCheckRun(runId) {
  const result = await sql.prepare(
    'SELECT run_id, installation_id, cloud_id, project_key, viewer_account_id, computed_as,'
    + ' status, started_at, updated_at, completed_at, expires_at, cursor_json, partial,'
    + ' checked_count, error_message FROM expertise_check_runs WHERE run_id = ?',
  ).bindParams(runId).execute();
  return mapCheckRun(result.rows[0] || null);
}

export async function touchStalledCheckRun({ runId, staleBefore, now }) {
  const result = await sql.prepare(
    'UPDATE expertise_check_runs SET updated_at = ?'
    + " WHERE run_id = ? AND status = 'pending' AND updated_at <= ?",
  ).bindParams(now, runId, staleBefore).execute();
  return result.rows.affectedRows === 1;
}

export async function loadCheckState({ installationId, projectKey, viewerAccountId, now }) {
  await abandonStaleCheckRuns({ installationId, projectKey, viewerAccountId, now });
  const result = await sql.prepare(
    'SELECT run_id, status, started_at, updated_at, completed_at, expires_at, cursor_json, partial,'
    + ' checked_count, error_message FROM expertise_check_runs'
    + ' WHERE installation_id = ? AND project_key = ? AND viewer_account_id = ?'
    + ' ORDER BY COALESCE(completed_at, started_at) DESC, started_at DESC, run_id DESC LIMIT 5',
  ).bindParams(installationId, projectKey, viewerAccountId).execute();
  const runs = result.rows.map(mapCheckRun);
  const pending = runs.find((run) => run.status === 'pending') || null;
  const published = runs.find((run) => run.status === 'done') || null;
  return {
    pending,
    published,
    stale: published ? Date.parse(published.expiresAt) <= Date.parse(now) : false,
  };
}

async function transitionCheckRun(runId, fields, budget = null) {
  const now = new Date().toISOString();
  const result = await runStatement(sql.prepare(
    `UPDATE expertise_check_runs
       SET status = ?, stage_key = NULL, cursor_json = ?, partial = ?, checked_count = ?,
           expires_at = ?, error_message = ?, completed_at = ?, updated_at = ?
     WHERE run_id = ? AND status = 'pending'`,
  ).bindParams(fields.status, fields.cursorJson || null,
    fields.partial ? 1 : 0, Number(fields.checkedCount),
    fields.expiresAt || null, fields.error || null, fields.completedAt || now, now, runId), budget);
  return result.rows.affectedRows === 1;
}

export function publishCheckRun({
  runId, checkedCount, partial = false, cursor = null, ttlMs = CHECK_TTL_MS, now, budget = null,
}) {
  const at = now || new Date().toISOString();
  return transitionCheckRun(runId, {
    status: 'done',
    partial,
    cursorJson: partial && cursor ? JSON.stringify(cursor) : null,
    checkedCount,
    expiresAt: new Date(Date.parse(at) + ttlMs).toISOString(),
    completedAt: at,
  }, budget);
}

export function failCheckRun({ runId, message, cursor = null, budget = null }) {
  return transitionCheckRun(runId, {
    status: 'failed',
    cursorJson: cursor ? JSON.stringify(cursor) : null,
    partial: false,
    checkedCount: 0,
    error: String(message || 'Unknown error').slice(0, 2000),
  }, budget);
}

async function newestDoneRun({ installationId, projectKey, viewerAccountId, budget = null }) {
  const result = await runStatement(sql.prepare(
    'SELECT run_id, started_at FROM expertise_check_runs'
    + ' WHERE installation_id = ? AND project_key = ? AND viewer_account_id = ?'
    + " AND status = 'done'"
    + ' ORDER BY completed_at DESC, started_at DESC, run_id DESC LIMIT 1',
  ).bindParams(installationId, projectKey, viewerAccountId), budget);
  return result.rows[0] ? { runId: result.rows[0].run_id, startedAt: result.rows[0].started_at } : null;
}

export async function loadCheckedTopics({
  installationId, projectKey, viewerAccountId, after = null, limit = 2000, topicKeys = null,
  runId = null, budget = null,
}) {
  const newest = await newestDoneRun({ installationId, projectKey, viewerAccountId, budget });
  if (runId) {
    if (!newest || newest.runId !== runId) {
      return { topics: [], nextAfter: null, rows: 0, runId: newest?.runId || null, superseded: true };
    }
  } else if (!newest) {
    return { topics: [], nextAfter: null, rows: 0, runId: null };
  }
  const activeRun = newest;
  const where = [
    'c.installation_id = ?',
    'c.project_key = ?',
    'c.viewer_account_id = ?',
    'c.run_id = ?',
    'NOT EXISTS (SELECT 1 FROM expertise_check_invalidations i'
      + ' WHERE i.installation_id = c.installation_id AND i.project_key = c.project_key'
      + ' AND i.viewer_account_id = c.viewer_account_id'
      + ' AND i.topic_key = c.topic_key AND i.evidence_id = c.evidence_id'
      + ' AND i.created_at > ?)',
  ];
  const params = [installationId, projectKey, viewerAccountId, activeRun.runId, activeRun.startedAt];
  if (topicKeys?.length) {
    params.push(...topicKeys.map(String));
    where.push(`c.topic_key IN (${topicKeys.map(() => '?').join(', ')})`);
  }
  if (after) {
    where.push('c.topic_key >= ?');
    params.push(after);
  }
  const result = await runStatement(sql.prepare(
    'SELECT c.topic_key, t.label, t.topic, c.evidence_id, c.kind, c.issue_key, c.component,'
    + ' c.issue_created_at, c.checked_at, c.input_json, e.input_json AS index_input_json'
    + ' FROM expertise_checks c'
    + ' JOIN expertise_topics t ON t.topic_key = c.topic_key'
    + ' LEFT JOIN expertise_evidence e ON e.installation_id = c.installation_id'
    + '   AND e.project_key = c.project_key AND e.topic_key = c.topic_key AND e.evidence_id = c.evidence_id'
    + ` WHERE ${where.join(' AND ')} ORDER BY c.topic_key, c.evidence_id, c.checked_at`
    + ` LIMIT ${sqlLimit(limit)}`,
  ).bindParams(...params), budget);
  const afterNewest = await newestDoneRun({ installationId, projectKey, viewerAccountId, budget });
  if (!afterNewest || afterNewest.runId !== activeRun.runId) {
    return { topics: [], nextAfter: null, rows: 0, runId: afterNewest?.runId || null, superseded: true };
  }
  const topics = new Map();
  const proven = new Map();
  for (const row of result.rows) {
    let topic = topics.get(row.topic_key);
    if (!topic) {
      topic = { topicKey: row.topic_key, label: row.label, topic: row.topic, items: [] };
      topics.set(row.topic_key, topic);
    }
    const input = row.input_json || row.index_input_json;
    if (!input) continue;
    const item = {
      evidenceId: row.evidence_id,
      kind: row.kind,
      issueKey: row.issue_key,
      component: row.component,
      issueCreatedAt: row.issue_created_at,
      checkedAt: row.checked_at,
      input: JSON.parse(input),
    };
    const heldKey = `${row.topic_key}|${row.evidence_id}`;
    const held = proven.get(heldKey);
    if (held) {
      if (!(item.checkedAt > held.checkedAt)) continue;
      topic.items[topic.items.indexOf(held)] = item;
    } else {
      topic.items.push(item);
    }
    proven.set(heldKey, item);
  }
  const list = [...topics.values()];
  const rowCount = result.rows.length;
  if (rowCount < limit || list.length < 2) {
    return { topics: list, nextAfter: null, rows: rowCount, runId: activeRun.runId };
  }
  const partial = list.pop();
  return { topics: list, nextAfter: partial.topicKey, rows: rowCount, runId: activeRun.runId };
}

export async function loadCheckedEvidenceIds({
  installationId, projectKey, viewerAccountId, topicKeys, limit = 3000, budget = null,
}) {
  const byTopic = new Map();
  for (const chunk of chunkRows(topicKeys, 20)) {
    const result = await runStatement(sql.prepare(
      'SELECT topic_key, evidence_id FROM expertise_checks'
      + ' WHERE installation_id = ? AND project_key = ? AND viewer_account_id = ?'
      + ` AND topic_key IN (${chunk.map(() => '?').join(', ')})`
      + ` ORDER BY topic_key, evidence_id LIMIT ${sqlLimit(limit)}`,
    ).bindParams(installationId, projectKey, viewerAccountId, ...chunk), budget);
    for (const row of result.rows) {
      const ids = byTopic.get(row.topic_key) || new Set();
      ids.add(row.evidence_id);
      byTopic.set(row.topic_key, ids);
    }
  }
  return byTopic;
}

export async function loadIssueCreatedDays({ installationId, projectKey, issueKeys, budget = null }) {
  const days = new Map();
  for (const chunk of chunkRows(issueKeys)) {
    if (!chunk.length) continue;
    const result = await runStatement(sql.prepare(
      'SELECT issue_key, created_day FROM expertise_index_issues'
      + ' WHERE installation_id = ? AND project_key = ?'
      + ` AND issue_key IN (${chunk.map(() => '?').join(', ')})`,
    ).bindParams(installationId, projectKey, ...chunk), budget);
    for (const row of result.rows) {
      if (row.created_day) days.set(row.issue_key, row.created_day);
    }
  }
  return days;
}

export const ADMISSION_LEDGER_SLOT = '';

export const admissionSlotKey = (parts) =>
  createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 64);

const admissionLedgerColumns = ['installation_id', 'slot_key', 'updated_at'];

export async function ensureAdmissionSlot({ installationId, slotKey = ADMISSION_LEDGER_SLOT }) {
  const now = new Date().toISOString();
  await insertBatch('expertise_sql_admission', admissionLedgerColumns, [[installationId, slotKey, now]],
    'installation_id = expertise_sql_admission.installation_id').execute();
}

export async function claimAdmissionLease({
  installationId, slotKey, owner, leaseClass, leaseUntil, now,
}) {
  await ensureAdmissionSlot({ installationId, slotKey });
  const claimed = await sql.prepare(
    'UPDATE expertise_sql_admission SET lease_owner = ?, lease_class = ?, lease_expires_at = ?,'
    + ' lease_revision = lease_revision + 1, updated_at = ?'
    + ' WHERE installation_id = ? AND slot_key = ?'
    + ' AND (lease_owner IS NULL OR lease_owner = ? OR lease_expires_at <= ?)',
  ).bindParams(owner, leaseClass, leaseUntil, now, installationId, slotKey, owner, now).execute();
  if (claimed.rows.affectedRows !== 1) return null;
  const result = await sql.prepare(
    'SELECT lease_owner, lease_revision FROM expertise_sql_admission'
    + ' WHERE installation_id = ? AND slot_key = ?',
  ).bindParams(installationId, slotKey).execute();
  const row = result.rows[0];
  if (!row || row.lease_owner !== owner) return null;
  return { owner, revision: Number(row.lease_revision) };
}

export async function renewAdmissionLease({
  installationId, slotKey, owner, revision, leaseUntil, now,
}) {
  const result = await sql.prepare(
    'UPDATE expertise_sql_admission SET lease_expires_at = ?, lease_revision = lease_revision + 1,'
    + ' updated_at = ?'
    + ' WHERE installation_id = ? AND slot_key = ? AND lease_owner = ? AND lease_revision = ?',
  ).bindParams(leaseUntil, now, installationId, slotKey, owner, Number(revision)).execute();
  return result.rows.affectedRows === 1 ? Number(revision) + 1 : null;
}

export async function releaseAdmissionLease({ installationId, slotKey, owner, now }) {
  const result = await sql.prepare(
    'UPDATE expertise_sql_admission SET lease_owner = NULL, lease_class = NULL,'
    + ' lease_expires_at = NULL, updated_at = ?'
    + ' WHERE installation_id = ? AND slot_key = ? AND lease_owner = ?',
  ).bindParams(now, installationId, slotKey, owner).execute();
  return result.rows.affectedRows === 1;
}

// Taking capacity for a statement that has not run yet (codex finding 3). The
// bucket column is compared before it is reassigned (same left-to-right ordering
// note as above), so a window rollover starts fresh instead of inheriting the
// previous minute. A refusal writes nothing at all.
export async function reserveAdmissionBudget({
  installationId, minute, milliseconds, second, statements, execBudgetMs, dmlBudget, now,
}) {
  const result = await sql.prepare(
    `UPDATE expertise_sql_admission
       SET exec_milliseconds = IF(exec_minute = ?, exec_milliseconds + ?, ?),
           exec_minute = ?,
           dml_statements = IF(dml_second = ?, dml_statements + ?, ?),
           dml_second = ?,
           updated_at = ?
       WHERE installation_id = ? AND slot_key = ''
         AND (exec_minute <> ? OR exec_milliseconds + ? <= ?)
         AND (dml_second <> ? OR dml_statements + ? <= ?)`,
  ).bindParams(
    minute, milliseconds, milliseconds, minute,
    second, statements, statements, second, now,
    installationId,
    minute, milliseconds, execBudgetMs,
    second, statements, dmlBudget,
  ).execute();
  return result.rows.affectedRows === 1;
}

export async function settleAdmissionBudget({ installationId, deltaMs, minute, now }) {
  await sql.prepare(
    'UPDATE expertise_sql_admission'
    + ' SET exec_milliseconds = CASE WHEN exec_milliseconds + ? < 0 THEN 0 ELSE exec_milliseconds + ? END,'
    + ' updated_at = ?'
    + ' WHERE installation_id = ? AND slot_key = ? AND exec_minute = ?',
  ).bindParams(Number(deltaMs), Number(deltaMs), now, installationId, ADMISSION_LEDGER_SLOT, Number(minute)).execute();
  return true;
}

export async function readAdmissionLedger({ installationId }) {
  const result = await sql.prepare(
    'SELECT exec_minute, exec_milliseconds, dml_second, dml_statements, rebuild_last_admitted_at'
    + ' FROM expertise_sql_admission WHERE installation_id = ? AND slot_key = ?',
  ).bindParams(installationId, ADMISSION_LEDGER_SLOT).execute();
  const row = result.rows[0];
  if (!row) return null;
  return {
    execMinute: Number(row.exec_minute),
    execMilliseconds: Number(row.exec_milliseconds),
    dmlSecond: Number(row.dml_second),
    dmlStatements: Number(row.dml_statements),
    rebuildLastAdmittedAt: Number(row.rebuild_last_admitted_at),
  };
}

export async function claimRebuildAdmission({ installationId, admittedBefore, now }) {
  await ensureAdmissionSlot({ installationId });
  const result = await sql.prepare(
    `UPDATE expertise_sql_admission
       SET rebuild_last_admitted_at = ?, updated_at = ?
       WHERE installation_id = ? AND slot_key = '' AND rebuild_last_admitted_at <= ?`,
  ).bindParams(Date.parse(now), now, installationId, Number(admittedBefore)).execute();
  return result.rows.affectedRows === 1;
}
