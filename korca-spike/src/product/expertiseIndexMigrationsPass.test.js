import test from 'node:test';
import assert from 'node:assert/strict';
import { fakeIndexSql, selectAll } from './index-sqlite-fake.js';
import { CLOUD, INSTALLATION, PROJECT, emptySite, jiraOnly, unmigrated } from './index-migration-fixture.js';
import { runIndexPass } from './expertiseIndex.js';
import { indexLeaseSlot } from './sqlAdmission.js';

test('pass: the consumer migrates before it claims a lease', async (t) => {
  const db = await unmigrated(t);
  emptySite(t);
  const result = await runIndexPass({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    settings: jiraOnly, now: () => Date.now(), log: () => {},
  });
  assert.equal(db.__calls.migrations, 1, 'the pass awaited runProductMigrations');
  assert.equal(db.__calls.order[0].kind, 'migrations', 'before the lease claim and the state read');
  assert.equal(result.reason, 'STATE_NOT_FOUND');
  assert.deepEqual(selectAll(db, 'expertise_sql_admission').map((row) => row.slot_key).sort(),
    ['', indexLeaseSlot(INSTALLATION, PROJECT)], 'both admission rows were really written');
});
