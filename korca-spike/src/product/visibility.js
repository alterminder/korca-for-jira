import api, { route } from '@forge/api';
import { escapeJqlString, mapLimit } from './jira.js';
import {
  MAX_PR_CREATOR_LOOKUPS,
  parsePrEvidenceId,
  readIssuePullRequests,
  readIssuePullRequestsBatch,
  readPrCreators,
  readPrCreatorsBatch,
} from './graph.js';
import {
  MAX_DOC_PAGES,
  escapeCqlString,
  findSupersededPageIds,
  isSuperseded,
  parseDocEvidenceId,
  readPageAuthorship,
  readPageAuthorshipBatch,
  readPageDetailsBulk,
  spaceFilterCql,
} from './confluence.js';
import { defaultSettings } from './settings.js';

function unavailable(stage) {
  return Object.assign(new Error('UNAVAILABLE'), { stage });
}

const user = (accountId) => (accountId ? api.asUser(accountId) : api.asUser());

const TWG_BATCH_CONCURRENCY = 2;

export function createConcurrencyLimiter(limit = TWG_BATCH_CONCURRENCY) {
  const max = Math.max(1, Math.trunc(Number(limit) || TWG_BATCH_CONCURRENCY));
  let active = 0;
  const waiters = [];
  const run = async (fn) => {
    if (active >= max) {
      await new Promise((resolve) => waiters.push(resolve));
    } else {
      active += 1;
    }
    try {
      return await fn();
    } finally {
      if (waiters.length) waiters.shift()();
      else active -= 1;
    }
  };
  run.limit = max;
  return run;
}
const batchSizes = { prs: { size: 10 }, creators: { size: 10 }, authorship: { size: 5 } };
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);

function httpStatusOf(error) {
  const match = /Teamwork Graph HTTP (\d{3})/.exec(String(error?.message || ''));
  return match ? Number(match[1]) : null;
}

const DENIAL = /permission|forbidden|denied|unauthori[sz]ed|not found/i;
const LOAD_CEILING = /throttl|rate[ _-]?limit|too many|complex|exceed|depth|budget|limit/i;

function isLimitRejection(error) {
  const message = String(error?.message || '');
  return message.includes('GraphQL error') && !DENIAL.test(message) && LOAD_CEILING.test(message);
}

function diagOf(error) {
  const status = httpStatusOf(error);
  const message = String(error?.message || '');
  let code = 'error';
  if (error?.code === 'budget' || message.includes('BUDGET_EXHAUSTED')) code = 'budget';
  else if (status) code = RETRYABLE_STATUS.has(status) ? 'http-retryable' : 'http';
  else if (message.includes('GraphQL error')) {
    if (/THROTTL|RATE_LIMIT/i.test(message) || isLimitRejection(error)) code = 'throttled';
    else if (message.includes('QUERY_NOT_FOUND')) code = 'query-not-found';
    else code = 'graphql';
  } else if (message.includes('could not be parsed')) code = 'parse';
  return { status, code };
}

function chargeAttempt(attemptBudget, cost) {
  if (!attemptBudget) return;
  if (attemptBudget.remaining < cost) {
    throw Object.assign(new Error('BUDGET_EXHAUSTED'), { code: 'budget' });
  }
  attemptBudget.remaining -= cost;
}

async function withTransientRetry(fn, attemptBudget = null, cost = 0) {
  const runOnce = () => {
    chargeAttempt(attemptBudget, cost);
    return fn();
  };
  try {
    return await runOnce();
  } catch (error) {
    if (error?.code === 'budget') throw error;
    const message = String(error?.message || '');
    const status = httpStatusOf(error);
    const limit = isLimitRejection(error);
    const httpRetryable = Boolean(status && RETRYABLE_STATUS.has(status));
    const permanent = !httpRetryable && !limit && (message.includes('GraphQL error')
      || /permission|forbidden|denied|unauthori[sz]ed|not found/i.test(message));
    const retryable = !permanent && (httpRetryable || limit
      || (!status && /fetch|network|ECONN|timeout|aborted/i.test(message)));
    if (!retryable) throw error;
    await new Promise((resolve) => setTimeout(resolve, limit ? 400 : 250));
    try {
      return await runOnce();
    } catch (second) {
      if (second?.code === 'budget' || !limit || !isLimitRejection(second)) throw second;
      await new Promise((resolve) => setTimeout(resolve, 800));
      return runOnce();
    }
  }
}

