import test from 'node:test';
import assert from 'node:assert/strict';
import { fakeIndexSql, selectAll } from './index-sqlite-fake.js';
import { ACTOR, CLOUD, CREATED_AT, INSTALLATION, ISSUE_KEY, PROJECT, emptySite, unmigrated } from './index-migration-fixture.js';
import { indexCreatedIssueFromTrigger } from './expertiseIndex.js';

test('created trigger: the trigger migrates before it writes topics', async (t) => {
  const db = await unmigrated(t);
  emptySite(t);
  const logs = [];
  const result = await indexCreatedIssueFromTrigger(
    { issue: { key: ISSUE_KEY, fields: { created: CREATED_AT, project: { key: PROJECT }, labels: ['korca-topic-webhooks'] } }, authorAccountId: ACTOR },
    { installContext: INSTALLATION, cloudId: CLOUD },
    { now: () => Date.now(), log: (entry) => logs.push(entry) },
  );
  assert.equal(db.__calls.migrations, 1, 'the trigger awaited runProductMigrations');
  assert.equal(db.__calls.order[0].kind, 'migrations', 'before the generation bump');
  assert.equal(result.status, 'ok', `the write went through, got ${JSON.stringify({ result, logs })}`);
  assert.deepEqual(selectAll(db, 'expertise_topics').map((row) => row.label), ['korca-topic-webhooks']);
});
