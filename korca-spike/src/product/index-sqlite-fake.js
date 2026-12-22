import { DatabaseSync } from 'node:sqlite';
import sql, { migrationRunner } from '@forge/sql';

const TABLES = `
CREATE TABLE expertise_topics (
  topic_key TEXT NOT NULL PRIMARY KEY,
  installation_id TEXT NOT NULL,
  cloud_id TEXT NOT NULL,
  project_key TEXT NOT NULL,
  label TEXT NOT NULL,
  topic TEXT NOT NULL,
  computed_as TEXT NOT NULL,
  source TEXT NOT NULL,
  seen_generation INTEGER NOT NULL DEFAULT 0,
  indexed_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (installation_id, project_key, label)
);
CREATE TABLE expertise_evidence (
  evidence_key TEXT NOT NULL PRIMARY KEY,
  installation_id TEXT NOT NULL,
  cloud_id TEXT NOT NULL,
  project_key TEXT NOT NULL,
  topic_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  evidence_id TEXT NOT NULL,
  account_id TEXT,
  issue_key TEXT,
  ref_key TEXT NOT NULL,
  input_json TEXT NOT NULL,
  computed_as TEXT NOT NULL,
  source TEXT NOT NULL,
  issue_updated_at TEXT,
  resolved_at TEXT,
  seen_generation INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (installation_id, topic_key, evidence_id)
);
CREATE TABLE expertise_index_state (
  installation_id TEXT NOT NULL,
  cloud_id TEXT NOT NULL,
  project_key TEXT NOT NULL,
  generation INTEGER NOT NULL DEFAULT 0,
  cursor_generation INTEGER NOT NULL DEFAULT 0,
  cursor_token TEXT,
  cursor_last_key TEXT,
  cursor_pages INTEGER NOT NULL DEFAULT 0,
  cursor_issues INTEGER NOT NULL DEFAULT 0,
  cursor_expires_at TEXT,
  terminal_reached INTEGER NOT NULL DEFAULT 0,
  source_cursor_topic TEXT,
  pr_rotation_key TEXT,
  last_actor_account_id TEXT,
  last_run_at TEXT,
  last_completion_at TEXT,
  full_sweep_started_at TEXT,
  last_full_sweep_at TEXT,
  last_incremental_start_at TEXT,
  incremental_cursor_json TEXT,
  computed_as TEXT,
  last_auto_build_at TEXT,
  last_failure_code TEXT,
  last_failure_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (installation_id, project_key)
);
CREATE TABLE expertise_index_issues (
  installation_id TEXT NOT NULL,
  project_key TEXT NOT NULL,
  issue_key TEXT NOT NULL,
  created_day TEXT NOT NULL,
  issue_updated_at TEXT,
  input_version INTEGER NOT NULL DEFAULT 0,
  seen_generation INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (installation_id, project_key, issue_key)
);
CREATE TABLE expertise_index_tombstones (
  installation_id TEXT NOT NULL,
  project_key TEXT NOT NULL,
  issue_key TEXT NOT NULL,
  deleted_generation INTEGER NOT NULL DEFAULT 0,
  deleted_at TEXT NOT NULL,
  pending_cleanup INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (installation_id, project_key, issue_key)
);
CREATE TABLE expertise_scans (
  scan_key TEXT PRIMARY KEY,
  installation_id TEXT NOT NULL,
  cloud_id TEXT NOT NULL,
  project_key TEXT NOT NULL,
  viewer_account_id TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE expertise_checks (
  check_key TEXT NOT NULL PRIMARY KEY,
  installation_id TEXT NOT NULL,
  cloud_id TEXT NOT NULL,
  project_key TEXT NOT NULL,
  viewer_account_id TEXT NOT NULL,
  run_id TEXT NOT NULL CHECK (length(run_id) <= 36),
  topic_key TEXT NOT NULL,
  evidence_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  issue_key TEXT,
  component TEXT,
  issue_created_at TEXT,
  checked_at TEXT NOT NULL,
  input_json TEXT,
  stage TEXT NOT NULL DEFAULT 'published',
  UNIQUE (installation_id, project_key, viewer_account_id, run_id, topic_key, evidence_id)
);
CREATE TABLE expertise_check_invalidations (
  invalidation_key TEXT NOT NULL PRIMARY KEY,
  installation_id TEXT NOT NULL,
  cloud_id TEXT NOT NULL,
  project_key TEXT NOT NULL,
  viewer_account_id TEXT NOT NULL,
  topic_key TEXT NOT NULL,
  evidence_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (installation_id, project_key, viewer_account_id, topic_key, evidence_id)
);
CREATE TABLE expertise_names (
  name_key TEXT NOT NULL PRIMARY KEY,
  installation_id TEXT NOT NULL,
  project_key TEXT NOT NULL,
  viewer_account_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  resolved_at TEXT NOT NULL,
  UNIQUE (installation_id, project_key, viewer_account_id, account_id)
);
CREATE TABLE expertise_check_runs (
  run_id TEXT PRIMARY KEY CHECK (length(run_id) <= 36),
  installation_id TEXT NOT NULL,
  cloud_id TEXT NOT NULL,
  project_key TEXT NOT NULL,
  viewer_account_id TEXT NOT NULL,
  status TEXT NOT NULL,
  stage_key TEXT,
  cursor_json TEXT,
  partial INTEGER NOT NULL DEFAULT 0,
  checked_count INTEGER NOT NULL DEFAULT 0,
  error_message TEXT,
  computed_as TEXT NOT NULL,
  expires_at TEXT,
  started_at TEXT NOT NULL,
  completed_at TEXT,
  updated_at TEXT NOT NULL,
  UNIQUE (stage_key)
);
CREATE TABLE expertise_sql_admission (
  installation_id TEXT NOT NULL,
  slot_key TEXT NOT NULL DEFAULT '',
  lease_owner TEXT,
  lease_class TEXT,
  lease_expires_at TEXT,
  lease_revision INTEGER NOT NULL DEFAULT 0,
  exec_minute INTEGER NOT NULL DEFAULT 0,
  exec_milliseconds INTEGER NOT NULL DEFAULT 0,
  dml_second INTEGER NOT NULL DEFAULT 0,
  dml_statements INTEGER NOT NULL DEFAULT 0,
  rebuild_last_admitted_at INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (installation_id, slot_key)
);
CREATE TABLE expertise_areas (
  area_key TEXT NOT NULL PRIMARY KEY,
  installation_id TEXT NOT NULL,
  topic_name TEXT NOT NULL,
  area_list_hash TEXT NOT NULL,
  area TEXT NOT NULL,
  computed_as TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (installation_id, topic_name, area_list_hash)
)`;

