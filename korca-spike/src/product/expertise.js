import api, { route } from '@forge/api';
import { extractCloudId } from './jobs.js';
import { displayNamesFor, resolveSiteUrl } from './jira.js';
import { issueLink } from './links.js';
import { parsePrEvidenceId, prEvidenceId } from './graph.js';
import { filterPageIdsBySpaces, MAX_DOC_PAGES } from './confluence.js';
import { knowledgeConcentration, RANKING_VERSION, rankCandidates } from './rank.js';
import { filterEvidenceForViewer, visibleIssueKeysForViewer } from './visibility.js';
import { TRACK_RECORD_ISSUE_CAP, trackRecordFrom } from './outcomes.js';
import * as store from './store.js';
import { loadProjectOutcomes, loadSettings, runProductMigrations } from './store.js';
import {
  checkedSnapshotOf, consumeViewerCheckRun, parseCheckRunBody, recheckBudgetsFor, recordReadRevocations,
  recheckTopicsForViewer, requestViewerCheck,
} from './viewerChecks.js';
import {
  compareTopicsByUrgency, needsAttention, personExposure, personTopicsSortKey,
  summariseAreas, summariseMap,
} from './summary.js';
import { defaultSettings, effectiveAreaList, sourcesLine } from './settings.js';
import { attachRowAreas, deriveTopicArea, OTHER_AREA } from './areas.js';
import { safeErrorCode } from './handlers.js';
import {
  autoBuildInFlight, consumeIndexEvent, consumeIndexRun, enqueueAutoIndexBuild, indexInitialBuildComplete,
  indexNeedsAutoBuild, parseIndexEventBody, parseIndexRunBody,
} from './expertiseIndex.js';

const AUTO_BUILD_MESSAGES = {
  AUTO_BUILD_LIMIT: 'Korca already started building this project\u2019s map in the last hour. It fills in on its own; check back shortly.',
  SQL_RATE_LIMIT: 'Korca is busy with other work right now, so the map could not start building. Try again in a few minutes.',
  QUEUE_FAILED: 'Korca could not start building the map for this project.',
  RUN_FAILED: 'Korca could not finish building the map for this project. You can start it again.',
};

const ACCOUNT_ID = /^(?!-1$)[A-Za-z0-9:._-]{1,128}$/;
const PROJECT_KEY = /^[A-Z][A-Z0-9_]{1,63}$/;

function validateViewerProject(viewer, projectKey) {
  if (!viewer || !ACCOUNT_ID.test(viewer.accountId || '')
    || typeof viewer.installationId !== 'string' || !viewer.installationId
    || typeof viewer.cloudId !== 'string' || !viewer.cloudId
    || typeof projectKey !== 'string' || !PROJECT_KEY.test(projectKey)) {
    throw new Error('UNAVAILABLE');
  }
}

export function expertiseContext(context) {
  const viewer = {
    accountId: context?.accountId,
    installationId: context?.installContext,
    cloudId: extractCloudId(null, context),
    siteUrl: context?.siteUrl,
  };
  const projectKey = context?.extension?.project?.key;
  validateViewerProject(viewer, projectKey);
  return { viewer, projectKey };
}

export async function readTrackRecord(viewer, projectKey) {
  try {
    return await trackRecordFromRows(await loadProjectOutcomes(viewer, projectKey));
  } catch {
    return null;
  }
}

async function trackRecordFromRows(rows, time = null) {
  try {
    if (!rows?.length) return null;
    const capped = rows.length > TRACK_RECORD_ISSUE_CAP;
    const latest = capped ? rows.slice(0, TRACK_RECORD_ISSUE_CAP) : rows;
    const visible = await (time
      ? time('track-jql', () => visibleIssueKeysForViewer(latest.map(({ issueKey }) => issueKey)))
      : visibleIssueKeysForViewer(latest.map(({ issueKey }) => issueKey)));
    const record = trackRecordFrom(latest.filter(({ issueKey }) => visible.has(issueKey)));
    return record.total ? { ...record, capped } : null;
  } catch {
    return null;
  }
}

function stageTimer() {
  const started = Date.now();
  const stages = {};
  const time = async (name, fn) => {
    const t0 = Date.now();
    try { return await fn(); } finally { stages[name] = (stages[name] || 0) + (Date.now() - t0); }
  };
  time.stages = stages;
  time.total = () => Date.now() - started;
  return time;
}

export function topicRisk(concentration) {
  if (!concentration || concentration.people === 0) return null;
  if (concentration.people === 1) return 'single-expert';
  if (concentration.topShare >= 0.8) return 'concentrated';
  return null;
}

export function assembleTopicResult({ topic, label, ranking, expertise, rankingInputs, evidence, prContext, siteUrl = null }) {
  const inputById = new Map(rankingInputs.map((input) => [input.evidenceId, input]));
  const rowByKey = new Map(evidence.map((item) => [item.key, item]));
  const experts = ranking.candidates.map(({ accountId, score, reasons, evidenceIds }) => {
    const inputs = evidenceIds.map((id) => inputById.get(id)).filter(Boolean);
    const keys = new Set(inputs.map((input) => input.issueKey).filter(Boolean));
    return {
      accountId,
      score,
      reasons,
      counts: {
        issues: inputs.filter((input) => input.kind !== 'pr-author' && input.kind !== 'doc-author').length,
        prs: inputs.filter((input) => input.kind === 'pr-author').length,
        docs: inputs.filter((input) => input.kind === 'doc-author').length,
      },
      evidence: [...keys].map((key) => rowByKey.get(key)).filter(Boolean)
        .map(({ key, url }) => ({ key, webUrl: issueLink(key, siteUrl, url) })),
      pulls: (prContext?.pulls || []).filter(({ issueKey }) => keys.has(issueKey))
        .map((pr) => ({
          id: pr.id, title: pr.title, url: pr.url, status: pr.status, issueKey: pr.issueKey,
          counted: evidenceIds.includes(prEvidenceId(pr.id, pr.issueKey, accountId)),
        })),
      docs: inputs.filter((input) => input.kind === 'doc-author')
        .map(({ pageId, title, url, role }) => ({ pageId, title, url, role })),
    };
  });
  return {
    topic,
    label,
    status: ranking.status,
    busFactor: expertise.concentration.people,
    topShare: expertise.concentration.topShare,
    risk: topicRisk(expertise.concentration),
    experts,
  };
}

