import test from 'node:test';
import assert from 'node:assert/strict';
import * as store from './store.js';
import {
  INDEX_LEASE_CLASS, LEDGER_STATEMENTS_PER_CHARGE, REBUILD_WINDOW_MS,
  REBUILD_LEASE_CLASS, SQL_DML_BUDGET_STATEMENTS_PER_SECOND, SQL_EXEC_BUDGET_MS_PER_MINUTE,
  SQL_LEASE_MS, SQL_LEASE_RENEW_MS, SQL_LEDGER_RESERVE_MS, SQL_STATEMENT_RESERVE_MS,
  checkLeaseSlot, claimRebuildAdmission, claimSqlLease, configuredStatementReserveMs, createLeaseGuard, createSqlBudget,
  indexLeaseSlot, isSqlRateLimitError, rebuildLeaseSlot, releaseSqlLease, renewSqlLease, statementEstimateEnvKey,
} from './sqlAdmission.js';
import { fakeIndexSql, selectAll } from './index-sqlite-fake.js';

const INSTALLATION = 'install-1';

const clock = (start) => {
  let at = start;
  const now = () => at;
  now.advance = (ms) => { at += ms; };
  return now;
};

const ledger = async () => store.readAdmissionLedger({ installationId: INSTALLATION });
const chargedWindow = async () => {
  const row = await ledger();
  return [row.execMilliseconds, row.dmlStatements];
};
const leaseRow = (db) => selectAll(db, 'expertise_sql_admission').find((row) => row.slot_key !== '');

test('lease: two overlapping index passes cannot both hold the installation slot', async (t) => {
  fakeIndexSql(t);
  const slot = indexLeaseSlot(INSTALLATION);
  const first = await claimSqlLease({ installationId: INSTALLATION, slotKey: slot, leaseClass: INDEX_LEASE_CLASS, ownerId: 'pass-1', now: clock(0) });
  assert.equal(first.owner, 'pass-1');
  assert.equal(first.revision, 1);
  assert.equal(await claimSqlLease({ installationId: INSTALLATION, slotKey: slot, leaseClass: INDEX_LEASE_CLASS, ownerId: 'pass-2', now: clock(1000) }), null);
  const extended = await claimSqlLease({ installationId: INSTALLATION, slotKey: slot, leaseClass: INDEX_LEASE_CLASS, ownerId: 'pass-1', now: clock(2000) });
  assert.equal(extended.revision, 2);
  assert.equal(await releaseSqlLease({ installationId: INSTALLATION, slotKey: slot, ownerId: 'pass-2', now: clock(3000) }), false);
  assert.equal(await releaseSqlLease({ installationId: INSTALLATION, slotKey: slot, ownerId: 'pass-1', now: clock(3000) }), true);
  assert.equal((await claimSqlLease({ installationId: INSTALLATION, slotKey: slot, leaseClass: INDEX_LEASE_CLASS, ownerId: 'pass-2', now: clock(4000) })).owner, 'pass-2');
});

test('lease: a lease covers the longest invocation it protects and renews under ownership fencing', async (t) => {
  const db = fakeIndexSql(t);
  const slot = indexLeaseSlot(INSTALLATION);
  const now = clock(0);
  const first = await claimSqlLease({ installationId: INSTALLATION, slotKey: slot, leaseClass: INDEX_LEASE_CLASS, ownerId: 'pass-1', now });
  assert.ok(SQL_LEASE_MS >= 300000, 'the lease outlives the 300 s consumer ceiling');
  assert.equal(await claimSqlLease({ installationId: INSTALLATION, slotKey: slot, leaseClass: INDEX_LEASE_CLASS, ownerId: 'pass-2', now: clock(300000) }), null,
    'another writer cannot take the slot during a healthy long run');
  const renewed = await renewSqlLease({ installationId: INSTALLATION, slotKey: slot, ownerId: 'pass-1', revision: first.revision, now: clock(300000) });
  assert.equal(renewed.revision, 2, 'a renewal takes the next revision');
  assert.equal(await renewSqlLease({ installationId: INSTALLATION, slotKey: slot, ownerId: 'pass-1', revision: first.revision, now: clock(301000) }), null,
    'a stale fencing token cannot extend the lease');
  assert.equal(await renewSqlLease({ installationId: INSTALLATION, slotKey: slot, ownerId: 'pass-2', revision: renewed.revision, now: clock(301000) }), null,
    'nor can a writer that never held it');
  assert.equal(leaseRow(db).lease_owner, 'pass-1');
  assert.equal(await releaseSqlLease({ installationId: INSTALLATION, slotKey: slot, ownerId: 'pass-2', now: clock(302000) }), false);
  assert.equal(await releaseSqlLease({ installationId: INSTALLATION, slotKey: slot, ownerId: 'pass-1', now: clock(302000) }), true);
  assert.ok((await claimSqlLease({ installationId: INSTALLATION, slotKey: slot, leaseClass: INDEX_LEASE_CLASS, ownerId: 'pass-2', now: clock(303000) })).owner);
});