async function readInBatches(items, state, readBatch, readOne, {
  attemptBudget = null,
  concurrency = TWG_BATCH_CONCURRENCY,
  limiter = null,
} = {}) {
  const results = new Array(items.length);
  const queue = [];
  for (let i = 0; i < items.length; i += state.size) queue.push({ offset: i, chunk: items.slice(i, i + state.size) });
  const runLimited = limiter ? (fn) => limiter(fn) : (fn) => fn();
  const effectiveConcurrency = limiter ? Math.max(1, limiter.limit || concurrency) : concurrency;
  const worker = async () => {
    while (queue.length) {
      let { offset, chunk } = queue.shift();
      if (chunk.length > state.size) {
        const rest = [];
        for (let i = state.size; i < chunk.length; i += state.size) {
          rest.push({ offset: offset + i, chunk: chunk.slice(i, i + state.size) });
        }
        queue.unshift(...rest);
        chunk = chunk.slice(0, state.size);
      }
      if (chunk.length === 1) {
        try {
          results[offset] = await withTransientRetry(() => runLimited(() => readOne(chunk[0])), attemptBudget, 1);
        } catch (error) {
          results[offset] = { error };
        }
        continue;
      }
      try {
        const pages = await withTransientRetry(() => runLimited(() => readBatch(chunk)), attemptBudget, chunk.length);
        for (let i = 0; i < chunk.length; i += 1) results[offset + i] = pages[i];
      } catch (error) {
        if (error?.code === 'budget') {
          for (let i = 0; i < chunk.length; i += 1) results[offset + i] = { error };
          continue;
        }
        const message = String(error?.message || '');
        const status = httpStatusOf(error);
        const isThrottle = Boolean(status && RETRYABLE_STATUS.has(status))
          || /THROTTL|RATE_LIMIT/i.test(message);
        if (!message.includes('GraphQL error') || isThrottle) {
          for (let i = 0; i < chunk.length; i += 1) results[offset + i] = { error };
          continue;
        }
        if (isLimitRejection(error)) {
          for (let i = 0; i < chunk.length; i += 1) results[offset + i] = { error };
          continue;
        }
        state.size = Math.max(1, Math.floor(chunk.length / 2));
        console.log('KORCA_TWG_BATCH_SPLIT', JSON.stringify({ size: state.size }));
        const mid = Math.ceil(chunk.length / 2);
        queue.unshift({ offset, chunk: chunk.slice(0, mid) }, { offset: offset + mid, chunk: chunk.slice(mid) });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(effectiveConcurrency, queue.length) }, () => worker()));
  return results;
}

async function filterPullRequestsForViewer(stored, evidence, visibleKeys, cloudId, strict = false,
  accountId = null, twgLimiter = null,
) {
  if (!stored) return null;
  if (stored.status !== 'ok' || !Array.isArray(stored.pulls)) {
    if (strict) throw unavailable('pr-stored');
    return { status: 'unavailable' };
  }
  const issueIdByKey = new Map(evidence.map((item) => [item.key, item.issueId]));
  const byIssue = new Map();
  for (const pr of stored.pulls) {
    if (!pr?.id || !visibleKeys.has(pr.issueKey)) continue;
    byIssue.set(pr.issueKey, [...(byIssue.get(pr.issueKey) || []), pr]);
  }
  const pulls = [];
  let truncated = false;
  try {
    const entries = [...byIssue].map(([issueKey, storedPrs]) => ({
      key: issueKey, issueId: issueIdByKey.get(issueKey), storedPrs,
    }));
    const pages = await readInBatches(entries.filter((entry) => entry.issueId), batchSizes.prs,
      (chunk) => readIssuePullRequestsBatch(user(accountId), cloudId, chunk),
      (entry) => readIssuePullRequests(user(accountId), cloudId, entry),
      { limiter: twgLimiter });
    let pageIndex = 0;
    for (const { storedPrs, issueId } of entries) {
      if (!issueId) throw new Error('UNAVAILABLE');
      const fresh = pages[pageIndex];
      pageIndex += 1;
      if (fresh.error) throw fresh.error;
      truncated ||= fresh.truncated;
      const storedIds = new Set(storedPrs.map(({ id }) => id));
      for (const pr of fresh.pulls) {
        if (storedIds.has(pr.id)) pulls.push(pr);
      }
    }
  } catch (error) {
    if (strict) throw unavailable('pr-read');
    return { status: 'unavailable', diag: diagOf(error) };
  }
  if (strict && truncated) throw unavailable('pr-truncated');
  return { status: 'ok', pulls, truncated };
}

