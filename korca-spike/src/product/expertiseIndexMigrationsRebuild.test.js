import test from 'node:test';
import assert from 'node:assert/strict';
import { Queue } from '@forge/events';
import { fakeIndexSql, selectAll } from './index-sqlite-fake.js';
import { ACTOR, CLOUD, INSTALLATION, PROJECT, emptySite, unmigrated } from './index-migration-fixture.js';
import { rebuildExpertiseIndex } from './expertiseIndex.js';

test('rebuild: the resolver migrates before it registers the project', async (t) => {
  const db = await unmigrated(t);
  emptySite(t);
  const pushes = [];
  t.mock.method(Queue.prototype, 'push', async (event) => { pushes.push(event); return { id: 'push-1' }; });
  const result = await rebuildExpertiseIndex({
    viewer: { accountId: ACTOR, installationId: INSTALLATION, cloudId: CLOUD }, projectKey: PROJECT,
  });
  assert.equal(db.__calls.order[0].kind, 'migrations', 'the state table exists before the ensure write');
  assert.deepEqual(result, { ok: true, queued: true, code: 'QUEUED' });
  assert.deepEqual(selectAll(db, 'expertise_index_state').map((row) => row.project_key), [PROJECT]);
  assert.equal(pushes.length, 1);
});
