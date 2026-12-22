import api, { route } from '@forge/api';
import { AREA_LABEL_PREFIX } from './settings.js';
import { issueLink, siteOrigin } from './links.js';
import { normaliseTerm, similarity } from './rank.js';
import { PHRASE_SYNONYMS, familyWords } from './synonyms.js';

const STOPWORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'but', 'of', 'to', 'in', 'on', 'at', 'for', 'with',
  'after', 'before', 'over', 'under', 'into', 'from', 'by', 'as', 'is', 'are', 'was',
  'were', 'be', 'been', 'being', 'it', 'its', 'this', 'that', 'these', 'those', 'not',
  'no', 'do', 'does', 'did', 'has', 'have', 'had', 'will', 'would', 'can', 'could',
  'should', 'than', 'then', 'when', 'while', 'we', 'you', 'they', 'he', 'she', 'her',
  'him', 'them', 'us', 'our', 'your', 'their', 'my', 'me', 'i', 'never', 'always',
  'all', 'any', 'some', 'more', 'most', 'other', 'such', 'only', 'own', 'same', 'so',
  'too', 'very', 'just', 'also', 'up', 'down', 'out', 'off', 'again', 'further',
  'once', 'here', 'there', 'how', 'what', 'which', 'who', 'whom', 'why', 'where',
  'korca', 'synthetic', 'seed',
]);

