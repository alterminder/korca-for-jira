import { randomUUID } from 'node:crypto';
import api, { route } from '@forge/api';
import { InvocationError, InvocationErrorCode, Queue } from '@forge/events';
import {
  analysisJobFrom,
  computedAsFor,
  extractCloudId,
  hasRetriesLeft,
  isSettled,
  JOB_STATUS,
  parseJobBody,
  retryCountFrom,
  trustedActor,
} from './jobs.js';
import { collectJiraEvidence, filterAssignableAccounts, readIssue, resolveSiteUrl } from './jira.js';
import { collectGraphEvidence } from './graph.js';
import { collectDocEvidence } from './confluence.js';
import { RANKING_VERSION, rankCandidates } from './rank.js';
import { explainCandidates } from './explain.js';
import { matchFromRanking, resolutionFromEvent } from './outcomes.js';
import {
  claimExplanation, claimJob, EXPLANATION_RESERVATION_MS, hasOutcome, loadApprovedAccount,
  loadExplanation, loadExplanationIssueKey,
  loadExplanationReservation, loadLatestSnapshot, loadSettings, loadSnapshot, markJobExplained,
  markJobFailed, markJobPendingEvidence, markJobRanked, recordOutcome, runProductMigrations,
  releaseAnalysisReservation, reserveAnalysisJob, saveExplanation, saveSnapshot,
  markJobPublished, releaseJobLease, renewJobLease,
} from './store.js';
import { filterPageIdsBySpaces } from './confluence.js';
import { enqueueIndexResolution } from './expertiseIndex.js';

const analysisQueue = new Queue({ key: 'analysis-queue' });

export function safeErrorCode(error) {
  const name = ['Error', 'TypeError', 'SyntaxError', 'RangeError', 'ReferenceError', 'TimeoutError']
    .includes(error?.name) ? error.name : 'Error';
  const status = error?.status ?? error?.statusCode ?? error?.response?.status;
  if (Number.isInteger(status) && status >= 100 && status <= 599) return `${name}:HTTP_${status}`;
  const code = ['NO_ACCESS', 'UNAVAILABLE', 'ETIMEDOUT', 'ECONNRESET', 'RATE_LIMITED'].includes(error?.code) ? error.code : null;
  return code ? `${name}:${code}` : name;
}

export async function enqueueAnalysisJob(event, context, { manual = false } = {}) {
  if (event?.eventType && event.eventType !== 'avi:jira:created:issue') {
    return { skipped: event.eventType };
  }
  let job;
  try {
    job = analysisJobFrom(event, context);
  } catch (error) {
    console.log('KORCA_JOB_INVALID', JSON.stringify({ reason: safeErrorCode(error) }));
    throw error;
  }
  await runProductMigrations();
  if (!manual) {
    const settings = await loadSettings(job.installationId);
    if (!settings.autoAnalyseEnabled) {
      const reason = settings.settingsUnavailable ? 'settings-unavailable' : 'auto-analyse-off';
      console.log('KORCA_JOB_SKIPPED', JSON.stringify({ issueId: job.issueId, reason }));
      return { skipped: reason };
    }
  }
  const reservation = await reserveAnalysisJob({ ...job, computedAs: computedAsFor(job.actorAccountId) }, { manual });
  if (!reservation.claimed) {
    if (!manual && reservation.status === JOB_STATUS.RECEIVED && !reservation.published) {
      throw new Error('Analysis publication pending');
    }
    return { jobKey: job.jobKey, status: reservation.status };
  }
  job = { ...job, jobKey: reservation.jobKey, ...(reservation.attemptId ? { attemptId: reservation.attemptId } : {}) };
  let jobId;
  try {
    ({ jobId } = await analysisQueue.push({ body: job }));
  } catch (error) {
    await releaseAnalysisReservation(job.jobKey);
    throw error;
  }
  await markJobPublished(job.jobKey);
  console.log('KORCA_JOB_ENQUEUED', JSON.stringify({
    jobKey: job.jobKey,
    issueId: job.issueId,
    issueVersion: job.issueVersion,
    computedAs: computedAsFor(job.actorAccountId).slice(0, 8),
    queueJobId: jobId,
  }));
  return { jobKey: job.jobKey, queueJobId: jobId };
}

// Product-event retries require returning InvocationError; Forge caps them at four retries.
export async function onIssueCreatedWith({ enqueue }, event, context) {
  try {
    return await enqueue(event, context);
  } catch (error) {
    console.log('KORCA_TRIGGER_RETRY', JSON.stringify({
      error: safeErrorCode(error),
      retryCount: event?.retryContext?.retryCount ?? 0,
    }));
    return new InvocationError({
      retryAfter: 60,
      retryReason: InvocationErrorCode.FUNCTION_RETRY_REQUEST,
      retryData: { stage: 'enqueue-analysis-job', error: safeErrorCode(error) },
    });
  }
}

