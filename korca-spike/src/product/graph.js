// Older schemas require the AtlassianUser-only fragment instead of ThirdPartyUser fields.
export const ATLASSIAN_USER_FRAGMENT = '... on AtlassianUser { id accountId name }';
export const PR_USER_FRAGMENT = `${ATLASSIAN_USER_FRAGMENT} ... on ThirdPartyUser { id name }`;

export function isThirdPartyUserFieldUndefined(errOrBody) {
  const msg = typeof errOrBody === 'string'
    ? errOrBody
    : (errOrBody?.errors || []).map((err) => err?.message || '').join(' ');
  return msg.includes('FieldUndefined') && msg.includes('ThirdPartyUser');
}

const PR_CONNECTION_SELECTION = (userFragment) => `{
  edges { node { ... on ExternalPullRequest {
    id title url status
    author { __typename ${userFragment} }
    createdBy { __typename ${userFragment} }
  } } }
  pageInfo { hasNextPage endCursor }
}`;

export function buildIssuePullRequestsQuery(userFragment) {
  return `query korca_issuePullRequests($issueAri: ID!) {
    jiraWorkItemLinkedExternalPullRequests(id: $issueAri, first: 25) ${PR_CONNECTION_SELECTION(userFragment)}
  }`;
}

export function buildIssuePullRequestsBatchQuery(count, userFragment) {
  const vars = Array.from({ length: count }, (_, i) => `$ari${i}: ID!`).join(', ');
  const fields = Array.from({ length: count }, (_, i) => (
    `i${i}: jiraWorkItemLinkedExternalPullRequests(id: $ari${i}, first: 25) ${PR_CONNECTION_SELECTION(userFragment)}`
  )).join('\n');
  return `query korca_issuePullRequestsBatch(${vars}) {\n${fields}\n}`;
}

// The required [company]_[operation] name travels with the query text.
async function graphRequest(client, query, variables = {}) {
  const opName = query.match(/^\s*query\s+([A-Za-z0-9_]+)/)?.[1];
  const response = await client.requestTeamworkGraph(query, variables, opName);
  const body = await response.json();
  if (!response.ok) throw new Error(`Teamwork Graph HTTP ${response.status}`);
  return body;
}

export async function graphBatchRequest(client, query, variables = {}) {
  const opName = query.match(/^\s*query\s+([A-Za-z0-9_]+)/)?.[1];
  const response = await client.requestTeamworkGraph(query, variables, opName);
  const body = await response.json();
  if (!response.ok) {
    const detail = (body?.errors || []).map((err) => err?.message || '').join(' | ').slice(0, 160);
    throw new Error(detail
      ? `Teamwork Graph HTTP ${response.status} GraphQL error: ${detail}`
      : `Teamwork Graph HTTP ${response.status}`);
  }
  return body;
}

const TWG_RETRY_STATUS = new Set([429, 500, 502, 503, 504]);
const TWG_DENIAL = /permission|forbidden|denied|unauthori[sz]ed|not found/i;
const TWG_LOAD_CEILING = /throttl|rate[ _-]?limit|too many|complex|exceed|depth|budget|limit/i;

export function isTwgLoadCeiling(error) {
  const message = String(error?.message || '');
  return message.includes('GraphQL error') && !TWG_DENIAL.test(message) && TWG_LOAD_CEILING.test(message);
}

export async function withTwgRetry(fn, twgLimiter = null) {
  const runOnce = () => (twgLimiter ? twgLimiter(fn) : fn());
  try {
    return await runOnce();
  } catch (error) {
    const match = /Teamwork Graph HTTP (\d{3})/.exec(String(error?.message || ''));
    const status = match ? Number(match[1]) : null;
    const limit = isTwgLoadCeiling(error);
    if (!limit && (!status || !TWG_RETRY_STATUS.has(status))) throw error;
    await new Promise((resolve) => setTimeout(resolve, limit ? 400 : 250));
    try {
      return await runOnce();
    } catch (second) {
      if (!limit || !isTwgLoadCeiling(second)) throw second;
      await new Promise((resolve) => setTimeout(resolve, 800));
      return runOnce();
    }
  }
}

export async function graphRequestWithPrUsers(client, buildQuery, variables, request = graphRequest) {
  try {
    const body = await request(client, buildQuery(PR_USER_FRAGMENT), variables);
    if (isThirdPartyUserFieldUndefined(body)) {
      return request(client, buildQuery(ATLASSIAN_USER_FRAGMENT), variables);
    }
    return body;
  } catch (error) {
    if (isThirdPartyUserFieldUndefined(error.message)) {
      return request(client, buildQuery(ATLASSIAN_USER_FRAGMENT), variables);
    }
    throw error;
  }
}