export function extractKeywords(summary, maxTerms = 6) {
  let text = String(summary || '').toLowerCase().replace(/([a-z])-([a-z])/g, '$1 $2');
  for (const [phrase, canonical] of PHRASE_SYNONYMS) {
    const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    text = text.replace(new RegExp(`\\b${escaped}\\b`, 'g'), canonical);
  }
  const words = text.match(/[a-z0-9]+(?:['’]s)?/g) || [];
  const terms = [];
  for (const word of words) {
    if (terms.length >= maxTerms) break;
    if (/^\d+$/.test(word)) continue;
    if (STOPWORDS.has(word)) continue;
    if (!terms.includes(word)) terms.push(word);
  }
  return terms;
}

const LUCENE_RESERVED = /[+\-&|!(){}[\]^~*?:\\/]/g;
export function escapeJqlString(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

export function escapeLuceneWord(word) {
  return String(word).replace(LUCENE_RESERVED, '\\$&');
}

export const SEARCH_WORDS_PER_TERM = 4;
export const SEARCH_WORDS_TOTAL = 24;
export function searchWordsForTerms(terms) {
  const words = [];
  for (const term of terms) {
    const canonical = normaliseTerm(term);
    const clean = /^[a-z0-9]+(?:['’]s)?(?: [a-z0-9]+(?:['’]s)?)*$/.test(term);
    const family = familyWords(canonical);
    const forms = clean ? [term, ...(family.length > 1 || canonical === term ? family : [])] : [term];
    let added = 0;
    for (const word of forms) {
      if (added >= SEARCH_WORDS_PER_TERM || words.length >= SEARCH_WORDS_TOTAL) break;
      const form = word.replace(/([a-z])-([a-z])/g, '$1 $2');
      if (!words.includes(form)) {
        words.push(form);
        added += 1;
      }
    }
  }
  return words;
}

export function buildSimilarIssuesJql({ projectKey, newKey, terms }) {
  if (!terms?.length) throw new Error('At least one search term is required.');
  const words = searchWordsForTerms(terms);
  const matches = words.map((word) => `summary ~ "${escapeJqlString(escapeLuceneWord(word))}"`).join(' OR ');
  const scope = projectKey ? `project = ${projectKey} AND ` : '';
  const exclusion = newKey ? ` AND key != ${newKey}` : '';
  return `${scope}statusCategory = Done${exclusion} AND (${matches}) ORDER BY resolutiondate DESC`;
}

export function adfText(node) {
  if (!node || typeof node !== 'object') return '';
  if (typeof node.text === 'string') return node.text;
  return (node.content || []).map(adfText).join('');
}

export function extractResolverEntry(changelogEntries, isDoneStatusId) {
  let last = null;
  for (const entry of changelogEntries || []) {
    const movesToDone = (entry.items || []).some(
      (item) => (item.field === 'status' || item.fieldId === 'status')
        && item.to != null && isDoneStatusId(item.to),
    );
    if (movesToDone) last = entry;
  }
  if (!last?.author?.accountId) return null;
  return { accountId: last.author.accountId, resolvedAt: last.created, entryId: last.id };
}

export async function readIssue(client, issueId, siteUrl = null) {
  const response = await client.requestJira(
    route`/rest/api/3/issue/${issueId}?fields=summary,description,project,labels,status,updated,assignee`,
  );
  if (!response.ok) {
    const error = new Error(`Issue read failed: HTTP ${response.status}`);
    error.code = [401, 403, 404].includes(response.status) ? 'NO_ACCESS' : 'UNAVAILABLE';
    throw error;
  }
  const body = await response.json();
  return {
    id: body.id,
    key: body.key,
    url: issueLink(body.key, siteUrl, body.self),
    summary: body.fields?.summary || '',
    descriptionText: adfText(body.fields?.description),
    projectKey: body.fields?.project?.key || null,
    labels: body.fields?.labels || [],
    statusCategory: body.fields?.status?.statusCategory?.key || null,
    updatedAt: body.fields?.updated || null,
    assigneeAccountId: body.fields?.assignee?.accountId || null,
  };
}

// The invocation context's site URL is used when the platform provides one.
// Triggers and queue consumers carry none, so one scope-free `serverInfo` read
// (its `baseUrl` is documented as the Jira instance's base URL) supplies it
// once per site and is remembered for an hour. It runs on the caller's own
// client, so no module ever gains an asApp path it did not already have. A
// failure caches null briefly and simply means "no issue links".
const SITE_URL_TTL_MS = 3600000;
const SITE_URL_MISS_TTL_MS = 60000;
const siteUrlsByCloudId = new Map();

export function forgetSiteUrlsForTests() {
  siteUrlsByCloudId.clear();
}

export async function resolveSiteUrl(client, cloudId = null, candidate = null) {
  if (siteOrigin(candidate)) {
    console.log('KORCA_SITE_URL', JSON.stringify({ source: 'context', ok: true }));
    return candidate;
  }
  if (!client) return null;
  const cacheKey = typeof cloudId === 'string' && cloudId ? cloudId : 'default';
  const cached = siteUrlsByCloudId.get(cacheKey);
  if (cached && cached.expires > Date.now()) return cached.siteUrl;
  let siteUrl = null;
  try {
    const response = await client.requestJira(route`/rest/api/3/serverInfo`);
    if (response.ok) {
      const baseUrl = (await response.json())?.baseUrl;
      siteUrl = siteOrigin(baseUrl) ? baseUrl : null;
    }
  } catch {
    siteUrl = null;
  }
  console.log('KORCA_SITE_URL', JSON.stringify({ source: 'serverInfo', ok: Boolean(siteUrl) }));
  if (siteUrlsByCloudId.size > 20) siteUrlsByCloudId.clear();
  siteUrlsByCloudId.set(cacheKey, {
    siteUrl,
    expires: Date.now() + (siteUrl ? SITE_URL_TTL_MS : SITE_URL_MISS_TTL_MS),
  });
  return siteUrl;
}

export async function loadDoneStatusIds(client) {
  const response = await client.requestJira(route`/rest/api/3/status`);
  if (!response.ok) throw new Error(`Status list failed: HTTP ${response.status}`);
  const body = await response.json();
  const list = Array.isArray(body) ? body : body.values || [];
  return new Set(list.filter((s) => s.statusCategory?.key === 'done').map((s) => String(s.id)));
}

// Jira returns oldest first: discover the total, then inspect the newest pages.
// Never credit an early transition across a gap in the history we could not read.
export async function readChangelog(client, key, isDoneStatusId) {
  const page = async (startAt) => {
    const response = await client.requestJira(
      route`/rest/api/3/issue/${key}/changelog?startAt=${startAt}&maxResults=100`,
    );
    if (!response.ok) throw new Error(`Changelog read for ${key} failed: HTTP ${response.status}`);
    return response.json();
  };
  const first = await page(0);
  const isFinal = (body) => body.isLast === true || body.startAt + body.values.length >= body.total;
  if (isFinal(first)) return { entries: first.values, truncated: false };
  let startAt = Math.max(0, first.total - 100);
  let entries = [];
  let tailConfirmed = false;
  for (let request = 1; request < 3; request += 1) {
    const body = await page(startAt);
    if (!tailConfirmed && !isFinal(body)) {
      startAt = Math.max(0, body.total - 100);
      continue;
    }
    tailConfirmed = true;
    entries = [...body.values, ...entries];
    if (startAt <= first.values.length) {
      return { entries: [...first.values.slice(0, startAt), ...entries], truncated: false };
    }
    const foundDone = entries.some((entry) => (entry.items || []).some(
      (item) => (item.field === 'status' || item.fieldId === 'status')
        && item.to != null && isDoneStatusId(item.to),
    ));
    if (foundDone) return { entries, truncated: true };
    startAt = Math.max(0, startAt - 100);
  }
  return { entries, truncated: true };
}

export function evidenceFromHit(hit, resolver, { similarity: hitSimilarity, matchedTerms, historyTruncated, siteUrl = null }) {
  const duplicate = (hit.fields?.issuelinks || []).some((link) => link.outwardIssue
    && link.type?.name === 'Duplicate' && link.type?.outward?.toLowerCase() === 'duplicates');
  const evidenceId = `resolved-issue:${hit.key}${resolver?.entryId ? `:${resolver.entryId}` : ''}`;
  const areaLabels = (hit.fields?.labels || [])
    .filter((label) => typeof label === 'string' && label.toLowerCase().startsWith(AREA_LABEL_PREFIX))
    .map((label) => label.slice(AREA_LABEL_PREFIX.length).trim())
    .filter(Boolean)
    .map((name) => name.slice(0, 64));
  const components = (hit.fields?.components || [])
    .map((component) => (typeof component?.name === 'string' ? component.name.trim() : ''))
    .filter(Boolean)
    .map((name) => name.slice(0, 64));
  return {
    evidence: {
      id: evidenceId,
      key: hit.key,
      issueId: hit.id,
      url: issueLink(hit.key, siteUrl, hit.self),
      kind: 'resolved-issue',
      source: 'jira-rest',
      resolverAccountId: resolver?.accountId || null,
      resolvedAt: resolver?.resolvedAt || null,
      similarity: hitSimilarity,
      summary: hit.fields?.summary || '',
      truncated: historyTruncated,
      ...(areaLabels.length ? { areaLabels } : {}),
      ...(components.length ? { components } : {}),
      ...(duplicate ? { reason: 'duplicate' } : {}),
    },
    rankingInput: !duplicate && resolver?.accountId ? {
      evidenceId,
      resolverAccountId: resolver.accountId,
      similarity: hitSimilarity,
      resolvedAt: resolver.resolvedAt,
      issueKey: hit.key,
      matchedTerms,
    } : null,
  };
}

async function collectHitEvidence(client, hits, isDone, termsForHit, siteUrl = null) {
  const evidence = [];
  const rankingInputs = [];
  let truncated = false;
  for (let offset = 0; offset < hits.length; offset += 4) {
    const batch = await Promise.all(hits.slice(offset, offset + 4).map(async (hit) => {
      const history = await readChangelog(client, hit.key, isDone);
      const resolver = extractResolverEntry(history.entries, isDone);
      return evidenceFromHit(hit, resolver, { ...termsForHit(hit), historyTruncated: history.truncated, siteUrl });
    }));
    for (const item of batch) {
      evidence.push(item.evidence);
      if (item.rankingInput) rankingInputs.push(item.rankingInput);
      truncated ||= item.evidence.truncated;
    }
  }
  return { evidence, rankingInputs, truncated };
}

export const SIMILAR_CANDIDATES = 100;
export const SIMILAR_KEPT = 20;

export async function collectJiraEvidence(client, issue, siteUrl = null) {
  const terms = extractKeywords(issue.summary);
  if (!terms.length) return { evidence: [], rankingInputs: [], truncated: false, terms };
  const jql = buildSimilarIssuesJql({ projectKey: issue.projectKey, newKey: issue.key, terms });
  const search = await client.requestJira(route`/rest/api/3/search/jql`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jql, maxResults: SIMILAR_CANDIDATES, fields: ['summary', 'resolutiondate', 'issuelinks'] }),
  });
  if (!search.ok) throw new Error(`Similar-issue search failed: HTTP ${search.status}`);
  const searchBody = await search.json();
  const candidates = searchBody.issues || [];
  const scored = candidates.map((hit) => ({
    hit,
    similarity: similarity(terms, extractKeywords(hit.fields?.summary)),
    resolvedMs: Date.parse(hit.fields?.resolutiondate) || 0,
  })).filter(({ similarity: score }) => score > 0)
    .sort((a, b) => (b.similarity - a.similarity) || (b.resolvedMs - a.resolvedMs)
      || (a.hit.key < b.hit.key ? -1 : a.hit.key > b.hit.key ? 1 : 0));
  const kept = scored.slice(0, SIMILAR_KEPT);
  const hits = kept.map(({ hit }) => hit);
  let truncated = !searchBody.isLast || Boolean(searchBody.nextPageToken) || scored.length > hits.length;
  console.log('KORCA_RETRIEVAL', JSON.stringify({
    candidatesFetched: candidates.length,
    kept: hits.length,
    minKeptSimilarity: kept.length ? kept[kept.length - 1].similarity : null,
    truncated,
  }));
  const doneStatusIds = await loadDoneStatusIds(client);
  const isDone = (id) => doneStatusIds.has(String(id));
  const collected = await collectHitEvidence(client, hits, isDone, (hit) => {
    const hitTerms = extractKeywords(hit.fields?.summary);
    const normalisedTerms = new Set(terms.map(normaliseTerm));
    return {
      similarity: similarity(terms, hitTerms),
      matchedTerms: hitTerms.filter((term) => normalisedTerms.has(normaliseTerm(term))),
    };
  }, siteUrl);
  return { ...collected, truncated: truncated || collected.truncated, terms };
}

