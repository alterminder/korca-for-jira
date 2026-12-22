import test from 'node:test';
import assert from 'node:assert/strict';
import { Queue } from '@forge/events';
import { countRows, fakeIndexSql, selectAll } from './index-sqlite-fake.js';
import { ACTOR, CLOUD, CREATED_AT, INSTALLATION, PROJECT, emptySite, unmigrated } from './index-migration-fixture.js';
import { runScheduledIndexTick } from './expertiseIndex.js';

test('the index tables really are missing until the migration runner runs', async (t) => {
  const db = fakeIndexSql(t, { deferMigrations: true });
  assert.throws(() => db.prepare('SELECT * FROM expertise_index_state').all(), /no such table/);
  assert.deepEqual(db.__calls.order, []);
});

test('tick: the scheduled trigger migrates before it enumerates projects', async (t) => {
  const db = await unmigrated(t);
  emptySite(t);
  const pushes = [];
  t.mock.method(Queue.prototype, 'push', async (event) => { pushes.push(event); return { id: 'push-1' }; });
  const result = await runScheduledIndexTick({ now: () => Date.now(), log: () => {} });
  assert.equal(db.__calls.migrations, 1, 'the tick awaited runProductMigrations');
  assert.equal(db.__calls.order[0].kind, 'migrations', 'before its first statement');
  assert.deepEqual(result, { projects: 0, queued: 0 });
  assert.deepEqual(pushes, []);
});

test('tick: a pre-index installation has its scanned projects registered for backfill', async (t) => {
  const db = fakeIndexSql(t);
  emptySite(t);
  const pushes = [];
  t.mock.method(Queue.prototype, 'push', async (event) => { pushes.push(event); return { id: 'push-1' }; });
  const scan = (key, project) => db.prepare(`INSERT INTO expertise_scans
    (scan_key, installation_id, cloud_id, project_key, viewer_account_id, status, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?)`).run(key, INSTALLATION, CLOUD, project, ACTOR, 'ok', CREATED_AT, CREATED_AT);
  scan('scan-1', PROJECT);
  scan('scan-2', 'OTHER');
  scan('scan-3', 'OTHER');
  const result = await runScheduledIndexTick({ now: () => Date.now(), log: () => {} });
  assert.deepEqual(selectAll(db, 'expertise_index_state').map((row) => row.project_key).sort(), ['KORCA', 'OTHER'],
    'one index row per scanned project, whatever the number of scans');
  assert.deepEqual(result, { projects: 2, queued: 2 });
  assert.deepEqual(pushes.map((event) => event.body.projectKey).sort(), ['KORCA', 'OTHER']);
  const before = countRows(db, 'expertise_index_state');
  await runScheduledIndexTick({ now: () => Date.now(), log: () => {} });
  assert.equal(countRows(db, 'expertise_index_state'), before, 'a known project is not re-registered');
});

test('tick: registration reads the scans the viewer could see, not every row', async (t) => {
  const db = fakeIndexSql(t);
  emptySite(t);
  t.mock.method(Queue.prototype, 'push', async () => ({ id: 'push-1' }));
  db.prepare(`INSERT INTO expertise_scans
    (scan_key, installation_id, cloud_id, project_key, viewer_account_id, status, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?)`).run('scan-1', INSTALLATION, CLOUD, PROJECT, ACTOR, 'ok', CREATED_AT, CREATED_AT);
  await runScheduledIndexTick({ now: () => Date.now(), log: () => {} });
  const statements = db.__calls.statements.filter((text) => /expertise_scans/.test(text));
  assert.equal(statements.length, 1, 'one read per tick');
  assert.match(statements[0], /NOT EXISTS/, 'projects that already have an index row are not re-registered');
  assert.doesNotMatch(statements[0], /^\s*UPDATE/, 'registration never rewrites a row it did not create');
});
