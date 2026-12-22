import api from '@forge/api';
import { parsePrEvidenceId, prEvidenceId } from './graph.js';
import { parseDocEvidenceId } from './confluence.js';
import { assertCanAssign, assignIssueAsUser, filterAssignableAccounts, readIssue, resolveSiteUrl } from './jira.js';
import { issueLink } from './links.js';
import { RANKING_VERSION, knowledgeConcentration, rankCandidates } from './rank.js';
import { filterEvidenceForViewer } from './visibility.js';
import { loadAssignment, loadLatestJobStatus, loadLatestOutcome, loadLatestSnapshot, loadSettings, recordAssignmentResult, reserveAssignment, runProductMigrations } from './store.js';
import { extractCloudId, isSettled, JOB_STATUS } from './jobs.js';
import { enqueueAnalysisJob } from './handlers.js';
import { defaultSettings, sourcesLine } from './settings.js';

const ACCOUNT_ID = /^(?!-1$)[A-Za-z0-9:._-]{1,128}$/;
const REQUEST_ID = /^[A-Za-z0-9._-]{1,128}$/;

function validateViewer(viewer, issueId) {
  if (!viewer || !ACCOUNT_ID.test(viewer.accountId || '')
    || typeof viewer.installationId !== 'string' || !viewer.installationId
    || typeof viewer.cloudId !== 'string' || !viewer.cloudId
    || typeof issueId !== 'string' || !/^\d{1,64}$/.test(issueId)) {
    throw new Error('UNAVAILABLE');
  }
}