export const MAX_TOPIC_ISSUES = 20;

export function buildTopicIssuesJql({ projectKey, label }) {
  return `project = ${projectKey} AND labels = "${escapeJqlString(label)}" AND statusCategory = Done ORDER BY resolutiondate DESC`;
}

export async function collectLabelEvidence(client, { projectKey, label, siteUrl = null }) {
  const jql = buildTopicIssuesJql({ projectKey, label });
  const search = await client.requestJira(route`/rest/api/3/search/jql`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jql, maxResults: MAX_TOPIC_ISSUES, fields: ['summary', 'resolutiondate', 'issuelinks', 'components', 'labels'] }),
  });
  if (!search.ok) throw new Error(`Topic-issue search failed: HTTP ${search.status}`);
  const searchBody = await search.json();
  const allHits = searchBody.issues || [];
  const hits = allHits.slice(0, MAX_TOPIC_ISSUES);
  const searchTruncated = !searchBody.isLast || Boolean(searchBody.nextPageToken) || allHits.length > hits.length;
  const doneStatusIds = await loadDoneStatusIds(client);
  const isDone = (id) => doneStatusIds.has(String(id));
  const collected = await collectHitEvidence(client, hits, isDone, () => ({ similarity: 1, matchedTerms: [label] }), siteUrl);
  return { ...collected, truncated: searchTruncated || collected.truncated };
}