async function filterDocInputsForViewer(docInputs, cloudId, strict = false, allowedSpaceKeys = [], time = null,
  accountId = null, maxPages = MAX_DOC_PAGES, twgLimiter = null,
) {
  if (!docInputs.length) return { inputs: [], failed: false, truncated: false };
  let truncated = false;
  try {
    const pageIds = [];
    for (const input of docInputs) {
      const parsed = parseDocEvidenceId(input.evidenceId);
      if (!parsed || parsed.pageId !== input.pageId || parsed.accountId !== input.accountId
        || !['creator', 'contributor'].includes(input.role)) throw new Error('UNAVAILABLE');
      if (!pageIds.includes(input.pageId)) pageIds.push(input.pageId);
    }
    if (pageIds.length > Math.max(MAX_DOC_PAGES, maxPages)) throw new Error('UNAVAILABLE');
    const slices = [];
    for (let i = 0; i < pageIds.length; i += MAX_DOC_PAGES) slices.push(pageIds.slice(i, i + MAX_DOC_PAGES));
    const fetchVisible = async (slice) => {
      const cql = `type = page AND id in (${slice.map((id) => `"${escapeCqlString(id)}"`).join(', ')})${spaceFilterCql(allowedSpaceKeys)}`;
      const response = await user(accountId).requestConfluence(route`/wiki/rest/api/search?cql=${cql}&limit=${slice.length + 1}`);
      if (!response.ok) throw new Error('UNAVAILABLE');
      const body = await response.json();
      if (!Array.isArray(body.results) || body._links?.next
        || (Number.isFinite(body.totalSize) && body.totalSize > body.results.length)) throw new Error('UNAVAILABLE');
      return body.results
        .map((result) => (result?.content?.id != null ? String(result.content.id) : null)).filter(Boolean);
    };
    const readVisible = async () => new Set((await mapLimit(slices, TWG_BATCH_CONCURRENCY, fetchVisible)).flat());
    const visiblePageIds = await (time ? time('doc-cql', readVisible) : readVisible());
    const visibleSlices = slices.map((slice) => slice.filter((pageId) => visiblePageIds.has(pageId)))
      .filter((slice) => slice.length);
    const readSuperseded = async () => new Set((await mapLimit(visibleSlices, TWG_BATCH_CONCURRENCY,
      async (slice) => [...await findSupersededPageIds(user(accountId), slice)])).flat());
    const readDetails = async () => {
      const detailMaps = await mapLimit(visibleSlices, TWG_BATCH_CONCURRENCY,
        (slice) => readPageDetailsBulk(user(accountId), slice));
      return new Map(detailMaps.flatMap((map) => [...map]));
    };
    const [supersededIds, detailsById] = await Promise.all([
      time ? time('doc-superseded-cql', readSuperseded) : readSuperseded(),
      time ? time('doc-details-bulk', readDetails) : readDetails(),
    ]);
    const inputs = [];
    const readPages = async () => {
      const visibleIds = pageIds.filter((pageId) => visiblePageIds.has(pageId));
      const creditIds = visibleIds.filter((pageId) => {
        const details = detailsById.get(pageId);
        return !supersededIds.has(pageId) && !isSuperseded(details.title, details.labels);
      });
      const authorshipPages = await readInBatches(creditIds, batchSizes.authorship,
        (chunk) => readPageAuthorshipBatch(user(accountId), cloudId, chunk),
        (pageId) => readPageAuthorship(user(accountId), cloudId, pageId),
        { limiter: twgLimiter });
      const authorshipById = new Map(creditIds.map((pageId, i) => [pageId, authorshipPages[i]]));
      return pageIds.map((pageId) => {
        if (!authorshipById.has(pageId)) return null;
        const details = detailsById.get(pageId);
        const authorship = authorshipById.get(pageId);
        if (authorship.error) throw authorship.error;
        if (strict && authorship.truncated) throw unavailable('doc-truncated');
        truncated ||= authorship.truncated;
        return { pageId, details, authorship };
      });
    };
    const pageReads = await (time ? time('doc-page-reads', readPages) : readPages());
    for (const item of pageReads) {
      if (!item) continue;
      const { pageId, details, authorship } = item;
      for (const input of docInputs.filter((entry) => entry.pageId === pageId)) {
        const viewerIds = input.role === 'creator' ? authorship.creatorAccountIds : authorship.contributorAccountIds;
        if (!viewerIds.includes(input.accountId)) continue;
        inputs.push({
          ...input,
          title: details.title,
          url: details.url || input.url,
          modifiedAt: details.modifiedAt || input.modifiedAt,
        });
      }
    }
    return { inputs, failed: false, truncated };
  } catch (error) {
    if (strict) throw unavailable('doc-read');
    return { inputs: [], failed: true, truncated: false, diag: diagOf(error) };
  }
}