function inputAccountId(input) {
  return input.kind === 'pr-author' || input.kind === 'doc-author' ? input.accountId : input.resolverAccountId;
}

export const MAP_PAGE_SIZES = [10, 20];
export const MAP_PAGE_SIZE = 10;
const ALLOWED_PAGE_SIZES = new Set(MAP_PAGE_SIZES);
const CHECKED_READ_ROW_LIMIT = 2000;
const CHECKED_READ_MAX_PAGES = 6;
const NAME_LOOKUP_BUDGET = 100;
export const NEW_ISSUE_WINDOW_DAYS = 30;
const AREA_CHART_LIMIT = 15;
const MODAL_TOPIC_CAP = 40;

const MAP_VIEWS = new Set(['topics', 'people', 'areas']);
const MAP_SORTS = new Set(['urgency', 'topic', 'people', 'active']);

export function normalizePageSize(value) {
  const size = typeof value === 'number'
    ? value
    : (typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : NaN);
  return ALLOWED_PAGE_SIZES.has(size) ? size : MAP_PAGE_SIZE;
}

export function mapQueryParams(params = {}) {
  const page = Math.trunc(Number(params.page));
  return {
    view: MAP_VIEWS.has(params.view) ? params.view : 'topics',
    query: String(params.query ?? '').trim().slice(0, 120),
    area: String(params.area ?? '').trim().slice(0, 64),
    attention: Boolean(params.attention),
    sort: MAP_SORTS.has(params.sort) ? params.sort : 'urgency',
    page: Number.isFinite(page) && page > 0 ? Math.min(page, 500) : 1,
    pageSize: normalizePageSize(params.pageSize),
    statusOnly: Boolean(params.statusOnly),
  };
}

export function matchesTopic(row, query) {
  const needle = String(query || '').trim().toLowerCase();
  if (!needle) return true;
  return String(row?.topic || '').toLowerCase().includes(needle)
    || String(row?.label || '').toLowerCase().includes(needle);
}

function comparatorFor(sort) {
  if (sort === 'topic') return (a, b) => (a.topic < b.topic ? -1 : a.topic > b.topic ? 1 : 0);
  if (sort === 'people') {
    return (a, b) => ((a.busFactor || 0) - (b.busFactor || 0)) || compareTopicsByUrgency(a, b);
  }
  if (sort === 'active') {
    return (a, b) => ((b.recentIssues || 0) - (a.recentIssues || 0)) || compareTopicsByUrgency(a, b);
  }
  return compareTopicsByUrgency;
}

function pageOf(rows, { query, attention, sort, page, pageSize = MAP_PAGE_SIZE, area = '' }) {
  const sorted = rows.filter((row) => (!attention || needsAttention(row)) && matchesTopic(row, query)
    && (!area || row.area === area))
    .sort(comparatorFor(sort));
  const pages = Math.max(1, Math.ceil(sorted.length / pageSize));
  const current = Math.min(page, pages);
  const start = (current - 1) * pageSize;
  const shown = sorted.slice(start, start + pageSize);
  return {
    rows: shown,
    matched: sorted.length,
    pages,
    page: current,
    from: sorted.length ? start + 1 : 0,
    to: start + shown.length,
  };
}

function personPageOf(people, { query, sort, page, pageSize = MAP_PAGE_SIZE }) {
  const needle = String(query || '').trim().toLowerCase();
  const filtered = needle
    ? people.filter((person) => String(person.displayName || '').toLowerCase().includes(needle))
    : people;
  const sorted = sort === 'topic'
    ? [...filtered].sort((a, b) => (String(a.displayName || a.accountId) < String(b.displayName || b.accountId) ? -1 : 1))
    : sort === 'urgency'
      ? filtered
      : [...filtered].sort((a, b) => personTopicsSortKey(b) - personTopicsSortKey(a));
  const pages = Math.max(1, Math.ceil(sorted.length / pageSize));
  const current = Math.min(page, pages);
  const start = (current - 1) * pageSize;
  const shown = sorted.slice(start, start + pageSize);
  return {
    rows: shown,
    people: sorted,
    matched: sorted.length,
    pages,
    page: current,
    from: sorted.length ? start + 1 : 0,
    to: start + shown.length,
  };
}

function dayCutoff(now) {
  return new Date(now - NEW_ISSUE_WINDOW_DAYS * 86400000).toISOString().slice(0, 10);
}

function freshCutoff(now) {
  return new Date(now - store.CHECK_TTL_MS).toISOString();
}

function staleCutoff(now) {
  return new Date(now - store.CHECK_STALE_MAX_MS).toISOString();
}

function checkFenceFloor(run) {
  const startedMs = Date.parse(run?.startedAt || 0);
  const completedMs = Date.parse(run?.completedAt || 0);
  if (Number.isFinite(startedMs) && Number.isFinite(completedMs)) return Math.min(startedMs, completedMs);
  return Number.isFinite(startedMs) ? startedMs : 0;
}