test('lease: a writer that stops renewing loses the slot, and the next writer takes it', async (t) => {
  fakeIndexSql(t);
  const slot = indexLeaseSlot(INSTALLATION);
  const now = clock(0);
  await claimSqlLease({ installationId: INSTALLATION, slotKey: slot, leaseClass: INDEX_LEASE_CLASS, ownerId: 'dead-pass', now });
  now.advance(SQL_LEASE_MS - 1000);
  assert.equal(await claimSqlLease({ installationId: INSTALLATION, slotKey: slot, leaseClass: INDEX_LEASE_CLASS, ownerId: 'waiting-pass', now }), null);
  now.advance(2000);
  const reclaimed = await claimSqlLease({ installationId: INSTALLATION, slotKey: slot, leaseClass: INDEX_LEASE_CLASS, ownerId: 'waiting-pass', now });
  assert.equal(reclaimed.owner, 'waiting-pass');
  assert.equal(await releaseSqlLease({ installationId: INSTALLATION, slotKey: slot, ownerId: 'dead-pass', now }), false);
  assert.ok(SQL_LEASE_MS <= 420000, 'a dead lease is cleared within a few minutes of platform time');
});

test('guard: the lease guard renews on its cadence and reports a lost lease', async (t) => {
  const db = fakeIndexSql(t);
  const slot = indexLeaseSlot(INSTALLATION);
  const now = clock(0);
  const lease = await claimSqlLease({ installationId: INSTALLATION, slotKey: slot, leaseClass: INDEX_LEASE_CLASS, ownerId: 'pass-1', now });
  const guard = createLeaseGuard({ installationId: INSTALLATION, slotKey: slot, ownerId: 'pass-1', revision: lease.revision, now });
  assert.equal(await guard(), true);
  assert.equal(leaseRow(db).lease_revision, 1, 'a renewal that is not due yet spends no statement');
  now.advance(SQL_LEASE_RENEW_MS);
  assert.equal(await guard(), true);
  assert.equal(leaseRow(db).lease_revision, 2, 'the due renewal is one fenced statement');
  now.advance(SQL_LEASE_RENEW_MS);
  assert.equal(await guard(), true);
  assert.equal(leaseRow(db).lease_revision, 3);
  now.advance(SQL_LEASE_MS);
  await claimSqlLease({ installationId: INSTALLATION, slotKey: slot, leaseClass: INDEX_LEASE_CLASS, ownerId: 'pass-2', now });
  assert.equal(await guard(), false);
});

test('guard: a throttled renewal reports the throttle and keeps the slot', async (t) => {
  let armed = false;
  const db = fakeIndexSql(t, {
    fail: (query) => (armed && query.includes('SET lease_expires_at = ?, lease_revision = lease_revision + 1')
      ? Object.assign(new Error('too many requests'), { responseDetails: { status: 429 } })
      : null),
  });
  const slot = indexLeaseSlot(INSTALLATION);
  const now = clock(0);
  const lease = await claimSqlLease({ installationId: INSTALLATION, slotKey: slot, leaseClass: INDEX_LEASE_CLASS, ownerId: 'pass-1', now });
  const logs = [];
  const guard = createLeaseGuard({
    installationId: INSTALLATION, slotKey: slot, ownerId: 'pass-1', revision: lease.revision, now, log: (line) => logs.push(line),
  });
  armed = true;
  now.advance(SQL_LEASE_RENEW_MS);
  assert.equal(await guard(), 'throttled', 'the throttle is its own answer, not the lost-lease one');
  assert.deepEqual(logs.at(-1), {
    action: 'sql-rate-limited', code: 'SQL_LEASE_RENEW', installationId: INSTALLATION, slotKey: slot, retryAfterMs: 60000,
  });
  assert.equal(leaseRow(db).lease_owner, 'pass-1', 'the slot the throttle cannot touch is still held');
  assert.equal(leaseRow(db).lease_revision, 1, 'and nothing was renewed on the refused statement');
  armed = false;
  assert.equal(await guard(), true, 'once the window frees, the same guard renews from the same revision');
  assert.equal(leaseRow(db).lease_revision, 2);
});