export async function mapLimit(items, limit, fn) {
  const results = [];
  for (let offset = 0; offset < items.length; offset += limit) {
    results.push(...await Promise.all(items.slice(offset, offset + limit).map(fn)));
  }
  return results;
}

export async function filterAssignableAccounts(client, issueKey, accountIds) {
  const requested = [...new Set(accountIds || [])];
  const checked = await mapLimit(requested, 4, async (accountId) => {
    const response = await client.requestJira(
      route`/rest/api/3/user/assignable/search?issueKey=${issueKey}&accountId=${accountId}&maxResults=5`,
    );
    if (!response.ok) throw new Error(`Assignable-user check failed: HTTP ${response.status}`);
    const users = await response.json();
    if (!Array.isArray(users)) throw new Error('UNAVAILABLE');
    return users.some((user) => user.accountId === accountId) ? accountId : null;
  });
  return checked.filter(Boolean);
}

export async function readViewerProjectKeys(client, maxProjects = 3) {
  const response = await client.requestJira(route`/rest/api/3/project/search?maxResults=${maxProjects}`);
  if (!response.ok) throw new Error(`Project search failed: HTTP ${response.status}`);
  const body = await response.json();
  if (!Array.isArray(body?.values)) throw new Error('UNAVAILABLE');
  return body.values.map((project) => project?.key)
    .filter((key) => typeof key === 'string' && key).slice(0, maxProjects);
}