async function modalFreshCutoff(viewer, projectKey, state, at) {
  const publishedRun = state?.published;
  if (!state?.pending || !publishedRun) return freshCutoff(at);
  if (!(Date.parse(publishedRun.completedAt || 0) > at - store.CHECK_STALE_MAX_MS)) return freshCutoff(at);
  const fenced = await store.hasCheckRevocations({
    installationId: viewer.installationId,
    projectKey,
    viewerAccountId: viewer.accountId,
    afterRevision: checkFenceFloor(publishedRun),
  });
  return fenced ? freshCutoff(at) : staleCutoff(at);
}

function newIssueCount(items, cutoffDay) {
  const keys = new Set();
  for (const item of items) {
    const day = String(item.issueCreatedAt || '').slice(0, 10);
    if (item.key && day && day >= cutoffDay) keys.add(item.key);
  }
  return keys.size;
}

async function loadCheckedSnapshot(viewer, projectKey, time, runId = null) {
  const readOnce = async (pinned) => {
    const topics = [];
    let after = null;
    let activePin = pinned;
    for (let pageIndex = 0; pageIndex < CHECKED_READ_MAX_PAGES; pageIndex += 1) {
      const page = await store.loadCheckedTopics({
        installationId: viewer.installationId, projectKey, viewerAccountId: viewer.accountId,
        after, limit: CHECKED_READ_ROW_LIMIT, runId: activePin,
      });
      if (page.superseded || (activePin && page.runId !== activePin)) return { superseded: true };
      activePin = page.runId || activePin;
      topics.push(...page.topics);
      after = page.nextAfter;
      if (!after) return { topics, complete: true, runId: activePin };
    }
    return { topics, complete: false, runId: activePin };
  };
  const read = async () => {
    const first = await readOnce(runId);
    if (!first.superseded) return first;
    const current = await store.loadCheckState({
      installationId: viewer.installationId, projectKey, viewerAccountId: viewer.accountId,
      now: new Date().toISOString(),
    });
    const again = await readOnce(current.published?.runId || null);
    return again.superseded ? { topics: [], complete: false, runId: null, superseded: true } : again;
  };
  return time ? time('snapshot', read) : read();
}

function checkedRowOf({
  topic, installationId, cloudId, settings, siteUrl, now, cutoffDay, freshAfter = freshCutoff(now),
}) {
  const prEnabled = settings.pullRequestsEnabled !== false;
  const docsEnabled = settings.confluenceEnabled !== false;
  const items = topic.items.filter((item) => (item.kind !== 'pr-author' || prEnabled)
    && (item.kind !== 'doc-author' || docsEnabled));
  if (!items.length) return null;
  const fresh = freshAfter ? items.filter((item) => item.checkedAt > freshAfter) : items;
  if (!fresh.length) return null;
  const shape = checkedSnapshotOf({ installationId, cloudId, items: fresh });
  if (!shape.evidenceIds.length) return null;
  const accounts = [...new Set(shape.snapshot.rankingInputs.map(inputAccountId).filter(Boolean))];
  const options = {
    rankingInputs: shape.snapshot.rankingInputs,
    assignableAccountIds: accounts,
    now,
  };
  const row = assembleTopicResult({
    topic: topic.topic,
    label: topic.label,
    ranking: rankCandidates(options),
    expertise: knowledgeConcentration(options),
    rankingInputs: shape.snapshot.rankingInputs,
    evidence: shape.snapshot.evidence,
    prContext: shape.snapshot.prContext,
    siteUrl,
  });
  return {
    ...row,
    topicKey: topic.topicKey,
    evidence: shape.snapshot.evidence,
    recentIssues: newIssueCount(shape.snapshot.evidence, cutoffDay),
    checkedAt: fresh.reduce((max, item) => (item.checkedAt && item.checkedAt > max ? item.checkedAt : max), null),
    shape,
  };
}

function provenRowOf(entry, { siteUrl, now, cutoffDay }) {
  const inTopic = new Set(entry.shape.evidenceIds);
  const visible = entry.visible || {};
  const evidence = (visible.evidence || []).filter((item) => inTopic.has(item.id));
  const rankingInputs = (visible.rankingInputs || []).filter((input) => inTopic.has(input.evidenceId));
  const keys = new Set(rankingInputs.map((input) => input.issueKey).filter(Boolean));
  for (const item of evidence) keys.add(item.key);
  const visiblePulls = visible.prContext?.status === 'ok' ? visible.prContext.pulls : [];
  const seenPull = new Set();
  const pulls = [];
  for (const pr of visiblePulls) {
    if (!pr?.id || !keys.has(pr.issueKey)) continue;
    const pair = `${pr.id}@${pr.issueKey}`;
    if (seenPull.has(pair)) continue;
    seenPull.add(pair);
    pulls.push(pr);
  }
  const accounts = [...new Set(rankingInputs.map(inputAccountId).filter(Boolean))];
  const options = { rankingInputs, assignableAccountIds: accounts, now };
  const row = assembleTopicResult({
    topic: entry.topic,
    label: entry.label,
    ranking: rankCandidates(options),
    expertise: knowledgeConcentration(options),
    rankingInputs,
    evidence,
    prContext: pulls.length ? { status: 'ok', pulls, truncated: false } : null,
    siteUrl,
  });
  return {
    ...row,
    topicKey: entry.topicKey,
    topic: entry.topic,
    evidence,
    recentIssues: newIssueCount(evidence, cutoffDay),
    checkedAt: entry.checkedAt,
    notes: entry.notes || [],
    truncated: Boolean(entry.truncated) || Boolean(entry.budgetTruncated),
  };
}