function clientFor(job) {
  return job.actorAccountId ? api.asUser(job.actorAccountId) : api.asApp();
}

const storeDeps = {
  claimJob,
  renewJobLease,
  releaseJobLease,
  markJobPendingEvidence,
  markJobRanked,
  markJobFailed,
  loadSettings,
  readIssue: (job) => readIssue(clientFor(job), job.issueId),
  collectEvidence: async (job, issue) => collectJiraEvidence(
    clientFor(job), issue, await resolveSiteUrl(clientFor(job), job.cloudId, job.siteUrl),
  ),
  collectPrContext: (job, resolvedEvidence) => collectGraphEvidence(api.asUser(job.actorAccountId), job.cloudId, resolvedEvidence),
  collectDocContext: (job, issue) => collectDocEvidence(api.asUser(job.actorAccountId), job.cloudId, issue),
  filterAssignable: (job, issue, accountIds) => filterAssignableAccounts(clientFor(job), issue.key, accountIds),
  saveSnapshot,
  loadSnapshot,
  claimExplanation,
  saveExplanation,
  loadExplanation,
  loadExplanationIssueKey,
  loadExplanationReservation,
  markJobExplained,
  explain: explainCandidates,
  rank: rankCandidates,
  now: () => Date.now(),
  log: (tag, details) => console.log(tag, JSON.stringify(details)),
};

async function rankSnapshot(deps, job, issue, snapshot) {
  const accountIds = [
    ...snapshot.evidence.map((item) => item.resolverAccountId),
    ...snapshot.rankingInputs
      .filter((input) => input.kind === 'pr-author' || input.kind === 'doc-author')
      .map((input) => input.accountId),
  ];
  const resolverIds = [...new Set(accountIds.filter(Boolean))];
  const assignableAccountIds = resolverIds.length
    ? await deps.filterAssignable(job, issue, resolverIds) : [];
  return deps.rank({ rankingInputs: snapshot.rankingInputs, assignableAccountIds, now: deps.now() });
}

const lostLease = { outcome: 'skipped', reason: 'lost-lease' };

async function explainRankedJob(deps, job, { issue, snapshot, ranking, allowLlm = true }) {
  if (!await deps.renewJobLease(job.jobKey, job.attemptKey, JOB_STATUS.RANKED)) return lostLease;
  const attemptToken = randomUUID();
  const now = deps.now();
  const claimed = await deps.claimExplanation(job.jobKey, issue?.key, attemptToken, now, job.attemptKey);
  if (!claimed) {
    const reservation = await deps.loadExplanationReservation(job.jobKey);
    if (!reservation) return lostLease;
    if (reservation.reservedAt >= now - EXPLANATION_RESERVATION_MS) {
      return new InvocationError({
        retryAfter: Math.ceil((reservation.reservedAt + EXPLANATION_RESERVATION_MS - now + 1) / 1000),
        retryReason: InvocationErrorCode.FUNCTION_RETRY_REQUEST,
        retryData: { stage: 'wait-explanation-reservation' },
      });
    }
  }
  let explanation = claimed ? null : await deps.loadExplanation(job.jobKey);
  if (!explanation) {
    if (!claimed || !allowLlm) {
      explanation = { status: 'EXPLANATION_UNAVAILABLE', reason: 'Explanation attempt interrupted; no model retry.' };
    } else {
      try {
        snapshot ||= await deps.loadSnapshot(job.jobKey);
        issue ||= await deps.readIssue(job);
        ranking ||= await rankSnapshot(deps, job, issue, snapshot);
        if (ranking.rankingVersion !== snapshot.rankingVersion) {
          explanation = { status: 'EXPLANATION_UNAVAILABLE', reason: 'ranking-version-mismatch',
            reasons: ranking.candidates.flatMap(({ reasons }) => reasons) };
        } else {
          if (!await deps.renewJobLease(job.jobKey, job.attemptKey, JOB_STATUS.RANKED)) return lostLease;
          explanation = await deps.explain({ issue, rankResult: ranking, evidence: snapshot.evidence, rankingInputs: snapshot.rankingInputs,
            renewLease: () => deps.renewJobLease(job.jobKey, job.attemptKey, JOB_STATUS.RANKED),
          });
        }
      } catch (error) {
        explanation = {
          status: 'EXPLANATION_UNAVAILABLE', reason: safeErrorCode(error),
          reasons: ranking?.candidates.flatMap(({ reasons }) => reasons) || [],
        };
      }
    }
    if (!await deps.renewJobLease(job.jobKey, job.attemptKey, JOB_STATUS.RANKED)) return lostLease;
    await deps.saveExplanation({ jobKey: job.jobKey, issueKey: issue?.key, explanation, attemptToken, now: deps.now() }, job.attemptKey);
    explanation = await deps.loadExplanation(job.jobKey);
  }
  const issueKey = issue?.key || await deps.loadExplanationIssueKey(job.jobKey);
  if (!await deps.renewJobLease(job.jobKey, job.attemptKey, JOB_STATUS.RANKED)) return lostLease;
  if (!await deps.markJobExplained(job.jobKey, job.attemptKey)) return lostLease;
  deps.log('KORCA_EXPLAIN', {
    issueKey,
    status: explanation.status,
    citations: {
      resolvedIssues: (explanation.sourceIds || []).filter((id) => !id.startsWith('pr:') && !id.startsWith('doc:')).length,
      prs: (explanation.sourceIds || []).filter((id) => id.startsWith('pr:')).length,
      docs: (explanation.sourceIds || []).filter((id) => id.startsWith('doc:')).length,
    },
    boundTo: explanation.boundTo ? {
      rankingVersion: explanation.boundTo.rankingVersion,
      candidateAccountIds: explanation.boundTo.candidateAccountIds.map((id) => id.slice(0, 8)),
    } : null,
    tokens: Number.isFinite(explanation.tokens) ? explanation.tokens : null,
    model: ['claude-haiku-4-5-20251001', 'claude-haiku-4-5', 'claude-sonnet-4-6'].includes(explanation.model) ? explanation.model : null,
    reason: ['truncated', 'ranking-version-mismatch', 'Error', 'SyntaxError', 'TypeError'].includes(explanation.reason)
      ? explanation.reason : explanation.reason ? 'explanation-unavailable' : null,
    finishReason: ['stop', 'end_turn', 'length', 'max_tokens'].includes(explanation.finishReason) ? explanation.finishReason : null,
  });
  return { outcome: 'explained', status: explanation.status, key: issueKey };
}

