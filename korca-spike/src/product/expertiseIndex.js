import { randomUUID } from 'node:crypto';
import api, { route } from '@forge/api';
import { InvocationError, InvocationErrorCode, Queue } from '@forge/events';
import * as store from './store.js';
import { defaultSettings } from './settings.js';
import { extractCloudId, trustedActor } from './jobs.js';
import { evidenceFromHit, extractResolverEntry, loadDoneStatusIds, mapLimit, readChangelog } from './jira.js';
import { resolutionFromEvent } from './outcomes.js';
import { prEvidenceId, readIssuePullRequestsBatch, readPrCreatorsBatch, withTwgRetry } from './graph.js';
import { collectTopicDocEvidence } from './confluence.js';
import {
  INDEX_LEASE_CLASS, claimRebuildAdmission, claimSqlLease, createLeaseGuard, createSqlBudget,
  indexLeaseSlot, isSqlRateLimitError, releaseSqlLease,
} from './sqlAdmission.js';

const expertiseQueue = new Queue({ key: 'expertise-queue' });

export const INDEX_RUN_KIND = 'index-run';
export const INDEX_EVENT_KIND = 'index-event';
export const TOPIC_LABEL_PREFIX = 'korca-topic-';

export const INDEX_PAGE_SIZE = 100;
export const INDEX_MAX_PAGES_PER_RUN = 20;
export const INDEX_MAX_ISSUES_PER_RUN = 2000;
export const INDEX_MAX_ROWS_PER_RUN = 30000;
export const INDEX_MAX_STATEMENTS_PER_RUN = 400;
export const INDEX_DOC_TOPICS_PER_RUN = 4;
export const INDEX_PR_ISSUES_PER_RUN = 50;
export const INDEX_PR_CREATOR_LOOKUPS_PER_RUN = 200;
export const REBUILD_DOC_TOPICS_PER_RUN = 40;
export const REBUILD_PR_ISSUES_PER_RUN = 200;
export const INCREMENTAL_OVERLAP_MS = 5 * 60 * 1000;
export const FULL_SWEEP_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;

export const INDEX_CURSOR_TTL_MS = 10 * 60 * 1000;
export const INDEX_CONTINUATION_DELAY_S = 30;
export const INDEX_EVENT_LEASE_DELAY_S = 15;
export const INDEX_EVENT_MAX_LEASE_RETRIES = 12;
export const INDEX_BACKOFF_BASE_S = 60;
export const INDEX_BACKOFF_CAP_S = 900;
export function indexBackoffSeconds(attempt = 1) {
  const step = Math.max(1, Math.trunc(attempt));
  return Math.min(INDEX_BACKOFF_CAP_S, INDEX_BACKOFF_BASE_S * (2 ** (step - 1)));
}
export const AUTO_BUILD_WINDOW_MS = 60 * 60 * 1000;
export const AUTO_BUILD_LIFECYCLE_PROJECT_CAP = 20;
export const AUTO_BUILD_STALL_MS = 5 * 60 * 1000;
export const INDEX_RUN_MAX_TRANSIENT_RETRIES = 5;
export const AUTO_BUILD_RUN_FAILED_MESSAGE = 'Korca could not finish building the map for this project. You can start it again.';
export const AUTO_BUILD_LIMIT_MESSAGE = 'Korca already started building this project\u2019s map in the last hour. It fills in on its own; check back shortly.';
export const AUTO_BUILD_BUSY_MESSAGE = 'Korca is busy with other work right now, so the map could not start building. Try again in a few minutes.';
export const AUTO_BUILD_FAILED_MESSAGE = 'Korca could not start building the map for this project.';

export const REBUILD_LIMIT_MESSAGE = 'The map was already rebuilt for this project in the last hour. Try again later.';
export const REBUILD_THROTTLE_MESSAGE = 'Korca is busy with other work right now, so try again shortly.';
export const PREREQUISITE_MESSAGE = 'Korca is not set up for this project yet';
export const FORBIDDEN_MESSAGE = 'Jira admin access is required';

const CONCURRENCY = 4;
const TWG_BATCH = 10;
const minuteBucket = (ms) => Math.floor(ms / 60000);
const dayBucket = (value) => (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0, 10) : null);
const iso = (ms) => new Date(ms).toISOString();

const GENERIC_LABELS = new Set(['korca-synthetic-seed', 'korca-sop']);
const GENERIC_LABEL_PATTERNS = [/^korca-seed-/, /^korca-bench-/, /^korca-contrast-.+-\d+$/];

const isGenericLabel = (label) =>
  GENERIC_LABELS.has(label) || GENERIC_LABEL_PATTERNS.some((pattern) => pattern.test(label));

export function indexTopicsForLabels({ installationId, projectKey, labels }) {
  const list = (Array.isArray(labels) ? labels : []).filter((label) => typeof label === 'string' && label !== '');
  const prefixed = list.filter((label) => label.startsWith(TOPIC_LABEL_PREFIX)
    && label.length > TOPIC_LABEL_PREFIX.length);
  const chosen = prefixed.length ? prefixed : list.filter((label) => !isGenericLabel(label));
  const seen = new Set();
  const topics = [];
  for (const label of chosen) {
    if (seen.has(label)) continue;
    seen.add(label);
    topics.push({
      label,
      topicKey: store.indexTopicKey({ installationId, projectKey, label }),
      topic: label.startsWith(TOPIC_LABEL_PREFIX) ? label.slice(TOPIC_LABEL_PREFIX.length) : label,
    });
  }
  return topics;
}

export function countersFrom(buckets, nowMs = Date.now()) {
  const today = iso(nowMs).slice(0, 10);
  const month = today.slice(0, 7);
  const from30 = iso(nowMs - 30 * 86400000).slice(0, 10);
  let monthIssues = 0;
  let last30Issues = 0;
  for (const bucket of buckets || []) {
    const day = bucket.dayBucket;
    const count = Number(bucket.doneCreatedCount);
    if (!dayBucket(day) || !Number.isFinite(count) || count <= 0) continue;
    if (day.startsWith(month)) monthIssues += count;
    if (day >= from30 && day <= today) last30Issues += count;
  }
  return { monthIssues, last30Issues };
}

export function buildIndexDiscoveryJql({ projectKey, lastKey }) {
  const keyFilter = lastKey ? ` AND key > "${lastKey.replace(/["\\]/g, '')}"` : '';
  return `project = ${projectKey} AND statusCategory = Done${keyFilter} ORDER BY key ASC`;
}

// ADR-028 T7: incremental hourly safety-net query. Uses a timezone-independent
// relative minute offset computed once from the UTC watermark and persisted
// verbatim alongside nextPageToken (`cursor.tokenJql`) so every token page
// reuses the identical JQL string regardless of the Jira site's timezone.
// Covers ALL statuses so reopens are seen, ordered by updated ASC, key ASC for
// a deterministic resumable (updated, key) cursor.
export function buildIncrementalDiscoveryJql({ projectKey, sinceMs, nowMs = Date.now() }) {
  const minutes = Math.max(1, Math.ceil((nowMs - sinceMs) / 60000));
  return `project = ${projectKey} AND updated >= "-${minutes}m" ORDER BY updated ASC, key ASC`;
}

export function decideIndexPassMode(state, { reason = 'scheduled', nowMs = Date.now() } = {}) {
  if (reason === 'rebuild') return 'full';
  if (reason === 'continuation' && state?.incrementalCursor) return 'incremental';
  if (state && !state.terminalReached && state.cursorGeneration > 0) return 'full';
  const fullStamp = state?.lastFullSweepAt || (state?.terminalReached ? state?.lastCompletionAt : null);
  const fullCompletedMs = fullStamp ? Date.parse(fullStamp) : NaN;
  const fullDue = !Number.isFinite(fullCompletedMs) || (nowMs - fullCompletedMs) >= FULL_SWEEP_INTERVAL_MS;
  if (fullDue) return 'full';
  return 'incremental';
}

function compareUpdatedCursor(aUpdated, aKey, bUpdated, bKey) {
  const aMs = aUpdated ? Date.parse(aUpdated) : NaN;
  const bMs = bUpdated ? Date.parse(bUpdated) : NaN;
  if (Number.isFinite(aMs) && Number.isFinite(bMs) && aMs !== bMs) return aMs - bMs;
  if (aUpdated !== bUpdated) return String(aUpdated || '').localeCompare(String(bUpdated || ''));
  return String(aKey || '').localeCompare(String(bKey || ''));
}

const INDEX_FIELDS = ['summary', 'labels', 'created', 'updated', 'issuelinks', 'components'];
const INCREMENTAL_INDEX_FIELDS = [...INDEX_FIELDS, 'status', 'project'];

const INDEX_RELEVANT_FIELDS = new Set(['status', 'labels', 'component', 'components', 'project', 'key', 'summary']);
const ISSUE_KEY_PATTERN = /^[A-Z][A-Z0-9_]{1,63}-\d{1,64}$/;
const PROJECT_KEY_PATTERN = /^[A-Z][A-Z0-9_]{1,63}$/;