// Prove which of the given issue keys the CURRENT viewer can still see, in
// ONE bounded JQL read as the viewer. The completeness rules match the core
// evidence check: a complete page must end isLast:true with no token and no
// warnings, and every returned key must be one we asked about. Any failure
// throws unavailable('jql') so callers fail closed (the track record hides;
// the map shows rescan-needed). Live Jira caps a search/jql page at 100 hits,
// so callers must stay at 99 keys: the one extra maxResults slot is what lets
// a complete page report isLast:true.
export async function visibleIssueKeysForViewer(keys, accountId = null) {
  if (!keys.length) return new Set();
  const response = await user(accountId).requestJira(route`/rest/api/3/search/jql`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jql: `key in (${keys.map((key) => `"${escapeJqlString(key)}"`).join(', ')})`,
      fields: ['key'],
      maxResults: keys.length + 1,
    }),
  });
  if (!response.ok) throw unavailable('jql');
  const body = await response.json();
  if (body.isLast !== true || body.nextPageToken || body.warnings?.length
    || !Array.isArray(body.issues)
    || body.issues.some((issue) => typeof issue.key !== 'string' || !keys.includes(issue.key))) {
    throw unavailable('jql');
  }
  return new Set(body.issues.map(({ key }) => key));
}

export async function filterEvidenceForViewer(snapshot, viewer, {
  strict = false,
  failClosedSources = false,
  maxPrLookups = MAX_PR_CREATOR_LOOKUPS,
  settings = defaultSettings(),
  time = null,
  prefetchCreatorReads = false,
  impersonate = false,
  maxDocPages = MAX_DOC_PAGES,
  prAttemptBudget = null,
  twgLimiter = null,
  knownPrAuthors = null,
} = {}) {
  if (!viewer.installationId || !viewer.cloudId
    || snapshot.installationId !== viewer.installationId || snapshot.cloudId !== viewer.cloudId) {
    throw unavailable('scope');
  }
  const accountId = impersonate ? (viewer.accountId || null) : null;
  const prEnabled = settings.pullRequestsEnabled !== false;
  const docsEnabled = settings.confluenceEnabled !== false;
  const notes = new Set();
  const degraded = [];
  const hasIndexedAuthor = (prId, authorAccountId) => {
    if (!knownPrAuthors || !prId || !authorAccountId) return false;
    const entry = knownPrAuthors.get(prId);
    if (!entry) return false;
    return entry instanceof Set ? entry.has(authorAccountId) : Array.isArray(entry) && entry.includes(authorAccountId);
  };
  try {
    const stored = snapshot.evidence.filter((item) => item.kind === 'resolved-issue');
    const keys = [...new Set(stored.map(({ key }) => key))];
    if (keys.some((key) => typeof key !== 'string' || !key)) throw unavailable('shape');
    let visibleKeys = new Set();
    if (keys.length) {
      visibleKeys = await (time ? time('jql', () => visibleIssueKeysForViewer(keys, accountId)) : visibleIssueKeysForViewer(keys, accountId));
    }
    const evidence = stored.filter(({ key }) => visibleKeys.has(key));
    const byId = new Map(evidence.map((item) => [item.id, item]));
    const duplicateKeys = new Set(evidence.filter((item) => item.reason === 'duplicate').map((item) => item.key));
    const nonDuplicateIssueKeys = new Set(
      evidence
        .filter((item) => item.reason !== 'duplicate' && !duplicateKeys.has(item.key))
        .map((item) => item.key),
    );
    let creatorPrefetch = null;
    if (prefetchCreatorReads && prEnabled) {
      const prefetchPrIds = [];
      for (const input of snapshot.rankingInputs || []) {
        if (input?.kind !== 'pr-author') continue;
        const parsed = parsePrEvidenceId(input.evidenceId);
        if (!parsed || parsed.issueKey !== input.issueKey || parsed.accountId !== input.accountId
          || !nonDuplicateIssueKeys.has(input.issueKey)) continue;
        if (hasIndexedAuthor(parsed.prId, input.accountId)) continue;
        if (!prefetchPrIds.includes(parsed.prId) && prefetchPrIds.length < maxPrLookups) prefetchPrIds.push(parsed.prId);
      }
      if (prefetchPrIds.length) {
        const runPrefetch = async () => {
          const pages = await readInBatches(prefetchPrIds, batchSizes.creators,
            (chunk) => readPrCreatorsBatch(user(accountId), chunk),
            (prId) => readPrCreators(user(accountId), prId),
            { attemptBudget: prAttemptBudget, limiter: twgLimiter });
          return pages.map((page, i) => ({ prId: prefetchPrIds[i], ...page }));
        };
        creatorPrefetch = time ? time('creator-lookups', runPrefetch) : runPrefetch();
      }
    }
    const prRead = () => filterPullRequestsForViewer(snapshot.prContext, evidence, visibleKeys, viewer.cloudId,
      strict && !failClosedSources, accountId, twgLimiter);
    const docRead = () => filterDocInputsForViewer(
      (snapshot.rankingInputs || []).filter((input) => input?.kind === 'doc-author'),
      viewer.cloudId,
      strict && !failClosedSources,
      settings.confluenceSpaces || [],
      time,
      accountId,
      maxDocPages,
      twgLimiter,
    );
    const [prResult, docResult] = await Promise.all([
      prEnabled ? (time ? time('pr-rereads', prRead) : prRead()) : null,
      docsEnabled ? (time ? time('doc-rereads', docRead) : docRead()) : { inputs: [], failed: false, truncated: false },
    ]);
    let prContext = prResult;
    const prDiag = prContext?.diag;
    if (prContext) delete prContext.diag;
    let prDropped = false;
    if (failClosedSources && prContext && (prContext.status !== 'ok' || prContext.truncated)) {
      prDropped = true;
      notes.add('pr');
      degraded.push({ source: 'pr', stage: prContext.status !== 'ok' ? 'pr-read' : 'pr-truncated', ...(prDiag || {}) });
    }
    let docInputs = docResult.inputs;
    if (failClosedSources && (docResult.failed || docResult.truncated)) {
      docInputs = [];
      notes.add('doc');
      degraded.push({ source: 'doc', stage: docResult.failed ? 'doc-read' : 'doc-truncated', ...(docResult.diag || {}) });
    }
    const visiblePullByPair = new Map();
    if (prContext?.status === 'ok' && !prDropped) {
      for (const pr of prContext.pulls) {
        if (pr?.id && pr?.issueKey) {
          visiblePullByPair.set(`${pr.id}@${pr.issueKey}`, pr);
        }
      }
    }
    const isPrAuthorInput = (input) => input?.kind === 'pr-author';
    const candidatePullByEvidenceId = new Map();
    const lookupPrIds = [];
    for (const input of snapshot.rankingInputs || []) {
      if (!isPrAuthorInput(input)) continue;
      const parsed = parsePrEvidenceId(input.evidenceId);
      if (!parsed || parsed.issueKey !== input.issueKey || parsed.accountId !== input.accountId
        || !nonDuplicateIssueKeys.has(input.issueKey)) continue;
      const issuePr = visiblePullByPair.get(`${parsed.prId}@${parsed.issueKey}`);
      if (!issuePr) continue;
      candidatePullByEvidenceId.set(input.evidenceId, issuePr);
      if (hasIndexedAuthor(parsed.prId, input.accountId)) continue;
      if (!lookupPrIds.includes(parsed.prId) && lookupPrIds.length < maxPrLookups) {
        lookupPrIds.push(parsed.prId);
      }
    }
    const creatorIdsByPrId = new Map();
    let creatorCheckFailed = false;
    if (lookupPrIds.length) {
      try {
        let creatorPages;
        if (creatorPrefetch) {
          const prefetched = new Map((await creatorPrefetch).map((page) => [page.prId, page]));
          const limit = twgLimiter ? twgLimiter.limit : TWG_BATCH_CONCURRENCY;
          const runLimited = twgLimiter ? (fn) => twgLimiter(fn) : (fn) => fn();
          creatorPages = await mapLimit(lookupPrIds, limit, async (prId) => {
            const page = prefetched.get(prId);
            if (!page) {
              return {
                prId,
                ...await withTransientRetry(() => runLimited(() => readPrCreators(user(accountId), prId)), prAttemptBudget, 1),
              };
            }
            if (page.error) throw page.error;
            return page;
          });
        } else {
          const readCreators = async () => {
            const pages = await readInBatches(lookupPrIds, batchSizes.creators,
              (chunk) => readPrCreatorsBatch(user(accountId), chunk),
              (prId) => readPrCreators(user(accountId), prId),
              { attemptBudget: prAttemptBudget, limiter: twgLimiter });
            const failure = pages.find((page) => page.error);
            if (failure) throw failure.error;
            return pages.map((page, i) => ({ prId: lookupPrIds[i], ...page }));
          };
          creatorPages = await (time ? time('creator-lookups', readCreators) : readCreators());
        }
        for (const { prId, creatorAccountIds, truncated: creatorTruncated } of creatorPages) {
          if (creatorTruncated && (strict || failClosedSources)) {
            if (failClosedSources) {
              prDropped = true;
              notes.add('pr');
              degraded.push({ source: 'pr', stage: 'creator-truncated', status: null, code: 'truncated' });
            } else throw unavailable('creator-truncated');
          }
          if (prContext?.status === 'ok') prContext.truncated ||= creatorTruncated;
          creatorIdsByPrId.set(prId, creatorAccountIds);
        }
      } catch (error) {
        if (failClosedSources) {
          prDropped = true;
          notes.add('pr');
          degraded.push({ source: 'pr', stage: 'creator-read', ...diagOf(error) });
        } else if (strict) throw unavailable('creator-read');
        else creatorCheckFailed = true;
      }
    }
    const rankingInputs = [];
    for (const input of snapshot.rankingInputs || []) {
      if (input?.kind === 'doc-author') continue;
      if (isPrAuthorInput(input)) {
        if (prDropped) continue;
        const issuePr = candidatePullByEvidenceId.get(input.evidenceId);
        if (!issuePr) continue;
        if (!hasIndexedAuthor(issuePr.id, input.accountId)) {
          if (creatorCheckFailed) continue;
          const viewerCreatorIds = creatorIdsByPrId.get(issuePr.id);
          if (!viewerCreatorIds?.includes(input.accountId)) continue;
        }
        rankingInputs.push({
          ...input,
          title: issuePr.title ?? input.title,
          status: issuePr.status ?? input.status,
        });
        continue;
      }
      const source = byId.get(input.evidenceId);
      if (source && source.reason !== 'duplicate' && source.resolverAccountId === input.resolverAccountId
        && source.key === input.issueKey) {
        rankingInputs.push(input);
      }
    }
    rankingInputs.push(...docInputs);
    const survivingInputIds = new Set(rankingInputs.map(({ evidenceId }) => evidenceId));
    const explanation = Array.isArray(snapshot.explanation?.sourceIds)
      && snapshot.explanation.sourceIds.length > 0
      && snapshot.explanation.sourceIds.every((id) => (
        String(id).startsWith('pr:')
          ? Boolean(parsePrEvidenceId(id)) && survivingInputIds.has(id)
          : survivingInputIds.has(id)
      )) ? snapshot.explanation : null;
    if (prDropped && prContext) prContext = { status: 'unavailable' };
    return {
      evidence,
      rankingInputs,
      explanation,
      prContext,
      coverage: {
        jira: evidence.length ? 'observed' : 'no-observed-data',
        graph: prContext?.status === 'ok' && prContext.pulls.length ? 'observed' : 'no-observed-data',
        docs: docInputs.length ? 'observed' : 'no-observed-data',
        notes: [...notes],
        degraded,
      },
    };
  } catch (error) {
    throw error?.stage ? error : new Error('UNAVAILABLE');
  }
}
