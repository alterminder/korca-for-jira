import { randomUUID } from 'node:crypto';
import api from '@forge/api';
import { Queue } from '@forge/events';
import * as store from './store.js';
import { createConcurrencyLimiter, filterEvidenceForViewer } from './visibility.js';
import {
  CHECK_LEASE_CLASS, INDEX_LEASE_CLASS, checkLeaseSlot, claimSqlLease, createLeaseGuard,
  createSqlBudget, indexLeaseSlot, isSqlRateLimitError, releaseSqlLease,
} from './sqlAdmission.js';
import {
  createRunBudget, discoverPullRequests, discoverRunbooks, indexBackoffSeconds, spend,
} from './expertiseIndex.js';
import { parsePrEvidenceId } from './graph.js';
import { displayNamesFor } from './jira.js';
import { defaultSettings } from './settings.js';
import { safeErrorCode } from './handlers.js';

const expertiseQueue = new Queue({ key: 'expertise-queue' });

export const CHECK_RUN_KIND = 'viewer-check';

export const CHECK_MAX_ISSUE_KEYS = 2000;
export const CHECK_ISSUE_CHUNK = 99;
export const CHECK_MAX_DOC_PAGES = 200;
export const CHECK_DOC_CHUNK = 10;
export const CHECK_MAX_PR_LOOKUPS = 400;
export const CHECK_PR_CHUNK = 20;
export const CHECK_TOPIC_GROUP = 20;
export const CHECK_MAX_STATEMENTS_PER_RUN = 400;
export const VIEWER_CHECK_TWG_CONCURRENCY = 5;
const CHECK_TOPIC_BATCH = VIEWER_CHECK_TWG_CONCURRENCY;
export const CHECK_CONTINUATION_DELAY_S = 30;
export const CHECK_MAX_CONTINUATIONS = 10;
export const CHECK_MAX_NAMES_PER_RUN = 500;
export const CHECK_STALL_RETRY_MS = 2 * 60 * 1000;
const CHECK_HEARTBEAT_MS = 45 * 1000;

const kindOf = (evidenceId) => {
  const prefix = String(evidenceId || '').split(':')[0];
  if (prefix === 'pr') return 'pr-author';
  if (prefix === 'doc') return 'doc-author';
  return 'resolved-issue';
};

function withPrRecency(inputs) {
  const resolvedAtByKey = new Map();
  for (const input of inputs) {
    if (input.kind === 'pr-author' || !input.issueKey || !input.resolvedAt) continue;
    const at = resolvedAtByKey.get(input.issueKey);
    if (!at || input.resolvedAt > at) resolvedAtByKey.set(input.issueKey, input.resolvedAt);
  }
  return inputs.map((input) => (input.kind === 'pr-author' && !input.resolvedAt && resolvedAtByKey.has(input.issueKey)
    ? { ...input, resolvedAt: resolvedAtByKey.get(input.issueKey) }
    : input));
}

export function checkedSnapshotOf({ installationId, cloudId, items, days = new Map() }) {
  const evidence = [];
  const rankingInputs = [];
  const pulls = [];
  const kinds = new Map();
  const issueKeysOf = new Map();
  for (const item of items) {
    const input = item.input || {};
    if (item.kind === 'resolved-issue') {
      const stored = input.evidence;
      if (!stored?.key || !stored.id) continue;
      evidence.push({
        ...stored,
        issueCreatedAt: item.issueCreatedAt || days.get(stored.key) || stored.issueCreatedAt || null,
      });
      if (input.rankingInput) rankingInputs.push(input.rankingInput);
      kinds.set(item.evidenceId, 'resolved-issue');
      issueKeysOf.set(item.evidenceId, stored.key);
      continue;
    }
    if (item.kind === 'pr-author') {
      const stored = input.rankingInput;
      if (!stored?.evidenceId || !stored.issueKey) continue;
      rankingInputs.push(stored);
      const pr = input.pr || {};
      pulls.push({
        id: pr.id || stored.prId || stored.evidenceId,
        issueKey: stored.issueKey,
        title: pr.title || null,
        url: pr.url || null,
        status: pr.status || null,
      });
      kinds.set(item.evidenceId, 'pr-author');
      issueKeysOf.set(item.evidenceId, stored.issueKey);
      continue;
    }
    if (item.kind === 'doc-author') {
      const stored = input.docAuthor || input.rankingInput;
      if (!stored?.evidenceId || !stored.pageId) continue;
      rankingInputs.push({ ...stored, kind: 'doc-author' });
      kinds.set(item.evidenceId, 'doc-author');
    }
  }
  const dated = withPrRecency(rankingInputs);
  const createdAtByKey = new Map(evidence.map((item) => [item.key, item.issueCreatedAt || null]));
  const inputsById = new Map(items.filter((item) => item.input)
    .map((item) => [item.evidenceId, item.input]));
  return {
    snapshot: {
      installationId,
      cloudId,
      evidence,
      rankingInputs: dated,
      prContext: pulls.length ? { status: 'ok', pulls, truncated: false } : null,
    },
    evidenceIds: [...new Set([
      ...evidence.map((item) => item.id),
      ...dated.map((input) => input.evidenceId),
    ])],
    keys: [...new Set(evidence.map((item) => item.key))],
    pageIds: [...new Set(dated.filter((input) => input.kind === 'doc-author').map((input) => input.pageId))],
    kinds,
    issueKeysOf,
    createdAtByKey,
    inputsById,
  };
}

