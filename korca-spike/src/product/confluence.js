import { route } from '@forge/api';
import { extractKeywords, escapeLuceneWord, searchWordsForTerms } from './jira.js';
import { similarity } from './rank.js';
import { graphBatchRequest, mapAliasedResults, withTwgRetry } from './graph.js';

export const MAX_DOC_PAGES = 10;

const ACCOUNT_ID = /^(?!-1$)[A-Za-z0-9:._-]{1,128}$/;

export function docEvidenceId(pageId, accountId) {
  return `doc:${pageId}#${accountId}`;
}

export function parseDocEvidenceId(evidenceId) {
  if (typeof evidenceId !== 'string' || !evidenceId.startsWith('doc:')) return null;
  const rest = evidenceId.slice('doc:'.length);
  const hash = rest.lastIndexOf('#');
  if (hash <= 0 || hash === rest.length - 1) return null;
  return { pageId: rest.slice(0, hash), accountId: rest.slice(hash + 1) };
}

export function escapeCqlString(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

export function spaceFilterCql(spaceKeys) {
  if (!spaceKeys?.length) return '';
  return ` AND space in (${spaceKeys.map((key) => `"${escapeCqlString(key)}"`).join(', ')})`;
}

export async function filterPageIdsBySpaces(client, pageIds, spaceKeys, maxPages = MAX_DOC_PAGES) {
  if (!pageIds.length) return new Set();
  if (pageIds.length > maxPages) throw new Error('Too many pages for one space check.');
  const cql = `type = page AND id in (${pageIds.map((id) => `"${escapeCqlString(id)}"`).join(', ')})${spaceFilterCql(spaceKeys)}`;
  const response = await client.requestConfluence(route`/wiki/rest/api/search?cql=${cql}&limit=${pageIds.length + 1}`);
  if (!response.ok) throw new Error(`Confluence space check failed: HTTP ${response.status}`);
  const body = await response.json();
  if (!Array.isArray(body.results) || body._links?.next
    || (Number.isFinite(body.totalSize) && body.totalSize > body.results.length)) {
    throw new Error('Confluence space check could not complete.');
  }
  return new Set(body.results
    .map((result) => (result?.content?.id != null ? String(result.content.id) : null)).filter(Boolean));
}

export function buildDocSearchCql({ terms }) {
  if (!terms?.length) throw new Error('At least one search term is required.');
  const matches = searchWordsForTerms(terms)
    .map((word) => `text ~ "${escapeCqlString(escapeLuceneWord(word))}"`).join(' OR ');
  return `type = page AND (${matches})`;
}

export function isSuperseded(title, labels = []) {
  return String(title || '').startsWith('[Superseded]')
    || (labels || []).some((label) => (typeof label === 'string' ? label : label?.name) === 'superseded');
}

export function pageAri(cloudId, pageId) {
  return `ari:cloud:confluence:${cloudId}:page/${pageId}`;
}

const AUTHORSHIP_SELECTION = `{
  edges { node { __typename ... on AtlassianUser { id accountId name } } }
  pageInfo { hasNextPage endCursor }
}`;

export function buildPageAuthorshipQuery() {
  return `query korca_pageAuthorship($pageAri: ID!) {
    confluencePageCreator(id: $pageAri, first: 5) ${AUTHORSHIP_SELECTION}
    confluencePageContributors(id: $pageAri, first: 25) ${AUTHORSHIP_SELECTION}
  }`;
}

export function buildPageAuthorshipBatchQuery(count) {
  const vars = Array.from({ length: count }, (_, i) => `$pageAri${i}: ID!`).join(', ');
  const fields = Array.from({ length: count }, (_, i) => (
    `c${i}: confluencePageCreator(id: $pageAri${i}, first: 5) ${AUTHORSHIP_SELECTION}\n`
    + `t${i}: confluencePageContributors(id: $pageAri${i}, first: 25) ${AUTHORSHIP_SELECTION}`
  )).join('\n');
  return `query korca_pageAuthorshipBatch(${vars}) {\n${fields}\n}`;
}

export async function searchDocPagesByCql(client, cql) {
  const response = await client.requestConfluence(route`/wiki/rest/api/search?cql=${cql}&limit=${MAX_DOC_PAGES}`);
  if (!response.ok) throw new Error(`Confluence search failed: HTTP ${response.status}`);
  const body = await response.json();
  if (!Array.isArray(body.results)) throw new Error('Confluence search response could not be parsed.');
  const base = body._links?.base || '';
  const pages = [];
  for (const result of body.results.slice(0, MAX_DOC_PAGES)) {
    const pageId = result?.content?.id != null ? String(result.content.id) : null;
    const title = result?.content?.title ?? result?.title;
    if (!pageId || typeof title !== 'string') continue;
    pages.push({
      pageId,
      title,
      url: typeof result.url === 'string' && base ? `${base}${result.url}` : null,
      lastModified: result.lastModified || null,
    });
  }
  const truncated = Boolean(body._links?.next)
    || (Number.isFinite(body.totalSize) && body.totalSize > body.results.length);
  return { pages, truncated };
}

export async function searchDocPages(client, terms) {
  return searchDocPagesByCql(client, buildDocSearchCql({ terms }));
}

export const TOPIC_LABEL_PREFIX = 'korca-topic-';

export function buildTopicDocCql(topic) {
  return `type = page AND label = "${escapeCqlString(`${TOPIC_LABEL_PREFIX}${topic}`)}"`;
}

// Exact superseded-label check for a bounded set of pages. The v2 page
// payload caps labels at 50, so a 'superseded' label on a later label page
// is invisible there; one CQL batch decides label status instead. Throws
// when the status cannot be established: callers must then give no credit.
export async function findSupersededPageIds(client, pageIds) {
  if (!pageIds.length) return new Set();
  if (pageIds.length > MAX_DOC_PAGES) throw new Error('Too many pages for one label check.');
  const cql = `type = page AND label = "${escapeCqlString('superseded')}" AND id in (${pageIds.map((id) => `"${escapeCqlString(id)}"`).join(', ')})`;
  const response = await client.requestConfluence(route`/wiki/rest/api/search?cql=${cql}&limit=${pageIds.length + 1}`);
  if (!response.ok) throw new Error(`Confluence label check failed: HTTP ${response.status}`);
  const body = await response.json();
  if (!Array.isArray(body.results) || body._links?.next
    || (Number.isFinite(body.totalSize) && body.totalSize > body.results.length)) {
    throw new Error('Confluence label check could not complete.');
  }
  return new Set(body.results
    .map((result) => (result?.content?.id != null ? String(result.content.id) : null)).filter(Boolean));
}

export async function readPageDetails(client, pageId) {
  const response = await client.requestConfluence(
    route`/wiki/api/v2/pages/${pageId}?include-labels=true&include-versions=true`,
  );
  if (!response.ok) throw new Error(`Confluence page read failed: HTTP ${response.status}`);
  const body = await response.json();
  if (body?.id == null || typeof body.title !== 'string') throw new Error('Confluence page response could not be parsed.');
  return {
    pageId: String(body.id),
    title: body.title,
    authorId: typeof body.authorId === 'string' ? body.authorId : null,
    modifiedAt: body.version?.createdAt || null,
    labels: (body.labels?.results || []).map((label) => label?.name).filter(Boolean),
    url: body._links?.base && body._links?.webui ? `${body._links.base}${body._links.webui}` : null,
    versions: Array.isArray(body.versions?.results) ? body.versions.results : [],
    versionsTruncated: Boolean(body.versions?.meta?.hasMore),
  };
}

export async function readPageDetailsBulk(client, pageIds) {
  if (!pageIds.length) return new Map();
  if (pageIds.length > MAX_DOC_PAGES) throw new Error('Too many pages for one bulk read.');
  const response = await client.requestConfluence(
    route`/wiki/api/v2/pages?id=${pageIds.join(',')}&limit=${pageIds.length}`,
  );
  if (!response.ok) throw new Error(`Confluence page read failed: HTTP ${response.status}`);
  const body = await response.json();
  if (!Array.isArray(body.results) || body._links?.next) throw new Error('Confluence page response could not be parsed.');
  const base = body._links?.base || '';
  const byId = new Map();
  for (const page of body.results) {
    if (page?.id == null || typeof page.title !== 'string') throw new Error('Confluence page response could not be parsed.');
    const pageBase = page._links?.base || base;
    byId.set(String(page.id), {
      pageId: String(page.id),
      title: page.title,
      authorId: typeof page.authorId === 'string' ? page.authorId : null,
      modifiedAt: page.version?.createdAt || null,
      url: pageBase && page._links?.webui ? `${pageBase}${page._links.webui}` : null,
    });
  }
  for (const pageId of pageIds) {
    if (!byId.has(pageId)) throw new Error('Confluence page read failed: incomplete response.');
  }
  return byId;
}

function connectionAccountIds(connection) {
  const ids = [];
  for (const edge of connection.edges) {
    const accountId = edge?.node?.accountId;
    if (typeof accountId === 'string' && ACCOUNT_ID.test(accountId) && !ids.includes(accountId)) ids.push(accountId);
  }
  return ids;
}

function authorshipFromConnections(creator, contributors) {
  if (!creator || !Array.isArray(creator.edges) || !contributors || !Array.isArray(contributors.edges)) {
    throw new Error('Teamwork Graph response could not be parsed.');
  }
  return {
    creatorAccountIds: connectionAccountIds(creator),
    contributorAccountIds: connectionAccountIds(contributors),
    truncated: Boolean(creator.pageInfo?.hasNextPage || contributors.pageInfo?.hasNextPage),
  };
}

export async function readPageAuthorship(client, cloudId, pageId) {
  const query = buildPageAuthorshipQuery();
  const opName = query.match(/^\s*query\s+([A-Za-z0-9_]+)/)?.[1];
  const response = await client.requestTeamworkGraph(query, { pageAri: pageAri(cloudId, pageId) }, opName);
  const body = await response.json();
  if (!response.ok) throw new Error(`Teamwork Graph HTTP ${response.status}`);
  if (body.errors?.length) throw new Error(`Teamwork Graph GraphQL error: ${body.errors.map((e) => e?.message).join(' | ').slice(0, 160)}`);
  return authorshipFromConnections(body.data?.confluencePageCreator, body.data?.confluencePageContributors);
}

export async function readPageAuthorshipBatch(client, cloudId, pageIds) {
  const variables = Object.fromEntries(pageIds.map((pageId, i) => [`pageAri${i}`, pageAri(cloudId, pageId)]));
  const body = await graphBatchRequest(client, buildPageAuthorshipBatchQuery(pageIds.length), variables);
  return mapAliasedResults(body, pageIds.length,
    (alias) => (/^[ct]\d+$/.test(alias) ? Number(alias.slice(1)) : null),
    (i) => authorshipFromConnections(body.data?.[`c${i}`], body.data?.[`t${i}`]));
}

export function authorshipFromVersionHistory(details) {
  const valid = (id) => typeof id === 'string' && ACCOUNT_ID.test(id);
  const ordered = [...(details.versions || [])].sort((a, b) => (a?.number || 0) - (b?.number || 0));
  const versionOne = ordered.find((version) => version?.number === 1);
  const creatorAccountId = valid(details.authorId) ? details.authorId
    : valid(versionOne?.authorId) ? versionOne.authorId : null;
  const contributorAccountIds = [];
  for (const version of ordered) {
    const accountId = version?.authorId;
    if (valid(accountId) && accountId !== creatorAccountId && !contributorAccountIds.includes(accountId)) {
      contributorAccountIds.push(accountId);
    }
  }
  return { creatorAccountIds: creatorAccountId ? [creatorAccountId] : [], contributorAccountIds };
}

async function creditDocPages(client, cloudId, pages, similarityOf, { twgLimiter = null } = {}) {
  const empty = { rankingInputs: [], pages: 0, source: null, reason: null, truncated: false };
  let supersededIds;
  try {
    supersededIds = await findSupersededPageIds(client, pages.map(({ pageId }) => pageId));
  } catch (error) {
    return { ...empty, reason: String(error?.message || error).slice(0, 200) };
  }
  const rankingInputs = [];
  let pageCount = 0;
  let fallbackUsed = false;
  let reason = null;
  let truncated = false;
  for (let offset = 0; offset < pages.length; offset += 4) {
    const batch = await Promise.all(pages.slice(offset, offset + 4).map(async (hit) => {
      try {
        const details = await readPageDetails(client, hit.pageId);
        if (supersededIds.has(hit.pageId) || isSuperseded(details.title, details.labels)) return null;
        let authorship;
        let source = 'twg';
        try {
          authorship = await withTwgRetry(() => readPageAuthorship(client, cloudId, hit.pageId), twgLimiter);
          truncated ||= authorship.truncated;
        } catch (error) {
          authorship = authorshipFromVersionHistory(details);
          source = 'version-history';
          reason ||= String(error?.message || error).slice(0, 200);
          truncated ||= details.versionsTruncated;
        }
        const pageSimilarity = similarityOf(details);
        const modifiedAt = details.modifiedAt || hit.lastModified;
        const url = details.url || hit.url;
        const inputs = [];
        const seen = new Set();
        const add = (accountId, role) => {
          if (!accountId || seen.has(accountId)) return;
          seen.add(accountId);
          inputs.push({
            kind: 'doc-author',
            evidenceId: docEvidenceId(hit.pageId, accountId),
            accountId,
            role,
            pageId: hit.pageId,
            title: details.title,
            url,
            similarity: pageSimilarity,
            modifiedAt,
          });
        };
        for (const accountId of authorship.creatorAccountIds) add(accountId, 'creator');
        for (const accountId of authorship.contributorAccountIds) add(accountId, 'contributor');
        return { inputs, source };
      } catch (error) {
        reason ||= String(error?.message || error).slice(0, 200);
        return null;
      }
    }));
    for (const item of batch) {
      if (!item) continue;
      pageCount += 1;
      if (item.source === 'version-history') fallbackUsed = true;
      rankingInputs.push(...item.inputs);
    }
  }
  return {
    rankingInputs,
    pages: pageCount,
    source: pageCount ? (fallbackUsed ? 'version-history' : 'twg') : null,
    reason,
    truncated,
  };
}

export async function collectDocEvidence(client, cloudId, issue) {
  const empty = { rankingInputs: [], pages: 0, source: null, reason: null, truncated: false };
  const terms = extractKeywords(issue?.summary);
  if (!terms.length) return empty;
  let search;
  try {
    search = await searchDocPages(client, terms);
  } catch (error) {
    return { ...empty, reason: String(error?.message || error).slice(0, 200) };
  }
  const credited = await creditDocPages(client, cloudId, search.pages,
    (details) => similarity(terms, extractKeywords(details.title)));
  return { ...credited, truncated: search.truncated || credited.truncated };
}

export async function collectTopicDocEvidence(client, cloudId, topic, { twgLimiter = null } = {}) {
  const empty = { rankingInputs: [], pages: 0, source: null, reason: null, truncated: false };
  let search;
  try {
    search = await searchDocPagesByCql(client, buildTopicDocCql(topic));
  } catch (error) {
    return { ...empty, reason: String(error?.message || error).slice(0, 200) };
  }
  const credited = await creditDocPages(client, cloudId, search.pages, () => 1, { twgLimiter });
  return { ...credited, truncated: search.truncated || credited.truncated };
}
