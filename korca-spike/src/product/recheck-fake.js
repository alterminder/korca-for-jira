import api from '@forge/api';
import { withGraphBatching } from './twg-batch-fake.js';

api.asUser ||= api.default.asUser;

export const RESOLVED_AT = '2026-11-01T00:00:00.000Z';

export function issueEvidence(n, accountId) {
  const key = `KORCA-${n}`;
  const id = `resolved-issue:${key}:e${n}`;
  return {
    evidence: {
      kind: 'resolved-issue', id, key, issueId: String(10000 + n), reason: 'resolved',
      resolverAccountId: accountId, similarity: 1, resolvedAt: RESOLVED_AT,
      url: `https://korca.atlassian.net/browse/${key}`,
    },
    input: { evidenceId: id, resolverAccountId: accountId, issueKey: key, similarity: 1, resolvedAt: RESOLVED_AT, matchedTerms: ['redis'] },
  };
}

export function prEvidence(n, prId, accountId) {
  const key = `KORCA-${n}`;
  return {
    pull: { id: prId, title: `PR ${prId}`, url: `https://github.com/korca/pull/${prId}`, status: 'MERGED', issueKey: key },
    input: {
      kind: 'pr-author', evidenceId: `pr:${prId}@${key}#${accountId}`, accountId, issueKey: key,
      similarity: 1, resolvedAt: RESOLVED_AT, title: `PR ${prId}`, status: 'MERGED',
    },
  };
}

export function docEvidence(pageId, accountId, role = 'creator') {
  return {
    kind: 'doc-author', evidenceId: `doc:${pageId}#${accountId}`, accountId, role, pageId,
    title: `Runbook ${pageId}`, url: `https://korca.atlassian.net/wiki/pages/${pageId}`,
    similarity: 1, modifiedAt: RESOLVED_AT,
  };
}