function checkRowsFor({
  scope, runId, topicKey, shape, survivors, checkedAt,
}) {
  const rows = [];
  for (const evidenceId of survivors) {
    const kind = shape.kinds.get(evidenceId) || kindOf(evidenceId);
    const issueKey = shape.issueKeysOf.get(evidenceId) || null;
    const input = shape.inputsById.get(evidenceId) || null;
    const component = kind === 'resolved-issue'
      ? String(input?.evidence?.components?.[0] || '').slice(0, 128)
      : '';
    rows.push({
      ...scope,
      runId,
      topicKey,
      evidenceId,
      kind,
      issueKey,
      component: component || null,
      issueCreatedAt: issueKey ? shape.createdAtByKey.get(issueKey) || null : null,
      checkedAt,
      stage: 'staging',
      input: shape.inputsById.get(evidenceId) || null,
    });
  }
  return rows;
}

function indexedPrAuthorsOf(rows) {
  const byPrId = new Map();
  for (const row of rows || []) {
    if (row?.kind !== 'pr-author') continue;
    const parsed = parsePrEvidenceId(row.evidenceId);
    const accountId = typeof row.accountId === 'string' && row.accountId ? row.accountId : null;
    if (!parsed?.prId || !accountId || parsed.accountId !== accountId) continue;
    let set = byPrId.get(parsed.prId);
    if (!set) {
      set = new Set();
      byPrId.set(parsed.prId, set);
    }
    set.add(accountId);
  }
  return byPrId;
}

function isSameRawRow(existing, candidate) {
  if (!existing) return false;
  return existing.kind === candidate.kind
    && (existing.accountId || null) === (candidate.accountId || null)
    && (existing.issueKey || null) === (candidate.issueKey || null)
    && (existing.refKey || null) === (candidate.refKey || null)
    && JSON.stringify(existing.input || {}) === JSON.stringify(candidate.input || {});
}

async function filterTopicInChunks(shape, viewer, {
  maxPrs, settings, twgLimiter = null, knownPrAuthors = null,
}) {
  const { snapshot } = shape;
  const issueKeys = shape.keys;
  const pageIds = settings.confluenceEnabled !== false ? shape.pageIds : [];
  if (issueKeys.length <= CHECK_ISSUE_CHUNK && pageIds.length <= CHECK_DOC_CHUNK) {
    return filterEvidenceForViewer(snapshot, viewer, {
      failClosedSources: true,
      maxPrLookups: maxPrs,
      settings,
      prefetchCreatorReads: true,
      impersonate: true,
      twgLimiter,
      knownPrAuthors,
    });
  }
  const keyChunks = [];
  for (let i = 0; i < issueKeys.length; i += CHECK_ISSUE_CHUNK) {
    keyChunks.push(new Set(issueKeys.slice(i, i + CHECK_ISSUE_CHUNK)));
  }
  const docChunks = [];
  for (let i = 0; i < pageIds.length; i += CHECK_DOC_CHUNK) {
    docChunks.push(new Set(pageIds.slice(i, i + CHECK_DOC_CHUNK)));
  }
  const sliceCount = Math.max(keyChunks.length, docChunks.length, 1);
  const evidence = [];
  const rankingInputs = [];
  const degraded = [];
  let remainingPrs = maxPrs;
  for (let idx = 0; idx < sliceCount; idx += 1) {
    const keys = keyChunks[idx] || new Set();
    const pages = docChunks[idx] || new Set();
    const sliceEvidence = snapshot.evidence.filter((item) => keys.has(item.key));
    const sliceInputs = snapshot.rankingInputs.filter((input) => (
      input.kind === 'doc-author' ? pages.has(input.pageId) : keys.has(input.issueKey)
    ));
    const slicePulls = (snapshot.prContext?.pulls || []).filter((pr) => keys.has(pr.issueKey));
    const slicePrCount = new Set(slicePulls.map((pr) => pr.id)).size;
    const sliceMaxPrs = Math.min(slicePrCount, remainingPrs);
    remainingPrs = Math.max(0, remainingPrs - sliceMaxPrs);
    const visible = await filterEvidenceForViewer({
      installationId: snapshot.installationId,
      cloudId: snapshot.cloudId,
      evidence: sliceEvidence,
      rankingInputs: sliceInputs,
      prContext: slicePulls.length ? { status: 'ok', pulls: slicePulls, truncated: false } : null,
    }, viewer, {
      failClosedSources: true,
      maxPrLookups: sliceMaxPrs,
      settings,
      prefetchCreatorReads: true,
      impersonate: true,
      twgLimiter,
      knownPrAuthors,
    });
    evidence.push(...(visible.evidence || []));
    rankingInputs.push(...(visible.rankingInputs || []));
    degraded.push(...(visible.coverage?.degraded || []));
  }
  return { evidence, rankingInputs, coverage: { degraded } };
}

export async function runViewerCheckPass({
  installationId, cloudId, projectKey, viewerAccountId, runId,
  settings = defaultSettings(), now = Date.now, log = () => {}, limits = {}, attempt = 0,
}) {
  await store.runProductMigrations();
  const record = await store.loadCheckRun(runId);
  if (!record) return { status: 'skipped', reason: 'RUN_NOT_FOUND' };
  if (record.installationId !== installationId || record.cloudId !== cloudId
    || record.projectKey !== projectKey || record.viewerAccountId !== viewerAccountId) {
    log({ action: 'viewer_check_refused', code: 'RUN_SCOPE_MISMATCH', projectKey: record.projectKey });
    return { status: 'skipped', reason: 'RUN_SCOPE_MISMATCH' };
  }
  const ownerId = randomUUID();
  const slotKey = checkLeaseSlot(record);
  let lease = null;
  try {
    lease = await claimSqlLease({ installationId, slotKey, leaseClass: CHECK_LEASE_CLASS, ownerId, now });
  } catch (error) {
    if (!isSqlRateLimitError(error)) throw error;
    log({ action: 'sql-rate-limited', code: 'SQL_LEASE_CLAIM', leaseClass: CHECK_LEASE_CLASS, retryAfterMs: 60000 });
    return { status: 'refused', reason: 'SQL_RATE_LIMIT', retryAfterMs: 60000 };
  }
  if (!lease) return { status: 'refused', reason: 'ADMISSION_LEASE', retryAfterMs: 60000 };
  const guard = createLeaseGuard({ installationId: record.installationId, slotKey, ownerId, revision: lease.revision, now, log });
  try {
    return await checkPassBody({
      installationId: record.installationId, cloudId: record.cloudId, projectKey: record.projectKey,
      viewerAccountId: record.viewerAccountId, runId, settings, now, log, limits, guard, attempt,
    });
  } finally {
    await releaseSqlLease({ installationId: record.installationId, slotKey, ownerId, now }).catch(() => {});
  }
}