function isoTimestamp(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const ms = /^\d+$/.test(value) ? Number(value) : Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function changelogTouchesIndex(event) {
  const items = event?.changelog?.items;
  if (!Array.isArray(items)) return false;
  return items.some((item) => INDEX_RELEVANT_FIELDS.has(String(item?.field || '').toLowerCase())
    || INDEX_RELEVANT_FIELDS.has(String(item?.fieldId || '').toLowerCase()));
}

function movedFromIssue(event) {
  const items = event?.changelog?.items;
  if (!Array.isArray(items)) return null;
  const currentKey = event?.issue?.key;
  for (const item of items) {
    const field = String(item?.field || '').toLowerCase();
    const fieldId = String(item?.fieldId || '').toLowerCase();
    if (field !== 'key' && fieldId !== 'key') continue;
    const oldKey = typeof item.fromString === 'string' && ISSUE_KEY_PATTERN.test(item.fromString)
      ? item.fromString
      : (typeof item.from === 'string' && ISSUE_KEY_PATTERN.test(item.from) ? item.from : null);
    if (oldKey && oldKey !== currentKey) {
      return { oldIssueKey: oldKey, oldProjectKey: oldKey.split('-')[0] };
    }
  }
  return null;
}

export const INDEX_INPUT_VERSION = 2;

function hitFromIssueBody(body) {
  return {
    id: body.id,
    key: body.key,
    self: body.self,
    fields: {
      summary: body.fields?.summary || '',
      labels: body.fields?.labels || [],
      created: body.fields?.created || null,
      updated: body.fields?.updated || null,
      issuelinks: body.fields?.issuelinks || [],
      components: (body.fields?.components || [])
        .filter((component) => typeof component?.name === 'string' && component.name),
      ...(body.fields?.status ? { status: body.fields.status } : {}),
      ...(body.fields?.project ? { project: body.fields.project } : {}),
    },
  };
}

async function readIndexIssue(client, issueKey) {
  const response = await client.requestJira(
    route`/rest/api/3/issue/${issueKey}?fields=summary,labels,created,updated,issuelinks,components,status,project`,
  );
  if (!response.ok) {
    const error = new Error(`INDEX_ISSUE_READ_${response.status}`);
    error.httpStatus = response.status;
    throw error;
  }
  return hitFromIssueBody(await response.json());
}

export function createRunBudget({ sqlBudget, limits }) {
  const totals = { statements: 0, refused: null };
  async function charge(count, run) {
    if (totals.refused) return { status: 'refused' };
    if (totals.statements + count > limits.statements) {
      totals.refused = { reason: 'RUN_BUDGET' };
      return { status: 'refused' };
    }
    const result = await sqlBudget.charge(count, run);
    if (result.status !== 'ok') {
      totals.refused = { reason: result.reason || 'SQL_ADMISSION', retryAfterMs: result.retryAfterMs };
      return { status: 'refused' };
    }
    totals.statements += count;
    return { status: 'ok', value: result.value };
  }
  return { charge, totals };
}

export async function spend(budget, run) {
  let result;
  let failure = null;
  try {
    result = await run();
  } catch (error) {
    failure = error;
  }
  if (budget.totals.refused) return { status: 'refused' };
  if (failure) throw failure;
  return { status: 'ok', affected: result?.rows?.affectedRows ?? result?.affected ?? 0, value: result };
}

async function indexIssueRows({
  installationId, cloudId, projectKey, generation, computedAs, source,
  hits, resolverFor, includeEvidence = true, recordMembership = true,
  discoverSources = true, graphClient = null,
  confluenceClient = null, settings = defaultSettings(), budget, now = Date.now, log = () => {},
}) {
  const topics = new Map();
  const rows = [];
  const pairs = [];
  const membership = [];
  for (const hit of hits) {
    const labels = hit.fields?.labels || [];
    const hitTopics = indexTopicsForLabels({ installationId, projectKey, labels });
    for (const topic of hitTopics) {
      if (!topics.has(topic.topicKey)) {
        topics.set(topic.topicKey, {
          topicKey: topic.topicKey, label: topic.label, topic: topic.topic,
          installationId, cloudId, projectKey, computedAs, source, generation,
        });
      }
      pairs.push([hit.key, topic.topicKey]);
    }
    if (recordMembership) {
      const day = dayBucket(hit.fields?.created);
      if (day) {
        membership.push({
          issueKey: hit.key, createdDay: day, updatedAt: hit.fields?.updated || null,
          inputVersion: INDEX_INPUT_VERSION,
        });
      }
    }
    if (!includeEvidence) continue;
    const resolver = await resolverFor(hit);
    if (!resolver?.accountId) continue;
    const mapped = evidenceFromHit(hit, resolver, {
      similarity: 1,
      matchedTerms: hitTopics.map((topic) => topic.topic),
      historyTruncated: Boolean(resolver.truncated),
    });
    if (!mapped.rankingInput) continue;
    for (const topic of hitTopics) {
      rows.push({
        installationId, cloudId, projectKey, topicKey: topic.topicKey,
        kind: 'resolved-issue', evidenceId: mapped.evidence.id,
        accountId: mapped.evidence.resolverAccountId, issueKey: hit.key,
        refKey: mapped.evidence.url || hit.key,
        input: { evidence: mapped.evidence, rankingInput: mapped.rankingInput },
        computedAs, source,
        issueUpdatedAt: hit.fields?.updated || null, resolvedAt: mapped.evidence.resolvedAt,
        generation,
      });
    }
  }
  const counts = { topics: topics.size, evidence: rows.length };
  if (topics.size) {
    const result = await spend(budget, () => store.upsertIndexTopics([...topics.values()], budget));
    if (result.status === 'refused') return { ...counts, ...budget.totals, status: 'refused' };
  }
  if (rows.length) {
    const result = await spend(budget, () => store.upsertIndexEvidence(rows, budget));
    if (result.status === 'refused') return { ...counts, ...budget.totals, status: 'refused' };
  }
  let membershipAffected = 0;
  if (membership.length) {
    const result = await spend(budget, () => store.indexIssuesVisited({
      installationId, projectKey, generation, issues: membership, budget,
    }));
    if (result.status === 'refused') return { ...counts, ...budget.totals, status: 'refused' };
    membershipAffected = result.value?.affected ?? 0;
  }
  const discovered = [];
  if (discoverSources && includeEvidence && rows.length && settings.pullRequestsEnabled !== false && graphClient) {
    discovered.push(...(await discoverPullRequests({
      installationId, cloudId, projectKey, generation, computedAs: 'user', rows, graphClient, budget, log,
    })).rows);
  }
  if (discoverSources && includeEvidence && rows.length && settings.confluenceEnabled !== false && confluenceClient) {
    const credited = await discoverRunbooks({
      installationId, cloudId, projectKey, generation, computedAs: 'user',
      topics: [...topics.values()].slice(0, INDEX_DOC_TOPICS_PER_RUN),
      confluenceClient, budget, log,
    });
    discovered.push(...credited.rows);
  }
  return { ...counts, evidenceRows: [...rows, ...discovered], pairs, membershipAffected, ...budget.totals, status: 'ok' };
}

export async function discoverPullRequests({
  installationId, cloudId, projectKey, generation, computedAs = 'user', rows, graphClient, budget = null,
  log = () => {}, maxIssues = INDEX_PR_ISSUES_PER_RUN, maxPrLookups = INDEX_PR_CREATOR_LOOKUPS_PER_RUN,
  persist = true, knownPrAuthors = null, twgLimiter = null,
}) {
  const issues = new Map();
  for (const row of rows) {
    const issueId = row.input?.evidence?.issueId || row.issueKey;
    const similarity = row.input?.rankingInput?.similarity ?? 1;
    if (!row.issueKey || !issueId) continue;
    const existing = issues.get(row.issueKey);
    if (existing) {
      if (!existing.topics.some((t) => t.topicKey === row.topicKey)) {
        existing.topics.push({ topicKey: row.topicKey, similarity });
      }
      continue;
    }
    issues.set(row.issueKey, {
      issue: { issueId, key: row.issueKey },
      topics: [{ topicKey: row.topicKey, similarity }],
    });
  }
  const list = [...issues.values()].slice(0, maxIssues);
  if (!list.length) return { rows: [], covered: [] };
  const pages = [];
  const readWhole = new Set();
  const issueChunks = store.chunkRows(list.map((entry) => entry.issue), TWG_BATCH);
  const runIssueChunk = async (chunk) => {
    try {
      return { ok: true, chunk, results: await withTwgRetry(() => readIssuePullRequestsBatch(graphClient, cloudId, chunk), twgLimiter) };
    } catch {
      return { ok: false, chunk, results: null };
    }
  };
  let issueChunkOutcomes;
  if (twgLimiter) {
    issueChunkOutcomes = await mapLimit(issueChunks, twgLimiter.limit, runIssueChunk);
  } else {
    issueChunkOutcomes = [];
    for (const chunk of issueChunks) {
      const outcome = await runIssueChunk(chunk);
      if (!outcome.ok) {
        log({ action: 'index_pr_read_failed', code: 'TWG_ISSUE_PRS' });
        return { rows: [], covered: [] };
      }
      issueChunkOutcomes.push(outcome);
    }
  }
  for (const outcome of issueChunkOutcomes) {
    if (!outcome.ok) {
      log({ action: 'index_pr_read_failed', code: 'TWG_ISSUE_PRS' });
      continue;
    }
    const { chunk, results } = outcome;
    results.forEach((result, index) => {
      const entry = list.find((item) => item.issue.key === chunk[index].key);
      if (result?.error) {
        log({ action: 'index_pr_incomplete', code: 'TWG_ISSUE_PRS' });
        return;
      }
      if (result.truncated) {
        log({ action: 'index_pr_incomplete', code: 'TWG_ISSUE_PRS_TRUNCATED' });
        return;
      }
      readWhole.add(entry.issue.key);
      for (const pull of result.pulls || []) {
        pages.push({ pull, entry: list.find((item) => item.issue.key === pull.issueKey) || entry });
      }
    });
  }
  const prIds = [];
  const seenPr = new Set();
  const issuesByPr = new Map();
  const creatorsUnproven = new Set();
  const creatorsByPrId = new Map();
  for (const { pull, entry } of pages) {
    const linked = issuesByPr.get(pull.id) || new Set();
    linked.add(entry.issue.key);
    issuesByPr.set(pull.id, linked);
    if (seenPr.has(pull.id)) continue;
    seenPr.add(pull.id);
    const indexed = knownPrAuthors?.get(pull.id);
    const knownList = indexed instanceof Set ? [...indexed] : (Array.isArray(indexed) ? indexed : []);
    if (knownList.length) {
      creatorsByPrId.set(pull.id, knownList);
      continue;
    }
    if (prIds.length >= maxPrLookups) {
      creatorsUnproven.add(pull.id);
      continue;
    }
    prIds.push(pull.id);
  }
  const chunks = store.chunkRows(prIds, TWG_BATCH);
  const runCreatorChunk = async (chunk) => {
    try {
      return { ok: true, chunk, results: await withTwgRetry(() => readPrCreatorsBatch(graphClient, chunk), twgLimiter) };
    } catch {
      return { ok: false, chunk, results: null };
    }
  };
  let creatorOutcomes;
  if (twgLimiter) {
    creatorOutcomes = await mapLimit(chunks, twgLimiter.limit, runCreatorChunk);
  } else {
    creatorOutcomes = [];
    for (let position = 0; position < chunks.length; position += 1) {
      const outcome = await runCreatorChunk(chunks[position]);
      if (!outcome.ok) {
        log({ action: 'index_pr_creator_read_failed', code: 'TWG_PR_CREATOR' });
        for (let rest = position; rest < chunks.length; rest += 1) {
          chunks[rest].forEach((prId) => creatorsUnproven.add(prId));
        }
        break;
      }
      creatorOutcomes.push(outcome);
    }
  }
  for (const outcome of creatorOutcomes) {
    if (!outcome.ok) {
      log({ action: 'index_pr_creator_read_failed', code: 'TWG_PR_CREATOR' });
      outcome.chunk.forEach((prId) => creatorsUnproven.add(prId));
      continue;
    }
    const { chunk, results } = outcome;
    results.forEach((result, index) => {
      const prId = chunk[index];
      if (result?.error) {
        log({ action: 'index_pr_creator_incomplete', code: 'TWG_PR_CREATOR' });
        creatorsUnproven.add(prId);
        return;
      }
      if (result.truncated) {
        log({ action: 'index_pr_creator_incomplete', code: 'TWG_PR_CREATOR_TRUNCATED' });
        creatorsUnproven.add(prId);
        return;
      }
      const accountIds = (result.creatorAccountIds || []).filter(Boolean);
      if (accountIds.length) creatorsByPrId.set(prId, accountIds);
    });
  }
  const rowsOut = [];
  const seenEvidence = new Set();
  for (const { pull, entry } of pages) {
    const accountIds = creatorsByPrId.get(pull.id);
    if (!accountIds?.length) continue;
    for (const accountId of accountIds) {
      const evidenceId = prEvidenceId(pull.id, entry.issue.key, accountId);
      for (const topic of entry.topics) {
        const identity = `${topic.topicKey}|${evidenceId}`;
        if (seenEvidence.has(identity)) continue;
        seenEvidence.add(identity);
        rowsOut.push({
          installationId, cloudId, projectKey, topicKey: topic.topicKey,
          kind: 'pr-author', evidenceId, accountId, issueKey: entry.issue.key,
          refKey: pull.url || pull.id,
          input: { pr: { id: pull.id, title: pull.title || null, url: pull.url || null, status: pull.status || null },
            rankingInput: { kind: 'pr-author', evidenceId, accountId, similarity: topic.similarity, issueKey: entry.issue.key } },
          computedAs, source: 'teamwork-graph', issueUpdatedAt: null, resolvedAt: null, generation,
        });
      }
    }
  }
  const unprovenIssues = new Set();
  for (const [prId, keys] of issuesByPr) {
    if (!creatorsUnproven.has(prId)) continue;
    for (const key of keys) unprovenIssues.add(key);
  }
  const covered = [];
  for (const entry of list) {
    if (!readWhole.has(entry.issue.key) || unprovenIssues.has(entry.issue.key)) continue;
    for (const topic of entry.topics) covered.push({ issueKey: entry.issue.key, topicKey: topic.topicKey });
  }
  if (!rowsOut.length || !persist) return { rows: rowsOut, covered };
  const result = await spend(budget, () => store.upsertIndexEvidence(rowsOut, budget));
  if (result.status !== 'ok') return { rows: [], covered: [] };
  return { rows: rowsOut, covered };
}

export async function discoverRunbooks({
  installationId, cloudId, projectKey, generation, computedAs = 'user', topics, confluenceClient,
  budget = null, log = () => {}, persist = true, twgLimiter = null,
}) {
  const rowsOut = [];
  const completed = [];
  const runTopic = async (topic) => {
    let credited;
    try {
      credited = await collectTopicDocEvidence(confluenceClient, cloudId, topic.topic, { twgLimiter });
    } catch {
      log({ action: 'index_doc_read_failed', code: 'DOC_TOPIC_SEARCH' });
      return null;
    }
    if (credited.reason) {
      log({ action: 'index_doc_incomplete', code: 'DOC_CREDIT' });
      return null;
    }
    return { topic, credited };
  };
  const topicResults = twgLimiter
    ? await mapLimit(topics, twgLimiter.limit, runTopic)
    : await mapLimit(topics, 1, runTopic);
  for (const entry of topicResults) {
    if (!entry) continue;
    const { topic, credited } = entry;
    for (const input of credited.rankingInputs || []) {
      rowsOut.push({
        installationId, cloudId, projectKey, topicKey: topic.topicKey,
        kind: 'doc-author', evidenceId: input.evidenceId, accountId: input.accountId,
        issueKey: null, refKey: String(input.pageId),
        input: { docAuthor: input },
        computedAs, source: credited.source || 'twg',
        issueUpdatedAt: null, resolvedAt: input.modifiedAt || null, generation,
      });
    }
    if (!credited.truncated) completed.push(topic.topicKey);
  }
  if (!rowsOut.length && !completed.length) return { rows: [], completed };
  if (rowsOut.length && persist) {
    const result = await spend(budget, () => store.upsertIndexEvidence(rowsOut, budget));
    if (result.status === 'refused') return { rows: [], completed: [] };
  }
  return { rows: rowsOut, completed };
}

async function bumpForEvent({ installationId, cloudId, projectKey, actorAccountId, budget = null }) {
  const computedAs = actorAccountId ? `user:${actorAccountId}` : 'app';
  const generation = await store.bumpIndexGenerationForEvent({
    installationId, cloudId, projectKey, actorAccountId, computedAs, budget,
  });
  if (!generation) throw new Error('INDEX_STATE_UNAVAILABLE');
  return { generation, computedAs };
}

function admissionRefusalError(budget, sqlBudget, explicitRefusal = null) {
  const refusal = explicitRefusal
    || budget?.totals?.refused
    || sqlBudget?.refused?.()
    || { reason: 'SQL_ADMISSION', retryAfterMs: 60000 };
  const error = new Error(refusal.reason || 'SQL_ADMISSION');
  error.admissionRefusal = refusal;
  return error;
}

async function claimProjectWriterLease({
  installationId, projectKey, ownerId, now, log, retryAfterMs = INDEX_EVENT_LEASE_DELAY_S * 1000,
}) {
  const slotKey = indexLeaseSlot(installationId, projectKey);
  let lease = null;
  try {
    lease = await claimSqlLease({ installationId, slotKey, leaseClass: INDEX_LEASE_CLASS, ownerId, now });
  } catch (error) {
    if (!isSqlRateLimitError(error)) throw error;
    log({ action: 'sql-rate-limited', code: 'SQL_LEASE_CLAIM', installationId, slotKey, retryAfterMs: 60000 });
    return { ok: false, slotKey, refusal: { reason: 'SQL_RATE_LIMIT', retryAfterMs: 60000 } };
  }
  if (!lease) return { ok: false, slotKey, refusal: { reason: 'ADMISSION_LEASE', retryAfterMs } };
  return { ok: true, slotKey, lease };
}

export async function removeIssueFromEvent({
  installationId, cloudId, projectKey, issueKey, actorAccountId = null,
  now = Date.now, log = () => {},
}) {
  await store.runProductMigrations();
  const ownerId = randomUUID();
  const claimed = await claimProjectWriterLease({
    installationId, projectKey, ownerId, now, log, retryAfterMs: INDEX_EVENT_LEASE_DELAY_S * 1000,
  });
  if (!claimed.ok) throw admissionRefusalError(null, null, claimed.refusal);
  const { slotKey } = claimed;
  try {
    const sqlBudget = createSqlBudget({ installationId, now, log });
    const budget = createRunBudget({ sqlBudget, limits: { statements: INDEX_MAX_STATEMENTS_PER_RUN } });
    const factsRead = await spend(budget, () => store.loadIndexedIssueFacts({
      installationId, projectKey, issueKeys: [issueKey], budget,
    }));
    if (factsRead.status === 'refused') throw admissionRefusalError(budget, sqlBudget);
    const hasMembership = factsRead.value.has(issueKey);
    if (!hasMembership) {
      const hasEvidence = await spend(budget, () => store.hasIndexedIssueEvidence({
        installationId, projectKey, issueKey, budget,
      }));
      if (hasEvidence.status === 'refused') throw admissionRefusalError(budget, sqlBudget);
      if (!hasEvidence.value) {
        const stateRead = await spend(budget, () => store.loadIndexState(installationId, projectKey, budget));
        if (stateRead.status === 'refused') throw admissionRefusalError(budget, sqlBudget);
        const fenceGen = stateRead.value
          ? Math.max(stateRead.value.generation || 0, stateRead.value.cursorGeneration || 0)
          : 0;
        const tomb = await spend(budget, () => store.recordIndexTombstone({
          installationId, projectKey, issueKey, generation: fenceGen, budget,
        }));
        if (tomb.status === 'refused') throw admissionRefusalError(budget, sqlBudget);
        return {
          status: 'ok', removed: false, skipped: 'not-indexed',
          evidenceDeleted: 0, membershipDeleted: 0, topicsDeleted: 0, statements: 1,
        };
      }
    }
    const bumped = await spend(budget, () => bumpForEvent({
      installationId, cloudId, projectKey, actorAccountId, budget,
    }));
    if (bumped.status === 'refused') throw admissionRefusalError(budget, sqlBudget);
    const { generation } = bumped.value;
    const removed = await spend(budget, () => store.removeIndexIssue({
      installationId, projectKey, issueKey, generation, hasMembership, budget,
    }));
    if (removed.status === 'refused') throw admissionRefusalError(budget, sqlBudget);
    return { status: 'ok', generation, removed: true, ...removed.value };
  } finally {
    await releaseSqlLease({ installationId, slotKey, ownerId, now }).catch(() => {});
  }
}

export async function syncIssueFromEvent({
  installationId, cloudId, projectKey, issueId = null, issueKey, resolvedAt = null,
  eventUpdatedAt = null, actorAccountId = null, settings = null,
  allowMissing = true, skipUnchanged = true, now = Date.now, log = () => {},
}) {
  await store.runProductMigrations();
  const ownerId = randomUUID();
  const claimed = await claimProjectWriterLease({
    installationId, projectKey, ownerId, now, log, retryAfterMs: INDEX_EVENT_LEASE_DELAY_S * 1000,
  });
  if (!claimed.ok) throw admissionRefusalError(null, null, claimed.refusal);
  const { slotKey, lease } = claimed;
  const guard = createLeaseGuard({ installationId, slotKey, ownerId, revision: lease.revision, now, log });
  try {
    const jiraClient = api.asApp();
    const sqlBudget = createSqlBudget({ installationId, now, log });
    const budget = createRunBudget({ sqlBudget, limits: { statements: INDEX_MAX_STATEMENTS_PER_RUN } });
    const factsRead = await spend(budget, () => store.loadIndexedIssueFacts({
      installationId, projectKey, issueKeys: [issueKey], budget,
    }));
    if (factsRead.status === 'refused') throw admissionRefusalError(budget, sqlBudget);
    const fact = factsRead.value.get(issueKey) || null;
    const storedMs = fact?.issueUpdatedAt ? Date.parse(fact.issueUpdatedAt) : NaN;
    const eventMs = eventUpdatedAt ? Date.parse(eventUpdatedAt) : NaN;
    if (Number.isFinite(storedMs) && Number.isFinite(eventMs) && eventMs < storedMs) {
      return { status: 'ok', skipped: 'stale-event', counted: false };
    }
    const ensureLease = async () => {
      const held = await guard();
      if (held !== true) {
        throw admissionRefusalError(budget, sqlBudget, {
          reason: held === 'throttled' ? 'SQL_RATE_LIMIT' : 'ADMISSION_LEASE',
          retryAfterMs: held === 'throttled' ? 60000 : INDEX_EVENT_LEASE_DELAY_S * 1000,
        });
      }
    };
    const removeIfIndexed = async (reason) => {
      await ensureLease();
      if (!fact) {
        const hasEvidence = await spend(budget, () => store.hasIndexedIssueEvidence({
          installationId, projectKey, issueKey, budget,
        }));
        if (hasEvidence.status === 'refused') throw admissionRefusalError(budget, sqlBudget);
        if (!hasEvidence.value) {
          return { status: 'ok', removed: false, skipped: 'not-indexed', reason, counted: false };
        }
      }
      const bumped = await spend(budget, () => bumpForEvent({
        installationId, cloudId, projectKey, actorAccountId, budget,
      }));
      if (bumped.status === 'refused') throw admissionRefusalError(budget, sqlBudget);
      const removed = await spend(budget, () => store.removeIndexIssue({
        installationId, projectKey, issueKey, generation: bumped.value.generation,
        hasMembership: Boolean(fact), budget,
      }));
      if (removed.status === 'refused') throw admissionRefusalError(budget, sqlBudget);
      return { status: 'ok', generation: bumped.value.generation, removed: true, reason, counted: false };
    };
    let hit;
    try {
      hit = await readIndexIssue(jiraClient, issueKey);
    } catch (error) {
      if (allowMissing && error?.httpStatus === 404) return await removeIfIndexed('not-found');
      throw error;
    }
    const hitMs = hit.fields?.updated ? Date.parse(hit.fields.updated) : NaN;
    if (Number.isFinite(storedMs) && Number.isFinite(hitMs) && hitMs < storedMs) {
      return { status: 'ok', skipped: 'stale-read', counted: false };
    }
    const hitProjectKey = hit.fields?.project?.key || (typeof hit.key === 'string' ? hit.key.split('-')[0] : null);
    if (hitProjectKey && hitProjectKey !== projectKey) return await removeIfIndexed('moved-project');
    const statusCategory = hit.fields?.status?.statusCategory?.key;
    if (statusCategory && statusCategory !== 'done') return await removeIfIndexed('not-done');
    if (skipUnchanged && fact && fact.issueUpdatedAt === (hit.fields?.updated || null)
      && (fact.inputVersion || 0) >= INDEX_INPUT_VERSION) {
      return { status: 'ok', skipped: 'unchanged', counted: false };
    }
    const resolvedSettings = settings || await store.loadSettings(installationId);
    const doneStatusIds = await loadDoneStatusIds(jiraClient);
    const isDone = (id) => doneStatusIds.has(String(id));
    const history = await readChangelog(jiraClient, issueKey, isDone);
    const resolver = extractResolverEntry(history.entries, isDone);
    if (!resolver && history.truncated) {
      log({ action: 'index_history_truncated', code: 'CHANGELOG_TRUNCATED', issueKey });
      return {
        status: 'ok', deferred: true, reason: 'changelog-truncated',
        counted: false, topics: 0, evidence: 0,
      };
    }
    await ensureLease();
    const bumped = await spend(budget, () => bumpForEvent({
      installationId, cloudId, projectKey, actorAccountId, budget,
    }));
    if (bumped.status === 'refused') throw admissionRefusalError(budget, sqlBudget);
    const { generation, computedAs } = bumped.value;
    const graphClient = actorAccountId ? api.asUser(actorAccountId) : null;
    if (!graphClient) log({ action: 'index_pr_skipped', code: 'NO_ACTOR_FOR_GRAPH' });
    const result = await indexIssueRows({
      installationId, cloudId, projectKey, generation, computedAs, source: 'jira-event',
      hits: [hit],
      recordMembership: false,
      graphClient,
      confluenceClient: graphClient,
      settings: resolvedSettings,
      budget,
      now,
      log,
      resolverFor: async () => (resolver
        ? { ...resolver, truncated: history.truncated, resolvedAt: resolver.resolvedAt || resolvedAt }
        : null),
    });
    if (result.status === 'refused') throw admissionRefusalError(budget, sqlBudget);
    const stale = await spend(budget, () => store.deleteStaleIndexRows({
      installationId, projectKey, issueKeys: [issueKey], generation, budget,
    }));
    if (stale.status === 'refused') throw admissionRefusalError(budget, sqlBudget);
    let membershipAffected = 0;
    const createdDay = dayBucket(hit.fields?.created);
    if (createdDay) {
      const visited = await spend(budget, () => store.indexIssuesVisited({
        installationId,
        projectKey,
        generation,
        issues: [{
          issueKey: hit.key,
          createdDay,
          updatedAt: hit.fields?.updated || null,
          inputVersion: INDEX_INPUT_VERSION,
        }],
        budget,
      }));
      if (visited.status === 'refused') throw admissionRefusalError(budget, sqlBudget);
      membershipAffected = visited.value?.affected ?? 0;
    }
    // One issue per event, so the membership write's affectedRows answers MySQL's
    // convention directly: 1 means this delivery created the counted row, 2 or 0
    // means the count already belonged to the issue and it only re-stamped it
    // (codex finding 11).
    return { generation, ...result, membershipAffected, counted: membershipAffected === 1 };
  } finally {
    await releaseSqlLease({ installationId, slotKey, ownerId, now }).catch(() => {});
  }
}

export async function indexResolutionFromEvent({
  installationId, cloudId, projectKey, issueId, issueKey, resolvedAt,
  actorAccountId = null, settings = null, now = Date.now, log = () => {},
}) {
  return syncIssueFromEvent({
    installationId, cloudId, projectKey, issueId, issueKey, resolvedAt,
    actorAccountId, settings, allowMissing: false, skipUnchanged: false, now, log,
  });
}

export async function indexCreatedIssueFromTrigger(event, context, { now = Date.now, log = () => {} } = {}) {
  const issueKey = event?.issue?.key;
  const projectKey = event?.issue?.fields?.project?.key
    || (typeof issueKey === 'string' ? issueKey.split('-')[0] : null);
  const created = (code, extra = {}) => log({ stage: 'created', projectKey, issueKey, code, ...extra });
  if (typeof issueKey !== 'string' || !issueKey) {
    created('NO_ISSUE');
    return { outcome: 'skipped', code: 'NO_ISSUE' };
  }
  let actorAccountId = null;
  try {
    actorAccountId = trustedActor(event);
  } catch {
    actorAccountId = null;
    created('ACTOR_FALLBACK');
  }
  const cloudId = extractCloudId(event, context);
  const installationId = context?.installContext || cloudId;
  if (!cloudId || !installationId || !projectKey) {
    created('NO_CONTEXT');
    return { outcome: 'skipped', code: 'NO_CONTEXT' };
  }
  let result;
  try {
    await store.runProductMigrations();
    result = await indexCreatedIssueFromEvent({
      installationId, cloudId, projectKey, issueKey, actorAccountId, now, log,
    });
  } catch (error) {
    created(error?.httpStatus ? 'READ_FAILED' : 'WRITE_FAILED',
      { error: error?.httpStatus ? `HTTP_${error.httpStatus}` : safeIndexErrorCode(error) });
    return new InvocationError({
      retryAfter: 60,
      retryReason: InvocationErrorCode.FUNCTION_RETRY_REQUEST,
      retryData: { stage: 'index-created-issue' },
    });
  }
  if (result.status === 'deferred') {
    created('ADMISSION_REFUSED', { reason: result.reason });
    try {
      await enqueueIndexResolution({
        installationId, cloudId, projectKey, issueKey, actorAccountId, action: 'create',
        delayInSeconds: INDEX_EVENT_LEASE_DELAY_S,
      });
    } catch {
      created('PUSH_FAILED');
      return new InvocationError({
        retryAfter: 60,
        retryReason: InvocationErrorCode.FUNCTION_RETRY_REQUEST,
        retryData: { stage: 'index-created-enqueue' },
      });
    }
    created('QUEUED_RETRY');
    return { ...result, queued: true };
  }
  created(result.topics ? 'INDEXED' : 'NO_LABELS', { topics: result.topics || 0 });
  return result;
}

const SAFE_ERROR_CODES = new Set([
  'SQL_ADMISSION', 'SQL_RATE_LIMIT', 'SQL_LEASE_LOST', 'ADMISSION_LEASE', 'RUN_BUDGET', 'ROW_BUDGET',
  'QUERY_TIMED_OUT', 'RATE_LIMIT_EXCEEDED', 'TOO_MANY_REQUESTS', 'SQL_EXECUTION_ERROR',
  'INDEX_STATE_UNAVAILABLE', 'INDEX_EVENT_FAILED', 'CREATED_INDEX', 'QUEUE_PUSH',
  'ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN', 'ENOTFOUND', 'EPIPE',
]);
function safeIndexErrorCode(error) {
  const status = error?.httpStatus ?? error?.status ?? error?.statusCode ?? error?.responseDetails?.status;
  if (Number.isInteger(status) && status >= 100 && status <= 599) return `HTTP_${status}`;
  const code = error?.code;
  if (typeof code === 'string' && SAFE_ERROR_CODES.has(code)) return code;
  return 'ERROR';
}

export async function indexCreatedIssueFromEvent({
  installationId, cloudId, projectKey, issueKey, actorAccountId = null,
  now = Date.now, log = () => {},
}) {
  await store.runProductMigrations();
  const ownerId = randomUUID();
  const claimed = await claimProjectWriterLease({
    installationId, projectKey, ownerId, now, log, retryAfterMs: INDEX_EVENT_LEASE_DELAY_S * 1000,
  });
  if (!claimed.ok) {
    log({ action: 'index_created_deferred', projectKey, issueKey, code: claimed.refusal.reason });
    return { status: 'deferred', reason: claimed.refusal.reason, topics: 0, evidence: 0 };
  }
  const { slotKey } = claimed;
  try {
    const jiraClient = api.asApp();
    const sqlBudget = createSqlBudget({ installationId, now, log });
    const budget = createRunBudget({ sqlBudget, limits: { statements: INDEX_MAX_STATEMENTS_PER_RUN } });
    const { generation, computedAs } = await bumpForEvent({ installationId, cloudId, projectKey, actorAccountId, budget });
    const hit = await readIndexIssue(jiraClient, issueKey);
    const result = await indexIssueRows({
      installationId, cloudId, projectKey, generation, computedAs, source: 'jira-event',
      hits: [hit], includeEvidence: false, recordMembership: false,
      budget, now, log, resolverFor: async () => null,
    });
    if (result.status === 'refused') throw new Error(result.refused?.reason || 'SQL_ADMISSION');
    return { generation, ...result };
  } finally {
    await releaseSqlLease({ installationId, slotKey, ownerId, now }).catch(() => {
      log({ stage: 'created', projectKey, issueKey, code: 'LEASE_RELEASE_FAILED' });
    });
  }
}

export async function runIndexPass({
  installationId, cloudId, projectKey, reason = 'scheduled',
  settings = defaultSettings(), now = Date.now, log = () => {},
  limits = {},
}) {
  await store.runProductMigrations();
  const ownerId = randomUUID();
  const claimed = await claimProjectWriterLease({
    installationId, projectKey, ownerId, now, log, retryAfterMs: INDEX_EVENT_LEASE_DELAY_S * 1000,
  });
  if (!claimed.ok) return { status: 'refused', ...claimed.refusal };
  const { slotKey, lease } = claimed;
  const guard = createLeaseGuard({ installationId, slotKey, ownerId, revision: lease.revision, now, log });
  try {
    const sqlBudget = createSqlBudget({ installationId, now, log });
    const budget = createRunBudget({
      sqlBudget,
      limits: { statements: limits.statements ?? INDEX_MAX_STATEMENTS_PER_RUN },
    });
    let generation = null;
    let run = null;
    const admit = async (work) => {
      const result = await spend(budget, work);
      return result.status === 'ok' ? { ok: true, value: result.value } : { ok: false };
    };
    const stoppedByAdmission = () => {
      log({ action: 'index_admission_refused', code: budget.totals.refused?.reason || 'SQL_ADMISSION' });
      return {
        status: 'refused',
        reason: budget.totals.refused?.reason || 'SQL_ADMISSION',
        retryAfterMs: budget.totals.refused?.retryAfterMs || sqlBudget.refused()?.retryAfterMs || 60000,
        generation,
        pages: run ? run.pages : 0,
      };
    };
    const loaded = await admit(() => store.loadIndexState(installationId, projectKey, budget));
    if (!loaded.ok) return stoppedByAdmission();
    const state = loaded.value;
    if (!state) return { status: 'skipped', reason: 'STATE_NOT_FOUND' };
    if (state.cloudId !== cloudId) return { status: 'skipped', reason: 'CLOUD_MISMATCH' };
    const actorAccountId = state.lastActorAccountId || null;
    if (!actorAccountId) log({ action: 'index_pr_skipped', code: 'NO_ACTOR_FOR_GRAPH' });
    const graphClient = actorAccountId ? api.asUser(actorAccountId) : null;
    const confluenceClient = graphClient;
    const jiraClient = api.asApp();
    const maxPages = limits.pages ?? INDEX_MAX_PAGES_PER_RUN;
    const maxIssues = limits.issues ?? INDEX_MAX_ISSUES_PER_RUN;
    const maxRows = limits.rows ?? INDEX_MAX_ROWS_PER_RUN;
    const rotationLimits = {
      docTopics: limits.docTopics ?? (reason === 'rebuild' ? REBUILD_DOC_TOPICS_PER_RUN : INDEX_DOC_TOPICS_PER_RUN),
      prRows: limits.prRows ?? (reason === 'rebuild' ? REBUILD_PR_ISSUES_PER_RUN : INDEX_PR_ISSUES_PER_RUN),
    };
    const mode = decideIndexPassMode(state, { reason, nowMs: now() });
    if (mode === 'incremental') {
      return await runIncrementalIndexPass({
        installationId, cloudId, projectKey, reason, state, jiraClient, graphClient, confluenceClient,
        settings, budget, guard, admit, stoppedByAdmission, now, log, maxPages, maxIssues, maxRows, rotationLimits,
        setTracking: (gen, activeRun) => { generation = gen; run = activeRun; },
      });
    }
    const passStartedAt = iso(now());
    const tokenLive = Boolean(state.cursorToken) && Boolean(state.cursorExpiresAt)
      && new Date(state.cursorExpiresAt).getTime() > now();
    const resumable = !state.terminalReached && state.cursorGeneration === state.generation && tokenLive;
    const start = await admit(() => store.startIndexPass({
      installationId, projectKey, resume: resumable, computedAs: 'app', startedAt: passStartedAt, budget,
    }));
    if (!start.ok) return stoppedByAdmission();
    const started = start.value;
    generation = started.generation;
    const drained = await admit(() => store.drainPendingRemovals({
      installationId, projectKey, generation, budget,
    }));
    if (!drained.ok) return stoppedByAdmission();
    const cursorState = started.state || state;
    run = {
      installationId, cloudId, projectKey, generation, reason, mode: 'full',
      pages: resumable ? cursorState.cursorPages : 0,
      issues: resumable ? cursorState.cursorIssues : 0,
      spentPages: 0,
      spentIssues: 0,
      lastKey: resumable ? cursorState.cursorLastKey : null,
      nextPageToken: resumable ? cursorState.cursorToken : null,
      sourceCursorTopic: cursorState.sourceCursorTopic || null,
      prRotationKey: cursorState.prRotationKey || null,
      terminal: false,
      rows: 0,
      docTopics: 0,
      prIssues: 0,
    };
    const doneStatusIds = await loadDoneStatusIds(jiraClient);
    const isDone = (id) => doneStatusIds.has(String(id));
    while (run.spentPages < maxPages && run.spentIssues < maxIssues) {
      const held = await guard();
      if (held !== true) {
        return {
          status: 'refused',
          reason: held === 'throttled' ? 'SQL_RATE_LIMIT' : 'ADMISSION_LEASE',
          retryAfterMs: 60000,
          generation,
          pages: run.pages,
        };
      }
      const body = {
        jql: buildIndexDiscoveryJql({ projectKey, lastKey: run.lastKey }),
        maxResults: INDEX_PAGE_SIZE,
        fields: INDEX_FIELDS,
      };
      if (run.nextPageToken) body.nextPageToken = run.nextPageToken;
      let search;
      try {
        const response = await jiraClient.requestJira(route`/rest/api/3/search/jql`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        });
        if (!response.ok) {
          log({ action: 'index_search_failed', code: `HTTP_${response.status}` });
          return { status: 'unavailable', reason: 'SEARCH', httpStatus: response.status, generation, pages: run.pages };
        }
        search = await response.json();
      } catch (error) {
        log({ action: 'index_search_failed', code: 'SEARCH_THROW' });
        return { status: 'unavailable', reason: 'SEARCH', generation, pages: run.pages };
      }
      if (search.errorMessages?.length) {
        log({ action: 'index_cursor_rejected', code: 'CURSOR_EXPIRED' });
        return { status: 'cursor-lost', reason: 'CURSOR_EXPIRED', generation, pages: run.pages };
      }
      const hits = (search.issues || []).filter((hit) => String(hit.key || '').startsWith(`${projectKey}-`));
      if (hits.length !== (search.issues || []).length) {
        log({ action: 'index_project_mismatch', code: 'PROJECT_MISMATCH' });
        return { status: 'unavailable', reason: 'PROJECT_MISMATCH', generation };
      }
      const factsRead = await admit(() => store.loadIndexedIssueFacts({
        installationId, projectKey, issueKeys: hits.map((hit) => hit.key), budget,
      }));
      if (!factsRead.ok) return stoppedByAdmission();
      const facts = factsRead.value;
      const fresh = hits.filter((hit) => !facts.has(hit.key)
        || facts.get(hit.key).issueUpdatedAt !== (hit.fields?.updated || null)
        || (facts.get(hit.key).inputVersion || 0) < INDEX_INPUT_VERSION);
      const freshKeys = new Set(fresh.map((hit) => hit.key));
      const visited = hits.map((hit) => hit.key);
      const confirmed = hits.map((hit) => ({
        issueKey: hit.key,
        createdDay: dayBucket(hit.fields?.created),
        updatedAt: hit.fields?.updated || null,
        inputVersion: freshKeys.has(hit.key) ? INDEX_INPUT_VERSION : (facts.get(hit.key)?.inputVersion || 0),
      }));
      if (run.rows + fresh.length * 4 > maxRows) {
        log({ action: 'index_run_budget', code: 'ROW_BUDGET' });
        break;
      }
      const truncatedUnresolved = new Set();
      const collected = await indexIssueRows({
        installationId, cloudId, projectKey, generation, computedAs: 'app', source: 'jira-rest',
        hits: fresh,
        recordMembership: false,
        discoverSources: false,
        graphClient,
        confluenceClient: null,
        settings,
        budget,
        now,
        log,
        resolverFor: async (hit) => {
          const history = await readChangelog(jiraClient, hit.key, isDone);
          const entry = extractResolverEntry(history.entries, isDone);
          if (!entry && history.truncated) {
            truncatedUnresolved.add(hit.key);
            log({ action: 'index_history_truncated', code: 'CHANGELOG_TRUNCATED', issueKey: hit.key });
            return null;
          }
          return entry ? { ...entry, truncated: history.truncated } : null;
        },
      });
      if (collected.status === 'refused') return stoppedByAdmission();
      run.rows += collected.evidenceRows?.length || 0;
      if (visited.length) {
        const effectiveConfirmed = truncatedUnresolved.size
          ? confirmed.map((entry) => {
            if (!truncatedUnresolved.has(entry.issueKey)) return entry;
            const prev = facts.get(entry.issueKey);
            return prev ? { ...entry, updatedAt: prev.issueUpdatedAt, inputVersion: prev.inputVersion } : entry;
          })
          : confirmed;
        const membership = await admit(() => store.indexIssuesVisited({
          installationId, projectKey, generation, issues: effectiveConfirmed, budget,
        }));
        if (!membership.ok) return stoppedByAdmission();
        const credits = await admit(() => store.markIndexIssuesConfirmed({
          installationId, projectKey, issues: effectiveConfirmed, generation, budget,
        }));
        if (!credits.ok) return stoppedByAdmission();
        const topicKeys = [...new Set(collectLabelPairs({ installationId, projectKey, hits }).map(([, key]) => key))];
        if (topicKeys.length) {
          const topics = await admit(() => store.touchIndexTopicsSeen({
            installationId, projectKey, topicKeys, generation, budget,
          }));
          if (!topics.ok) return stoppedByAdmission();
        }
        const cleanable = truncatedUnresolved.size
          ? visited.filter((key) => !truncatedUnresolved.has(key))
          : visited;
        if (cleanable.length) {
          const stale = await admit(() => store.deleteStaleIndexRows({
            installationId, projectKey, issueKeys: cleanable, generation, budget,
          }));
          if (!stale.ok) return stoppedByAdmission();
        }
      }
      run.spentPages += 1;
      run.spentIssues += hits.length;
      run.pages += 1;
      run.issues += hits.length;
      run.lastKey = visited.length ? visited[visited.length - 1] : run.lastKey;
      run.nextPageToken = search.nextPageToken || null;
      run.terminal = search.isLast !== false && !run.nextPageToken;
      const saved = await admit(() => store.saveIndexCursor({
        installationId, projectKey, generation,
        token: run.nextPageToken, lastKey: run.lastKey,
        pages: run.pages, issues: run.issues, terminal: false,
        expiresAt: iso(now() + INDEX_CURSOR_TTL_MS),
        completedAt: null,
        fullSweepCompletedAt: null,
        incrementalStartAt: null,
        budget,
      }));
      if (!saved.ok) return stoppedByAdmission();
      if (!saved.value) {
        log({ action: 'index_superseded', code: 'NEWER_GENERATION' });
        return { status: 'superseded', mode: 'full', generation, pages: run.pages };
      }
      if (run.terminal || !hits.length) break;
    }
    const sourceRun = await runSourceRotation({
      installationId, cloudId, projectKey, generation, graphClient, confluenceClient,
      settings, budget, log, run, now, limits: rotationLimits, admit,
    });
    if (sourceRun.refused) return stoppedByAdmission();
    let swept = 0;
    if (run.terminal) {
      const sweep = await admit(() => store.sweepIndexRows({ installationId, projectKey, generation, budget }));
      if (!sweep.ok) return stoppedByAdmission();
      swept = sweep.value.deleted;
      const completedNow = iso(now());
      const completed = await admit(() => store.saveIndexCursor({
        installationId, projectKey, generation,
        token: null, lastKey: run.lastKey,
        pages: run.pages, issues: run.issues, terminal: true,
        expiresAt: iso(now() + INDEX_CURSOR_TTL_MS),
        completedAt: completedNow,
        fullSweepCompletedAt: completedNow,
        incrementalStartAt: cursorState.fullSweepStartedAt || passStartedAt,
        budget,
      }));
      if (!completed.ok) return stoppedByAdmission();
      if (!completed.value) {
        log({ action: 'index_superseded', code: 'NEWER_GENERATION' });
        return { status: 'superseded', mode: 'full', generation, pages: run.pages };
      }
    }
    return {
      status: 'ok',
      mode: 'full',
      generation,
      pages: run.pages,
      issues: run.issues,
      rows: run.rows + sourceRun.rows,
      terminal: run.terminal,
      swept,
      docTopics: sourceRun.docTopics,
      prIssues: sourceRun.prIssues,
      statements: budget.totals.statements,
      stoppedOnBudget: !run.terminal
        && (run.spentPages >= maxPages || run.spentIssues >= maxIssues),
      partial: Boolean(budget.totals.refused) || !run.terminal,
    };
  } finally {
    await releaseSqlLease({ installationId, slotKey, ownerId, now }).catch(() => {});
  }
}

