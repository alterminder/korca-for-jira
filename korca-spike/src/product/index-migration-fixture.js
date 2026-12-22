import assert from 'node:assert/strict';
import api from '@forge/api';
import * as store from './store.js';
import { armDeferredMigrations, fakeIndexSql } from './index-sqlite-fake.js';
import { defaultSettings } from './settings.js';

export const INSTALLATION = 'install-1';
export const CLOUD = 'cloud-1';
export const PROJECT = 'KORCA';
export const ACTOR = 'acct-a';
export const ISSUE_KEY = 'KORCA-0001';
export const ISSUE_ID = '10073';
export const CREATED_AT = '2026-10-05T08:00:00.000Z';
export const RESOLVED_AT = '2026-11-20T08:00:00.000Z';
export const jiraOnly = { ...defaultSettings(), pullRequestsEnabled: false, confluenceEnabled: false };

export async function unmigrated(t) {
  const db = fakeIndexSql(t, { deferMigrations: true });
  armDeferredMigrations(t, db);
  await assert.rejects(store.runProductMigrations(), /MIGRATIONS_CACHED_PASS_CLEARED/);
  return db;
}

export function emptySite(t) {
  const ok = (value) => ({ ok: true, status: 200, json: async () => value });
  const respond = (path, options) => {
    const url = new URL(path.value ?? path, 'https://korca.atlassian.net');
    if (url.pathname === '/rest/api/3/mypermissions') {
      return ok({ permissions: { ADMINISTER: { havePermission: true, name: 'Administer Jira' } } });
    }
    if (url.pathname === '/rest/api/3/status') {
      return ok([{ id: '21', name: 'In Progress', statusCategory: { key: 'inprogress' } },
        { id: '31', name: 'Done', statusCategory: { key: 'done' } }]);
    }
    if (url.pathname === '/rest/api/3/search/jql') {
      assert.match(JSON.parse(options.body).jql, /statusCategory = Done/, 'the discovery query only asks for Done issues');
      return ok({ issues: [], isLast: true });
    }
    if (url.pathname === `/rest/api/3/issue/${ISSUE_KEY}`) {
      return ok({ id: ISSUE_ID, key: ISSUE_KEY, fields: { summary: 'Handle', labels: ['korca-topic-webhooks'], created: CREATED_AT, updated: RESOLVED_AT, issuelinks: [] } });
    }
    if (url.pathname === `/rest/api/3/issue/${ISSUE_KEY}/changelog`) {
      return ok({ values: [{ id: `cl-${ISSUE_KEY}`, created: RESOLVED_AT, author: { accountId: ACTOR },
        items: [{ field: 'status', fieldId: 'status', from: '21', to: '31' }] }], isLast: true });
    }
    throw new Error(`unexpected Jira read ${url.pathname}`);
  };
  const client = {
    requestJira: async (path, options) => respond(path, options),
    requestConfluence: async () => { throw new Error('unexpected Confluence read'); },
    requestTeamworkGraph: async () => { throw new Error('unexpected Graph read'); },
  };
  t.mock.method(api, 'asApp', () => client);
  t.mock.method(api, 'asUser', () => client);
}