async function checkPassBody({
  installationId, cloudId, projectKey, viewerAccountId, runId, settings, now, log, limits, guard, attempt = 0,
}) {
  const run = await store.loadCheckRun(runId);
  if (!run || run.status !== 'pending') return { status: 'skipped', reason: 'RUN_NOT_PENDING' };
  const scope = { installationId, cloudId, projectKey, viewerAccountId };
  const viewer = { installationId, cloudId, accountId: viewerAccountId };
  const sqlBudget = createSqlBudget({ installationId, now, log });
  const budget = createRunBudget({
    sqlBudget,
    limits: { statements: limits.statements ?? CHECK_MAX_STATEMENTS_PER_RUN },
  });
  const maxKeys = limits.keys ?? CHECK_MAX_ISSUE_KEYS;
  const maxPages = limits.pages ?? CHECK_MAX_DOC_PAGES;
  const maxPrs = limits.prs ?? CHECK_MAX_PR_LOOKUPS;
  const maxContinuations = limits.maxContinuations ?? CHECK_MAX_CONTINUATIONS;
  const state = {
    checkedTopics: Number(run.checkedCount) || 0,
    keys: 0,
    pages: 0,
    prs: 0,
    stoppedOnBudget: false,
    sourceDropped: Boolean(run.cursor?.sourceDropped),
    accountIds: new Set(),
  };
  const admit = async (work) => {
    const result = await spend(budget, work);
    return result.status === 'ok' ? { ok: true, value: result.value } : { ok: false };
  };
  const stoppedByAdmission = async () => {
    const reason = budget.totals.refused?.reason || 'SQL_ADMISSION';
    log({ action: 'viewer_check_refused', code: reason, projectKey });
    return {
      status: 'refused',
      reason,
      retryAfterMs: budget.totals.refused?.retryAfterMs || sqlBudget.refused()?.retryAfterMs || 60000,
      topics: state.checkedTopics,
      keys: state.keys,
      prs: state.prs,
      pages: state.pages,
      statements: budget.totals.statements,
    };
  };
  const passRevision = Date.parse(run.startedAt);
  let lastCursorTouchAt = now();
  const saveCursor = async (cursorTopicAfter, partial) => {
    const res = await admit(() => store.saveCheckCursor({
      runId,
      cursor: { topicAfter: cursorTopicAfter, sourceDropped: state.sourceDropped },
      checkedCount: state.checkedTopics,
      partial,
      budget,
    }));
    if (res.ok) lastCursorTouchAt = now();
    return res;
  };

  let topicAfter = run.cursor?.topicAfter || null;
  let reachedEnd = false;
  let aborted = null;
  const prEnabled = settings.pullRequestsEnabled !== false;
  const docsEnabled = settings.confluenceEnabled !== false;
  const viewerClient = api.asUser(viewerAccountId);
  const twgLimiter = createConcurrencyLimiter(limits.twgConcurrency ?? VIEWER_CHECK_TWG_CONCURRENCY);
  const indexState = await admit(() => store.loadIndexState(installationId, projectKey, budget));
  if (!indexState.ok) return stoppedByAdmission();
  const initialIndexGeneration = indexState.value ? Number(indexState.value.generation) : null;
  const initialLastRunAt = indexState.value ? (indexState.value.lastRunAt || null) : null;
  const initialPrRotationKey = indexState.value ? (indexState.value.prRotationKey || '') : null;
  const initialSourceCursorTopic = indexState.value ? (indexState.value.sourceCursorTopic || '') : null;
  const indexGeneration = Math.max(1, initialIndexGeneration || 1);
  const syncNames = async () => {
    if (!state.accountIds.size) return 0;
    try {
      const found = await displayNamesFor([...state.accountIds].slice(0, CHECK_MAX_NAMES_PER_RUN), viewerClient);
      const saved = await admit(() => store.saveCheckedNames({ ...scope, names: found, budget }));
      if (!saved.ok) {
        log({ action: 'viewer_check_names', code: 'SQL_BUDGET', projectKey });
        return 0;
      }
      return saved.value?.written ?? 0;
    } catch (error) {
      log({ action: 'viewer_check_names', code: safeErrorCode(error), projectKey });
      return 0;
    }
  };

  enumeration: for (;;) {
    const leaseState = await guard();
    if (leaseState === 'throttled') {
      return {
        status: 'refused', reason: 'SQL_RATE_LIMIT', retryAfterMs: 60000,
        topics: state.checkedTopics, keys: state.keys, prs: state.prs, pages: state.pages,
        statements: budget.totals.statements,
      };
    }
    if (leaseState !== true) {
      return {
        status: 'lost-lease', reason: 'SQL_LEASE_LOST',
        topics: state.checkedTopics, keys: state.keys, prs: state.prs, pages: state.pages,
        statements: budget.totals.statements,
      };
    }
    const page = await admit(() => store.loadIndexTopics({
      installationId, projectKey, after: topicAfter, limit: CHECK_TOPIC_GROUP, budget,
    }));
    if (!page.ok) return stoppedByAdmission();
    const topics = page.value;
    if (!topics.length) {
      reachedEnd = true;
      break;
    }
    for (let offset = 0; offset < topics.length; offset += CHECK_TOPIC_BATCH) {
      const batch = topics.slice(offset, offset + CHECK_TOPIC_BATCH);
      const topicKeys = batch.map((topic) => topic.topicKey);
      const evidence = await admit(() => store.loadIndexEvidenceForTopics({ ...scope, topicKeys, budget }));
      if (!evidence.ok) return stoppedByAdmission();
      let batchEvidence = evidence.value;
      const preDiscoveryPrAuthors = indexedPrAuthorsOf(batchEvidence);
      const resolvedRows = batchEvidence.filter((row) => row.kind === 'resolved-issue');
      const canDiscoverPrs = prEnabled && resolvedRows.length > 0 && state.prs < maxPrs;
      const canDiscoverDocs = docsEnabled && batch.length > 0 && state.pages < maxPages;
      if (canDiscoverPrs || canDiscoverDocs) {
        const [prFound, docFound] = await Promise.all([
          canDiscoverPrs
            ? discoverPullRequests({
              installationId, cloudId, projectKey, generation: indexGeneration,
              computedAs: 'user', rows: resolvedRows, graphClient: viewerClient,
              budget, log, maxIssues: Math.min(resolvedRows.length, Math.max(1, maxKeys - state.keys)),
              maxPrLookups: Math.min(CHECK_PR_CHUNK * batch.length, Math.max(0, maxPrs - state.prs)),
              persist: false,
              knownPrAuthors: preDiscoveryPrAuthors,
              twgLimiter,
            })
            : { rows: [] },
          canDiscoverDocs
            ? discoverRunbooks({
              installationId, cloudId, projectKey, generation: indexGeneration,
              computedAs: 'user', topics: batch, confluenceClient: viewerClient,
              budget, log, persist: false,
              twgLimiter,
            })
            : { rows: [] },
        ]);
        const discovered = [...(prFound.rows || []), ...(docFound.rows || [])];
        const existingByKey = new Map(batchEvidence.map((row) => [`${row.topicKey}|${row.evidenceId}`, row]));
        const changedDiscovered = discovered.filter((row) => !isSameRawRow(
          existingByKey.get(`${row.topicKey}|${row.evidenceId}`), row,
        ));
        if (changedDiscovered.length) {
          const rawSlot = indexLeaseSlot(installationId, projectKey);
          const rawOwner = randomUUID();
          let rawLease = null;
          try {
            rawLease = await claimSqlLease({
              installationId, slotKey: rawSlot, leaseClass: INDEX_LEASE_CLASS, ownerId: rawOwner, now,
            });
          } catch (error) {
            if (!isSqlRateLimitError(error)) throw error;
            return {
              status: 'refused', reason: 'SQL_RATE_LIMIT', retryAfterMs: 60000,
              topics: state.checkedTopics, keys: state.keys, prs: state.prs, pages: state.pages,
              statements: budget.totals.statements,
            };
          }
          let persistedRows = [];
          if (rawLease) {
            try {
              const latestState = await admit(() => store.loadIndexState(installationId, projectKey, budget));
              if (!latestState.ok) return stoppedByAdmission();
              const latest = latestState.value;
              const currentGen = latest ? Number(latest.generation) : null;
              const stateUnchanged = currentGen === initialIndexGeneration
                && (!latest || (
                  (latest.lastRunAt || null) === initialLastRunAt
                  && (latest.prRotationKey || '') === initialPrRotationKey
                  && (latest.sourceCursorTopic || '') === initialSourceCursorTopic
                ));
              if (stateUnchanged) {
                const currentRaw = await admit(() => store.loadIndexEvidenceForTopics({ ...scope, topicKeys, budget }));
                if (!currentRaw.ok) return stoppedByAdmission();
                const liveResolvedPairs = new Set(
                  currentRaw.value
                    .filter((row) => row.kind === 'resolved-issue' && row.issueKey)
                    .map((row) => `${row.topicKey}|${row.issueKey}`),
                );
                const stillValid = changedDiscovered.filter((row) =>
                  row.kind !== 'pr-author' || liveResolvedPairs.has(`${row.topicKey}|${row.issueKey}`));
                if (stillValid.length) {
                  const savedRaw = await admit(() => store.upsertIndexEvidence(stillValid, budget));
                  if (!savedRaw.ok) return stoppedByAdmission();
                  persistedRows = stillValid;
                }
              }
            } finally {
              await releaseSqlLease({ installationId, slotKey: rawSlot, ownerId: rawOwner, now }).catch(() => {});
            }
          }
          const toMerge = rawLease ? persistedRows : changedDiscovered;
          if (toMerge.length) {
            const byId = new Map(batchEvidence.map((row) => [`${row.topicKey}|${row.evidenceId}`, row]));
            for (const row of toMerge) byId.set(`${row.topicKey}|${row.evidenceId}`, row);
            batchEvidence = [...byId.values()];
          }
        }
      }
      const knownPrAuthors = indexedPrAuthorsOf(batchEvidence);
      const held = await admit(() => store.loadCheckedEvidenceIds({ ...scope, topicKeys, budget }));
      if (!held.ok) return stoppedByAdmission();
      const issueKeys = [...new Set(batchEvidence
        .filter((row) => row.kind !== 'doc-author' && row.issueKey).map((row) => row.issueKey))];
      const days = issueKeys.length
        ? await admit(() => store.loadIssueCreatedDays({ installationId, projectKey, issueKeys, budget }))
        : { ok: true, value: new Map() };
      if (!days.ok) return stoppedByAdmission();
      const work = [];
      for (const topic of batch) {
        const shape = checkedSnapshotOf({
          installationId, cloudId,
          items: batchEvidence.filter((row) => row.topicKey === topic.topicKey),
          days: days.value,
        });
        const topicPrCount = prEnabled && shape.snapshot.prContext
          ? new Set((shape.snapshot.prContext.pulls || []).map((pr) => pr.id)).size
          : 0;
        const topicPageCount = docsEnabled ? shape.pageIds.length : 0;
        const keyRoom = Math.max(0, maxKeys - state.keys);
        const prRoom = Math.max(0, maxPrs - state.prs);
        const pageRoom = Math.max(0, maxPages - state.pages);
        const outOfRoom = shape.keys.length > keyRoom || (topicPrCount > 0 && prRoom < 1)
          || (topicPageCount > 0 && pageRoom < 1);
        if (outOfRoom) {
          state.stoppedOnBudget = true;
          break;
        }
        const topicMaxPrs = Math.min(topicPrCount, CHECK_PR_CHUNK, prRoom);
        state.keys += shape.keys.length;
        state.pages += topicPageCount;
        state.prs += topicMaxPrs;
        work.push({ topic, shape, maxPrs: topicMaxPrs });
      }
      const results = await Promise.all(work.map(async (item) => {
        try {
          const visible = await filterTopicInChunks(item.shape, viewer, {
            maxPrs: item.maxPrs,
            settings,
            twgLimiter,
            knownPrAuthors,
          });
          return { ...item, visible, failed: null };
        } catch (error) {
          return { ...item, visible: null, failed: error };
        }
      }));
      const fenced = await admit(() => store.loadCheckRevocations({
        ...scope, topicKeys, afterRevision: passRevision, budget,
      }));
      if (!fenced.ok) return stoppedByAdmission();
      for (const result of results) {
        if (!result.visible) {
          if (['jql', 'scope', 'shape'].includes(result.failed?.stage)) {
            aborted = result.failed;
            break;
          }
          log({ action: 'viewer_check_topic', code: safeErrorCode(result.failed), projectKey });
          state.sourceDropped = true;
          topicAfter = result.topic.topicKey;
          continue;
        }
        if ((result.visible.coverage?.degraded || []).length) state.sourceDropped = true;
        const survivors = new Set([
          ...(result.visible.evidence || []).map((item) => item.id),
          ...(result.visible.rankingInputs || []).map((input) => input.evidenceId),
        ]);
        const blocked = fenced.value.get(result.topic.topicKey) || new Set();
        const stampable = [...survivors].filter((id) => !blocked.has(id));
        const stamped = await admit(() => store.stampChecked(checkRowsFor({
          scope, runId, topicKey: result.topic.topicKey, shape: result.shape,
          survivors: stampable, checkedAt: new Date(now()).toISOString(),
        }), budget));
        if (!stamped.ok) return stoppedByAdmission();
        for (const input of result.visible.rankingInputs || []) {
          const accountId = input.kind === 'pr-author' || input.kind === 'doc-author'
            ? input.accountId : input.resolverAccountId;
          if (accountId) state.accountIds.add(accountId);
        }
        const lost = new Set((result.visible.coverage?.degraded || [])
          .map((entry) => (entry.source === 'pr' ? 'pr-author' : entry.source === 'doc' ? 'doc-author' : null))
          .filter(Boolean));
        const previous = held.value.get(result.topic.topicKey) || new Set();
        const revoked = [...new Set([...previous, ...blocked])]
          .filter((id) => blocked.has(id) || !survivors.has(id))
          .filter((id) => !lost.has(result.shape.kinds.get(id) || kindOf(id)));
        if (revoked.length) {
          const deleted = await admit(() => store.dropCheckedEvidence({ ...scope,
            topicKey: result.topic.topicKey, evidenceIds: revoked, budget }));
          if (!deleted.ok) return stoppedByAdmission();
        }
        if (stampable.length) state.checkedTopics += 1;
        topicAfter = result.topic.topicKey;
      }
      if (aborted) {
        log({ action: 'viewer_check_jira', code: safeErrorCode(aborted), stage: aborted.stage, projectKey });
        await saveCursor(topicAfter, true);
        return {
          status: 'unavailable', reason: `JIRA_${aborted.stage}`,
          topics: state.checkedTopics, keys: state.keys, prs: state.prs, pages: state.pages,
          statements: budget.totals.statements,
        };
      }
      if (state.stoppedOnBudget) {
        const saved = await saveCursor(topicAfter, true);
        if (!saved.ok) return stoppedByAdmission();
        break enumeration;
      }
      if (now() - lastCursorTouchAt >= CHECK_HEARTBEAT_MS) {
        const hb = await saveCursor(topicAfter, false);
        if (!hb.ok) return stoppedByAdmission();
      }
    }
    const saved = await saveCursor(topicAfter, state.stoppedOnBudget);
    if (!saved.ok) return stoppedByAdmission();
    if (state.stoppedOnBudget) break;
    if (topics.length < CHECK_TOPIC_GROUP) {
      reachedEnd = true;
      break;
    }
  }

  if (state.stoppedOnBudget && attempt < maxContinuations) {
    await syncNames();
    return {
      status: 'continued',
      reason: 'BUDGET',
      topics: state.checkedTopics,
      keys: state.keys,
      prs: state.prs,
      pages: state.pages,
      partial: true,
      stoppedOnBudget: true,
      swept: false,
      statements: budget.totals.statements,
    };
  }

  const partial = state.stoppedOnBudget || state.sourceDropped || !reachedEnd;
  if (partial) {
    const prevState = await store.loadCheckState({
      installationId, projectKey, viewerAccountId, now: new Date(now()).toISOString(),
    });
    if (prevState.published?.runId && prevState.published.runId !== runId) {
      const carried = await admit(() => store.carryForwardCheckedRows({
        ...scope, fromRunId: prevState.published.runId, toRunId: runId, budget,
      }));
      if (!carried.ok) return stoppedByAdmission();
    }
  }
  const pruned = await admit(() => store.pruneInvalidatedCheckedRows({
    ...scope, runId, afterRevision: passRevision, budget,
  }));
  if (!pruned.ok) return stoppedByAdmission();
  const pub = await admit(() => store.publishCheckRun({
    runId,
    checkedCount: state.checkedTopics,
    partial,
    cursor: reachedEnd ? null : { topicAfter, sourceDropped: state.sourceDropped },
    now: new Date(now()).toISOString(),
    budget,
  }));
  if (!pub.ok) return stoppedByAdmission();
  const published = Boolean(pub.value);
  const swept = published && reachedEnd && !state.sourceDropped;
  if (published) {
    await admit(() => store.publishCheckRows({ ...scope, runId, budget })).catch(() => {});
    if (swept) {
      await admit(() => store.sweepCheckedRun({ ...scope, runId, budget })).catch(() => {});
    }
    await admit(() => store.clearSupersededRevocations({
      ...scope, notAfter: passRevision, budget,
    })).catch(() => {});
  }
  await syncNames();
  return {
    status: published ? 'ok' : 'skipped',
    reason: published ? null : 'RUN_NOT_PENDING',
    topics: state.checkedTopics,
    keys: state.keys,
    prs: state.prs,
    pages: state.pages,
    partial,
    stoppedOnBudget: state.stoppedOnBudget,
    swept,
    statements: budget.totals.statements,
  };
}