export async function consumeAnalysisJobWith(deps, event) {
  const body = parseJobBody(event);
  if (!body) {
    const fields = ['jobKey', 'installationId', 'cloudId', 'issueId', 'issueVersion', 'actorAccountId']
      .filter((field) => Object.hasOwn(event?.body || {}, field));
    deps.log('KORCA_JOB_INVALID', { status: 'invalid-body', fields });
    return { outcome: 'invalid-body' };
  }
  const job = { ...body, attemptKey: randomUUID() };
  const computedAs = computedAsFor(job.actorAccountId);
  const retryCount = retryCountFrom(event?.retryContext);
  const { status, claimed } = await deps.claimJob({ ...job, computedAs });
  if (isSettled(status)) {
    deps.log('KORCA_JOB_SKIPPED', { jobKey: job.jobKey, status });
    return { outcome: 'skipped', status };
  }
  if (!claimed) {
    return new InvocationError({
      retryAfter: 120,
      retryReason: InvocationErrorCode.FUNCTION_RETRY_REQUEST,
      retryData: { stage: 'wait-job-lease' },
    });
  }
  try {
    if (!await deps.renewJobLease(job.jobKey, job.attemptKey, status)) return lostLease;
    if (status === JOB_STATUS.RANKED) {
      return await explainRankedJob(deps, job, { allowLlm: hasRetriesLeft(event?.retryContext) });
    }
    if (!hasRetriesLeft(event?.retryContext)) {
      const reason = `Retry cap exceeded after ${retryCount} retries`;
      if (!await deps.renewJobLease(job.jobKey, job.attemptKey, status)) return lostLease;
      if (!await deps.markJobFailed(job.jobKey, reason, job.attemptKey)) return lostLease;
      deps.log('KORCA_JOB', { jobKey: job.jobKey, issueId: job.issueId, computedAs: computedAs.slice(0, 8), status: 'failed', error: reason });
      return { outcome: 'failed', reason: 'retry-cap' };
    }
    const issue = await deps.readIssue(job);
    if (!await deps.renewJobLease(job.jobKey, job.attemptKey, status)) return lostLease;
    if (status === JOB_STATUS.RECEIVED && !await deps.markJobPendingEvidence(job.jobKey, computedAs, job.attemptKey)) return lostLease;
    const { evidence, rankingInputs, truncated } = await deps.collectEvidence(job, issue);
    const settings = await deps.loadSettings(job.installationId);
    const resolvedEvidence = evidence.filter((item) => item.kind === 'resolved-issue');
    const prResult = job.actorAccountId && settings.pullRequestsEnabled
      ? await deps.collectPrContext(job, resolvedEvidence) : null;
    const docResult = job.actorAccountId && settings.confluenceEnabled
      ? await deps.collectDocContext(job, issue) : null;
    const snapshotInputs = [...rankingInputs, ...(prResult?.rankingInputs || []), ...(docResult?.rankingInputs || [])];
    const now = deps.now();
    if (!await deps.renewJobLease(job.jobKey, job.attemptKey, JOB_STATUS.PENDING_EVIDENCE)) return lostLease;
    await deps.saveSnapshot({
      jobKey: job.jobKey,
      issueId: job.issueId,
      computedAs,
      evidence,
      rankingInputs: snapshotInputs,
      rankingVersion: RANKING_VERSION,
      freshnessVersion: issue.updatedAt,
      collectedAt: new Date(now).toISOString(),
      truncated,
      prContext: prResult ? prResult.prContext : null,
    }, job.attemptKey);
    if (prResult) {
      deps.log('KORCA_PR_CONTEXT', {
        issueKey: issue.key,
        status: prResult.prContext.status,
        pulls: prResult.prContext.pulls?.length ?? 0,
        prAuthorInputs: prResult.rankingInputs.length,
        authorKinds: (prResult.prContext.pulls || []).reduce((acc, pull) => {
          const kind = ['atlassian', 'thirdParty'].includes(pull.author?.kind) ? pull.author.kind : 'none';
          return { ...acc, [kind]: (acc[kind] || 0) + 1 };
        }, {}),
        creatorLookups: prResult.creatorLookups ?? 0,
        creatorsFound: prResult.creatorsFound ?? 0,
        reason: prResult.reason ? 'graph-unavailable' : null,
        mappedAuthors: prResult.mappedAuthors ?? prResult.rankingInputs.length,
        truncated: prResult.prContext.truncated ?? false,
      });
    }
    if (docResult) {
      deps.log('KORCA_DOC_CONTEXT', {
        issueKey: issue.key,
        pages: docResult.pages ?? 0,
        docAuthorInputs: docResult.rankingInputs.length,
        source: ['twg', 'version-history'].includes(docResult.source) ? docResult.source : null,
        reason: docResult.reason ? 'confluence-unavailable' : null,
        truncated: docResult.truncated ?? false,
      });
    }
    const snapshot = await deps.loadSnapshot(job.jobKey);
    const ranking = await rankSnapshot(deps, job, issue, snapshot);
    deps.log('KORCA_RANK', {
      issueKey: issue.key,
      status: ranking.status,
      candidates: ranking.candidates.map((c) => ({ accountId: c.accountId.slice(0, 8), score: c.score })),
      evidenceCount: evidence.length,
      truncated,
    });
    if (!await deps.renewJobLease(job.jobKey, job.attemptKey, JOB_STATUS.PENDING_EVIDENCE)) return lostLease;
    if (!await deps.markJobRanked(job.jobKey, job.attemptKey)) return lostLease;
    return await explainRankedJob(deps, job, { issue, snapshot, ranking });
  } finally {
    await deps.releaseJobLease(job.jobKey, job.attemptKey);
  }
}