async function recheckPage(rows, viewer, settings, { siteUrl, now, cutoffDay, projectKey, pageSize = 20 }, time) {
  if (!rows.length) return { topics: [], changed: 0, removed: 0, limited: 0, dropped: new Set(), degraded: [] };
  let result;
  try {
    result = await recheckTopicsForViewer(rows, viewer, settings, time, { pageSize });
  } catch (error) {
    console.log('KORCA_EXPERTISE_RECHECK', JSON.stringify({
      code: safeErrorCode(error), stage: ['scope', 'shape', 'jql'].includes(error?.stage) ? error.stage : 'unknown',
    }));
    return { topics: [], changed: 0, removed: 0, limited: 0, dropped: new Set(), degraded: [], failed: true };
  }
  const topics = [];
  const revoked = [];
  const dropped = new Set();
  let changed = 0;
  let removed = 0;
  let limited = 0;
  for (const row of rows) {
    const entry = result.byTopic.get(row.topicKey);
    if (result.dropped.includes(row.topicKey) || !entry) {
      limited += 1;
      dropped.add(row.topicKey);
      continue;
    }
    if (entry.revoked.length) {
      revoked.push({ topicKey: row.topicKey, evidenceIds: entry.revoked });
    }
    if (!entry.survivors.size) {
      changed += 1;
      removed += 1;
      dropped.add(row.topicKey);
      continue;
    }
    topics.push(provenRowOf(entry, { siteUrl, now, cutoffDay }));
    if (!entry.complete) changed += 1;
  }
  if (revoked.length) await recordReadRevocations({ viewer, projectKey, entries: revoked });
  return { topics, changed, removed, limited, dropped, degraded: result.degraded };
}

async function resolveNames(priorityIds, time, budget = NAME_LOOKUP_BUDGET) {
  const unique = [...new Set(priorityIds.filter(Boolean))];
  const names = unique.length
    ? await time('names', () => displayNamesFor(unique.slice(0, budget)))
    : new Map();
  return { names, truncated: unique.length > budget };
}

async function shapeMapPayload({
  rows, opts, trackRecord, extras, time, recheck, namesFor, areaCtx, siteUrl, now, cutoffDay,
}) {
  const eff = (areaCtx && opts.view === 'topics') ? opts : { ...opts, area: '' };
  const paged = pageOf(rows, eff);
  const cardsOf = (list) => summariseMap(list, trackRecord);
  let cards = cardsOf(rows);
  let covered = rows.length;
  const expertsOf = (list) => list.flatMap((row) => (row.experts || []).map((expert) => expert.accountId));
  let topics = paged.rows;
  let people = [];
  let shown = null;
  let changed = 0;
  let removed = 0;
  let limited = 0;
  let recheckFailed = false;
  let recheckDegraded = [];
  let scopeRows = rows;
  if (opts.view === 'people') {
    people = personExposure(rows);
    if (namesFor) {
      const cached = await namesFor();
      if (cached.size) {
        for (const person of people) person.displayName = cached.get(person.accountId) ?? null;
        shown = personPageOf(people, opts);
      }
    }
  } else if (recheck) {
    const proven = await recheck(paged.rows);
    topics = proven.topics;
    changed = proven.changed;
    removed = proven.removed || 0;
    limited = proven.limited;
    recheckFailed = Boolean(proven.failed);
    recheckDegraded = proven.degraded || [];
    if (!recheckFailed) {
      if (areaCtx) {
        const priorByKey = new Map(paged.rows.map((row) => [row.topicKey, row]));
        for (const row of topics) {
          const prior = priorByKey.get(row.topicKey);
          if (!prior) continue;
          const local = deriveTopicArea(row.evidence || [], areaCtx.list);
          row.llmArea = prior.llmArea || areaCtx.cache.get(String(row.topic).toLowerCase()) || null;
          row.area = local.area || row.llmArea || OTHER_AREA;
          row.areaMethod = local.method || (row.llmArea ? 'llm' : 'other');
        }
      }
      const provenByKey = new Map(topics.map((row) => [row.topicKey, row]));
      const effectiveRows = rows
        .filter((row) => !proven.dropped?.has(row.topicKey))
        .map((row) => provenByKey.get(row.topicKey) || row);
      covered = effectiveRows.length;
      cards = cardsOf(effectiveRows);
      scopeRows = effectiveRows;
      if (areaCtx && eff.area) {
        const before = topics.length;
        topics = topics.filter((row) => row.area === eff.area);
        removed += before - topics.length;
      }
    }
    if (recheckDegraded.length) {
      console.log('KORCA_EXPERTISE_DEGRADE', JSON.stringify({ degraded: recheckDegraded }));
    }
  }
  let areaOptions = [];
  let areaRows = [];
  let areaPage = null;
  let areaChart = [];
  if (areaCtx && (opts.view === 'topics' || opts.view === 'areas')) {
    const counts = new Map();
    for (const row of scopeRows) {
      if (!row.area || row.status === 'unavailable') continue;
      counts.set(row.area, (counts.get(row.area) || 0) + 1);
    }
    areaOptions = [...counts.entries()]
      .map(([area, count]) => ({ area, count }))
      .sort((a, b) => b.count - a.count || String(a.area).localeCompare(String(b.area), 'en'));
  }
  if (opts.view === 'areas') {
    const summary = areaCtx ? summariseAreas(scopeRows) : [];
    if (areaCtx) {
      const pages = Math.max(1, Math.ceil(summary.length / opts.pageSize));
      const current = Math.min(opts.page, pages);
      const start = (current - 1) * opts.pageSize;
      areaRows = summary.slice(start, start + opts.pageSize);
      areaPage = {
        page: current,
        pages,
        from: summary.length ? start + 1 : 0,
        to: start + areaRows.length,
        matched: summary.length,
      };
    }
    for (const entry of summary.slice(0, AREA_CHART_LIMIT)) {
      for (const [risk, count] of [
        ['single-expert', entry.single], ['concentrated', entry.concentrated], ['shared', entry.shared],
      ]) {
        if (count > 0) areaChart.push({ area: entry.area, risk, topics: count });
      }
    }
  }
  const nameBudget = recheckBudgetsFor(opts.pageSize).maxNames;
  const nameIds = opts.view === 'people'
    ? [cards.keyPerson.accountId, ...(shown ? shown.rows : people).map((person) => person.accountId)]
    : opts.view === 'areas'
      ? [cards.keyPerson.accountId, ...areaRows.flatMap((entry) => entry.topPeople.map((person) => person.accountId))]
      : [cards.keyPerson.accountId, ...expertsOf(topics)];
  const { names, truncated: namesTruncated } = await resolveNames(nameIds, time, nameBudget);
  if (cards.keyPerson.accountId) {
    cards.keyPerson.displayName = names.get(cards.keyPerson.accountId) ?? null;
  }
  const named = (list) => {
    for (const row of list) {
      for (const expert of row.experts || []) expert.displayName = names.get(expert.accountId) ?? null;
    }
  };
  if (opts.view === 'people') {
    for (const person of (shown ? shown.rows : people)) person.displayName = names.get(person.accountId) ?? null;
  } else if (opts.view === 'areas') {
    for (const entry of areaRows) {
      for (const person of entry.topPeople) person.displayName = names.get(person.accountId) ?? null;
    }
  } else {
    named(topics);
  }
  if (opts.view === 'people' && !shown) shown = personPageOf(people, opts);
  const matched = Math.max(topics.length, paged.matched - removed - limited);
  return {
    ...extras,
    state: 'done',
    view: opts.view,
    query: opts.query,
    attention: opts.attention,
    sort: opts.sort,
    area: eff.area,
    page: areaPage ? areaPage.page : (shown ? shown.page : paged.page),
    pageSize: opts.pageSize,
    pages: areaPage ? areaPage.pages : (shown ? shown.pages : paged.pages),
    from: areaPage ? areaPage.from : (shown ? shown.from : (topics.length ? paged.from : 0)),
    to: areaPage ? areaPage.to : (shown ? shown.to : (topics.length ? paged.from + topics.length - 1 : 0)),
    matched: areaPage ? areaPage.matched : (shown ? shown.matched : matched),
    topicsCovered: covered,
    topics: opts.view === 'topics' ? topics : [],
    people: shown ? shown.rows : [],
    areaOptions,
    areas: areaRows,
    areaChart,
    cards,
    trackRecord,
    namesTruncated,
    changed: changed > 0,
    recheckFailed,
    recheckLimited: limited,
    degraded: recheckDegraded.length ? recheckDegraded : (extras.degraded || []),
    truncated: Boolean(extras.truncated) || limited > 0 || recheckFailed,
  };
}