export function checkRunBody({
  installationId, cloudId, projectKey, viewerAccountId, runId, reason, attempt = 0, siteUrl = null,
}) {
  const body = {
    kind: CHECK_RUN_KIND, installationId, cloudId, projectKey, viewerAccountId, runId, reason,
  };
  if (attempt > 0) body.attempt = Math.trunc(attempt);
  if (siteUrl) body.siteUrl = siteUrl;
  return body;
}

const CHECK_REASONS = new Set(['open', 'manual', 'changed', 'continuation']);
const ACCOUNT_ID = /^(?!-1$)[A-Za-z0-9:._-]{1,128}$/;
const PROJECT_KEY = /^[A-Z][A-Z0-9_]{1,63}$/;

export function parseCheckRunBody(event) {
  const body = event?.body ?? event;
  if (!body || typeof body !== 'object' || body.kind !== CHECK_RUN_KIND) return null;
  const {
    installationId, cloudId, projectKey, viewerAccountId, runId, reason,
  } = body;
  if (![installationId, cloudId, runId].every((value) => typeof value === 'string' && value)) return null;
  if (!PROJECT_KEY.test(projectKey || '') || !ACCOUNT_ID.test(viewerAccountId || '')) return null;
  if (!reason || !CHECK_REASONS.has(reason)) return null;
  const attempt = Number.isInteger(body.attempt) && body.attempt > 0 ? body.attempt : 0;
  return {
    installationId, cloudId, projectKey, viewerAccountId, runId, reason, attempt,
    siteUrl: typeof body.siteUrl === 'string' ? body.siteUrl : null,
  };
}