test('lease: each writer class and each installation gets its own slot', async (t) => {
  const db = fakeIndexSql(t);
  const index = indexLeaseSlot(INSTALLATION);
  const rebuild = rebuildLeaseSlot(INSTALLATION);
  assert.notEqual(index, rebuild);
  assert.notEqual(index, indexLeaseSlot('install-2'));
  const a = await claimSqlLease({ installationId: INSTALLATION, slotKey: index, leaseClass: INDEX_LEASE_CLASS, ownerId: 'pass-1', now: clock(0) });
  const b = await claimSqlLease({ installationId: INSTALLATION, slotKey: rebuild, leaseClass: REBUILD_LEASE_CLASS, ownerId: 'rebuild-1', now: clock(0) });
  assert.ok(a && b);
  assert.equal(selectAll(db, 'expertise_sql_admission').length, 2);
});

test('lease: the viewer check slot is the (viewer, project) dedupe key', () => {
  const parts = { installationId: INSTALLATION, projectKey: 'KORCA' };
  const viewerA = checkLeaseSlot({ ...parts, viewerAccountId: 'acct-a' });
  assert.equal(viewerA, checkLeaseSlot({ ...parts, viewerAccountId: 'acct-a' }));
  assert.notEqual(viewerA, checkLeaseSlot({ ...parts, viewerAccountId: 'acct-b' }));
  assert.notEqual(viewerA, checkLeaseSlot({ ...parts, viewerAccountId: 'acct-a', projectKey: 'AUX' }));
  assert.notEqual(viewerA, checkLeaseSlot({ ...parts, viewerAccountId: 'acct-a', installationId: 'install-2' }));
});

test('budget: capacity is reserved before the statement runs and settled with what it cost', async (t) => {
  fakeIndexSql(t);
  const started = Date.parse('2026-11-21T10:00:00.000Z');
  const now = clock(started);
  const budget = createSqlBudget({ installationId: INSTALLATION, statementReserveMs: 1000, now });
  const accepted = await budget.charge(2, () => { now.advance(4000); });
  assert.equal(accepted.status, 'ok');
  const row = await ledger();
  assert.equal(row.execMinute, Math.floor(started / 60000));
  assert.equal(row.execMilliseconds, 4000 + SQL_LEDGER_RESERVE_MS);
  assert.equal(row.dmlStatements, 2 + LEDGER_STATEMENTS_PER_CHARGE);
  assert.equal((await budget.charge(1, () => { now.advance(1); })).status, 'ok');
  assert.equal((await ledger()).execMilliseconds, 4000 + 1 + 2 * SQL_LEDGER_RESERVE_MS);
  assert.deepEqual(budget.totals(), { statements: 3, batches: 2, milliseconds: 4001 });
  assert.ok(SQL_STATEMENT_RESERVE_MS > 0 && SQL_EXEC_BUDGET_MS_PER_MINUTE < 62500,
    'the reservation stops short of the platform ceiling');
});

test('budget: a refused charge runs nothing and a throwing charge is still paid for', async (t) => {
  fakeIndexSql(t);
  const started = Date.parse('2026-11-21T10:00:00.000Z');
  const now = clock(started);
  const budget = createSqlBudget({
    installationId: INSTALLATION,
    execBudgetMs: 3 * SQL_STATEMENT_RESERVE_MS + SQL_LEDGER_RESERVE_MS,
    now,
  });
  assert.equal((await budget.charge(3, () => {})).status, 'ok');
  const refused = await budget.charge(3, () => assert.fail('a refused charge must not execute anything'));
  assert.equal(refused.status, 'refused');
  assert.equal(refused.reason, 'SQL_ADMISSION');
  assert.equal((await ledger()).dmlStatements, 3 + LEDGER_STATEMENTS_PER_CHARGE);
  assert.equal((await budget.charge(1, () => assert.fail('a refused writer runs nothing more'))).status, 'refused-earlier');
  assert.equal(budget.refused().reason, 'SQL_ADMISSION');
  assert.ok(budget.refused().retryAfterMs >= 1000);
});