export function mapAliasedResults(body, count, indexOfAlias, extract) {
  const failed = new Map();
  const errors = body?.errors || [];
  for (const err of errors) {
    const alias = Array.isArray(err?.path) ? err.path[0] : null;
    const index = typeof alias === 'string' ? indexOfAlias(alias) : null;
    if (index == null || !Number.isInteger(index) || index < 0 || index >= count) {
      throw new Error(`Teamwork Graph GraphQL error: ${errors.map((e) => e?.message || '').join(' | ').slice(0, 160)}`);
    }
    if (!failed.has(index)) {
      failed.set(index, new Error(`Teamwork Graph GraphQL error: ${String(err?.message || '').slice(0, 160)}`));
    }
  }
  return Array.from({ length: count }, (_, i) => {
    if (failed.has(i)) return { error: failed.get(i) };
    try {
      return extract(i);
    } catch (error) {
      return { error };
    }
  });
}

export function issueAri(cloudId, issueId) {
  return `ari:cloud:jira:${cloudId}:issue/${issueId}`;
}

export function prEvidenceId(prId, issueKey, accountId) {
  return `pr:${prId}@${issueKey}#${accountId}`;
}

export function parsePrEvidenceId(evidenceId) {
  if (typeof evidenceId !== 'string' || !evidenceId.startsWith('pr:')) return null;
  const rest = evidenceId.slice('pr:'.length);
  const hash = rest.lastIndexOf('#');
  const at = rest.lastIndexOf('@', hash - 1);
  if (at <= 0 || hash <= at + 1 || hash === rest.length - 1) return null;
  return { prId: rest.slice(0, at), issueKey: rest.slice(at + 1, hash), accountId: rest.slice(hash + 1) };
}

export function normalizeAuthor(author) {
  if (!author) return null;
  const kind = author.__typename === 'AtlassianUser' || author.accountId ? 'atlassian' : 'thirdParty';
  return {
    kind,
    ...(author.accountId ? { accountId: author.accountId } : {}),
    ...(typeof author.name === 'string' && author.name ? { name: author.name } : {}),
  };
}

function pullsFromConnection(connection, issueKey) {
  if (!connection || !Array.isArray(connection.edges)) throw new Error('Teamwork Graph response could not be parsed.');
  const pulls = [];
  for (const edge of connection.edges) {
    const node = edge?.node;
    if (!node?.id) continue;
    pulls.push({
      id: node.id,
      title: typeof node.title === 'string' ? node.title : null,
      url: typeof node.url === 'string' ? node.url : null,
      status: typeof node.status === 'string' ? node.status : null,
      author: normalizeAuthor(node.author),
      issueKey,
    });
  }
  return { pulls, truncated: Boolean(connection.pageInfo?.hasNextPage) };
}

export async function readIssuePullRequests(client, cloudId, issue) {
  const body = await graphRequestWithPrUsers(client, buildIssuePullRequestsQuery, {
    issueAri: issueAri(cloudId, issue.issueId),
  });
  if (body.errors?.length) throw new Error(`Teamwork Graph GraphQL error: ${body.errors.map((e) => e?.message).join(' | ').slice(0, 160)}`);
  return pullsFromConnection(body.data?.jiraWorkItemLinkedExternalPullRequests, issue.key);
}

export async function readIssuePullRequestsBatch(client, cloudId, issues) {
  const variables = Object.fromEntries(issues.map((issue, i) => [`ari${i}`, issueAri(cloudId, issue.issueId)]));
  const body = await graphRequestWithPrUsers(client,
    (fragment) => buildIssuePullRequestsBatchQuery(issues.length, fragment), variables, graphBatchRequest);
  return mapAliasedResults(body, issues.length,
    (alias) => (/^i\d+$/.test(alias) ? Number(alias.slice(1)) : null),
    (i) => pullsFromConnection(body.data?.[`i${i}`], issues[i].key));
}

// korca-pr-creator-v2: canonical edge external_user_created_external_pull_request (the logical
// atlassian_user_created_pull_requests edge returned no creators in persisted Cypher).
const CREATOR_ACCOUNT_ID = /^(?!-1$)[A-Za-z0-9:._-]{1,128}$/;

export const PR_CREATOR_QUERY_KEY = '9426d89c-92e8-499d-8798-b27c2f14657b';

const CREATOR_CONNECTION_SELECTION = `{
  edges { node { columns { key value {
    __typename
    ... on CypherQueryResultNode { id data {
      __typename
      ... on AtlassianUser { id accountId name }
    } }
  } } } }
  pageInfo { hasNextPage endCursor }
}`;

export function buildPrCreatorQuery() {
  return `query korca_prCreator($queryKey: String!, $queryParams: CypherRequestParams) {
    customQuery(queryKey: $queryKey, queryParams: $queryParams, first: 25) ${CREATOR_CONNECTION_SELECTION}
  }`;
}

export function buildPrCreatorBatchQuery(count) {
  const vars = Array.from({ length: count }, (_, i) => `$params${i}: CypherRequestParams`).join(', ');
  const fields = Array.from({ length: count }, (_, i) => (
    `c${i}: customQuery(queryKey: $queryKey, queryParams: $params${i}, first: 25) ${CREATOR_CONNECTION_SELECTION}`
  )).join('\n');
  return `query korca_prCreatorBatch($queryKey: String!, ${vars}) {\n${fields}\n}`;
}