export async function enqueueCheckRun({
  installationId, cloudId, projectKey, viewerAccountId, runId, reason, delayInSeconds, attempt = 0, siteUrl = null,
}) {
  const push = {
    body: checkRunBody({
      installationId, cloudId, projectKey, viewerAccountId, runId, reason, attempt, siteUrl,
    }),
    concurrency: { key: `viewer-check|${projectKey}|${viewerAccountId}`, limit: 1 },
  };
  if (delayInSeconds) push.delayInSeconds = delayInSeconds;
  return expertiseQueue.push(push);
}

export async function consumeViewerCheckRun(event, { now = Date.now, log = () => {}, limits = {} } = {}) {
  const startedAt = now();
  const job = parseCheckRunBody(event);
  if (!job) return { outcome: 'ignored', code: 'NOT_CHECK_RUN' };
  const settings = await store.loadSettings(job.installationId);
  const result = await runViewerCheckPass({ ...job, settings, now, log, limits });
  const durationMs = Math.max(0, now() - startedAt);
  if (result.status === 'refused') {
    const attempt = job.attempt + (result.reason === 'SQL_RATE_LIMIT' ? 1 : 0);
    const delayInSeconds = result.reason === 'SQL_RATE_LIMIT'
      ? indexBackoffSeconds(attempt)
      : Math.min(900, Math.max(1, Math.ceil((result.retryAfterMs || 60000) / 1000)));
    await enqueueCheckRun({ ...job, attempt, reason: 'continuation', delayInSeconds });
    log({
      action: 'viewer_check_deferred',
      code: result.reason,
      projectKey: job.projectKey,
      attempt,
      delayInSeconds,
      durationMs,
      topics: result.topics || 0,
    });
    return { outcome: 'deferred', code: result.reason, attempt, delayInSeconds, durationMs };
  }
  if (result.status === 'continued') {
    const attempt = job.attempt + 1;
    await enqueueCheckRun({ ...job, attempt, reason: 'continuation', delayInSeconds: CHECK_CONTINUATION_DELAY_S });
    log({
      action: 'viewer_check',
      code: 'CONTINUED',
      projectKey: job.projectKey,
      durationMs,
      attempt,
      topics: result.topics || 0,
      keys: result.keys || 0,
      prs: result.prs || 0,
      pages: result.pages || 0,
      statements: result.statements || 0,
    });
    return { outcome: 'continued', code: 'BUDGET', topics: result.topics, attempt, durationMs };
  }
  log({
    action: 'viewer_check',
    code: result.status === 'ok' ? 'DONE' : (result.reason || String(result.status || 'UNKNOWN').toUpperCase()),
    projectKey: job.projectKey,
    durationMs,
    attempt: job.attempt,
    topics: result.topics || 0,
    keys: result.keys || 0,
    prs: result.prs || 0,
    pages: result.pages || 0,
    partial: Boolean(result.partial),
    budgetStop: Boolean(result.stoppedOnBudget),
    swept: Boolean(result.swept),
    statements: result.statements || 0,
  });
  return { outcome: result.status, ...result, durationMs };
}