async function readCheckedExpertiseMap({
  viewer, projectKey, settings, opts, time,
}) {
  const startedAtMs = Date.now();
  const logCheck = (details) => console.log('KORCA_VIEWER_CHECK', JSON.stringify(details));
  if (opts.statusOnly) {
    const state = await time('check-status', () => store.loadCheckState({
      installationId: viewer.installationId, projectKey, viewerAccountId: viewer.accountId,
      now: new Date(startedAtMs).toISOString(),
    }));
    return {
      state: 'status',
      view: opts.view,
      refreshing: Boolean(state.pending),
      checkedAt: state.published?.completedAt || null,
    };
  }
  const [request, outcomeRows, siteUrl] = await Promise.all([
    time('check-request', () => requestViewerCheck({ viewer, projectKey, now: () => startedAtMs, log: logCheck })),
    time('track-sql', () => loadProjectOutcomes(viewer, projectKey).catch(() => null)),
    time('site-url', () => resolveSiteUrl(api.asUser(), viewer?.cloudId, viewer?.siteUrl)),
  ]);
  const published = request.published;
  const refreshing = Boolean(request.running || request.queued);
  if (!published) {
    return refreshing
      ? { state: 'checking', view: opts.view, topics: [], people: [], matched: 0 }
      : {
        state: 'unavailable', view: opts.view, topics: [], people: [], matched: 0,
        message: 'Korca could not start the access check. Try again in a moment.',
      };
  }
  const [snapshot, trackRecord] = await Promise.all([
    loadCheckedSnapshot(viewer, projectKey, time, published.runId),
    time('track-record', () => trackRecordFromRows(outcomeRows, time)),
  ]);
  let publishedRun = published;
  if (snapshot.runId && snapshot.runId !== published.runId) {
    const moved = await store.loadCheckRun(snapshot.runId);
    if (moved) publishedRun = moved;
  }
  const now = Date.now();
  const cutoffDay = dayCutoff(now);
  const freshAfter = freshCutoff(now);
  const staleAfter = staleCutoff(now);
  let expired = 0;
  for (const topic of snapshot.topics) {
    for (const item of topic.items) if (!(item.checkedAt > freshAfter)) expired += 1;
  }
  const stale = expired > 0 || Date.parse(publishedRun.expiresAt || 0) <= startedAtMs;
  const coverage = !publishedRun.partial ? 'complete' : (publishedRun.cursor ? 'topics' : 'sources');
  let refreshAsked = refreshing;
  if (stale && !refreshAsked) {
    const again = await requestViewerCheck({
      viewer, projectKey, reason: 'changed', now: () => Date.now(), log: logCheck,
    });
    refreshAsked = Boolean(again.running || again.queued);
  }
  const runWithinGrace = Date.parse(publishedRun.completedAt || 0) > now - store.CHECK_STALE_MAX_MS;
  let fenced = false;
  if (stale && refreshAsked && runWithinGrace) {
    fenced = await time('check-fences', () => store.hasCheckRevocations({
      installationId: viewer.installationId,
      projectKey,
      viewerAccountId: viewer.accountId,
      afterRevision: checkFenceFloor(publishedRun),
    }));
  }
  const allowStaleWhileRefreshing = stale && refreshAsked && runWithinGrace && !fenced;
  const rowCutoff = allowStaleWhileRefreshing ? staleAfter : freshAfter;
  const rows = snapshot.topics
    .map((topic) => checkedRowOf({
      topic, installationId: viewer.installationId, cloudId: viewer.cloudId, settings, siteUrl, now, cutoffDay,
      freshAfter: rowCutoff,
    }))
    .filter(Boolean);
  const areaList = effectiveAreaList(settings);
  const areaCtx = rows.length
    ? {
      installationId: viewer.installationId,
      list: areaList,
      listHash: store.areaListHash(areaList),
      cache: new Map(),
    }
    : null;
  await attachRowAreas(rows, areaCtx, time, { store });
  if (!rows.length) {
    if (!snapshot.complete) {
      return {
        state: 'checking',
        view: opts.view,
        topics: [],
        people: [],
        areas: [],
        areaChart: [],
        areaOptions: [],
        matched: 0,
        partial: true,
        coverage: 'topics',
        topicsCovered: 0,
        truncated: true,
        stale,
        refreshing: true,
      };
    }
    if (refreshAsked) {
      return {
        state: 'checking', view: opts.view, topics: [], people: [], matched: 0, stale, refreshing: true,
      };
    }
    if (stale) {
      return {
        state: 'unavailable', view: opts.view, topics: [], people: [], matched: 0, stale,
        message: 'Korca could not start the access check. Try again in a moment.',
      };
    }
    return {
      state: 'done',
      view: opts.view,
      pageSize: opts.pageSize,
      topics: [],
      people: [],
      areas: [],
      areaChart: [],
      areaOptions: [],
      page: 1,
      pages: 1,
      from: 0,
      to: 0,
      matched: 0,
      cards: summariseMap([], trackRecord),
      trackRecord,
      checkedAt: publishedRun.completedAt,
      checkedTopics: 0,
      partial: Boolean(publishedRun.partial),
      coverage,
      topicsCovered: 0,
      stale,
      refreshing,
    };
  }
  const payload = await shapeMapPayload({
    rows,
    opts,
    trackRecord,
    time,
    siteUrl,
    now,
    cutoffDay,
    areaCtx,
    namesFor: opts.view === 'people'
      ? () => store.loadCheckedNames({
        installationId: viewer.installationId, projectKey, viewerAccountId: viewer.accountId,
      })
      : null,
    recheck: opts.view === 'topics'
      ? (pageRows) => recheckPage(pageRows, viewer, settings, {
        siteUrl, now, cutoffDay, projectKey, pageSize: opts.pageSize,
      }, time)
      : null,
    extras: {
      checkedAt: publishedRun.completedAt,
      checkedTopics: expired > 0 ? Math.min(Number(publishedRun.checkedCount) || 0, rows.length) : (Number(publishedRun.checkedCount) || 0),
      partial: Boolean(publishedRun.partial) || !snapshot.complete,
      coverage: !snapshot.complete ? 'topics' : coverage,
      stale,
      refreshing: refreshAsked,
      truncated: !snapshot.complete,
      rankingVersion: RANKING_VERSION,
      degraded: [],
    },
  });
  if ((payload.changed || stale) && !payload.refreshing) {
    const again = await requestViewerCheck({
      viewer, projectKey, reason: 'changed', now: () => Date.now(), log: logCheck,
    });
    if (again.running || again.queued) payload.refreshing = true;
  }
  return payload;
}