export async function consumeAnalysisJob(event) {
  try {
    await runProductMigrations();
    return await consumeAnalysisJobWith(storeDeps, event);
  } catch (error) {
    throw new Error(safeErrorCode(error));
  }
}

const outcomeDeps = {
  runMigrations: runProductMigrations,
  hasOutcome,
  loadLatestSnapshot,
  loadSettings,
  enqueueIndexResolution,
  filterDocPagesBySpaces: (actorAccountId, pageIds, spaceKeys) => filterPageIdsBySpaces(api.asUser(actorAccountId), pageIds, spaceKeys),
  filterAssignable: (actorAccountId, issueKey, accountIds) => filterAssignableAccounts(api.asUser(actorAccountId), issueKey, accountIds),
  rank: rankCandidates,
  loadApprovedAccount,
  recordOutcome,
  now: () => Date.now(),
  log: (tag, details) => console.log(tag, JSON.stringify(details)),
};

export async function onIssueResolvedWith(deps, event, context) {
  const resolution = resolutionFromEvent(event);
  if (!resolution) return { outcome: 'skipped', reason: 'not-a-resolution' };
  let actorAccountId;
  try {
    actorAccountId = trustedActor(event);
  } catch {
    deps.log('KORCA_OUTCOME_SKIPPED', { issueKey: resolution.issueKey, reason: 'invalid-actor' });
    return { outcome: 'skipped', reason: 'invalid-actor' };
  }
  if (!actorAccountId) {
    deps.log('KORCA_OUTCOME_SKIPPED', { issueKey: resolution.issueKey, reason: 'no-actor' });
    return { outcome: 'skipped', reason: 'no-actor' };
  }
  const cloudId = extractCloudId(event, context);
  const installationId = context?.installContext || cloudId;
  if (!cloudId || !installationId) return { outcome: 'skipped', reason: 'no-context' };
  const scope = { installationId, cloudId };
  await deps.runMigrations();
  await deps.enqueueIndexResolution({ ...resolution, installationId, cloudId, actorAccountId })
    .catch((error) => deps.log('KORCA_INDEX_SKIPPED', { issueKey: resolution.issueKey, reason: safeErrorCode(error) }));
  if (await deps.hasOutcome(scope, resolution.issueId, resolution.changelogId)) {
    return { outcome: 'skipped', reason: 'duplicate' };
  }
  const snapshot = await deps.loadLatestSnapshot(scope, resolution.issueId);
  if (!snapshot) {
    deps.log('KORCA_OUTCOME_SKIPPED', { issueKey: resolution.issueKey, reason: 'no-snapshot' });
    return { outcome: 'skipped', reason: 'no-snapshot' };
  }
  const settings = await deps.loadSettings(installationId);
  let rankingInputs = snapshot.rankingInputs || [];
  if (!settings.pullRequestsEnabled) rankingInputs = rankingInputs.filter((input) => input?.kind !== 'pr-author');
  if (!settings.confluenceEnabled) {
    rankingInputs = rankingInputs.filter((input) => input?.kind !== 'doc-author');
  } else if (settings.confluenceSpaces.length) {
    const pageIds = [...new Set(rankingInputs.filter((input) => input?.kind === 'doc-author').map((input) => input.pageId))];
    let allowedPageIds = new Set();
    if (pageIds.length) {
      try {
        allowedPageIds = await deps.filterDocPagesBySpaces(actorAccountId, pageIds, settings.confluenceSpaces);
      } catch {
        allowedPageIds = null;
      }
    }
    rankingInputs = rankingInputs.filter((input) => input?.kind !== 'doc-author'
      || (allowedPageIds !== null && allowedPageIds.has(input.pageId)));
  }
  const accountIds = [
    ...snapshot.evidence.map((item) => item.resolverAccountId),
    ...rankingInputs
      .filter((input) => input.kind === 'pr-author' || input.kind === 'doc-author')
      .map((input) => input.accountId),
  ];
  const resolverIds = [...new Set(accountIds.filter(Boolean))];
  const assignableAccountIds = resolverIds.length
    ? await deps.filterAssignable(actorAccountId, resolution.issueKey, resolverIds) : [];
  const ranking = deps.rank({ rankingInputs, assignableAccountIds, now: deps.now() });
  const match = matchFromRanking(ranking, actorAccountId);
  const approvedAccountId = await deps.loadApprovedAccount(scope, resolution.issueId);
  const recorded = await deps.recordOutcome({
    ...scope,
    projectKey: resolution.projectKey,
    issueKey: resolution.issueKey,
    issueId: resolution.issueId,
    changelogId: resolution.changelogId,
    resolverAccountId: actorAccountId,
    resolvedAt: resolution.resolvedAt,
    ...match,
    approvedAccountId,
    rankingVersion: snapshot.rankingVersion || ranking.rankingVersion,
  });
  deps.log('KORCA_OUTCOME', {
    issueKey: resolution.issueKey,
    recorded,
    rankingStatus: ranking.status,
    resolverRank: match.resolverRank,
    matchTop1: match.matchTop1,
    matchTop3: match.matchTop3,
    approved: Boolean(approvedAccountId),
  });
  return { outcome: recorded ? 'recorded' : 'duplicate', resolverRank: match.resolverRank };
}

export async function onIssueResolved(event, context) {
  try {
    return await onIssueResolvedWith(outcomeDeps, event, context);
  } catch (error) {
    console.log('KORCA_OUTCOME_RETRY', JSON.stringify({
      error: safeErrorCode(error),
      retryCount: event?.retryContext?.retryCount ?? 0,
    }));
    return new InvocationError({
      retryAfter: 60,
      retryReason: InvocationErrorCode.FUNCTION_RETRY_REQUEST,
      retryData: { stage: 'record-outcome', error: safeErrorCode(error) },
    });
  }
}
