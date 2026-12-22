export const API_GATEWAY_HOST = 'api.atlassian.com';

export function parseWebUrl(value) {
  if (typeof value !== 'string' || !value) return null;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed : null;
  } catch {
    return null;
  }
}

export function safeHttpUrl(value) {
  return parseWebUrl(value)?.href ?? null;
}

export function siteOrigin(value) {
  const parsed = parseWebUrl(value);
  if (!parsed || parsed.hostname === API_GATEWAY_HOST) return null;
  return parsed.origin;
}

export function browseUrl(siteUrl, key) {
  const origin = siteOrigin(siteUrl);
  return origin && typeof key === 'string' && key ? `${origin}/browse/${key}` : null;
}

export function issueLink(key, ...candidates) {
  for (const candidate of candidates) {
    const url = browseUrl(candidate, key);
    if (url) return url;
  }
  return null;
}