test('budget: a statement that throws is charged and the error reaches the writer', async (t) => {
  fakeIndexSql(t);
  const now = clock(Date.parse('2026-11-21T10:00:00.000Z'));
  const budget = createSqlBudget({ installationId: INSTALLATION, statementReserveMs: 1000, now });
  await assert.rejects(budget.charge(3, () => { now.advance(50); throw new Error('SQL_WRITE_FAILED'); }), /SQL_WRITE_FAILED/);
  const row = await ledger();
  assert.equal(row.dmlStatements, 3 + LEDGER_STATEMENTS_PER_CHARGE, 'a throwing call is not free');
  assert.equal(row.execMilliseconds, 50 + SQL_LEDGER_RESERVE_MS);
  assert.equal(budget.totals().statements, 3, 'the statement it paid for is counted once');
});

test('budget: the DML window counts the ledger statements too and refuses inside the second', async (t) => {
  fakeIndexSql(t);
  const now = clock(Date.parse('2026-11-21T10:00:00.500Z'));
  const budget = createSqlBudget({ installationId: INSTALLATION, dmlBudget: 12, now });
  assert.equal((await budget.charge(4, () => {})).status, 'ok');
  assert.equal((await budget.charge(4, () => {})).status, 'ok');
  assert.equal((await ledger()).dmlStatements, 12);
  assert.equal((await budget.charge(1, () => assert.fail('no statement runs after the window is full'))).status, 'refused');
  assert.equal((await ledger()).dmlStatements, 12, 'a refusal spends nothing');
  now.advance(1000);
  const after = createSqlBudget({ installationId: INSTALLATION, dmlBudget: 12, now });
  assert.equal((await after.charge(10, () => {})).status, 'ok');
  assert.equal((await ledger()).dmlStatements, 12);
  assert.ok(SQL_DML_BUDGET_STATEMENTS_PER_SECOND < 150, 'the reservation stops short of the platform rate');
});

test('budget: only a rolled window admits again and a settle never goes negative', async (t) => {
  fakeIndexSql(t);
  await store.ensureAdmissionSlot({ installationId: INSTALLATION });
  const started = Date.parse('2026-11-21T10:00:00.000Z');
  const minute = Math.floor(started / 60000);
  const second = Math.floor(started / 1000);
  const charge = (over) => store.reserveAdmissionBudget({
    installationId: INSTALLATION, minute, milliseconds: 50000, second, statements: 5,
    execBudgetMs: 40000, dmlBudget: 120, now: new Date(started).toISOString(), ...over,
  });
  assert.equal(await charge({}), true);
  assert.deepEqual(await chargedWindow(), [50000, 5]);
  assert.equal(await charge({}), false);
  assert.deepEqual(await chargedWindow(), [50000, 5]);
  assert.equal(await charge({ minute: minute + 1 }), true);
  assert.deepEqual(await chargedWindow(), [50000, 10]);
  assert.equal(await charge({ minute: minute + 2, second: second + 1 }), true);
  assert.deepEqual(await chargedWindow(), [50000, 5]);
  const settle = (over) => store.settleAdmissionBudget({
    installationId: INSTALLATION, deltaMs: -49000, minute: minute + 2,
    now: new Date(started).toISOString(), ...over,
  });
  assert.equal(await settle({}), true);
  assert.equal((await ledger()).execMilliseconds, 1000);
  assert.equal(await settle({ deltaMs: -999999 }), true);
  assert.equal((await ledger()).execMilliseconds, 0);
  assert.equal(await store.reserveAdmissionBudget({
    installationId: INSTALLATION, minute: minute + 2, milliseconds: 5000,
    second: second + 2, statements: 5, execBudgetMs: 40000, dmlBudget: 120,
    now: new Date(started).toISOString(),
  }), true);
  assert.equal(await settle({ minute: minute + 3 }), true);
  assert.equal((await ledger()).execMilliseconds, 5000, 'a stale refund changes nothing');
});