export async function requestViewerCheck({
  viewer, projectKey, reason = 'open', now = () => Date.now(), log = () => {},
}) {
  const nowMs = now();
  const at = new Date(nowMs).toISOString();
  const state = await store.loadCheckState({
    installationId: viewer.installationId, projectKey, viewerAccountId: viewer.accountId, now: at,
  });
  if (state.pending) {
    const lastProgress = Date.parse(state.pending.updatedAt || state.pending.startedAt || 0);
    if (Number.isFinite(lastProgress) && nowMs - lastProgress >= CHECK_STALL_RETRY_MS) {
      const staleBefore = new Date(nowMs - CHECK_STALL_RETRY_MS).toISOString();
      const wonRetry = await store.touchStalledCheckRun({
        runId: state.pending.runId, staleBefore, now: at,
      }).catch(() => false);
      if (wonRetry) {
        try {
          await enqueueCheckRun({
            installationId: viewer.installationId, cloudId: viewer.cloudId, projectKey,
            viewerAccountId: viewer.accountId, runId: state.pending.runId, reason: 'continuation',
            siteUrl: viewer.siteUrl,
          });
          log({ action: 'viewer_check_enqueued', projectKey, reason: 'continuation', retried: true });
          return {
            queued: true, running: true, retried: true, runId: state.pending.runId, published: state.published,
          };
        } catch (error) {
          log({ action: 'viewer_check_enqueue_failed', projectKey, code: safeErrorCode(error), retried: true });
        }
      }
    }
    return { queued: false, running: true, runId: state.pending.runId, published: state.published };
  }
  if (reason === 'open' && state.published && !state.stale) {
    return { queued: false, running: false, fresh: true, published: state.published };
  }
  const reserved = await store.reserveCheckRun({
    installationId: viewer.installationId, cloudId: viewer.cloudId, projectKey,
    viewerAccountId: viewer.accountId, computedAs: `user:${viewer.accountId}`,
  });
  if (!reserved.claimed) {
    return { queued: false, running: true, runId: reserved.runId, published: state.published };
  }
  try {
    await enqueueCheckRun({
      installationId: viewer.installationId, cloudId: viewer.cloudId, projectKey,
      viewerAccountId: viewer.accountId, runId: reserved.runId, reason, siteUrl: viewer.siteUrl,
    });
    log({ action: 'viewer_check_enqueued', projectKey, reason, retried: false });
  } catch (error) {
    log({ action: 'viewer_check_enqueue_failed', projectKey, code: safeErrorCode(error), retried: false });
    await store.failCheckRun({ runId: reserved.runId, message: safeErrorCode(error) }).catch(() => {});
    return { queued: false, running: false, failed: true, published: state.published };
  }
  return { queued: true, running: true, runId: reserved.runId, published: state.published };
}