export async function filterAssignableInProject(client, projectKey, accountIds) {
  const requested = [...new Set(accountIds || [])];
  const checked = await mapLimit(requested, 4, async (accountId) => {
    const response = await client.requestJira(
      route`/rest/api/3/user/assignable/search?project=${projectKey}&accountId=${accountId}&maxResults=5`,
    );
    if (!response.ok) throw new Error(`Assignable-user check failed: HTTP ${response.status}`);
    const users = await response.json();
    if (!Array.isArray(users)) throw new Error('UNAVAILABLE');
    return users.some((user) => user.accountId === accountId) ? accountId : null;
  });
  return checked.filter(Boolean);
}

export async function displayNameFor(accountId) {
  try {
    const response = await api.asUser().requestJira(route`/rest/api/3/user?accountId=${accountId}`);
    if (!response.ok) return null;
    const user = await response.json();
    return typeof user?.displayName === 'string' && user.displayName ? user.displayName : null;
  } catch {
    return null;
  }
}

// /rest/api/3/user/bulk is PAGINATED (its default page is far smaller than the
// map's account count), so one unpaginated read silently loses every name past
// the first page. Request in chunks of at most BULK_NAMES_PAGE accountIds with
// maxResults set to the same size — a chunk can then never span more than one
// page — and still follow isLast/startAt in case the server caps the page
// below the requested size.
const BULK_NAMES_PAGE = 50;

export async function displayNamesFor(accountIds, client = api.asUser()) {
  const ids = [...new Set(accountIds || [])].filter(Boolean);
  const names = new Map(ids.map((accountId) => [accountId, null]));
  if (!ids.length) return names;
  const chunks = [];
  for (let i = 0; i < ids.length; i += BULK_NAMES_PAGE) chunks.push(ids.slice(i, i + BULK_NAMES_PAGE));
  await mapLimit(chunks, 4, async (chunk) => {
    try {
      let startAt = 0;
      while (startAt < chunk.length) {
        const params = new URLSearchParams();
        for (const accountId of chunk) params.append('accountId', accountId);
        params.append('startAt', String(startAt));
        params.append('maxResults', String(BULK_NAMES_PAGE));
        const response = await client.requestJira(route`/rest/api/3/user/bulk?${params}`);
        if (!response.ok) return;
        const body = await response.json();
        const values = body?.values || [];
        for (const user of values) {
          if (names.has(user?.accountId) && typeof user.displayName === 'string' && user.displayName) {
            names.set(user.accountId, user.displayName);
          }
        }
        if (body?.isLast !== false || !values.length) return;
        startAt += values.length;
      }
    } catch {
    }
  });
  return names;
}

export async function assertCanAssign(_viewer, issueId, accountId) {
  const client = api.asUser();
  const permissions = await client.requestJira(
    route`/rest/api/3/mypermissions?issueId=${issueId}&permissions=ASSIGN_ISSUES`,
  );
  if (!permissions.ok) throw new Error('UNAVAILABLE');
  const body = await permissions.json();
  if (body.permissions?.ASSIGN_ISSUES?.havePermission !== true) {
    const error = new Error('Assign Issues permission is required.');
    error.code = 'FORBIDDEN';
    throw error;
  }
  const response = await client.requestJira(
    route`/rest/api/3/user/assignable/search?issueId=${issueId}&accountId=${accountId}&maxResults=5`,
  );
  if (!response.ok) throw new Error('UNAVAILABLE');
  const users = await response.json();
  if (!Array.isArray(users)) throw new Error('UNAVAILABLE');
  if (!users.some((user) => user.accountId === accountId)) {
    const error = new Error('The target is no longer assignable.');
    error.code = 'NOT_ASSIGNABLE';
    throw error;
  }
}

export async function assignIssueAsUser(_viewer, issueId, accountId) {
  const response = await api.asUser().requestJira(route`/rest/api/3/issue/${issueId}/assignee`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ accountId }),
  });
  if (!response.ok) {
    const error = new Error(`Assignment HTTP ${response.status}`);
    error.code = [400, 401, 403, 404].includes(response.status) ? 'DENIED' : 'UNCERTAIN';
    throw error;
  }
}