test('budget: a settlement can only touch the bucket its own reservation filled', async (t) => {
  fakeIndexSql(t);
  await store.ensureAdmissionSlot({ installationId: INSTALLATION });
  const at = new Date('2026-11-21T10:00:00.000Z');
  const now = at.toISOString();
  const minute = Math.floor(at.getTime() / 60000);
  const second = Math.floor(at.getTime() / 1000);
  const reserve = (over) => store.reserveAdmissionBudget({
    installationId: INSTALLATION, minute, milliseconds: 270, second, statements: 3,
    execBudgetMs: 55000, dmlBudget: 120, now, ...over,
  });
  const settle = (over) => store.settleAdmissionBudget({
    installationId: INSTALLATION, deltaMs: -269, minute, now, ...over,
  });
  assert.equal(await reserve({}), true);
  assert.equal((await ledger()).execMilliseconds, 270);
  assert.equal(await reserve({ minute: minute + 1, milliseconds: 55000 }), true);
  assert.equal((await ledger()).execMilliseconds, 55000, 'the rolled window is exactly full');
  assert.equal(await settle({}), true);
  assert.equal((await ledger()).execMilliseconds, 55000,
    'a refund for a bucket that has rolled over changes nothing');
  assert.equal(await settle({ deltaMs: -250 }), true);
  assert.equal((await ledger()).execMilliseconds, 55000, 'nor does a second completion');
  assert.equal(await reserve({ minute: minute + 1, milliseconds: 1 }), false,
    'and the full window still refuses');
  assert.equal(await settle({ minute: minute + 1, deltaMs: -55000 }), true);
  assert.equal((await ledger()).execMilliseconds, 0);
  assert.equal(await settle({ minute: minute + 1, deltaMs: -55000 }), true);
  assert.equal((await ledger()).execMilliseconds, 0, 'a refund never goes negative');
});

test('budget: the reservation is what this writer measured a statement to cost', async (t) => {
  fakeIndexSql(t);
  await store.ensureAdmissionSlot({ installationId: INSTALLATION });
  const started = Date.parse('2026-11-21T10:00:00.000Z');
  const now = clock(started);
  const minute = Math.floor(started / 60000);
  const second = Math.floor(started / 1000);
  const budget = createSqlBudget({ installationId: INSTALLATION, now });
  const slow = () => budget.charge(1, () => { now.advance(5000); });
  assert.equal((await slow()).status, 'ok');
  assert.equal((await ledger()).execMilliseconds, 5000 + SQL_LEDGER_RESERVE_MS);
  assert.equal(await store.reserveAdmissionBudget({
    installationId: INSTALLATION, minute, milliseconds: 48980, second, statements: 0,
    execBudgetMs: SQL_EXEC_BUDGET_MS_PER_MINUTE, dmlBudget: 120, now: new Date(started).toISOString(),
  }), true);
  assert.equal((await ledger()).execMilliseconds, 54000, 'the probe starting point');
  const refused = await slow();
  assert.equal(refused.status, 'refused');
  assert.equal(refused.reason, 'SQL_ADMISSION');
  assert.equal((await ledger()).execMilliseconds, 54000, 'a refused statement adds nothing');
  assert.equal((await budget.charge(1, () => assert.fail('the writer stops on its first refusal'))).status, 'refused-earlier');
  const one = clock(Date.parse('2026-11-21T11:00:00.000Z'));
  const perStatement = createSqlBudget({
    installationId: INSTALLATION, statementReserveMs: 1000, execBudgetMs: 2040, now: one,
  });
  assert.equal((await perStatement.charge(1, () => { one.advance(1000); })).status, 'ok');
  assert.equal((await ledger()).execMilliseconds, 1020, 'one statement at this estimate costs one estimate');
  assert.equal((await perStatement.charge(2, () => assert.fail('two statements do not fit in the room for one'))).status, 'refused');
  const previous = process.env[statementEstimateEnvKey];
  try {
    process.env[statementEstimateEnvKey] = '1200';
    assert.equal(configuredStatementReserveMs(), 1200);
    assert.equal(configuredStatementReserveMs('0'), SQL_STATEMENT_RESERVE_MS, 'a nonsense value cannot close the window');
    assert.equal(configuredStatementReserveMs(''), SQL_STATEMENT_RESERVE_MS);
  } finally {
    if (previous === undefined) delete process.env[statementEstimateEnvKey];
    else process.env[statementEstimateEnvKey] = previous;
  }
});