export async function readExpertiseMap(viewer, projectKey, params = {}) {
  const time = stageTimer();
  const settingsPromise = time('settings', () => loadSettings(viewer?.installationId));
  const result = await readExpertiseMapWithSettings(viewer, projectKey, settingsPromise, time, params);
  console.log('KORCA_EXPERTISE_TIMINGS', JSON.stringify({
    projectKey, view: result.view || null, state: result.state, pageSize: result.pageSize ?? null,
    stages: { ...time.stages, total: time.total() },
  }));
  const settingsNow = await settingsPromise;
  return {
    ...result,
    sources: sourcesLine(settingsNow),
    sourceFlags: {
      pullRequestsEnabled: settingsNow.pullRequestsEnabled !== false,
      confluenceEnabled: settingsNow.confluenceEnabled !== false,
      autoAnalyseEnabled: settingsNow.autoAnalyseEnabled !== false,
      settingsUnavailable: Boolean(settingsNow.settingsUnavailable),
    },
  };
}

async function readExpertiseMapWithSettings(viewer, projectKey, settingsPromise, time, params) {
  try {
    validateViewerProject(viewer, projectKey);
    const [response, , settings] = await Promise.all([
      time('project-check', () => api.asUser().requestJira(route`/rest/api/3/project/${projectKey}`)),
      time('migrations', () => runProductMigrations()),
      settingsPromise,
    ]);
    if (!response.ok) {
      return { state: [401, 403, 404].includes(response.status) ? 'no-access' : 'unavailable', topics: [], scannedAt: null };
    }
    const opts = mapQueryParams(params);
    const state = await time('index-state', () => store.loadIndexState(viewer.installationId, projectKey));
    if (!indexInitialBuildComplete(state)) {
      return await readUnindexedMap({ viewer, projectKey, state, opts, time });
    }
    const topics = await time('index-probe', () => store.loadIndexTopics({
      installationId: viewer.installationId, projectKey, after: null, limit: 1,
    }));
    if (!topics.length) {
      return { state: 'empty', view: opts.view, topics: [], people: [], matched: 0 };
    }
    return await readCheckedExpertiseMap({ viewer, projectKey, settings, opts, time });
  } catch (error) {
    console.log('KORCA_EXPERTISE_READ', JSON.stringify({
      projectKey, code: safeErrorCode(error), after: Object.keys(time.stages).slice(-1)[0] || 'entry',
    }));
    return { state: 'unavailable', topics: [], scannedAt: null };
  }
}

