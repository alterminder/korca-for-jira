import api, { route } from '@forge/api';
import {
  defaultSettings, MAX_AREAS, MAX_SPACE_KEYS, normaliseAreaName, normaliseSettings, parseAreaList, parseSpaceKeys,
  sourcesLine, SPACE_KEY,
} from './settings.js';
import { loadSettingsRow, runProductMigrations, saveSettings } from './store.js';

const ACCOUNT_ID = /^(?!-1$)[A-Za-z0-9:._-]{1,128}$/;

const MAX_SPACE_LIST = 100;

function forbidden() {
  return Object.assign(new Error('FORBIDDEN'), { status: 403 });
}

function adminContext(context) {
  const accountId = context?.accountId;
  const installationId = context?.installContext;
  if (typeof accountId !== 'string' || !ACCOUNT_ID.test(accountId)
    || typeof installationId !== 'string' || !installationId) {
    throw new Error('UNAVAILABLE');
  }
  return { accountId, installationId };
}

async function requireJiraAdmin() {
  const response = await api.asUser().requestJira(route`/rest/api/3/mypermissions?permissions=ADMINISTER`);
  if (!response.ok) throw forbidden();
  const body = await response.json();
  if (body?.permissions?.ADMINISTER?.havePermission !== true) throw forbidden();
}

function log(action, result) {
  console.log('KORCA_SETTINGS_ADMIN', JSON.stringify({ action, result }));
}

function failureResult(error, action) {
  if (error?.status === 403) {
    log(action, 'forbidden');
    return { state: 'forbidden', message: 'Jira admin permission is required to manage Korca settings.' };
  }
  log(action, 'unavailable');
  return { state: 'unavailable', message: 'Korca settings could not be read. Nothing was changed.' };
}

export async function isKorcaAdmin() {
  try {
    await requireJiraAdmin();
    return { state: 'ok', admin: true };
  } catch (error) {
    return { state: 'ok', admin: false, code: error?.status === 403 ? 'NOT_ADMIN' : 'UNAVAILABLE' };
  }
}

export async function readAdminSettings(context) {  try {
    const { installationId } = adminContext(context);
    await requireJiraAdmin();
    await runProductMigrations();
    const row = await loadSettingsRow(installationId);
    log('read', 'ok');
    return {
      state: 'ok',
      settings: row ? row.settings : defaultSettings(),
      updatedBy: row ? row.updatedBy : null,
      updatedAt: row ? row.updatedAt : null,
    };
  } catch (error) {
    return failureResult(error, 'read');
  }
}

export function validatedSettings(payload) {
  for (const field of ['pullRequestsEnabled', 'confluenceEnabled', 'autoAnalyseEnabled']) {
    if (typeof payload?.[field] !== 'boolean') return null;
  }
  const spaces = payload.confluenceSpaces;
  if (!Array.isArray(spaces) || spaces.length > MAX_SPACE_KEYS) return null;
  const keys = [];
  for (const key of spaces) {
    if (typeof key !== 'string' || !SPACE_KEY.test(key) || keys.includes(key)) return null;
    keys.push(key);
  }
  const areas = payload.areas === undefined ? [] : payload.areas;
  if (!Array.isArray(areas) || areas.length > MAX_AREAS) return null;
  const cleanAreas = [];
  for (const area of areas) {
    if (typeof area !== 'string' || area !== area.trim() || !area) return null;
    const name = normaliseAreaName(area);
    if (!name || name !== area || name.toLowerCase() === 'other'
      || cleanAreas.some((kept) => kept.toLowerCase() === name.toLowerCase())) return null;
    cleanAreas.push(name);
  }
  return normaliseSettings({
    pullRequestsEnabled: payload.pullRequestsEnabled,
    confluenceEnabled: payload.confluenceEnabled,
    autoAnalyseEnabled: payload.autoAnalyseEnabled,
    confluenceSpaces: keys,
    areas: cleanAreas,
  });
}

export async function saveAdminSettings(context, payload) {
  try {
    const { accountId, installationId } = adminContext(context);
    await requireJiraAdmin();
    const settings = validatedSettings(payload);
    if (!settings) {
      log('save', 'invalid');
      return { state: 'invalid', message: 'Settings are invalid: toggles must be on/off, space keys uppercase letters and digits (for example KORCADOCS), and areas distinct names without commas (30 at most).' };
    }
    await runProductMigrations();
    const updatedAt = await saveSettings(installationId, settings, accountId);
    log('save', 'ok');
    return { state: 'ok', settings, updatedBy: accountId, updatedAt };
  } catch (error) {
    return failureResult(error, 'save');
  }
}

export async function readMapSettings(context) {
  try {
    const { installationId } = adminContext(context);
    let admin = true;
    try {
      await requireJiraAdmin();
    } catch {
      admin = false;
    }
    await runProductMigrations();
    const row = await loadSettingsRow(installationId);
    const settings = row ? row.settings : defaultSettings();
    log('map-read', admin ? 'ok-admin' : 'ok-viewer');
    if (admin) {
      return {
        state: 'ok', admin: true, settings, updatedBy: row ? row.updatedBy : null, updatedAt: row ? row.updatedAt : null,
      };
    }
    return { state: 'ok', admin: false, settings, sources: sourcesLine(settings) };
  } catch (error) {
    return failureResult(error, 'map-read');
  }
}

export async function listSpacesForAdmin(context) {
  try {
    adminContext(context);
    await requireJiraAdmin();
    const cql = 'type = space';
    const response = await api.asUser().requestConfluence(route`/wiki/rest/api/search?cql=${cql}&limit=${MAX_SPACE_LIST}`);
    if (!response.ok) throw new Error('UNAVAILABLE');
    const body = await response.json();
    if (!Array.isArray(body.results)) throw new Error('UNAVAILABLE');
    const spaces = [];
    for (const result of body.results) {
      const key = result?.space?.key ?? result?.key;
      if (typeof key !== 'string' || !SPACE_KEY.test(key)) continue;
      const name = result?.space?.name ?? result?.title ?? result?.name;
      if (!spaces.some((space) => space.key === key)) {
        spaces.push({ key, name: typeof name === 'string' && name ? name : key });
      }
    }
    if (!spaces.length) throw new Error('UNAVAILABLE');
    log('spaces', 'ok');
    return { state: 'ok', spaces, truncated: Boolean(body._links?.next) };
  } catch (error) {
    if (error?.status === 403) return failureResult(error, 'spaces');
    log('spaces', 'unavailable');
    return { state: 'unavailable' };
  }
}