test('budget: a platform rate-limit error is settled, reported as its own reason, and stops the writer', async (t) => {
  fakeIndexSql(t);
  const now = clock(Date.parse('2026-11-21T10:00:00.000Z'));
  const logs = [];
  const budget = createSqlBudget({ installationId: INSTALLATION, now, log: (line) => logs.push(line) });
  const timedOut = Object.assign(new Error('The provided query took more than 2 seconds to execute.'), { code: 'QUERY_TIMED_OUT' });
  const result = await budget.charge(1, () => { now.advance(3000); throw timedOut; });
  assert.equal(result.status, 'refused');
  assert.equal(result.reason, 'SQL_RATE_LIMIT', 'the platform saying no is not the estimate saying no');
  assert.equal(result.retryAfterMs >= 1000, true);
  const row = await ledger();
  assert.equal(row.dmlStatements, 1 + LEDGER_STATEMENTS_PER_CHARGE, 'the statement that hit the limit is paid for');
  assert.equal(row.execMilliseconds, 3000 + SQL_LEDGER_RESERVE_MS, 'settled with what it cost, then refused');
  assert.equal((await budget.charge(1, () => assert.fail('the writer stops at the limit'))).status, 'refused-earlier');
  assert.ok(logs.some((line) => line.action === 'sql-rate-limited'));
  assert.ok(isSqlRateLimitError(timedOut));
  assert.ok(isSqlRateLimitError(Object.assign(new Error('too many requests'), { responseDetails: { status: 429 } })));
  assert.ok(isSqlRateLimitError(Object.assign(new Error('SQL_EXECUTION_ERROR'), {
    code: 'SQL_EXECUTION_ERROR', debug: { sqlMessage: 'DML requests per second exceeded the install quota' },
  })), 'a TiDB quota message inside an execution error is the same signal');
  assert.equal(isSqlRateLimitError(new Error('syntax error near GROUP BY')), false, 'a broken query is not a rate limit');
  assert.equal(isSqlRateLimitError(Object.assign(new Error('no such table'), { code: 'SQL_EXECUTION_ERROR' })), false,
    'nor is any other execution error');
  assert.equal(isSqlRateLimitError(null), false);
});

test('budget: a throttle on the ledger bookkeeping refuses instead of throwing', async (t) => {
  const throttled = [];
  let armed = null;
  const throttle = () => Object.assign(new Error('too many requests'), { responseDetails: { status: 429 } });
  const db = fakeIndexSql(t, {
    fail: (query) => {
      const branch = (query.startsWith('INSERT INTO expertise_sql_admission') && 'slot')
        || (query.includes('SET exec_milliseconds = IF(exec_minute') && 'reserve')
        || (query.includes('SET exec_milliseconds = CASE WHEN') && 'settle');
      if (!branch || branch !== armed) return null;
      throttled.push(branch);
      return throttle();
    },
  });
  const cases = [
    { branch: 'slot', minute: 0, ran: 0 },
    { branch: 'reserve', minute: 1, ran: 0 },
    { branch: 'settle', minute: 2, ran: 1 },
  ];
  for (const { branch, minute, ran } of cases) {
    armed = branch;
    const now = clock(Date.parse('2026-11-21T10:00:00.000Z') + minute * 60000);
    const logs = [];
    const budget = createSqlBudget({ installationId: INSTALLATION, now, log: (line) => logs.push(line) });
    let actuallyRan = 0;
    let thrown = null;
    let result = null;
    try {
      result = await budget.charge(1, () => { actuallyRan += 1; });
    } catch (error) {
      thrown = error;
    }
    assert.equal(thrown, null, `a ${branch} throttle reaches the writer as a status, not an exception`);
    assert.equal(result.status, 'refused');
    assert.equal(result.reason, 'SQL_RATE_LIMIT', `${branch}: the platform saying no is its own reason`);
    assert.equal(result.retryAfterMs >= 1000, true, `${branch}: and it names a window to wait for`);
    assert.equal(actuallyRan, ran, `${branch}: the data statement runs only once it is paid for`);
    assert.equal(budget.totals().statements, ran, `${branch}: nothing unbilled is counted as sent`);
    assert.ok(logs.some((line) => line.action === 'sql-rate-limited' && line.code === `SQL_LEDGER_${branch.toUpperCase()}`),
      `${branch}: and the refusal is logged with the statement that caused it`);
    assert.equal((await budget.charge(1, () => assert.fail(`${branch}: the writer stops at the limit`))).status, 'refused-earlier');
  }
  armed = null;
  assert.deepEqual(throttled, ['slot', 'reserve', 'settle'], 'each branch was the one that throttled');
  const row = await ledger();
  assert.equal(row.execMilliseconds, SQL_LEDGER_RESERVE_MS + SQL_STATEMENT_RESERVE_MS,
    'only the charge that reached its statement pays a window');
  assert.equal(row.dmlStatements, 1 + LEDGER_STATEMENTS_PER_CHARGE);
  assert.equal(selectAll(db, 'expertise_sql_admission').filter((r) => r.slot_key === '').length, 1);
  const after = createSqlBudget({ installationId: INSTALLATION, now: clock(Date.parse('2026-11-21T11:00:00.000Z')) });
  assert.equal((await after.charge(1, () => 'done')).status, 'ok');
});

