import test from 'node:test';
import assert from 'node:assert/strict';
import { countRows, fakeIndexSql, selectAll } from './index-sqlite-fake.js';
import { ACTOR, CLOUD, INSTALLATION, ISSUE_ID, ISSUE_KEY, PROJECT, RESOLVED_AT, emptySite, jiraOnly, unmigrated } from './index-migration-fixture.js';
import { indexResolutionFromEvent } from './expertiseIndex.js';

test('resolution event: the Done writer migrates before it bumps the generation', async (t) => {
  const db = await unmigrated(t);
  emptySite(t);
  const result = await indexResolutionFromEvent({
    installationId: INSTALLATION, cloudId: CLOUD, projectKey: PROJECT,
    issueId: ISSUE_ID, issueKey: ISSUE_KEY, resolvedAt: RESOLVED_AT, actorAccountId: ACTOR,
    settings: jiraOnly, now: () => Date.now(), log: () => {},
  });
  assert.equal(db.__calls.migrations, 1, 'the writer awaited runProductMigrations');
  assert.equal(db.__calls.order[0].kind, 'migrations', 'before the bump that opens the write');
  assert.equal(result.counted, true);
  assert.deepEqual(selectAll(db, 'expertise_evidence').map((row) => [row.issue_key, row.account_id]), [[ISSUE_KEY, ACTOR]]);
  assert.equal(countRows(db, 'expertise_index_issues'), 1, 'the same write records the issue visit');
});