async function runIncrementalIndexPass({
  installationId, cloudId, projectKey, reason, state, jiraClient, graphClient, confluenceClient,
  settings, budget, guard, admit, stoppedByAdmission, now, log, maxPages, maxIssues, maxRows, rotationLimits,
  setTracking,
}) {
  const existing = state.incrementalCursor;
  const startedAt = existing?.startedAt || iso(now());
  const watermark = state.lastIncrementalStartAt || state.lastFullSweepAt || (state.terminalReached ? state.lastCompletionAt : null);
  const baseSinceMs = watermark
    ? Date.parse(watermark) - INCREMENTAL_OVERLAP_MS
    : now() - 3600000 - INCREMENTAL_OVERLAP_MS;
  const cursor = existing ? { ...existing } : {
    startedAt,
    sinceAt: iso(baseSinceMs),
    lastUpdated: null,
    lastKey: null,
    token: null,
    tokenJql: null,
    expiresAt: null,
    pages: 0,
    issues: 0,
  };
  const start = await admit(() => store.startIncrementalPass({
    installationId, projectKey, cursor, computedAs: 'app', budget,
  }));
  if (!start.ok) return stoppedByAdmission();
  const generation = start.value.generation;
  const cursorState = start.value.state || state;
  const run = {
    installationId, cloudId, projectKey, generation, reason, mode: 'incremental',
    pages: cursor.pages || 0,
    issues: cursor.issues || 0,
    spentPages: 0,
    spentIssues: 0,
    changed: 0,
    removed: 0,
    lastKey: cursor.lastKey || null,
    nextPageToken: cursor.token && cursor.tokenJql && cursor.expiresAt && Date.parse(cursor.expiresAt) > now()
      ? cursor.token : null,
    sourceCursorTopic: cursorState.sourceCursorTopic || null,
    prRotationKey: cursorState.prRotationKey || null,
    terminal: false,
    rows: 0,
    docTopics: 0,
    prIssues: 0,
  };
  setTracking(generation, run);
  const drained = await admit(() => store.drainPendingRemovals({
    installationId, projectKey, generation, budget,
  }));
  if (!drained.ok) return stoppedByAdmission();
  run.removed += drained.value.removed || 0;
  const doneStatusIds = await loadDoneStatusIds(jiraClient);
  const isDone = (id) => doneStatusIds.has(String(id));
  while (run.spentPages < maxPages && run.spentIssues < maxIssues) {
    const held = await guard();
    if (held !== true) {
      return {
        status: 'refused',
        mode: 'incremental',
        reason: held === 'throttled' ? 'SQL_RATE_LIMIT' : 'ADMISSION_LEASE',
        retryAfterMs: 60000,
        generation,
        pages: run.pages,
      };
    }
    const usedToken = Boolean(run.nextPageToken && cursor.tokenJql);
    const sinceMs = cursor.lastUpdated ? Date.parse(cursor.lastUpdated) - 60000 : Date.parse(cursor.sinceAt);
    const jql = usedToken ? cursor.tokenJql : buildIncrementalDiscoveryJql({ projectKey, sinceMs, nowMs: now() });
    const body = {
      jql,
      maxResults: INDEX_PAGE_SIZE,
      fields: INCREMENTAL_INDEX_FIELDS,
    };
    if (usedToken) body.nextPageToken = run.nextPageToken;
    let search;
    try {
      const response = await jiraClient.requestJira(route`/rest/api/3/search/jql`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      if (!response.ok) {
        if (usedToken && response.status === 400) {
          // Expired or rejected nextPageToken returns HTTP 400 on /search/jql:
          // drop the token and fall back cleanly to the (updated, key) cursor.
          run.nextPageToken = null;
          cursor.token = null;
          cursor.tokenJql = null;
          cursor.expiresAt = null;
          continue;
        }
        log({ action: 'index_search_failed', code: `HTTP_${response.status}` });
        return { status: 'unavailable', mode: 'incremental', reason: 'SEARCH', httpStatus: response.status, generation, pages: run.pages };
      }
      search = await response.json();
    } catch {
      log({ action: 'index_search_failed', code: 'SEARCH_THROW' });
      return { status: 'unavailable', mode: 'incremental', reason: 'SEARCH', generation, pages: run.pages };
    }
    if (search.errorMessages?.length) {
      if (usedToken) {
        run.nextPageToken = null;
        cursor.token = null;
        cursor.tokenJql = null;
        cursor.expiresAt = null;
        continue;
      }
      log({ action: 'index_cursor_rejected', code: 'CURSOR_EXPIRED' });
      return { status: 'cursor-lost', mode: 'incremental', reason: 'CURSOR_EXPIRED', generation, pages: run.pages };
    }
    const rawHits = search.issues || [];
    const hits = rawHits.filter((hit) => String(hit.key || '').startsWith(`${projectKey}-`));
    if (hits.length !== rawHits.length) {
      log({ action: 'index_project_mismatch', code: 'PROJECT_MISMATCH' });
      return { status: 'unavailable', mode: 'incremental', reason: 'PROJECT_MISMATCH', generation };
    }
    const toProcess = !usedToken && cursor.lastUpdated && cursor.lastKey
      ? hits.filter((hit) => compareUpdatedCursor(hit.fields?.updated, hit.key, cursor.lastUpdated, cursor.lastKey) > 0)
      : hits;
    const factsRead = await admit(() => store.loadIndexedIssueFacts({
      installationId, projectKey, issueKeys: toProcess.map((hit) => hit.key), budget,
    }));
    if (!factsRead.ok) return stoppedByAdmission();
    const facts = factsRead.value;
    const doneHits = [];
    const nonDoneHits = [];
    for (const hit of toProcess) {
      const cat = hit.fields?.status?.statusCategory?.key;
      if (cat && cat !== 'done') nonDoneHits.push(hit);
      else doneHits.push(hit);
    }
    const freshDone = doneHits.filter((hit) => {
      const fact = facts.get(hit.key);
      if (!fact) return true;
      const storedMs = fact.issueUpdatedAt ? Date.parse(fact.issueUpdatedAt) : NaN;
      const hitMs = hit.fields?.updated ? Date.parse(hit.fields.updated) : NaN;
      if (Number.isFinite(storedMs) && Number.isFinite(hitMs) && hitMs < storedMs) return false;
      return fact.issueUpdatedAt !== (hit.fields?.updated || null)
        || (fact.inputVersion || 0) < INDEX_INPUT_VERSION;
    });
    if (run.rows + freshDone.length * 4 > maxRows) {
      log({ action: 'index_run_budget', code: 'ROW_BUDGET' });
      break;
    }
    if (freshDone.length) {
      const truncatedUnresolved = new Set();
      const collected = await indexIssueRows({
        installationId, cloudId, projectKey, generation, computedAs: 'app', source: 'jira-rest',
        hits: freshDone,
        recordMembership: false,
        discoverSources: false,
        graphClient,
        confluenceClient: null,
        settings,
        budget,
        now,
        log,
        resolverFor: async (hit) => {
          const history = await readChangelog(jiraClient, hit.key, isDone);
          const entry = extractResolverEntry(history.entries, isDone);
          if (!entry && history.truncated) {
            truncatedUnresolved.add(hit.key);
            log({ action: 'index_history_truncated', code: 'CHANGELOG_TRUNCATED', issueKey: hit.key });
            return null;
          }
          return entry ? { ...entry, truncated: history.truncated } : null;
        },
      });
      if (collected.status === 'refused') return stoppedByAdmission();
      run.rows += collected.evidenceRows?.length || 0;
      const resolvedDone = truncatedUnresolved.size
        ? freshDone.filter((hit) => !truncatedUnresolved.has(hit.key))
        : freshDone;
      if (resolvedDone.length) {
        const stale = await admit(() => store.deleteStaleIndexRows({
          installationId, projectKey, issueKeys: resolvedDone.map((hit) => hit.key), generation, budget,
        }));
        if (!stale.ok) return stoppedByAdmission();
        const confirmedDone = resolvedDone
          .map((hit) => ({
            issueKey: hit.key,
            createdDay: dayBucket(hit.fields?.created),
            updatedAt: hit.fields?.updated || null,
            inputVersion: INDEX_INPUT_VERSION,
          }))
          .filter((entry) => entry.createdDay);
        if (confirmedDone.length) {
          const membership = await admit(() => store.indexIssuesVisited({
            installationId, projectKey, generation, issues: confirmedDone, budget,
          }));
          if (!membership.ok) return stoppedByAdmission();
        }
        run.changed += resolvedDone.length;
      }
    }
    for (const hit of nonDoneHits) {
      const fact = facts.get(hit.key);
      const storedMs = fact?.issueUpdatedAt ? Date.parse(fact.issueUpdatedAt) : NaN;
      const hitMs = hit.fields?.updated ? Date.parse(hit.fields.updated) : NaN;
      if (Number.isFinite(storedMs) && Number.isFinite(hitMs) && hitMs < storedMs) continue;
      if (!fact) {
        const hasEv = await admit(() => store.hasIndexedIssueEvidence({
          installationId, projectKey, issueKey: hit.key, budget,
        }));
        if (!hasEv.ok) return stoppedByAdmission();
        if (!hasEv.value) continue;
      }
      const removed = await admit(() => store.removeIndexIssue({
        installationId, projectKey, issueKey: hit.key, generation,
        hasMembership: Boolean(fact), budget,
      }));
      if (!removed.ok) return stoppedByAdmission();
      if (removed.value.evidenceDeleted > 0 || removed.value.membershipDeleted > 0) {
        run.removed += 1;
      }
    }
    run.spentPages += 1;
    run.spentIssues += hits.length;
    run.pages += 1;
    run.issues += hits.length;
    const lastHit = hits.length ? hits[hits.length - 1] : null;
    if (lastHit) {
      cursor.lastUpdated = lastHit.fields?.updated || cursor.lastUpdated;
      cursor.lastKey = lastHit.key;
      run.lastKey = lastHit.key;
    }
    run.nextPageToken = search.nextPageToken || null;
    run.terminal = search.isLast !== false && !run.nextPageToken;
    cursor.token = run.nextPageToken;
    cursor.tokenJql = run.nextPageToken ? jql : null;
    cursor.expiresAt = run.nextPageToken ? iso(now() + INDEX_CURSOR_TTL_MS) : null;
    cursor.pages = run.pages;
    cursor.issues = run.issues;
    const saved = await admit(() => store.saveIncrementalCursor({
      installationId, projectKey, cursor, budget,
    }));
    if (!saved.ok) return stoppedByAdmission();
    if (run.terminal || !hits.length) break;
  }
  const sourceRun = await runSourceRotation({
    installationId, cloudId, projectKey, generation, graphClient, confluenceClient,
    settings, budget, log, run, now, limits: rotationLimits, admit,
  });
  if (sourceRun.refused) return stoppedByAdmission();
  if (run.terminal) {
    const done = await admit(() => store.completeIncrementalPass({
      installationId, projectKey, startedAt: cursor.startedAt, completedAt: iso(now()), budget,
    }));
    if (!done.ok) return stoppedByAdmission();
  }
  return {
    status: 'ok',
    mode: 'incremental',
    generation,
    pages: run.pages,
    issues: run.issues,
    changed: run.changed,
    removed: run.removed,
    rows: run.rows + sourceRun.rows,
    terminal: run.terminal,
    swept: 0,
    docTopics: sourceRun.docTopics,
    prIssues: sourceRun.prIssues,
    statements: budget.totals.statements,
    stoppedOnBudget: !run.terminal
      && (run.spentPages >= maxPages || run.spentIssues >= maxIssues),
    partial: Boolean(budget.totals.refused) || !run.terminal,
  };
}

function collectLabelPairs({ installationId, projectKey, hits }) {
  const pairs = [];
  for (const hit of hits) {
    for (const topic of indexTopicsForLabels({ installationId, projectKey, labels: hit.fields?.labels })) {
      pairs.push([hit.key, topic.topicKey]);
    }
  }
  return pairs;
}

async function runSourceRotation({
  installationId, cloudId, projectKey, generation, graphClient, confluenceClient, settings, budget, log, run, now,
  limits, admit,
}) {
  let rows = 0;
  let docTopics = 0;
  let prIssues = 0;
  const refused = () => ({ refused: true, rows, docTopics, prIssues });
  const cursor = () => ({
    installationId, projectKey, generation,
    token: run.nextPageToken, lastKey: run.lastKey, pages: run.pages, issues: run.issues,
    terminal: false, expiresAt: iso(now() + INDEX_CURSOR_TTL_MS), completedAt: null,
  });
  if (settings.confluenceEnabled !== false && confluenceClient) {
    const after = run.sourceCursorTopic || null;
    let read = await admit(() => store.loadIndexTopics({
      installationId, projectKey, after, limit: limits.docTopics, budget,
    }));
    if (!read.ok) return refused();
    if (!read.value.length && after) {
      run.sourceCursorTopic = null;
      read = await admit(() => store.loadIndexTopics({
        installationId, projectKey, after: null, limit: limits.docTopics, budget,
      }));
      if (!read.ok) return refused();
    }
    const topics = read.value;
    if (topics.length) {
      const credited = await discoverRunbooks({
        installationId, cloudId, projectKey, generation, computedAs: 'user',
        topics, confluenceClient, budget, log,
      });
      if (budget.totals.refused) return refused();
      rows += credited.rows.length;
      docTopics += topics.length;
      if (credited.completed.length) {
        const swept = await admit(() => store.sweepIndexRunbooks({
          installationId, projectKey, topicKeys: credited.completed, generation, budget,
        }));
        if (!swept.ok) return refused();
      }
      run.sourceCursorTopic = topics[topics.length - 1].topicKey;
      const saved = await admit(() => (run.mode === 'incremental'
        ? store.saveSourceRotation({ installationId, projectKey, sourceCursorTopic: run.sourceCursorTopic, budget })
        : store.saveIndexCursor({ ...cursor(), sourceCursorTopic: run.sourceCursorTopic, budget })));
      if (!saved.ok) return refused();
    }
  }
  if (settings.pullRequestsEnabled !== false && graphClient) {
    const after = run.prRotationKey || null;
    let read = await admit(() => store.loadIndexEvidence({
      installationId, projectKey, kind: 'resolved-issue', after, limit: limits.prRows, budget,
    }));
    if (!read.ok) return refused();
    if (!read.value.length && after) {
      run.prRotationKey = null;
      read = await admit(() => store.loadIndexEvidence({
        installationId, projectKey, kind: 'resolved-issue', after: null, limit: limits.prRows, budget,
      }));
      if (!read.ok) return refused();
    }
    const resolved = read.value;
    if (resolved.length) {
      const discovered = await discoverPullRequests({
        installationId, cloudId, projectKey, generation, computedAs: 'user',
        rows: resolved, graphClient, budget, log, maxIssues: limits.prRows,
      });
      if (budget.totals.refused) return refused();
      rows += discovered.rows.length;
      prIssues += resolved.length;
      if (discovered.covered.length) {
        const reconciled = await admit(() => store.reconcileIndexPullRequests({
          installationId, projectKey, pairs: discovered.covered, generation, budget,
        }));
        if (!reconciled.ok) return refused();
      }
      run.prRotationKey = resolved[resolved.length - 1].evidenceKey;
      const saved = await admit(() => (run.mode === 'incremental'
        ? store.saveSourceRotation({ installationId, projectKey, prRotationKey: run.prRotationKey, budget })
        : store.saveIndexCursor({ ...cursor(), prRotationKey: run.prRotationKey, budget })));
      if (!saved.ok) return refused();
    }
  }
  return { rows, docTopics, prIssues };
}

export function indexRunBody({
  installationId, cloudId, projectKey, reason, attempt = 0, actorAccountId = null,
}) {
  const body = { kind: INDEX_RUN_KIND, installationId, cloudId, projectKey, reason };
  if (attempt > 0) body.attempt = Math.trunc(attempt);
  if (typeof actorAccountId === 'string' && actorAccountId) body.actorAccountId = actorAccountId;
  return body;
}

const INDEX_REASONS = new Set(['scheduled', 'rebuild', 'continuation']);
const ACTOR_PATTERN = /^(?!-1$)[A-Za-z0-9:._-]{1,128}$/;

export function parseIndexRunBody(event) {
  const body = event?.body ?? event;
  if (!body || typeof body !== 'object' || body.kind !== INDEX_RUN_KIND) return null;
  const { installationId, cloudId, projectKey, reason } = body;
  if (![installationId, cloudId, projectKey].every((value) => typeof value === 'string' && value)) return null;
  if (!reason || !INDEX_REASONS.has(reason)) return null;
  const attempt = Number.isInteger(body.attempt) && body.attempt > 0 ? body.attempt : 0;
  const actorAccountId = typeof body.actorAccountId === 'string' && ACTOR_PATTERN.test(body.actorAccountId)
    ? body.actorAccountId
    : null;
  return {
    installationId, cloudId, projectKey, reason, attempt,
    ...(actorAccountId ? { actorAccountId } : {}),
  };
}

const INDEX_EVENT_ACTIONS = new Set(['resolve', 'sync', 'delete', 'create']);

export function indexEventBody({
  installationId, cloudId, projectKey, issueId = null, issueKey, resolvedAt = null,
  actorAccountId = null, action = null, eventUpdatedAt = null, attempt = 0,
}) {
  const body = {
    kind: INDEX_EVENT_KIND, installationId, cloudId, projectKey,
    issueId, issueKey, resolvedAt, actorAccountId,
  };
  if (action && INDEX_EVENT_ACTIONS.has(action)) body.action = action;
  if (typeof eventUpdatedAt === 'string' && eventUpdatedAt) body.eventUpdatedAt = eventUpdatedAt;
  if (attempt > 0) body.attempt = Math.trunc(attempt);
  return body;
}

export function parseIndexEventBody(event) {
  const body = event?.body ?? event;
  if (!body || typeof body !== 'object' || body.kind !== INDEX_EVENT_KIND) return null;
  const { installationId, cloudId, projectKey, issueId, issueKey, resolvedAt } = body;
  if (![installationId, cloudId, projectKey, issueKey].every((value) => typeof value === 'string' && value)) return null;
  if (resolvedAt && Number.isNaN(Date.parse(resolvedAt))) return null;
  if (body.action !== undefined && !INDEX_EVENT_ACTIONS.has(body.action)) return null;
  if (body.eventUpdatedAt && Number.isNaN(Date.parse(body.eventUpdatedAt))) return null;
  const actorAccountId = typeof body.actorAccountId === 'string' && body.actorAccountId ? body.actorAccountId : null;
  const attempt = Number.isInteger(body.attempt) && body.attempt > 0 ? body.attempt : 0;
  return {
    installationId, cloudId, projectKey,
    issueId: issueId == null ? null : String(issueId),
    issueKey, resolvedAt: resolvedAt || null, actorAccountId,
    ...(body.action ? { action: body.action } : {}),
    ...(body.eventUpdatedAt ? { eventUpdatedAt: body.eventUpdatedAt } : {}),
    ...(attempt > 0 ? { attempt } : {}),
  };
}

export async function enqueueIndexResolution({
  installationId, cloudId, projectKey, issueId = null, issueKey, resolvedAt = null,
  actorAccountId = null, action = null, eventUpdatedAt = null, attempt = 0, delayInSeconds,
}) {
  const push = {
    body: indexEventBody({
      installationId, cloudId, projectKey, issueId, issueKey, resolvedAt,
      actorAccountId, action, eventUpdatedAt, attempt,
    }),
    concurrency: { key: `index-event|${issueKey}`, limit: 1 },
  };
  if (delayInSeconds) push.delayInSeconds = delayInSeconds;
  return expertiseQueue.push(push);
}

export async function onIssueIndexUpdatedTrigger(event, context, { log = () => {} } = {}) {
  if (event?.selfGenerated === true) {
    log({ action: 'index_event_skipped', event: 'updated', code: 'SELF_GENERATED' });
    return { outcome: 'skipped', code: 'SELF_GENERATED' };
  }
  if (event?.eventType !== undefined && event.eventType !== 'avi:jira:updated:issue') {
    return { outcome: 'skipped', code: 'WRONG_EVENT_TYPE' };
  }
  if (!changelogTouchesIndex(event)) {
    return { outcome: 'skipped', code: 'IRRELEVANT_FIELDS' };
  }
  const issueKey = event?.issue?.key;
  if (typeof issueKey !== 'string' || !ISSUE_KEY_PATTERN.test(issueKey)) {
    return { outcome: 'skipped', code: 'NO_ISSUE' };
  }
  const projectKey = event?.issue?.fields?.project?.key || issueKey.split('-')[0];
  if (typeof projectKey !== 'string' || !PROJECT_KEY_PATTERN.test(projectKey)) {
    return { outcome: 'skipped', code: 'NO_PROJECT' };
  }
  const cloudId = extractCloudId(event, context);
  const installationId = context?.installContext || cloudId;
  if (!cloudId || !installationId) return { outcome: 'skipped', code: 'NO_CONTEXT' };
  let actorAccountId = null;
  try {
    actorAccountId = trustedActor(event);
  } catch {
    actorAccountId = null;
  }
  const eventUpdatedAt = isoTimestamp(event?.issue?.fields?.updated) || isoTimestamp(event?.timestamp);
  const movedFrom = movedFromIssue(event);
  if (!movedFrom && actorAccountId && resolutionFromEvent(event)) {
    log({ action: 'index_event_delegated', event: 'updated', issueKey, projectKey, code: 'RESOLVED_TRIGGER' });
    return { outcome: 'delegated', code: 'RESOLVED_TRIGGER' };
  }
  try {
    await store.runProductMigrations();
    const destIndexed = await store.isIndexedProject(installationId, projectKey);
    const oldIndexed = movedFrom
      ? await store.isIndexedProject(installationId, movedFrom.oldProjectKey)
      : false;
    if (!destIndexed && !oldIndexed) {
      log({ action: 'index_event_skipped', event: 'updated', projectKey, code: 'PROJECT_NOT_INDEXED' });
      return { outcome: 'skipped', code: 'PROJECT_NOT_INDEXED' };
    }
    if (movedFrom && oldIndexed) {
      await enqueueIndexResolution({
        installationId, cloudId, projectKey: movedFrom.oldProjectKey,
        issueId: event?.issue?.id ? String(event.issue.id) : null,
        issueKey: movedFrom.oldIssueKey, actorAccountId, action: 'delete', eventUpdatedAt,
      });
    }
    if (destIndexed) {
      await enqueueIndexResolution({
        installationId, cloudId, projectKey,
        issueId: event?.issue?.id ? String(event.issue.id) : null,
        issueKey, actorAccountId, action: 'sync', eventUpdatedAt,
      });
    }
    log({ action: 'index_event_queued', event: 'updated', issueKey, projectKey, moved: Boolean(movedFrom && oldIndexed) });
    return { outcome: 'queued', issueKey, projectKey, moved: Boolean(movedFrom && oldIndexed) };
  } catch {
    log({ action: 'index_event_enqueue_retry', event: 'updated', issueKey, projectKey, code: 'QUEUE_PUSH' });
    return new InvocationError({
      retryAfter: 60,
      retryReason: InvocationErrorCode.FUNCTION_RETRY_REQUEST,
      retryData: { stage: 'enqueue-index-updated' },
    });
  }
}

export async function onIssueDeletedTrigger(event, context, { log = () => {} } = {}) {
  if (event?.selfGenerated === true) {
    log({ action: 'index_event_skipped', event: 'deleted', code: 'SELF_GENERATED' });
    return { outcome: 'skipped', code: 'SELF_GENERATED' };
  }
  if (event?.eventType !== undefined && event.eventType !== 'avi:jira:deleted:issue') {
    return { outcome: 'skipped', code: 'WRONG_EVENT_TYPE' };
  }
  const issueKey = event?.issue?.key;
  if (typeof issueKey !== 'string' || !ISSUE_KEY_PATTERN.test(issueKey)) {
    return { outcome: 'skipped', code: 'NO_ISSUE' };
  }
  const projectKey = event?.issue?.fields?.project?.key || issueKey.split('-')[0];
  if (typeof projectKey !== 'string' || !PROJECT_KEY_PATTERN.test(projectKey)) {
    return { outcome: 'skipped', code: 'NO_PROJECT' };
  }
  const cloudId = extractCloudId(event, context);
  const installationId = context?.installContext || cloudId;
  if (!cloudId || !installationId) return { outcome: 'skipped', code: 'NO_CONTEXT' };
  let actorAccountId = null;
  try {
    actorAccountId = trustedActor(event);
  } catch {
    actorAccountId = null;
  }
  const eventUpdatedAt = isoTimestamp(event?.timestamp) || isoTimestamp(event?.issue?.fields?.updated);
  try {
    await store.runProductMigrations();
    if (!await store.isIndexedProject(installationId, projectKey)) {
      log({ action: 'index_event_skipped', event: 'deleted', projectKey, code: 'PROJECT_NOT_INDEXED' });
      return { outcome: 'skipped', code: 'PROJECT_NOT_INDEXED' };
    }
    await enqueueIndexResolution({
      installationId, cloudId, projectKey,
      issueId: event?.issue?.id ? String(event.issue.id) : null,
      issueKey, actorAccountId, action: 'delete', eventUpdatedAt,
    });
    log({ action: 'index_event_queued', event: 'deleted', issueKey, projectKey });
    return { outcome: 'queued', issueKey, projectKey };
  } catch {
    log({ action: 'index_event_enqueue_retry', event: 'deleted', issueKey, projectKey, code: 'QUEUE_PUSH' });
    return new InvocationError({
      retryAfter: 60,
      retryReason: InvocationErrorCode.FUNCTION_RETRY_REQUEST,
      retryData: { stage: 'enqueue-index-deleted' },
    });
  }
}

export async function consumeIndexEvent(event, { now = Date.now, log = () => {} } = {}) {
  const body = parseIndexEventBody(event);
  if (!body) return { outcome: 'ignored', code: 'NOT_INDEX_EVENT' };
  await store.runProductMigrations();
  const action = body.action || 'resolve';
  try {
    let result;
    if (action === 'delete') {
      result = await removeIssueFromEvent({ ...body, now, log });
    } else if (action === 'create') {
      result = await indexCreatedIssueFromEvent({ ...body, now, log });
      if (result.status === 'deferred') {
        throw admissionRefusalError(null, null, {
          reason: result.reason || 'ADMISSION_LEASE', retryAfterMs: INDEX_EVENT_LEASE_DELAY_S * 1000,
        });
      }
    } else if (action === 'sync') {
      const settings = await store.loadSettings(body.installationId);
      result = await syncIssueFromEvent({ ...body, settings, now, log });
    } else {
      const settings = await store.loadSettings(body.installationId);
      result = await indexResolutionFromEvent({ ...body, settings, now, log });
    }
    log({
      action: 'index_event_done',
      eventAction: action,
      issueKey: body.issueKey,
      projectKey: body.projectKey,
      removed: Boolean(result.removed),
      reason: result.reason || null,
      skipped: result.skipped || null,
      counted: Boolean(result.counted),
      topics: result.topics || 0,
      evidence: result.evidence || 0,
    });
    return { outcome: 'done', ...result };
  } catch (error) {
    if (error?.admissionRefusal) {
      const reason = error.admissionRefusal.reason || 'SQL_ADMISSION';
      const isLease = reason === 'ADMISSION_LEASE';
      const attempt = (body.attempt || 0) + (reason === 'SQL_RATE_LIMIT' || isLease ? 1 : 0);
      if (isLease && attempt > INDEX_EVENT_MAX_LEASE_RETRIES) {
        if (action === 'delete') {
          await store.recordPendingRemoval({
            installationId: body.installationId,
            projectKey: body.projectKey,
            issueKey: body.issueKey,
          });
          log({
            action: 'index_event_pending_removal', eventAction: action, issueKey: body.issueKey,
            projectKey: body.projectKey, code: 'PENDING_REMOVAL_RECORDED', attempt,
          });
          return { outcome: 'deferred-pending', code: 'PENDING_REMOVAL_RECORDED', attempt };
        }
        log({
          action: 'index_event_lease_exhausted', eventAction: action, issueKey: body.issueKey,
          projectKey: body.projectKey, code: 'LEASE_RETRIES_EXHAUSTED', attempt,
        });
        return { outcome: 'skipped', code: 'LEASE_RETRIES_EXHAUSTED', attempt };
      }
      const delayInSeconds = reason === 'SQL_RATE_LIMIT'
        ? indexBackoffSeconds(attempt)
        : Math.min(900, Math.max(1, Math.ceil((error.admissionRefusal.retryAfterMs || 60000) / 1000)));
      await enqueueIndexResolution({ ...body, attempt, delayInSeconds });
      log({
        action: 'index_event_deferred', eventAction: action, issueKey: body.issueKey,
        projectKey: body.projectKey, code: reason, attempt, delayInSeconds,
      });
      return { outcome: 'deferred', code: reason, attempt, delayInSeconds };
    }
    const safeCode = safeIndexErrorCode(error);
    log({
      action: 'index_event_retry', eventAction: action, issueKey: body.issueKey,
      projectKey: body.projectKey, code: safeCode,
    });
    return { outcome: 'retry', code: safeCode };
  }
}

// One run per (installation, project): the queue's concurrency key is implicitly
// scoped to the installation, so limit 1 makes a second overlapping run converge
// on the first instead of stacking a duplicate pass.
export async function enqueueIndexRun({
  installationId, cloudId, projectKey, reason, delayInSeconds, attempt = 0, actorAccountId = null,
}) {
  const push = {
    body: indexRunBody({ installationId, cloudId, projectKey, reason, attempt, actorAccountId }),
    concurrency: { key: `index|${projectKey}`, limit: 1 },
  };
  if (delayInSeconds) push.delayInSeconds = delayInSeconds;
  return expertiseQueue.push(push);
}

export async function runScheduledIndexTick({ now = Date.now, log = () => {} } = {}) {
  try {
    await store.runProductMigrations();
    await store.registerIndexedProjects();
    const projects = await store.listIndexedProjects();
    const seen = new Set();
    let queued = 0;
    let failed = 0;
    for (const project of projects) {
      const identity = `${project.installationId}|${project.projectKey}`;
      if (!project.installationId || !project.projectKey || !project.cloudId || seen.has(identity)) continue;
      seen.add(identity);
      try {
        const state = await store.loadIndexState(project.installationId, project.projectKey);
        const lastRun = state?.lastRunAt ? new Date(state.lastRunAt).getTime() : 0;
        // Allow a 5-minute jitter margin on Forge's hourly scheduledTrigger so
        // a tick that fires at 59m30s still runs instead of skipping an hour.
        if (lastRun && now() - lastRun < 55 * 60 * 1000) continue;
        await enqueueIndexRun({ ...project, reason: 'scheduled' });
        queued += 1;
      } catch {
        failed += 1;
        log({ action: 'index_tick_project_failed', code: 'PROJECT_TICK_FAILED', projectKey: project.projectKey });
      }
    }
    if (failed > 0 && queued === 0) {
      log({ action: 'index_tick', code: 'TICK_FAILED' });
      return { projects: 0, queued: 0 };
    }
    log({ action: 'index_tick', code: 'OK', minute: minuteBucket(now()), projects: seen.size, queued, failed });
    return { projects: seen.size, queued };
  } catch (error) {
    log({ action: 'index_tick', code: 'TICK_FAILED' });
    return { projects: 0, queued: 0 };
  }
}

export async function consumeIndexRun(event, { now = Date.now, log = () => {} } = {}) {
  const startedAt = now();
  const run = parseIndexRunBody(event);
  if (!run) return { outcome: 'ignored', code: 'NOT_INDEX_RUN' };
  const settings = await store.loadSettings(run.installationId);
  const result = await runIndexPass({ ...run, settings, now, log });
  const durationMs = Math.max(0, now() - startedAt);
  if (result.status === 'refused') {
    const attempt = run.attempt + (result.reason === 'SQL_RATE_LIMIT' ? 1 : 0);
    const delayInSeconds = result.reason === 'SQL_RATE_LIMIT'
      ? indexBackoffSeconds(attempt)
      : Math.min(900, Math.max(1, Math.ceil((result.retryAfterMs || 60000) / 1000)));
    const nextReason = run.reason === 'rebuild' ? 'rebuild' : 'continuation';
    await enqueueIndexRun({ ...run, attempt, reason: nextReason, delayInSeconds });
    log({
      action: 'index_run', code: result.reason, projectKey: run.projectKey,
      reason: run.reason, durationMs, attempt, delayInSeconds,
    });
    return { outcome: 'deferred', code: result.reason, generation: result.generation, attempt, delayInSeconds };
  }
  if (result.status === 'unavailable') {
    const transient = !result.httpStatus || result.httpStatus >= 500 || result.httpStatus === 429;
    const attempt = run.attempt + 1;
    if (transient && attempt <= INDEX_RUN_MAX_TRANSIENT_RETRIES) {
      const delayInSeconds = indexBackoffSeconds(attempt);
      await enqueueIndexRun({
        ...run, attempt, reason: run.reason === 'rebuild' ? 'rebuild' : 'continuation', delayInSeconds,
      });
      log({
        action: 'index_run', code: 'SEARCH_RETRY', projectKey: run.projectKey,
        reason: run.reason, durationMs, attempt, delayInSeconds,
      });
      return { outcome: 'deferred', code: 'SEARCH_RETRY', attempt, delayInSeconds };
    }
    try {
      await store.markIndexBuildFailure({
        installationId: run.installationId, projectKey: run.projectKey,
        code: result.reason || 'SEARCH', now: iso(now()),
      });
    } catch (error) {
      log({ action: 'index_run', code: 'BUILD_FAILURE_PERSIST_FAILED', projectKey: run.projectKey, error: safeIndexErrorCode(error) });
      throw error;
    }
    log({ action: 'index_run', code: 'BUILD_FAILED', projectKey: run.projectKey, reason: run.reason, durationMs, attempt });
    return { outcome: 'failed', code: result.reason || 'SEARCH' };
  }
  if (result.status === 'superseded' || result.status === 'cursor-lost') {
    log({
      action: 'index_run', code: result.reason || result.status.toUpperCase(),
      projectKey: run.projectKey, reason: run.reason, durationMs,
    });
    return { outcome: result.status, code: result.reason || 'NEWER_GENERATION', generation: result.generation };
  }
  if (result.status === 'ok' && result.stoppedOnBudget) {
    const nextReason = run.reason === 'rebuild' ? 'rebuild' : 'continuation';
    await enqueueIndexRun({ ...run, attempt: 0, reason: nextReason, delayInSeconds: INDEX_CONTINUATION_DELAY_S });
  }
  log({
    action: 'index_run', code: result.status === 'ok' ? 'DONE' : (result.reason || 'FAILED'),
    projectKey: run.projectKey, reason: run.reason, mode: result.mode || 'full', durationMs,
    pages: result.pages || 0, issues: result.issues || 0,
    changed: result.changed || 0, removed: result.removed || 0,
    rows: result.rows || 0, docTopics: result.docTopics || 0, prIssues: result.prIssues || 0,
    terminal: Boolean(result.terminal), statements: result.statements || 0,
  });
  return { outcome: result.status, ...result };
}

export function indexNeedsAutoBuild(state, nowMs = Date.now()) {
  if (!state) return true;
  if (state.terminalReached) return false;
  if (state.lastFailureCode) return true;
  const runMs = state.lastRunAt ? Date.parse(state.lastRunAt) : NaN;
  const askedMs = state.lastAutoBuildAt ? Date.parse(state.lastAutoBuildAt) : NaN;
  if (Number.isFinite(runMs) && (!Number.isFinite(askedMs) || runMs >= askedMs)) return false;
  if (!state.lastAutoBuildAt) return true;
  return Number.isFinite(askedMs) && nowMs - askedMs >= AUTO_BUILD_STALL_MS;
}

export function indexInitialBuildComplete(state) {
  return Boolean(state && (state.terminalReached || state.lastFullSweepAt || state.lastCompletionAt));
}

export function autoBuildInFlight(state, nowMs = Date.now()) {
  if (!state || state.lastFailureCode) return false;
  const runMs = state.lastRunAt ? Date.parse(state.lastRunAt) : NaN;
  const askedMs = state.lastAutoBuildAt ? Date.parse(state.lastAutoBuildAt) : NaN;
  if (Number.isFinite(runMs) && (!Number.isFinite(askedMs) || runMs >= askedMs)) return true;
  return Number.isFinite(askedMs) && nowMs - askedMs < AUTO_BUILD_STALL_MS;
}

export async function enqueueAutoIndexBuild({
  installationId, cloudId, projectKey, computedAs = 'app', actorAccountId = null,
  now = Date.now, log = () => {},
}) {
  await store.runProductMigrations();
  let state = await store.ensureIndexState({ installationId, cloudId, projectKey, computedAs, actorAccountId });
  const at = now();
  if (state && (state.terminalReached || (state.lastRunAt && !state.lastFailureCode && !indexNeedsAutoBuild(state, at)))) {
    return { queued: false, code: 'NOT_NEEDED' };
  }
  let admitted;
  try {
    admitted = await store.claimAutoBuildAdmission({
      installationId, projectKey,
      admittedBefore: iso(at - AUTO_BUILD_WINDOW_MS), now: iso(at),
    });
  } catch (error) {
    if (!isSqlRateLimitError(error)) throw error;
    return { queued: false, code: 'SQL_RATE_LIMIT', message: AUTO_BUILD_BUSY_MESSAGE };
  }
  if (!admitted) return { queued: false, code: 'AUTO_BUILD_LIMIT', message: AUTO_BUILD_LIMIT_MESSAGE };
  if (state?.lastFailureCode) {
    await store.markIndexBuildFailure({ installationId, projectKey, code: null, now: iso(at) });
  }
  try {
    await enqueueIndexRun({ installationId, cloudId, projectKey, reason: 'scheduled', actorAccountId });
  } catch (error) {
    log({ action: 'index_auto_build_enqueue_failed', projectKey, code: 'QUEUE_PUSH' });
    return { queued: false, code: 'QUEUE_FAILED', message: AUTO_BUILD_FAILED_MESSAGE };
  }
  log({ action: 'index_auto_build_queued', projectKey });
  return { queued: true, code: 'QUEUED' };
}

// Lifecycle triggers (`avi:forge:installed:app`, `avi:forge:upgraded:app`):
// enumerate the site's projects asApp under the existing read:jira-work scope,
// and queue a first build only for projects that have Done issues, capped so
// one event cannot flood the queue — the rest build on their first open. The
// installed event can arrive before the app account's permissions are fully
// granted, so a 401/403 asks the platform for one bounded retry (Forge docs,
// "Making API requests during installation").
export async function onAppLifecycleTrigger(event, context, { now = Date.now, log = () => {} } = {}) {
  const eventType = event?.eventType;
  if (eventType !== undefined
    && eventType !== 'avi:forge:installed:app' && eventType !== 'avi:forge:upgraded:app') {
    return { outcome: 'skipped', code: 'WRONG_EVENT_TYPE' };
  }
  const cloudId = extractCloudId(event, context);
  const installationId = context?.installContext || cloudId;
  if (!cloudId || !installationId) return { outcome: 'skipped', code: 'NO_CONTEXT' };
  try {
    await store.runProductMigrations();
    const client = api.asApp();
    const keys = [];
    let startAt = 0;
    for (let page = 0; page < 2; page += 1) {
      const response = await client.requestJira(route`/rest/api/3/project/search?startAt=${startAt}&maxResults=50`);
      if (response.status === 401 || response.status === 403) {
        const retryCount = Number(event?.retryContext?.retryCount) || 0;
        if (retryCount < 3) {
          return new InvocationError({
            retryAfter: Math.min(625, 5 ** (retryCount + 1)),
            retryReason: InvocationErrorCode.FUNCTION_RETRY_REQUEST,
            retryData: { stage: 'lifecycle-project-list' },
          });
        }
        log({ action: 'index_lifecycle', code: 'PROJECT_LIST_UNAUTHORIZED' });
        return { outcome: 'skipped', code: 'PROJECT_LIST_UNAUTHORIZED' };
      }
      if (!response.ok) {
        log({ action: 'index_lifecycle', code: `PROJECT_LIST_${response.status}` });
        return { outcome: 'skipped', code: 'PROJECT_LIST_FAILED' };
      }
      const body = await response.json();
      for (const project of body.values || []) {
        if (typeof project?.key === 'string' && PROJECT_KEY_PATTERN.test(project.key)) keys.push(project.key);
      }
      if (body.isLast !== false || !(body.values || []).length) break;
      startAt += (body.values || []).length;
    }
    let queued = 0;
    let scanned = 0;
    for (const projectKey of keys) {
      if (queued >= AUTO_BUILD_LIFECYCLE_PROJECT_CAP) break;
      scanned += 1;
      try {
        const state = await store.loadIndexState(installationId, projectKey);
        if (!indexNeedsAutoBuild(state, now())) continue;
        const probe = await client.requestJira(route`/rest/api/3/search/jql`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            jql: `project = ${projectKey} AND statusCategory = Done`, maxResults: 1, fields: ['key'],
          }),
        });
        if (!probe.ok) continue;
        const found = await probe.json();
        if (!(found.issues || []).length) continue;
        const ask = await enqueueAutoIndexBuild({ installationId, cloudId, projectKey, now, log });
        if (ask.queued) queued += 1;
      } catch {
        log({ action: 'index_lifecycle_project_failed', projectKey, code: 'PROJECT_PROBE_FAILED' });
      }
    }
    log({ action: 'index_lifecycle', code: 'OK', projects: keys.length, scanned, queued });
    return { outcome: 'queued', projects: keys.length, scanned, queued };
  } catch {
    log({ action: 'index_lifecycle', code: 'LIFECYCLE_FAILED' });
    return { outcome: 'skipped', code: 'LIFECYCLE_FAILED' };
  }
}