test('budget: two interleaved writers together stay under both platform limits', async (t) => {
  fakeIndexSql(t);
  const now = clock(Date.parse('2026-11-21T10:00:00.000Z'));
  const pass = createSqlBudget({ installationId: INSTALLATION, now });
  const rebuild = createSqlBudget({ installationId: INSTALLATION, now });
  let ran = 0;
  let refusedWhileRunning = 0;
  let refusedBeforeRunning = 0;
  for (let index = 0; index < 500; index += 1) {
    const writer = index % 2 ? pass : rebuild;
    const result = await writer.charge(1, () => { ran += 1; now.advance(150); });
    if (result.status === 'refused') refusedWhileRunning += 1;
    if (result.status === 'refused-earlier') refusedBeforeRunning += 1;
    const row = await ledger();
    assert.ok(row.execMilliseconds <= SQL_EXEC_BUDGET_MS_PER_MINUTE + SQL_STATEMENT_RESERVE_MS,
      'exec-seconds stay under the reservation plus the one statement it admitted');
    assert.ok(row.execMilliseconds <= 62500, 'exec-seconds stay under the platform ceiling');
    assert.ok(row.dmlStatements <= SQL_DML_BUDGET_STATEMENTS_PER_SECOND, 'DML per second stays under the reservation');
    assert.ok(row.dmlStatements <= 150, 'DML per second stays under the platform rate');
  }
  assert.ok(refusedWhileRunning + refusedBeforeRunning > 0, 'the shared window actually stops the writers');
  assert.equal(ran + refusedBeforeRunning + refusedWhileRunning, 500, 'every charge is accounted for');
  assert.ok(refusedWhileRunning <= 2, 'each writer is told once that the window closed');
  assert.ok(refusedBeforeRunning > 0, 'and then stops instead of grinding against a closed window');
  assert.equal(ran, pass.totals().statements + rebuild.totals().statements, 'every statement that ran was charged');
});

test('rebuild: one admission per hour measured from the last one, not the clock hour', async (t) => {
  fakeIndexSql(t);
  const boundary = Date.parse('2026-11-21T09:59:59.999Z');
  const now = clock(boundary);
  assert.equal(await claimRebuildAdmission({ installationId: INSTALLATION, now }), true);
  now.advance(1);
  assert.equal(await claimRebuildAdmission({ installationId: INSTALLATION, now }), false,
    'one millisecond later crosses the clock hour but not the window');
  now.advance(REBUILD_WINDOW_MS - 1);
  assert.equal(await claimRebuildAdmission({ installationId: INSTALLATION, now }), true,
    'exactly one hour after the last admission admits again');
  const row = await ledger();
  assert.equal(row.rebuildLastAdmittedAt, boundary + REBUILD_WINDOW_MS);
  const both = await Promise.all([
    claimRebuildAdmission({ installationId: INSTALLATION, now }),
    claimRebuildAdmission({ installationId: INSTALLATION, now }),
  ]);
  assert.deepEqual(both, [false, false]);
  assert.equal(await claimRebuildAdmission({ installationId: 'install-2', now }), true);
});
