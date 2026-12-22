import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import api from '@forge/api';
import sql, { migrationRunner } from '@forge/sql';
import {
  defaultSettings, effectiveAreaList, MAX_AREAS, MAX_SPACE_KEYS, normaliseAreaName, normaliseSettings,
  parseAreaList, parseSpaceKeys, sourcesLine, unavailableSettings,
} from './settings.js';
import { loadSettings, loadSettingsRow, saveSettings } from './store.js';
import { listSpacesForAdmin, readAdminSettings, readMapSettings, saveAdminSettings, validatedSettings } from './adminSettings.js';

api.asUser = api.default.asUser;
sql.prepare = sql.default.prepare;

test('settings: defaults equal today\'s benchmarked behaviour (every source on, all spaces)', () => {
  assert.deepEqual(defaultSettings(), {
    pullRequestsEnabled: true, confluenceEnabled: true, confluenceSpaces: [], areas: [], autoAnalyseEnabled: true,
  });
  assert.deepEqual(normaliseSettings(undefined), defaultSettings());
  assert.deepEqual(normaliseSettings(null), defaultSettings());
  assert.deepEqual(normaliseSettings({}), defaultSettings());
});

test('settings: only an explicit Boolean false disables a source', () => {
  assert.equal(normaliseSettings({ pullRequestsEnabled: 'false' }).pullRequestsEnabled, true);
  assert.equal(normaliseSettings({ confluenceEnabled: 0 }).confluenceEnabled, true);
  assert.equal(normaliseSettings({ autoAnalyseEnabled: null }).autoAnalyseEnabled, true);
  assert.equal(normaliseSettings({ pullRequestsEnabled: false }).pullRequestsEnabled, false);
  assert.equal(normaliseSettings({ confluenceEnabled: false }).confluenceEnabled, false);
  assert.equal(normaliseSettings({ autoAnalyseEnabled: false }).autoAnalyseEnabled, false);
});

test('settings: space keys are trimmed, uppercased, validated, deduped and capped', () => {
  const s = normaliseSettings({ confluenceSpaces: [' korcadocs ', 'KORCADOCS', 'dev2', 'bad key!', ''] });
  assert.deepEqual(s.confluenceSpaces, ['KORCADOCS', 'DEV2']);
  const many = Array.from({ length: MAX_SPACE_KEYS + 10 }, (_, i) => `S${i}`);
  assert.equal(normaliseSettings({ confluenceSpaces: many }).confluenceSpaces.length, MAX_SPACE_KEYS);
  assert.deepEqual(normaliseSettings({ confluenceSpaces: 'not-an-array' }).confluenceSpaces, []);
});

test('settings: parseSpaceKeys reports invalid tokens so the page can refuse the save', () => {
  assert.deepEqual(parseSpaceKeys('KORCADOCS, dev2 , bad key!'), { keys: ['KORCADOCS', 'DEV2'], invalid: ['bad key!'] });
  assert.deepEqual(parseSpaceKeys(''), { keys: [], invalid: [] });
  assert.deepEqual(parseSpaceKeys('a,b,a'), { keys: ['A', 'B'], invalid: [] });
});

test('settings: the sources line names exactly the enabled sources', () => {
  assert.equal(sourcesLine(), 'Sources: Jira · Pull requests · Confluence');
  assert.equal(sourcesLine(defaultSettings()), 'Sources: Jira · Pull requests · Confluence');
  assert.equal(sourcesLine({ ...defaultSettings(), pullRequestsEnabled: false }), 'Sources: Jira · Confluence');
  assert.equal(sourcesLine({ ...defaultSettings(), confluenceEnabled: false }), 'Sources: Jira · Pull requests');
  assert.equal(sourcesLine({ ...defaultSettings(), pullRequestsEnabled: false, confluenceEnabled: false }), 'Sources: Jira');
  assert.equal(sourcesLine({ ...defaultSettings(), confluenceSpaces: ['KORCADOCS'] }), 'Sources: Jira · Pull requests · Confluence (KORCADOCS)');
  assert.equal(sourcesLine({ ...defaultSettings(), confluenceSpaces: ['KORCADOCS', 'DEV2'] }), 'Sources: Jira · Pull requests · Confluence (KORCADOCS, DEV2)');
  assert.equal(sourcesLine(unavailableSettings()), 'Korca settings could not be read; showing Jira evidence only.');
});

