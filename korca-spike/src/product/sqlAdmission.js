import * as store from './store.js';

export const SQL_EXEC_BUDGET_MS_PER_MINUTE = 55000;
export const SQL_DML_BUDGET_STATEMENTS_PER_SECOND = 120;
export const SQL_LEASE_MS = 330000;
export const SQL_LEASE_RENEW_MS = 60000;
export const SQL_STATEMENT_RESERVE_MS = 250;
export const SQL_LEDGER_RESERVE_MS = 20;
export const LEDGER_STATEMENTS_PER_CHARGE = 2;
export const REBUILD_WINDOW_MS = 3600000;

export const statementEstimateEnvKey = 'KORCA_SQL_STATEMENT_ESTIMATE_MS';

export function configuredStatementReserveMs(value = process.env[statementEstimateEnvKey]) {
  const ms = Number(value);
  return Number.isFinite(ms) && ms > 0 ? ms : SQL_STATEMENT_RESERVE_MS;
}

// The codes @forge/sql answers with when the platform would not run a statement
// at all, and the message shapes its quota and throttle responses take (a
// ForgeSQLAPIError carries responseDetails.status, a TiDB-side limit arrives in
// debug). QUERY_TIMED_OUT is the shape the installation's 62.5 execution-seconds
// per minute turns into: under contention a statement that would have finished
// does not finish in time.
const SQL_HARD_LIMIT_CODES = new Set(['QUERY_TIMED_OUT', 'SQL_RATE_LIMIT', 'RATE_LIMIT_EXCEEDED', 'TOO_MANY_REQUESTS']);
const SQL_HARD_LIMIT_MESSAGE = /rate.?limit|too many (requests|statements)|quota|throttl|execution time/i;

export function isSqlRateLimitError(error) {
  if (!error) return false;
  if (SQL_HARD_LIMIT_CODES.has(error.code)) return true;
  const status = error.responseDetails?.status ?? error.status ?? error.statusCode;
  if (status === 429) return true;
  const detail = [error.message, error.debug?.sqlMessage, error.debug?.code]
    .filter((part) => typeof part === 'string').join(' ');
  return SQL_HARD_LIMIT_MESSAGE.test(detail);
}

export const INDEX_LEASE_CLASS = 'index-pass';
export const REBUILD_LEASE_CLASS = 'rebuild';
export const CHECK_LEASE_CLASS = 'viewer-check';

export const indexLeaseSlot = (installationId, projectKey = null) =>
  (projectKey
    ? admissionSlot(['index-pass', installationId, projectKey])
    : admissionSlot(['index-pass', installationId]));
export const rebuildLeaseSlot = (installationId) => admissionSlot(['rebuild', installationId]);
export const checkLeaseSlot = ({ installationId, projectKey, viewerAccountId }) =>
  admissionSlot(['viewer-check', installationId, projectKey, viewerAccountId]);

function admissionSlot(parts) {
  return store.admissionSlotKey(parts);
}

const iso = (ms) => new Date(ms).toISOString();
const minuteBucket = (ms) => Math.floor(ms / 60000);
const secondBucket = (ms) => Math.floor(ms / 1000);

export async function claimSqlLease({ installationId, slotKey, leaseClass, ownerId, now = Date.now }) {
  const at = now();
  return store.claimAdmissionLease({
    installationId,
    slotKey,
    owner: ownerId,
    leaseClass,
    leaseUntil: iso(at + SQL_LEASE_MS),
    now: iso(at),
  });
}

export async function renewSqlLease({ installationId, slotKey, ownerId, revision, now = Date.now }) {
  const at = now();
  const renewed = await store.renewAdmissionLease({
    installationId,
    slotKey,
    owner: ownerId,
    revision,
    leaseUntil: iso(at + SQL_LEASE_MS),
    now: iso(at),
  });
  return renewed ? { owner: ownerId, revision: renewed } : null;
}

export async function releaseSqlLease({ installationId, slotKey, ownerId, now = Date.now }) {
  const at = now();
  return store.releaseAdmissionLease({ installationId, slotKey, owner: ownerId, now: iso(at) });
}