export function revalidationClient(t, {
  visibleKeys = null, jqlStatus = 200, jqlIncomplete = false,
  visiblePages = null, cqlStatus = 200, superseded = [], pagesById = {},
  pullsByIssueId = {}, creatorsByPrId = {}, authorshipByPage = {}, twgStatus = 200,
  creatorStatus = 200, authorshipTruncated = false, userNames = {},
} = {}) {
  const calls = { jql: [], cql: [], prReads: [], creatorReads: [], pageReads: [], authorship: [], assignable: [], userReads: [], requests: [] };
  const ok = (body) => ({ ok: true, json: async () => body });
  const twg = withGraphBatching(async (query, variables, opName) => {
    if (twgStatus !== 200) return { ok: false, status: twgStatus };
    const edges = (nodes) => ({ edges: nodes.map((node) => ({ node })), pageInfo: { hasNextPage: false } });
    if (opName === 'korca_issuePullRequests') {
      const issueId = variables.issueAri.split('/').pop();
      calls.prReads.push(issueId);
      return ok({ data: { jiraWorkItemLinkedExternalPullRequests: edges(pullsByIssueId[issueId] || []) } });
    }
    if (opName === 'korca_prCreator') {
      if (creatorStatus !== 200) return { ok: false, status: creatorStatus };
      const prId = variables.queryParams.prAri;
      calls.creatorReads.push(prId);
      return ok({ data: { customQuery: edges((creatorsByPrId[prId] || []).map((accountId) => ({
        columns: [{ key: 'user', value: { data: { accountId } } }],
      }))) } });
    }
    const pageId = variables.pageAri.split('/').pop();
    calls.authorship.push(pageId);
    const authorship = authorshipByPage[pageId] || { creatorAccountIds: [], contributorAccountIds: [] };
    const users = (accountIds) => ({ edges: accountIds.map((accountId) => ({ node: { accountId } })), pageInfo: { hasNextPage: authorshipTruncated } });
    return ok({ data: {
      confluencePageCreator: users(authorship.creatorAccountIds),
      confluencePageContributors: users(authorship.contributorAccountIds),
    } });
  });
  const client = {
    requestJira: async (path, options) => {
      const value = path.value;
      if (value.includes('/rest/api/3/project/')) return ok({ key: 'KORCA' });
      if (value.includes('/rest/api/3/user/bulk?')) {
        const params = new URLSearchParams(value.split('?')[1]);
        const accountIds = params.getAll('accountId');
        calls.userReads.push(...accountIds);
        return ok({ values: accountIds.filter((accountId) => userNames[accountId] !== undefined)
          .map((accountId) => ({ accountId, displayName: userNames[accountId] })) });
      }
      if (value.includes('/rest/api/3/user?')) {
        const accountId = decodeURIComponent(value.split('accountId=')[1].split('&')[0]);
        calls.userReads.push(accountId);
        const displayName = userNames[accountId];
        if (displayName === undefined) return { ok: false, status: 404 };
        return ok({ accountId, displayName });
      }
      if (value.includes('/search/jql')) {
        const body = JSON.parse(options.body);
        calls.jql.push(body);
        if (jqlStatus !== 200) return { ok: false, status: jqlStatus };
        const requested = [...body.jql.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
        const keys = visibleKeys ? requested.filter((key) => visibleKeys.includes(key)) : requested;
        return ok({ isLast: !jqlIncomplete, issues: keys.map((key) => ({ key })) });
      }
      if (value.includes('/user/assignable/search')) {
        const accountId = decodeURIComponent(value.split('accountId=')[1].split('&')[0]);
        calls.assignable.push(accountId);
        return ok([{ accountId }]);
      }
      return { ok: false, status: 404 };
    },
    requestConfluence: async (path) => {
      const value = path.value;
      if (value.includes('/wiki/api/v2/pages?')) {
        const ids = new URLSearchParams(value.split('?')[1]).get('id').split(',');
        calls.pageReads.push(...ids);
        const results = ids.filter((pageId) => pagesById[pageId]).map((pageId) => ({
          id: pageId, title: pagesById[pageId].title, authorId: null,
          version: { createdAt: RESOLVED_AT },
          _links: { base: 'https://korca.atlassian.net/wiki', webui: `/spaces/KORCA/pages/${pageId}` },
        }));
        return ok({ results, _links: { base: 'https://korca.atlassian.net/wiki' } });
      }
      if (value.includes('/wiki/api/v2/pages/')) {
        const pageId = value.split('/pages/')[1].split('?')[0];
        calls.pageReads.push(pageId);
        const page = pagesById[pageId];
        if (!page) return { ok: false, status: 404 };
        return ok({
          id: pageId, title: page.title, authorId: null,
          labels: { results: (page.labels || []).map((name) => ({ name })) },
          version: { createdAt: RESOLVED_AT },
          _links: { base: 'https://korca.atlassian.net/wiki', webui: `/spaces/KORCA/pages/${pageId}` },
        });
      }
      calls.cql.push(value);
      if (cqlStatus !== 200) return { ok: false, status: cqlStatus };
      const cql = decodeURIComponent(value.split('cql=')[1].split('&')[0]);
      const requested = [...cql.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
      if (cql.includes('label = "superseded"')) {
        return ok({ results: requested.filter((id) => superseded.includes(id)).map((id) => ({ content: { id } })), _links: {} });
      }
      const topicMatch = /label = "(korca-topic-[^"]+)"/.exec(cql);
      if (topicMatch) {
        const wanted = topicMatch[1];
        const hits = Object.entries(pagesById)
          .filter(([id, page]) => (page?.label === wanted || (page?.labels || []).includes(wanted))
            && (!visiblePages || visiblePages.includes(id)))
          .map(([id, page]) => ({ content: { id, title: page?.title || `Page ${id}` } }));
        return ok({ results: hits, _links: {} });
      }
      const hits = visiblePages ? requested.filter((id) => visiblePages.includes(id)) : requested;
      return ok({ results: hits.map((id) => ({ content: { id, title: pagesById[id]?.title || `Page ${id}` } })), _links: {} });
    },
    requestTeamworkGraph: (query, variables, opName) => {
      calls.requests.push({
        opName,
        aliases: Math.max(1, Object.keys(variables || {})
          .filter((name) => /\d+$/.test(name) && !/^queryKey$/.test(name)).length),
      });
      return twg(query, variables, opName);
    },
  };
  t.mock.method(api, 'asUser', () => client);
  return calls;
}