async function readUnindexedMap({ viewer, projectKey, state, opts, time }) {
  const base = { view: opts.view, topics: [], people: [], matched: 0 };
  if (state?.lastFailureCode) {
    return { ...base, state: 'build-failed', message: AUTO_BUILD_MESSAGES.RUN_FAILED };
  }
  if (opts.statusOnly) {
    return { ...base, state: 'building' };
  }
  if (autoBuildInFlight(state)) return { ...base, state: 'building' };
  const ask = await time('auto-build', () => enqueueAutoIndexBuild({
    installationId: viewer.installationId, cloudId: viewer.cloudId, projectKey,
    log: (details) => console.log('KORCA_INDEX', JSON.stringify(details)),
  }).catch(() => ({ queued: false, code: 'QUEUE_FAILED' })));
  if (ask.queued || ask.code === 'NOT_NEEDED') return { ...base, state: 'building' };
  if (ask.code === 'AUTO_BUILD_LIMIT' && !indexNeedsAutoBuild(state)) {
    return { ...base, state: 'building' };
  }
  return {
    ...base, state: 'build-failed',
    message: AUTO_BUILD_MESSAGES[ask.code] || AUTO_BUILD_MESSAGES.QUEUE_FAILED,
  };
}

export async function consumeExpertiseScan(event) {
  try {
    await runProductMigrations();
    if (parseIndexRunBody(event)) {
      return await consumeIndexRun(event, {
        log: (details) => console.log('KORCA_INDEX', JSON.stringify(details)),
      });
    }
    if (parseIndexEventBody(event)) {
      const result = await consumeIndexEvent(event, {
        log: (details) => console.log('KORCA_INDEX_EVENT', JSON.stringify(details)),
      });
      if (result.outcome === 'retry') throw new Error(result.code);
      return result;
    }
    if (parseCheckRunBody(event)) {
      return await consumeViewerCheckRun(event, {
        log: (details) => console.log('KORCA_VIEWER_CHECK', JSON.stringify(details)),
      });
    }
    console.log('KORCA_EXPERTISE_INVALID', JSON.stringify({ status: 'invalid-body' }));
    return { outcome: 'invalid-body' };
  } catch (error) {
    console.log('KORCA_EXPERTISE_CONSUMER', JSON.stringify({ code: safeErrorCode(error) }));
    throw new Error(safeErrorCode(error));
  }
}

async function readCheckedTopicsForModal(viewer, projectKey, settings, topicKeys, time) {
  const at = Date.now();
  const siteUrl = await time('site-url', () => resolveSiteUrl(api.asUser(), viewer?.cloudId, viewer?.siteUrl));
  const state = await time('check-state', () => store.loadCheckState({
    installationId: viewer.installationId, projectKey, viewerAccountId: viewer.accountId,
    now: new Date(at).toISOString(),
  }));
  const read = async (keys, pinned) => store.loadCheckedTopics({
    installationId: viewer.installationId, projectKey, viewerAccountId: viewer.accountId, topicKeys: keys,
    runId: pinned,
  });
  const chunks = [];
  for (let offset = 0; offset < topicKeys.length; offset += 20) chunks.push(topicKeys.slice(offset, offset + 20));
  const pinnedRun = state.published?.runId || null;
  let pages = await Promise.all(chunks.map((keys) => read(keys, pinnedRun)));
  let complete = true;
  let superseded = false;
  if (pages.some((page) => page.superseded || (pinnedRun && page.runId !== pinnedRun))) {
    const current = await store.loadCheckState({
      installationId: viewer.installationId, projectKey, viewerAccountId: viewer.accountId,
      now: new Date().toISOString(),
    });
    const retryRun = current.published?.runId || null;
    pages = await Promise.all(chunks.map((keys) => read(keys, retryRun)));
    if (pages.some((page) => page.superseded || (retryRun && page.runId !== retryRun))) {
      pages = [];
      complete = false;
      superseded = true;
    }
  }
  if (superseded) {
    return {
      topics: [], changed: 0, removed: 0, limited: 0, dropped: new Set(), degraded: [], truncated: true, superseded: true,
    };
  }
  const snapshot = { topics: pages.flatMap((page) => page.topics), complete };
  const cutoffDay = dayCutoff(at);
  const freshAfter = await modalFreshCutoff(viewer, projectKey, state, at);
  const rows = snapshot.topics
    .map((topic) => checkedRowOf({
      topic, installationId: viewer.installationId, cloudId: viewer.cloudId, settings, siteUrl, now: at, cutoffDay, freshAfter,
    }))
    .filter(Boolean);
  const proven = await recheckPage(rows, viewer, settings, { siteUrl, now: at, cutoffDay, projectKey }, time);
  return { ...proven, truncated: !snapshot.complete, superseded: false };
}