export function createLeaseGuard({
  installationId, slotKey, ownerId, revision, now = Date.now, log = () => {},
}) {
  let held = revision;
  let renewedAt = now();
  return async function renew() {
    if (now() - renewedAt < SQL_LEASE_RENEW_MS) return true;
    let next;
    try {
      next = await renewSqlLease({ installationId, slotKey, ownerId, revision: held, now });
    } catch (error) {
      if (!isSqlRateLimitError(error)) throw error;
      log({ action: 'sql-rate-limited', code: 'SQL_LEASE_RENEW', installationId, slotKey, retryAfterMs: 60000 });
      return 'throttled';
    }
    if (!next) {
      log({ action: 'sql-lease-lost', installationId, slotKey });
      return false;
    }
    held = next.revision;
    renewedAt = now();
    return true;
  };
}

export async function claimRebuildAdmission({ installationId, now = Date.now }) {
  const at = now();
  return store.claimRebuildAdmission({ installationId, admittedBefore: at - REBUILD_WINDOW_MS, now: iso(at) });
}

export function createSqlBudget({
  installationId,
  execBudgetMs = SQL_EXEC_BUDGET_MS_PER_MINUTE,
  dmlBudget = SQL_DML_BUDGET_STATEMENTS_PER_SECOND,
  statementReserveMs = configuredStatementReserveMs(),
  now = Date.now,
  log = () => {},
}) {
  const totals = { statements: 0, batches: 0, milliseconds: 0 };
  let refused = null;
  let slotted = false;
  let measuredMs = 0;
  let measuredStatements = 0;
  function estimatePerStatement() {
    const measured = measuredStatements ? measuredMs / measuredStatements : statementReserveMs;
    return Math.min(Math.max(statementReserveMs, Math.ceil(measured)), Math.max(1, execBudgetMs - SQL_LEDGER_RESERVE_MS));
  }

  async function charge(count, run) {
    if (refused) return { status: 'refused-earlier', reason: refused.reason };
    const at = now();
    const throttleRefusal = (code) => {
      const atRetry = now();
      const retryAfterMs = Math.max(1000, 60000 - (atRetry % 60000));
      refused = { retryAfterMs, reason: 'SQL_RATE_LIMIT', totals: { ...totals } };
      log({ action: 'sql-rate-limited', code, installationId, retryAfterMs, ...totals });
      return { status: 'refused', reason: 'SQL_RATE_LIMIT', retryAfterMs, totals: { ...totals } };
    };
    if (!slotted) {
      try {
        await store.ensureAdmissionSlot({ installationId });
      } catch (error) {
        if (!isSqlRateLimitError(error)) throw error;
        return throttleRefusal('SQL_LEDGER_SLOT');
      }
      slotted = true;
    }
    const estimate = estimatePerStatement();
    let reserved;
    try {
      reserved = await store.reserveAdmissionBudget({
        installationId,
        minute: minuteBucket(at),
        milliseconds: count * estimate + SQL_LEDGER_RESERVE_MS,
        second: secondBucket(at),
        statements: count + LEDGER_STATEMENTS_PER_CHARGE,
        execBudgetMs,
        dmlBudget,
        now: iso(at),
      });
    } catch (error) {
      if (!isSqlRateLimitError(error)) throw error;
      return throttleRefusal('SQL_LEDGER_RESERVE');
    }
    if (!reserved) {
      const retryAfterMs = Math.max(1000, 60000 - (at % 60000));
      refused = { retryAfterMs, reason: 'SQL_ADMISSION', totals: { ...totals } };
      log({ action: 'sql-admission-refused', installationId, retryAfterMs, ...totals });
      return { status: 'refused', reason: 'SQL_ADMISSION', retryAfterMs, totals: { ...totals } };
    }
    totals.statements += count;
    totals.batches += 1;
    const startedAt = now();
    let value;
    let failure = null;
    try {
      value = await run();
    } catch (error) {
      failure = error;
    }
    const elapsed = Math.max(1, now() - startedAt);
    totals.milliseconds += elapsed;
    measuredMs += elapsed;
    measuredStatements += count;
    let ledgerRefusal = null;
    try {
      await store.settleAdmissionBudget({
        installationId,
        deltaMs: elapsed - count * estimate,
        minute: minuteBucket(at),
        now: iso(now()),
      });
    } catch (error) {
      if (!isSqlRateLimitError(error)) throw error;
      ledgerRefusal = throttleRefusal('SQL_LEDGER_SETTLE');
    }
    if (failure && isSqlRateLimitError(failure)) {
      return throttleRefusal('SQL_STATEMENT');
    }
    if (failure) throw failure;
    if (ledgerRefusal) return ledgerRefusal;
    return { status: 'ok', value };
  }

  return {
    charge,
    refused: () => refused && { ...refused },
    totals: () => ({ ...totals }),
  };
}