export async function readPanel(viewer, issueId) {
  let issueKey = null;
  let panel;
  let explanationState = 'none';
  let outcome = null;
  let settings = defaultSettings();
  try {
    validateViewer(viewer, issueId);
    const siteUrl = await resolveSiteUrl(api.asUser(), viewer.cloudId, viewer.siteUrl);
    const issue = await readIssue(api.asUser(), issueId, siteUrl);
    issueKey = issue.key;
    const updatedAt = typeof issue.updatedAt === 'string' ? Date.parse(issue.updatedAt) : NaN;
    if (issue.id !== issueId || !issue.key || !Number.isFinite(updatedAt)) throw new Error('UNAVAILABLE');
    await runProductMigrations();
    settings = await loadSettings(viewer.installationId);
    if (issue.statusCategory === 'done') {
      try {
        outcome = await loadLatestOutcome(viewer, issueId);
      } catch {
        outcome = null;
      }
    }
    const status = await loadLatestJobStatus(viewer, issueId);
    const snapshot = await loadLatestSnapshot(viewer, issueId);
    if (!snapshot || status === JOB_STATUS.FAILED || (status !== null && !isSettled(status))) {
      const state = status === null ? 'not-analysed'
        : status === JOB_STATUS.FAILED ? 'failed' : isSettled(status) ? 'unavailable' : 'pending';
      panel = { state, issueKey, stale: false, candidates: [], explanation: null };
      if (panel.state === 'failed') panel.message = 'Analysis did not complete. No owner was suggested or assigned.';
    } else {
      explanationState = snapshot.explanation?.status === 'AVAILABLE' ? 'hidden' : 'none';
      const freshness = typeof snapshot.freshnessVersion === 'string' ? Date.parse(snapshot.freshnessVersion) : NaN;
      if (snapshot.issueId !== issueId || !Number.isFinite(freshness)) {
        throw new Error('UNAVAILABLE');
      }
      const visible = await filterEvidenceForViewer(snapshot, viewer, { settings });
      const accountIds = visible.rankingInputs.map((input) => (
        input.kind === 'pr-author' || input.kind === 'doc-author' ? input.accountId : input.resolverAccountId
      ));
      const resolverIds = [...new Set(accountIds.filter(Boolean))];
      const assignable = await filterAssignableAccounts(api.asUser(), issue.key, resolverIds);
      const rankingOptions = { rankingInputs: visible.rankingInputs, assignableAccountIds: assignable, now: Date.now() };
      const ranking = rankCandidates(rankingOptions);
      const expertise = knowledgeConcentration(rankingOptions);
      const ids = ranking.candidates.map(({ accountId }) => accountId);
      const stored = visible.explanation;
      const bound = stored?.boundTo;
      const prInputs = visible.rankingInputs.filter((input) => input.kind === 'pr-author');
      const prInputById = new Map(prInputs.map((input) => [input.evidenceId, input]));
      const docInputById = new Map(visible.rankingInputs
        .filter((input) => input.kind === 'doc-author').map((input) => [input.evidenceId, input]));
      const rowById = new Map(visible.evidence.map((item) => [item.id, item]));
      const countedEvidenceIds = new Set(ranking.candidates.flatMap(({ evidenceIds }) => evidenceIds));
      const showExplanation = stored?.status === 'AVAILABLE' && typeof stored.summary === 'string'
        && bound?.rankingVersion === RANKING_VERSION && Array.isArray(bound.candidateAccountIds)
        && ids.length > 0 && ids.length === bound.candidateAccountIds.length
        && ids.every((id, index) => id === bound.candidateAccountIds[index])
        && Array.isArray(stored.sourceIds) && stored.sourceIds.length === countedEvidenceIds.size
        && stored.sourceIds.every((id) => countedEvidenceIds.has(id))
        && stored.sourceIds.every((id) => {
          if (String(id).startsWith('pr:')) {
            return Boolean(parsePrEvidenceId(id)) && prInputById.has(id)
              && assignable.includes(prInputById.get(id).accountId);
          }
          if (String(id).startsWith('doc:')) {
            return Boolean(parseDocEvidenceId(id)) && docInputById.has(id)
              && assignable.includes(docInputById.get(id).accountId);
          }
          return rowById.has(id) && rowById.get(id).reason !== 'duplicate'
            && assignable.includes(rowById.get(id).resolverAccountId);
        });
      if (showExplanation) explanationState = 'shown';
      const pullsByIssueKey = new Map();
      for (const pr of visible.prContext?.pulls || []) {
        pullsByIssueKey.set(pr.issueKey, [...(pullsByIssueKey.get(pr.issueKey) || []), pr]);
      }
      panel = {
        state: ranking.status,
        ...expertise,
        issueKey,
        stale: updatedAt > freshness || snapshot.rankingVersion !== RANKING_VERSION,
        ...(updatedAt > freshness ? { staleReason: 'issue-updated' }
          : snapshot.rankingVersion !== RANKING_VERSION ? { staleReason: 'ranking-version' } : {}),
        freshnessVersion: snapshot.freshnessVersion,
        candidates: ranking.candidates.map(({ accountId, score, reasons, evidenceIds }) => {
          const keys = [...new Set(evidenceIds.map((id) => (
            prInputById.get(id)?.issueKey ?? rowById.get(id)?.key
          )).filter(Boolean))];
          const evidenceRows = keys.map((key) => visible.evidence.find((item) => item.key === key)).filter(Boolean);
          return {
            accountId, score, reasons,
            evidence: evidenceRows.map(({ key, url }) => ({ key, webUrl: issueLink(key, siteUrl, url) })),
            pulls: keys.flatMap((key) => (pullsByIssueKey.get(key) || [])
              .map((pr) => ({ ...pr, counted: evidenceIds.includes(prEvidenceId(pr.id, pr.issueKey, accountId)) }))),
            docs: evidenceIds.filter((id) => docInputById.has(id)).map((id) => {
              const { pageId, title, url, role } = docInputById.get(id);
              return { pageId, title, url, role };
            }),
          };
        }),
        explanation: showExplanation ? { summary: stored.summary, sourceIds: stored.sourceIds } : null,
      };
    }
  } catch (error) {
    panel = { state: error.code === 'NO_ACCESS' ? 'no-access' : 'unavailable', issueKey, stale: false, candidates: [], explanation: null };
    if (explanationState === 'shown') explanationState = 'hidden';
  }
  if (outcome) panel = { ...panel, outcome };
  panel = { ...panel, sources: sourcesLine(settings), autoAnalyseEnabled: settings.autoAnalyseEnabled !== false,
    ...(settings.settingsUnavailable ? { settingsUnavailable: true } : {}) };
  console.log('KORCA_PANEL', JSON.stringify({
    issueKey, state: panel.state, candidates: panel.candidates.map(({ accountId }) => accountId.slice(0, 8)),
    explanation: explanationState,
    ...(outcome ? { outcome: { resolverRank: outcome.resolverRank, matchTop1: outcome.matchTop1 } } : {}),
  }));
  return panel;
}