test('settings: a failed read fails closed on every source and auto-analysis, and the flag is never stored', () => {
  assert.deepEqual(unavailableSettings(), {
    pullRequestsEnabled: false, confluenceEnabled: false, confluenceSpaces: [], areas: [],
    autoAnalyseEnabled: false, settingsUnavailable: true,
  });
  assert.deepEqual(normaliseSettings(unavailableSettings()), {
    ...defaultSettings(), pullRequestsEnabled: false, confluenceEnabled: false, autoAnalyseEnabled: false,
  });
});

function settingsSql(t) {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE korca_settings (
    installation_id TEXT PRIMARY KEY, settings_json TEXT NOT NULL,
    updated_by TEXT NOT NULL, updated_at TEXT NOT NULL
  )`);
  t.after(() => db.close());
  t.mock.method(sql, 'prepare', (statement) => ({
    bindParams: (...params) => ({ execute: async () => {
      const query = db.prepare(statement.replace('ON DUPLICATE KEY UPDATE', 'ON CONFLICT DO UPDATE SET'));
      if (statement.trim().startsWith('SELECT')) return { rows: query.all(...params) };
      query.run(...params);
      return { rows: { affectedRows: 1 } };
    } }),
  }));
  return db;
}

test('store: save then load round-trips the settings and the admin metadata', async (t) => {
  settingsSql(t);
  const settings = { pullRequestsEnabled: false, confluenceEnabled: true, confluenceSpaces: ['KORCADOCS'], areas: [], autoAnalyseEnabled: false };
  const updatedAt = await saveSettings('install-1', settings, 'admin-1');
  const row = await loadSettingsRow('install-1');
  assert.deepEqual(row.settings, settings);
  assert.equal(row.updatedBy, 'admin-1');
  assert.equal(row.updatedAt, updatedAt);
  assert.deepEqual(await loadSettings('install-1'), settings);
});

test('store: a second save upserts the same installation row (one row per installation)', async (t) => {
  const db = settingsSql(t);
  await saveSettings('install-1', { pullRequestsEnabled: false }, 'admin-1');
  await saveSettings('install-1', { confluenceEnabled: false }, 'admin-2');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM korca_settings').get().n, 1);
  const row = await loadSettingsRow('install-1');
  assert.equal(row.settings.pullRequestsEnabled, true);
  assert.equal(row.settings.confluenceEnabled, false);
  assert.equal(row.updatedBy, 'admin-2');
});

test('store: a missing row and a missing installation both yield defaults', async (t) => {
  settingsSql(t);
  assert.equal(await loadSettingsRow('install-1'), null);
  assert.deepEqual(await loadSettings('install-1'), defaultSettings());
  assert.deepEqual(await loadSettings(undefined), defaultSettings());
  assert.deepEqual(await loadSettings(''), defaultSettings());
});

test('store: a read failure fails closed (never defaults) and logs a code only', async (t) => {
  const logs = [];
  t.mock.method(console, 'log', (...args) => logs.push(args));
  t.mock.method(sql, 'prepare', () => { throw new Error('sql down with secret detail'); });
  assert.deepEqual(await loadSettings('install-1'), unavailableSettings());
  assert.deepEqual(logs, [['KORCA_SETTINGS_READ', JSON.stringify({ code: 'read-failed' })]]);
  await assert.rejects(loadSettingsRow('install-1'), /sql down/);
});

test('map settings: an admin gets the editable payload with editor metadata', async (t) => {
  adminApi(t, { admin: true });
  settingsSql(t);
  t.mock.method(migrationRunner, 'run', async () => []);
  const payload = { ...defaultSettings(), pullRequestsEnabled: false };
  await saveAdminSettings(context, payload);
  const read = await readMapSettings(context);
  assert.equal(read.state, 'ok');
  assert.equal(read.admin, true);
  assert.deepEqual(read.settings, payload);
  assert.equal(read.updatedBy, 'admin-1');
});

test('map settings: a non-admin gets the current settings read-only, with no editor metadata', async (t) => {
  settingsSql(t);
  await saveSettings('install-1', { ...defaultSettings(), confluenceEnabled: false, confluenceSpaces: ['KORCADOCS'] }, 'admin-1');
  adminApi(t, { admin: false });
  t.mock.method(migrationRunner, 'run', async () => []);
  const read = await readMapSettings(context);
  assert.equal(read.state, 'ok');
  assert.equal(read.admin, false);
  assert.equal(read.settings.confluenceEnabled, false);
  assert.deepEqual(read.settings.confluenceSpaces, ['KORCADOCS']);
  assert.equal(read.sources, 'Sources: Jira \u00b7 Pull requests', 'a disabled source never appears in the viewer sources line');
  assert.equal(read.updatedBy, undefined, 'who changed settings is the admin page\'s business, not the viewer popup\'s');
  assert.equal(read.updatedAt, undefined);
});

test('map settings: a non-admin save is still refused by the unchanged save resolver', async (t) => {
  adminApi(t, { admin: false });
  const db = settingsSql(t);
  t.mock.method(migrationRunner, 'run', async () => []);
  const result = await saveAdminSettings(context, { ...defaultSettings(), pullRequestsEnabled: false });
  assert.equal(result.state, 'forbidden');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM korca_settings').get().n, 0);
});

test('map settings: a failed permission read yields the read-only shape, never an editable one', async (t) => {
  t.mock.method(api, 'asUser', () => ({ requestJira: async () => ({ ok: false }) }));
  settingsSql(t);
  t.mock.method(migrationRunner, 'run', async () => []);
  const read = await readMapSettings(context);
  assert.equal(read.state, 'ok');
  assert.equal(read.admin, false, 'fail closed: an unproven caller never gets the editor');
});

test('map settings: an invalid context yields no data at all', async () => {
  assert.equal((await readMapSettings({})).state, 'unavailable');
  assert.equal((await readMapSettings(null)).state, 'unavailable');
});

test('map settings: the popup save validation is the admin page\'s own rule (one exported helper)', () => {
  assert.deepEqual(validatedSettings({ ...defaultSettings(), confluenceSpaces: ['KORCADOCS'], areas: ['Backend'] }),
    { ...defaultSettings(), confluenceSpaces: ['KORCADOCS'], areas: ['Backend'] });
  assert.equal(validatedSettings({ ...defaultSettings(), pullRequestsEnabled: 'no' }), null);
  assert.equal(validatedSettings({ ...defaultSettings(), confluenceSpaces: ['bad key!'] }), null);
  assert.equal(validatedSettings({ ...defaultSettings(), confluenceSpaces: ['A', 'A'] }), null);
  assert.equal(validatedSettings({ ...defaultSettings(), areas: ['Other'] }), null);
  assert.equal(validatedSettings({ ...defaultSettings(), areas: ['a,b'] }), null);
  assert.equal(validatedSettings(null), null);
});

const context = { accountId: 'admin-1', installContext: 'install-1' };

function adminApi(t, { admin = true, spaces } = {}) {
  const calls = { jira: 0, confluence: 0 };
  t.mock.method(api, 'asUser', (...args) => {
    assert.ok(args.length === 0 || (args.length === 1 && typeof args[0] === 'string' && args[0]),
      'api.asUser is only ever called ambiently or for one named viewer');
    return {
      requestJira: async (path) => {
        calls.jira += 1;
        assert.match(path.value, /^\/rest\/api\/3\/mypermissions\?permissions=ADMINISTER$/);
        if (!admin) return { ok: true, json: async () => ({ permissions: { ADMINISTER: { havePermission: false } } }) };
        return { ok: true, json: async () => ({ permissions: { ADMINISTER: { havePermission: true } } }) };
      },
      requestConfluence: async (path) => {
        calls.confluence += 1;
        const url = new URL(path.value, 'https://korca.atlassian.net');
        assert.equal(url.pathname, '/wiki/rest/api/search');
        assert.equal(url.searchParams.get('cql'), 'type = space');
        assert.equal(url.searchParams.get('limit'), '100');
        if (!spaces) return { ok: false };
        return { ok: true, json: async () => spaces };
      },
    };
  });
  return calls;
}

test('admin: a non-admin is denied on read with 403 semantics and no data', async (t) => {
  adminApi(t, { admin: false });
  t.mock.method(migrationRunner, 'run', async () => []);
  const result = await readAdminSettings(context);
  assert.equal(result.state, 'forbidden');
  assert.equal(result.settings, undefined);
});

test('admin: a non-admin is denied on save and nothing is written', async (t) => {
  adminApi(t, { admin: false });
  const db = settingsSql(t);
  t.mock.method(migrationRunner, 'run', async () => []);
  const result = await saveAdminSettings(context, { ...defaultSettings(), pullRequestsEnabled: false });
  assert.equal(result.state, 'forbidden');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM korca_settings').get().n, 0);
});

test('admin: a failed mypermissions read denies (fail closed), never defaults', async (t) => {
  t.mock.method(api, 'asUser', () => ({ requestJira: async () => ({ ok: false }) }));
  t.mock.method(migrationRunner, 'run', async () => []);
  assert.equal((await readAdminSettings(context)).state, 'forbidden');
  assert.equal((await saveAdminSettings(context, defaultSettings())).state, 'forbidden');
});

test('admin: an admin save then read round-trips through the resolver context', async (t) => {
  adminApi(t, { admin: true });
  settingsSql(t);
  t.mock.method(migrationRunner, 'run', async () => []);
  const payload = { pullRequestsEnabled: false, confluenceEnabled: true, confluenceSpaces: ['KORCADOCS'], areas: [], autoAnalyseEnabled: true };
  const saved = await saveAdminSettings(context, payload);
  assert.equal(saved.state, 'ok');
  assert.equal(saved.updatedBy, 'admin-1');
  assert.deepEqual(saved.settings, payload);
  const read = await readAdminSettings(context);
  assert.equal(read.state, 'ok');
  assert.deepEqual(read.settings, payload);
  assert.equal(read.updatedBy, 'admin-1');
  assert.equal(read.updatedAt, saved.updatedAt);
});

test('admin: a fresh installation reads defaults with no metadata', async (t) => {
  adminApi(t, { admin: true });
  settingsSql(t);
  t.mock.method(migrationRunner, 'run', async () => []);
  const read = await readAdminSettings(context);
  assert.equal(read.state, 'ok');
  assert.deepEqual(read.settings, defaultSettings());
  assert.equal(read.updatedBy, null);
  assert.equal(read.updatedAt, null);
});

test('admin: an invalid payload is refused, never guessed', async (t) => {
  adminApi(t, { admin: true });
  const db = settingsSql(t);
  t.mock.method(migrationRunner, 'run', async () => []);
  assert.equal((await saveAdminSettings(context, { ...defaultSettings(), pullRequestsEnabled: 'no' })).state, 'invalid');
  assert.equal((await saveAdminSettings(context, { ...defaultSettings(), confluenceSpaces: ['bad key!'] })).state, 'invalid');
  assert.equal((await saveAdminSettings(context, { ...defaultSettings(), confluenceSpaces: ['A', 'A'] })).state, 'invalid');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM korca_settings').get().n, 0);
});

test('admin: the space picker lists spaces via CQL type=space (no new scope)', async (t) => {
  const calls = adminApi(t, { admin: true, spaces: { results: [
    { space: { key: 'KORCADOCS', name: 'Korca Docs' } },
    { space: { key: 'DEV', name: 'Dev' } },
    { space: { key: 'KORCADOCS', name: 'duplicate' } },
  ] } });
  const result = await listSpacesForAdmin(context);
  assert.equal(result.state, 'ok');
  assert.deepEqual(result.spaces, [{ key: 'KORCADOCS', name: 'Korca Docs' }, { key: 'DEV', name: 'Dev' }]);
  assert.equal(result.truncated, false);
  assert.equal(calls.confluence, 1);
});

test('admin: an unsupported space search falls back to unavailable (Textfield), not an error', async (t) => {
  adminApi(t, { admin: true, spaces: null });
  assert.equal((await listSpacesForAdmin(context)).state, 'unavailable');
});

test('admin: a non-admin cannot list spaces', async (t) => {
  adminApi(t, { admin: false });
  assert.equal((await listSpacesForAdmin(context)).state, 'forbidden');
});

test('admin: an untrusted context (no accountId/installation) is unavailable, never trusted', async (t) => {
  adminApi(t, { admin: true });
  t.mock.method(migrationRunner, 'run', async () => []);
  assert.equal((await readAdminSettings({})).state, 'unavailable');
  assert.equal((await saveAdminSettings({ accountId: 'admin-1' }, defaultSettings())).state, 'unavailable');
});

test('settings: the area list defaults to the 8 software-team areas and normalises stored lists', () => {
  assert.deepEqual(effectiveAreaList(defaultSettings()),
    ['Backend', 'Frontend', 'Infrastructure', 'Data', 'Security', 'Quality', 'Support', 'Integrations']);
  assert.deepEqual(effectiveAreaList({ areas: ['Data', ' data ', 'Other', ''] }), ['Data'],
    'deduped case-insensitively, Other reserved, blanks dropped');
  assert.deepEqual(effectiveAreaList({ areas: ['Platform'] }), ['Platform']);
  assert.equal(normaliseSettings({ areas: ['A', 'a', 'B'] }).areas.length, 2);
  const many = Array.from({ length: MAX_AREAS + 5 }, (_, i) => `Area ${i}`);
  assert.equal(normaliseSettings({ areas: many }).areas.length, MAX_AREAS);
  assert.equal(normaliseAreaName('a\u0000b  c'), 'a b c');
  assert.equal(normaliseAreaName('Front, End'), '', 'a comma-bearing name is rejected, not rewritten');
});

test('settings: parseAreaList reports invalid tokens so the save is refused, never trimmed', () => {
  assert.deepEqual(parseAreaList('Backend, Data ,backend'), { areas: ['Backend', 'Data'], invalid: [] });
  assert.deepEqual(parseAreaList('Other, , Front End'), { areas: ['Front End'], invalid: ['Other'] });
  const over = Array.from({ length: MAX_AREAS + 2 }, (_, i) => `A${i}`).join(',');
  const parsed = parseAreaList(over);
  assert.equal(parsed.areas.length, MAX_AREAS);
  assert.equal(parsed.invalid.length, 2, 'over-cap tokens are reported, not silently dropped');
});

test('admin: the area list round-trips through save and read, and invalid lists are refused', async (t) => {
  adminApi(t, { admin: true });
  const db = settingsSql(t);
  t.mock.method(migrationRunner, 'run', async () => []);
  const saved = await saveAdminSettings(context, { ...defaultSettings(), areas: ['Backend', 'Platform'] });
  assert.equal(saved.state, 'ok');
  assert.deepEqual(saved.settings.areas, ['Backend', 'Platform']);
  assert.deepEqual((await readAdminSettings(context)).settings.areas, ['Backend', 'Platform']);
  for (const areas of [['Other'], ['A', 'a'], ['Front, End'], [' A'], Array.from({ length: MAX_AREAS + 1 }, (_, i) => `A${i}`)]) {
    assert.equal((await saveAdminSettings(context, { ...defaultSettings(), areas })).state, 'invalid', JSON.stringify(areas));
  }
  assert.deepEqual((await readAdminSettings(context)).settings.areas, ['Backend', 'Platform'], 'a refused save changed nothing');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM korca_settings').get().n, 1);
});