const STATEMENTS = TABLES.split(/(?=^CREATE TABLE)/m).filter((chunk) => chunk.trim());

const toSqlite = (statement) => {
  const marker = 'ON DUPLICATE KEY UPDATE';
  const at = statement.indexOf(marker);
  if (at === -1) return statement;
  return `${statement.slice(0, at)} ON CONFLICT DO UPDATE SET`
    + statement.slice(at + marker.length).replace(/VALUES\s*\(\s*([A-Za-z0-9_.]+)\s*\)/g, 'excluded.$1');
};

export function fakeIndexSql(t, { deferMigrations = false, fail = null } = {}) {
  const db = new DatabaseSync(':memory:');
  const calls = { statements: [], migrations: 0, order: [] };
  db.function('IF', (condition, whenTrue, whenFalse) => (condition ? whenTrue : whenFalse));
  let created = false;
  const create = () => {
    if (created) return;
    created = true;
    for (const statement of STATEMENTS) db.exec(statement);
  };
  if (!deferMigrations) create();
  t.after(() => db.close());
  t.mock.method(migrationRunner, 'run', async function () {
    calls.migrations += 1;
    calls.order.push({ kind: 'migrations' });
    create();
    return [];
  });
  if (typeof sql.prepare !== 'function') sql.prepare = sql.default.prepare;
  t.mock.method(sql, 'prepare', (statement) => {
    calls.statements.push(statement);
    calls.order.push({ kind: 'statement', text: statement });
    if (/LIMIT\s+\?/i.test(statement)) {
      const refused = new Error('Forge SQL refuses a bound LIMIT');
      refused.code = 'SQL_EXECUTION_ERROR';
      throw refused;
    }
    const run = async (params) => {
      const forced = fail ? fail(statement, calls.statements.length) : null;
      if (forced) throw forced;
      const query = db.prepare(toSqlite(statement));
      if (statement.trim().startsWith('SELECT')) return { rows: query.all(...params) };
      const table = statement.match(/(?:INSERT INTO|UPDATE|DELETE FROM)\s+(\w+)/)[1];
      const beforeRows = db.prepare(`SELECT * FROM ${table}`).all();
      const changed = query.run(...params).changes;
      const afterRows = db.prepare(`SELECT * FROM ${table}`).all();
      if (JSON.stringify(beforeRows) === JSON.stringify(afterRows)) return { rows: { affectedRows: 0 } };
      const inserted = afterRows.length - beforeRows.length;
      const affected = /ON DUPLICATE KEY UPDATE/.test(statement) ? 2 * changed - inserted : changed;
      return { rows: { affectedRows: affected } };
    };
    return { execute: () => run([]), bindParams: (...params) => ({ execute: () => run(params) }) };
  });
  db.__calls = calls;
  db.__create = create;
  return db;
}

export function armDeferredMigrations(t, db) {
  let armed = true;
  t.mock.method(migrationRunner, 'run', async () => {
    if (armed) {
      armed = false;
      throw new Error('MIGRATIONS_CACHED_PASS_CLEARED');
    }
    db.__calls.migrations += 1;
    db.__calls.order.push({ kind: 'migrations' });
    db.__create();
    return [];
  });
}

export function resetRecording(db) {
  db.__calls.order.length = 0;
  db.__calls.statements.length = 0;
  db.__calls.migrations = 0;
}

export const selectAll = (db, table) => db.prepare(`SELECT * FROM ${table}`).all();
export const countRows = (db, table) => Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n);
