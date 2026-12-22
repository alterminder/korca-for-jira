export const SPACE_KEY = /^[A-Z0-9]{1,64}$/;

export const MAX_SPACE_KEYS = 50;

export function defaultSettings() {
  return {
    pullRequestsEnabled: true,
    confluenceEnabled: true,
    confluenceSpaces: [],
    areas: [],
    autoAnalyseEnabled: true,
  };
}

export function unavailableSettings() {
  return {
    pullRequestsEnabled: false,
    confluenceEnabled: false,
    confluenceSpaces: [],
    areas: [],
    autoAnalyseEnabled: false,
    settingsUnavailable: true,
  };
}

export function normaliseSettings(raw) {
  const settings = defaultSettings();
  if (!raw || typeof raw !== 'object') return settings;
  if (raw.pullRequestsEnabled === false) settings.pullRequestsEnabled = false;
  if (raw.confluenceEnabled === false) settings.confluenceEnabled = false;
  if (raw.autoAnalyseEnabled === false) settings.autoAnalyseEnabled = false;
  if (Array.isArray(raw.confluenceSpaces)) {
    for (const key of raw.confluenceSpaces) {
      if (typeof key !== 'string') continue;
      const upper = key.trim().toUpperCase();
      if (SPACE_KEY.test(upper) && !settings.confluenceSpaces.includes(upper)) {
        settings.confluenceSpaces.push(upper);
      }
      if (settings.confluenceSpaces.length >= MAX_SPACE_KEYS) break;
    }
  }
  if (Array.isArray(raw.areas)) settings.areas = normaliseAreaList(raw.areas);
  return settings;
}

export function parseSpaceKeys(text) {
  const keys = [];
  const invalid = [];
  for (const token of String(text || '').split(',')) {
    const trimmed = token.trim();
    if (!trimmed) continue;
    const upper = trimmed.toUpperCase();
    if (!SPACE_KEY.test(upper)) {
      if (!invalid.includes(trimmed)) invalid.push(trimmed);
    } else if (!keys.includes(upper)) {
      keys.push(upper);
    }
  }
  return { keys, invalid };
}

export const AREA_LABEL_PREFIX = 'korca-area-';
export const MAX_AREAS = 30;
export const MAX_AREA_NAME_LENGTH = 64;
export const DEFAULT_AREAS = Object.freeze([
  'Backend', 'Frontend', 'Infrastructure', 'Data', 'Security', 'Quality', 'Support', 'Integrations',
]);

const AREA_STRIP = /[\u0000-\u001f\u007f-\u009f\u200b-\u200d\u2028\u2029]/g;

export function normaliseAreaName(name) {
  const text = String(name ?? '').replace(AREA_STRIP, ' ').replace(/\s+/g, ' ').trim()
    .slice(0, MAX_AREA_NAME_LENGTH);
  return text.includes(',') ? '' : text;
}

export function normaliseAreaList(input) {
  const areas = [];
  const seen = new Set();
  for (const item of Array.isArray(input) ? input : []) {
    const name = normaliseAreaName(item);
    const folded = name.toLowerCase();
    if (!name || folded === 'other' || seen.has(folded)) continue;
    seen.add(folded);
    areas.push(name);
    if (areas.length >= MAX_AREAS) break;
  }
  return areas;
}

export function effectiveAreaList(settings) {
  const areas = normaliseAreaList(settings?.areas);
  return areas.length ? areas : [...DEFAULT_AREAS];
}

export function areaMatchKey(name) {
  return normaliseAreaName(String(name ?? '').replace(/[-_]/g, ' ')).toLowerCase();
}

export function matchAreaName(name, areaList) {
  const key = areaMatchKey(name);
  if (!key || key === 'other') return null;
  return (areaList || []).find((area) => areaMatchKey(area) === key) || null;
}

export function parseAreaList(text) {
  const areas = [];
  const invalid = [];
  for (const token of String(text || '').split(',')) {
    const trimmed = token.trim();
    if (!trimmed) continue;
    const name = normaliseAreaName(trimmed);
    const folded = name.toLowerCase();
    if (!name || trimmed.length > MAX_AREA_NAME_LENGTH || folded === 'other') {
      if (!invalid.includes(trimmed)) invalid.push(trimmed);
    } else if (!areas.some((area) => area.toLowerCase() === folded)) {
      areas.push(name);
    }
  }
  while (areas.length > MAX_AREAS) invalid.push(areas.pop());
  return { areas, invalid };
}

export function sourcesLine(settings = defaultSettings()) {
  if (settings.settingsUnavailable) {
    return 'Korca settings could not be read; showing Jira evidence only.';
  }
  const parts = ['Jira'];
  if (settings.pullRequestsEnabled !== false) parts.push('Pull requests');
  if (settings.confluenceEnabled !== false) {
    parts.push(settings.confluenceSpaces?.length
      ? `Confluence (${settings.confluenceSpaces.join(', ')})`
      : 'Confluence');
  }
  return `Sources: ${parts.join(' \u00b7 ')}`;
}