export async function analyseIssue(viewer, issueId) {
  let issueKey = null;
  let settings = defaultSettings();
  try {
    validateViewer(viewer, issueId);
    const siteUrl = await resolveSiteUrl(api.asUser(), viewer.cloudId, viewer.siteUrl);
    const issue = await readIssue(api.asUser(), issueId, siteUrl);
    issueKey = issue.key;
    if (issue.id !== issueId || !issueKey || typeof issue.updatedAt !== 'string' || !Number.isFinite(Date.parse(issue.updatedAt))) {
      throw new Error('UNAVAILABLE');
    }
    settings = await loadSettings(viewer.installationId);
    const receipt = await enqueueAnalysisJob({
      issue: { id: issueId, fields: { updated: issue.updatedAt } }, atlassianId: viewer.accountId,
    }, { installContext: viewer.installationId, cloudId: viewer.cloudId, siteUrl }, { manual: true });
    const sources = { sources: sourcesLine(settings), autoAnalyseEnabled: settings.autoAnalyseEnabled !== false };
    if (receipt.status === 'limit') return {
      state: 'limit', message: 'Analysis limit reached for this hour; try again later',
      issueKey, stale: false, candidates: [], explanation: null, ...sources,
    };
    if (receipt.status && isSettled(receipt.status)) return readPanel(viewer, issueId);
    return { state: 'pending', issueKey, stale: false, candidates: [], explanation: null, ...sources };
  } catch (error) {
    return {
      state: error.code === 'NO_ACCESS' ? 'no-access' : 'unavailable', issueKey, stale: false, candidates: [], explanation: null,
      sources: sourcesLine(settings), autoAnalyseEnabled: settings.autoAnalyseEnabled !== false,
    };
  }
}

export async function approveAssignment(viewer, issueId, input) {
  let issueKey = null;
  const target = typeof input?.accountId === 'string' ? input.accountId.slice(0, 8) : null;
  const finish = (result) => {
    console.log('KORCA_APPROVE', JSON.stringify({ issueKey, result: result.result, target }));
    return result;
  };
  try {
    validateViewer(viewer, issueId);
    if (!input || typeof input.accountId !== 'string' || !ACCOUNT_ID.test(input.accountId)
      || typeof input.requestId !== 'string' || !REQUEST_ID.test(input.requestId)) {
      return finish({ result: 'denied', code: 'INVALID_INPUT' });
    }
    await runProductMigrations();
    const existing = await loadAssignment(viewer, input.requestId);
    if (existing) {
      const issue = await readIssue(api.asUser(), issueId);
      issueKey = issue.key;
      if (existing.issueId !== issueId || existing.accountId !== input.accountId) {
        return finish({ result: 'stale' });
      }
      return finish(existing.result || { result: 'uncertain', actionId: existing.actionId });
    }
    const panel = await readPanel(viewer, issueId);
    issueKey = panel.issueKey;
    let outcome;
    let live;
    if (!panel.candidates.some(({ accountId }) => accountId === input.accountId)) {
      outcome = { result: ['no-access', 'unavailable', 'failed'].includes(panel.state) ? 'denied' : 'stale' };
    } else {
      try {
        await assertCanAssign(viewer, issueId, input.accountId);
        live = await readIssue(api.asUser(), issueId);
      } catch (error) {
        outcome = { result: 'denied', code: error.code || 'UNAVAILABLE' };
      }
    }
    const reservation = await reserveAssignment(viewer, issueId, input, live?.assigneeAccountId || null);
    if (!reservation.claimed) {
      if (reservation.issueId !== issueId || reservation.accountId !== input.accountId) return finish({ result: 'stale' });
      return finish(reservation.result || { result: 'uncertain', actionId: reservation.actionId });
    }
    const actionId = reservation.actionId;
    if (!outcome) {
      try {
        await assignIssueAsUser(viewer, issueId, input.accountId);
        const readback = await readIssue(api.asUser(), issueId);
        outcome = { result: readback.assigneeAccountId === input.accountId ? 'assigned' : 'uncertain' };
      } catch (error) {
        outcome = { result: error.code === 'DENIED' ? 'denied' : 'uncertain' };
      }
    }
    const result = { ...outcome, actionId };
    try {
      await recordAssignmentResult(viewer, result);
    } catch {
      return finish({ result: 'uncertain', actionId });
    }
    return finish(result);
  } catch {
    return finish({ result: 'denied', code: 'UNAVAILABLE' });
  }
}

export function ownerContext(context) {
  const viewer = {
    accountId: context?.accountId,
    installationId: context?.installContext,
    cloudId: extractCloudId(null, context),
    siteUrl: context?.siteUrl,
  };
  const issueId = context?.extension?.issue?.id;
  validateViewer(viewer, issueId);
  return { viewer, issueId };
}