function creatorsFromConnection(connection) {
  if (!connection || !Array.isArray(connection.edges)) throw new Error('Teamwork Graph response could not be parsed.');
  const creatorAccountIds = [];
  for (const edge of connection.edges) {
    for (const column of edge?.node?.columns || []) {
      const accountId = column?.key === 'user' ? column.value?.data?.accountId : null;
      if (typeof accountId === 'string' && CREATOR_ACCOUNT_ID.test(accountId) && !creatorAccountIds.includes(accountId)) {
        creatorAccountIds.push(accountId);
      }
    }
  }
  return { creatorAccountIds, truncated: Boolean(connection.pageInfo?.hasNextPage) };
}

export async function readPrCreators(client, prId) {
  const body = await graphRequest(client, buildPrCreatorQuery(), {
    queryKey: PR_CREATOR_QUERY_KEY,
    queryParams: { prAri: prId },
  });
  if (body.errors?.length) throw new Error(`Teamwork Graph GraphQL error: ${body.errors.map((e) => e?.message).join(' | ').slice(0, 160)}`);
  return creatorsFromConnection(body.data?.customQuery);
}

export async function readPrCreatorsBatch(client, prIds) {
  const variables = { queryKey: PR_CREATOR_QUERY_KEY };
  prIds.forEach((prId, i) => { variables[`params${i}`] = { prAri: prId }; });
  const body = await graphBatchRequest(client, buildPrCreatorBatchQuery(prIds.length), variables);
  return mapAliasedResults(body, prIds.length,
    (alias) => (/^c\d+$/.test(alias) ? Number(alias.slice(1)) : null),
    (i) => creatorsFromConnection(body.data?.[`c${i}`]));
}

export const MAX_PR_CONTEXT_ISSUES = 5;

export const MAX_PR_CREATOR_LOOKUPS = 10;

export async function collectGraphEvidence(client, cloudId, resolvedEvidence) {
  const issues = [];
  const seenIssues = new Set();
  for (const item of resolvedEvidence || []) {
    const issue = {
      issueId: item?.issueId,
      key: item?.key,
      similarity: item?.similarity,
      resolvedAt: item?.resolvedAt,
      duplicate: item?.reason === 'duplicate',
    };
    if (!issue.issueId || !issue.key || seenIssues.has(issue.key) || issues.length >= MAX_PR_CONTEXT_ISSUES) {
      continue;
    }
    seenIssues.add(issue.key);
    issues.push(issue);
  }
  const pulls = [];
  const issuePages = [];
  let truncated = false;
  try {
    for (const issue of issues) {
      const page = await readIssuePullRequests(client, cloudId, issue);
      pulls.push(...page.pulls);
      issuePages.push({ issue, pulls: page.pulls });
      truncated ||= page.truncated;
    }
  } catch (error) {
    return { prContext: { status: 'unavailable' }, rankingInputs: [], reason: String(error?.message || error).slice(0, 200) };
  }
  const creatorAccountIdsByPrId = new Map();
  let creatorLookups = 0;
  let creatorsFound = 0;
  let reason = null;
  const seenPrIds = new Set();
  try {
    for (const pull of pulls) {
      if (seenPrIds.has(pull.id) || seenPrIds.size >= MAX_PR_CREATOR_LOOKUPS) continue;
      seenPrIds.add(pull.id);
      creatorLookups += 1;
      const result = await readPrCreators(client, pull.id);
      truncated ||= result.truncated;
      creatorsFound += result.creatorAccountIds.length;
      if (result.creatorAccountIds.length) creatorAccountIdsByPrId.set(pull.id, result.creatorAccountIds);
    }
  } catch (error) {
    reason = String(error?.message || error).slice(0, 200);
    creatorAccountIdsByPrId.clear();
    creatorsFound = 0;
  }
  const rankingInputs = [];
  const seenSupports = new Set();
  let mappedAuthors = 0;
  for (const { issue, pulls: pagePulls } of issuePages) {
    for (const pull of pagePulls) {
      const creatorAccountIds = creatorAccountIdsByPrId.get(pull.id);
      if (!creatorAccountIds?.length) continue;
      mappedAuthors += 1;
      if (issue.duplicate) continue;
      for (const accountId of creatorAccountIds) {
        const evidenceId = prEvidenceId(pull.id, issue.key, accountId);
        if (seenSupports.has(evidenceId)) continue;
        seenSupports.add(evidenceId);
        rankingInputs.push({
          kind: 'pr-author',
          evidenceId,
          accountId,
          issueKey: issue.key,
          similarity: issue.similarity,
          resolvedAt: issue.resolvedAt,
          title: pull.title,
          status: pull.status,
        });
      }
    }
  }
  return {
    prContext: { status: 'ok', pulls, truncated },
    rankingInputs,
    mappedAuthors,
    creatorLookups,
    creatorsFound,
    reason,
  };
}