export async function buildExpertiseMapNow({ viewer, projectKey, now = Date.now, log = () => {} }) {
  if (!viewer?.accountId || !viewer?.installationId || !viewer?.cloudId
    || typeof projectKey !== 'string' || !PROJECT_KEY_PATTERN.test(projectKey)) {
    return { ok: false, message: AUTO_BUILD_FAILED_MESSAGE, code: 'ACTOR_MISSING' };
  }
  const ask = await enqueueAutoIndexBuild({
    installationId: viewer.installationId, cloudId: viewer.cloudId, projectKey,
    computedAs: `user:${viewer.accountId}`, actorAccountId: viewer.accountId, now, log,
  });
  if (ask.queued) return { ok: true, queued: true, code: 'QUEUED' };
  if (ask.code === 'NOT_NEEDED') return { ok: true, queued: false, code: 'NOT_NEEDED' };
  return { ok: false, code: ask.code, message: ask.message || AUTO_BUILD_FAILED_MESSAGE };
}

export async function rebuildExpertiseIndex({ viewer, projectKey }) {
  if (!viewer?.accountId || !viewer?.installationId || !viewer?.cloudId) {
    return { ok: false, message: FORBIDDEN_MESSAGE, code: 'ACTOR_MISSING' };
  }
  const response = await api.asUser(viewer.accountId).requestJira(
    route`/rest/api/3/mypermissions?permissions=ADMINISTER`,
  );
  if (!response.ok) return { ok: false, message: PREREQUISITE_MESSAGE, code: `PERMISSIONS_${response.status}` };
  const body = await response.json();
  if (body?.permissions?.ADMINISTER?.havePermission !== true) {
    return { ok: false, message: FORBIDDEN_MESSAGE, code: 'NOT_ADMIN' };
  }
  if (!projectKey || typeof projectKey !== 'string') {
    return { ok: false, message: PREREQUISITE_MESSAGE, code: 'PROJECT_MISSING' };
  }
  await store.runProductMigrations();
  await store.ensureIndexState({
    installationId: viewer.installationId, cloudId: viewer.cloudId, projectKey,
    computedAs: `user:${viewer.accountId}`, actorAccountId: viewer.accountId,
  });
  let admitted;
  try {
    admitted = await claimRebuildAdmission({ installationId: viewer.installationId });
  } catch (error) {
    if (!isSqlRateLimitError(error)) throw error;
    return { ok: false, message: REBUILD_THROTTLE_MESSAGE, code: 'SQL_RATE_LIMIT' };
  }
  if (!admitted) {
    return { ok: false, message: REBUILD_LIMIT_MESSAGE, code: 'REBUILD_LIMIT' };
  }
  await enqueueIndexRun({
    installationId: viewer.installationId, cloudId: viewer.cloudId, projectKey,
    reason: 'rebuild', actorAccountId: viewer.accountId,
  });
  return { ok: true, queued: true, code: 'QUEUED' };
}