export async function readTopicDetail(viewer, projectKey, topicKey) {
  const time = stageTimer();
  try {
    validateViewerProject(viewer, projectKey);
    if (typeof topicKey !== 'string' || !topicKey || topicKey.length > 128) return { state: 'unavailable' };
    const settings = await time('settings', () => loadSettings(viewer?.installationId));
    await runProductMigrations();
    const result = await readCheckedTopicsForModal(viewer, projectKey, settings, [topicKey], time);
    if (result.superseded || (!result.topics.length && result.truncated)) {
      return {
        state: 'unavailable',
        topic: null,
        changed: false,
        partial: true,
        truncated: true,
      };
    }
    const row = result.topics[0] || null;
    if (row?.experts?.length) {
      const { names } = await resolveNames(row.experts.map((expert) => expert.accountId), time);
      for (const expert of row.experts) expert.displayName = names.get(expert.accountId) ?? null;
    }
    if (result.changed > 0 || result.limited > 0) {
      await requestViewerCheck({
        viewer, projectKey, reason: 'changed',
        log: (details) => console.log('KORCA_VIEWER_CHECK', JSON.stringify(details)),
      }).catch(() => {});
    }
    return {
      state: row ? 'done' : 'gone',
      topic: row,
      changed: result.changed > 0,
      truncated: result.truncated || result.limited > 0,
    };
  } catch {
    return { state: 'unavailable' };
  } finally {
    console.log('KORCA_EXPERTISE_TIMINGS', JSON.stringify({
      projectKey, view: 'topic', stages: { ...time.stages, total: time.total() },
    }));
  }
}

export async function readTopicImpact(viewer, projectKey, accountId) {
  const time = stageTimer();
  try {
    validateViewerProject(viewer, projectKey);
    if (typeof accountId !== 'string' || !accountId || accountId.length > 128) return { state: 'unavailable' };
    const settings = await time('settings', () => loadSettings(viewer?.installationId));
    await runProductMigrations();
    const impactState = await time('check-state', () => store.loadCheckState({
      installationId: viewer.installationId, projectKey, viewerAccountId: viewer.accountId,
      now: new Date().toISOString(),
    }));
    const snapshot = await loadCheckedSnapshot(viewer, projectKey, time, impactState.published?.runId || null);
    if (snapshot.superseded) {
      return {
        state: 'unavailable',
        person: null,
        changed: false,
        partial: true,
        truncated: true,
      };
    }
    const at = Date.now();
    const cutoffDay = dayCutoff(at);
    const freshAfter = await modalFreshCutoff(viewer, projectKey, impactState, at);
    const siteUrl = await time('site-url', () => resolveSiteUrl(api.asUser(), viewer?.cloudId, viewer?.siteUrl));
    const mine = snapshot.topics.filter((topic) => topic.items.some((item) => {
      const input = item.input || {};
      return [input.rankingInput?.accountId, input.docAuthor?.accountId, input.evidence?.resolverAccountId]
        .includes(accountId);
    }));
    const rows = mine.slice(0, MODAL_TOPIC_CAP)
      .map((topic) => checkedRowOf({
        topic, installationId: viewer.installationId, cloudId: viewer.cloudId, settings, siteUrl, now: at, cutoffDay, freshAfter,
      }))
      .filter(Boolean);
    const proven = await recheckPage(rows, viewer, settings, { siteUrl, now: at, cutoffDay, projectKey }, time);
    const modalAccountIds = [
      accountId,
      ...proven.topics.flatMap((topic) => (topic.experts || []).map((expert) => expert.accountId)),
    ];
    const { names } = await resolveNames(modalAccountIds, time);
    for (const topic of proven.topics) {
      for (const expert of topic.experts || []) expert.displayName = names.get(expert.accountId) ?? null;
    }
    const person = personExposure(proven.topics).find((entry) => entry.accountId === accountId) || null;
    if (proven.changed > 0 || proven.limited > 0) {
      await requestViewerCheck({
        viewer, projectKey, reason: 'changed',
        log: (details) => console.log('KORCA_VIEWER_CHECK', JSON.stringify(details)),
      }).catch(() => {});
    }
    if (!person && !snapshot.complete) {
      return {
        state: 'unavailable',
        person: null,
        changed: proven.changed > 0,
        partial: true,
        truncated: true,
      };
    }
    return {
      state: person ? 'done' : 'gone',
      person,
      changed: proven.changed > 0,
      truncated: !snapshot.complete || proven.limited > 0 || mine.length > MODAL_TOPIC_CAP,
    };
  } catch {
    return { state: 'unavailable' };
  } finally {
    console.log('KORCA_EXPERTISE_TIMINGS', JSON.stringify({
      projectKey, view: 'impact', stages: { ...time.stages, total: time.total() },
    }));
  }
}

export async function checkExpertiseMap(viewer, projectKey) {
  try {
    validateViewerProject(viewer, projectKey);
    await runProductMigrations();
    const request = await requestViewerCheck({
      viewer, projectKey, reason: 'manual',
      log: (details) => console.log('KORCA_VIEWER_CHECK', JSON.stringify(details)),
    });
    if (!request.queued && !request.running) {
      return { state: 'unavailable', message: 'Korca could not start the access check. Try again in a moment.' };
    }
    return { state: 'checking', publishedAt: request.published?.completedAt || null };
  } catch {
    return { state: 'unavailable' };
  }
}