export const RECHECK_KEY_CALLS = 2;
export const RECHECK_KEYS_PER_CALL = 99;
export const RECHECK_DOC_CALLS = 4;
export const RECHECK_PAGES_PER_CALL = 10;
export const RECHECK_MAX_PRS = 100;

export function recheckBudgetsFor(pageSize = 20) {
  const half = pageSize === 10;
  return {
    keyCalls: half ? 1 : RECHECK_KEY_CALLS,
    keysPerCall: RECHECK_KEYS_PER_CALL,
    docCalls: half ? 2 : RECHECK_DOC_CALLS,
    pagesPerCall: RECHECK_PAGES_PER_CALL,
    maxPrs: half ? 50 : RECHECK_MAX_PRS,
    maxNames: half ? 50 : 100,
  };
}

export function recheckChunks(topics, {
  keyCalls = RECHECK_KEY_CALLS, keysPerCall = RECHECK_KEYS_PER_CALL,
  docCalls = RECHECK_DOC_CALLS, pagesPerCall = RECHECK_PAGES_PER_CALL,
} = {}) {
  const slicesFor = (count) => (count > 0 ? Math.ceil(count / pagesPerCall) : 0);
  const chunks = [];
  const dropped = [];
  let totalSlices = 0;
  for (const topic of topics) {
    const keys = [...new Set(topic.keys || [])];
    const pages = [...new Set(topic.pageIds || [])];
    if (keys.length > keysPerCall) {
      dropped.push(topic.topicKey);
      continue;
    }
    let best = null;
    for (const chunk of chunks) {
      const addedKeys = keys.filter((key) => !chunk.keySet.has(key));
      if (chunk.keySet.size + addedKeys.length > keysPerCall) continue;
      const addedPages = pages.filter((pageId) => !chunk.pageSet.has(pageId));
      const oldSlices = slicesFor(chunk.pageSet.size);
      const newSlices = slicesFor(chunk.pageSet.size + addedPages.length);
      const deltaSlices = newSlices - oldSlices;
      if (totalSlices + deltaSlices > docCalls) continue;
      if (!best || deltaSlices < best.deltaSlices
        || (deltaSlices === best.deltaSlices && addedPages.length < best.addedPages.length)) {
        best = { chunk, addedPages, deltaSlices, isNew: false };
      }
    }
    if (!best && chunks.length < keyCalls) {
      const deltaSlices = slicesFor(pages.length);
      if (totalSlices + deltaSlices <= docCalls) {
        best = {
          chunk: { topics: [], keySet: new Set(), pageSet: new Set() },
          addedPages: pages,
          deltaSlices,
          isNew: true,
        };
      }
    }
    if (!best) {
      dropped.push(topic.topicKey);
      continue;
    }
    if (best.isNew) chunks.push(best.chunk);
    best.chunk.topics.push(topic);
    for (const key of keys) best.chunk.keySet.add(key);
    for (const pageId of best.addedPages) best.chunk.pageSet.add(pageId);
    totalSlices += best.deltaSlices;
  }
  return { chunks: chunks.map((chunk) => chunk.topics), dropped };
}

function distinctPrIdsOf(topic) {
  const ids = [];
  for (const input of topic.shape.snapshot.rankingInputs || []) {
    if (input?.kind !== 'pr-author') continue;
    const parsed = parsePrEvidenceId(input.evidenceId);
    if (parsed?.prId && !ids.includes(parsed.prId)) ids.push(parsed.prId);
  }
  return ids;
}

export function allocateRecheckPrs(chunks, budget = RECHECK_MAX_PRS) {
  const byChunk = chunks.map(() => new Set());
  const queues = chunks.flatMap((chunk, chunkIndex) => chunk.map((topic) => ({
    chunkIndex, prIds: distinctPrIdsOf(topic), next: 0,
  })));
  let remaining = budget;
  let progressed = true;
  while (remaining > 0 && progressed) {
    progressed = false;
    for (const queue of queues) {
      if (remaining <= 0) break;
      const taken = byChunk[queue.chunkIndex];
      while (queue.next < queue.prIds.length && taken.has(queue.prIds[queue.next])) queue.next += 1;
      if (queue.next >= queue.prIds.length) continue;
      taken.add(queue.prIds[queue.next]);
      queue.next += 1;
      remaining -= 1;
      progressed = true;
    }
  }
  return byChunk;
}

export async function recheckTopicsForViewer(topics, viewer, settings = defaultSettings(), time = null, {
  pageSize = 20,
} = {}) {
  if (!topics.length) return { byTopic: new Map(), dropped: [], degraded: [] };
  const budgets = recheckBudgetsFor(pageSize);
  const prEnabled = settings.pullRequestsEnabled !== false;
  const docsEnabled = settings.confluenceEnabled !== false;
  const prepared = topics.map((row) => (row.shape
    ? { ...row, keys: row.shape.keys, pageIds: docsEnabled ? row.shape.pageIds : [] }
    : row));
  const { chunks, dropped } = recheckChunks(prepared, budgets);
  const prBudgets = prEnabled ? allocateRecheckPrs(chunks, budgets.maxPrs) : chunks.map(() => new Set());
  const chunkPlans = chunks.map((chunk, index) => ({
    chunk, maxPrLookups: prBudgets[index].size, budgetedPrIds: prBudgets[index],
  }));
  const prAttemptBudget = { remaining: budgets.maxPrs };
  const results = [];
  for (const { chunk, maxPrLookups, budgetedPrIds } of chunkPlans) {
    const budgetedPulls = maxPrLookups > 0
      ? chunk.flatMap((topic) => (topic.shape.snapshot.prContext?.pulls || [])
        .filter((pr) => pr?.id && budgetedPrIds.has(pr.id)))
      : [];
    const budgetedInputs = chunk.flatMap((topic) => (topic.shape.snapshot.rankingInputs || []).filter((input) => {
      if (input?.kind !== 'pr-author') return true;
      if (maxPrLookups <= 0) return false;
      const parsed = parsePrEvidenceId(input.evidenceId);
      return Boolean(parsed && budgetedPrIds.has(parsed.prId));
    }));
    const merged = {
      installationId: viewer.installationId,
      cloudId: viewer.cloudId,
      evidence: chunk.flatMap((topic) => topic.shape.snapshot.evidence),
      rankingInputs: budgetedInputs,
      prContext: budgetedPulls.length
        ? { status: 'ok', pulls: budgetedPulls, truncated: false }
        : null,
    };
    const run = () => filterEvidenceForViewer(merged, viewer, {
      failClosedSources: true, maxPrLookups, settings, prefetchCreatorReads: true,
      maxDocPages: budgets.docCalls * budgets.pagesPerCall,
      prAttemptBudget,
    });
    results.push({ chunk, budgetedPrIds, visible: await (time ? time('page-recheck', run) : run()) });
  }
  const byTopic = new Map();
  const degraded = [];
  for (const { chunk, budgetedPrIds, visible } of results) {
    const survivors = new Set([
      ...(visible.evidence || []).map((item) => item.id),
      ...(visible.rankingInputs || []).map((input) => input.evidenceId),
    ]);
    const degradedSources = new Set((visible.coverage?.degraded || []).map((entry) => entry.source));
    for (const topic of chunk) {
      const kept = topic.shape.evidenceIds.filter((id) => survivors.has(id));
      let budgetTruncated = false;
      const expected = topic.shape.evidenceIds.filter((id) => {
        const kind = topic.shape.kinds.get(id);
        if (kind === 'doc-author') {
          if (!docsEnabled) return false;
          if (degradedSources.has('doc')) return false;
          return true;
        }
        if (kind !== 'pr-author') return true;
        if (!prEnabled) return false;
        if (degradedSources.has('pr')) return false;
        const parsed = parsePrEvidenceId(id);
        if (parsed && !budgetedPrIds.has(parsed.prId)) {
          budgetTruncated = true;
          return false;
        }
        return true;
      });
      byTopic.set(topic.topicKey, {
        ...topic,
        visible,
        survivors: new Set(kept),
        complete: expected.every((id) => survivors.has(id)),
        budgetTruncated,
        revoked: expected.filter((id) => !survivors.has(id)),
      });
    }
    degraded.push(...(visible.coverage?.degraded || []));
  }
  return { byTopic, dropped, degraded };
}

export async function recordReadRevocations({
  viewer, projectKey, entries, revision = Date.now(),
}) {
  if (!entries.length) return { revoked: 0, dropped: 0 };
  try {
    return await store.recordCheckedRevocations({
      installationId: viewer.installationId, cloudId: viewer.cloudId, projectKey,
      viewerAccountId: viewer.accountId, entries, revision,
    });
  } catch (error) {
    console.log('KORCA_EXPERTISE_REVOKE', JSON.stringify({
      code: safeErrorCode(error), topics: entries.length,
    }));
    return { revoked: 0, dropped: 0 };
  }
}
