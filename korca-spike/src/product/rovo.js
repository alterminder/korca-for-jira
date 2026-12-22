import api, { route } from '@forge/api';
import { readPanel } from './panel.js';
import { extractCloudId } from './jobs.js';
import { collectJiraEvidence, displayNameFor, filterAssignableAccounts, filterAssignableInProject, readViewerProjectKeys, resolveSiteUrl } from './jira.js';
import { issueLink } from './links.js';
import { collectGraphEvidence, prEvidenceId } from './graph.js';
import { collectDocEvidence } from './confluence.js';
import { filterEvidenceForViewer } from './visibility.js';
import { knowledgeConcentration, rankCandidates } from './rank.js';
import { claimAnalysisBudget, loadSettings, runProductMigrations } from './store.js';
import { sourcesLine } from './settings.js';
import { readTrackRecord } from './expertise.js';
import { trackRecordMessage } from './outcomes.js';

const ISSUE_REF = /^(?:\d+|[A-Z][A-Z0-9_]*-\d+)$/i;

const SAFE_ERROR = 'Korca could not read this issue. No owner was suggested or assigned.';

function safeFailure(message = SAFE_ERROR) {
  return { state: 'unavailable', issueKey: null, stale: false, candidates: [], explanation: null, message };
}

export function concentrationMessage(concentration, name) {
  if (!concentration || !name) return null;
  if (concentration.people === 1) {
    return `Knowledge concentration: ${name} is the only person with credited evidence (resolved issues, authored PRs or runbook authorship) for similar work.`;
  }
  if (concentration.people >= 2 && concentration.topShare >= 0.8) {
    return `${name} holds ${Math.round(concentration.topShare * 100)}% of the credited evidence for similar work.`;
  }
  return null;
}

export async function rovoFindExperts(payload, context) {
  const topic = typeof payload?.topic === 'string' ? payload.topic.trim() : '';
  const failure = (message, state = 'unavailable') => ({ state, topic, experts: [], explanation: null, message });
  if (topic.length < 3 || topic.length > 120) {
    return failure('A topic between 3 and 120 characters is required.');
  }
  try {
    const client = api.asUser();
    const viewer = {
      accountId: context?.accountId,
      installationId: context?.installContext,
      cloudId: extractCloudId(null, context),
      siteUrl: context?.siteUrl,
    };
    if (!viewer.accountId) {
      const response = await client.requestJira(route`/rest/api/3/myself`);
      if (response.ok) viewer.accountId = (await response.json())?.accountId;
    }
    if (!viewer.accountId || !viewer.installationId || !viewer.cloudId) throw new Error('UNAVAILABLE');
    await runProductMigrations();
    if (!await claimAnalysisBudget(viewer.installationId)) {
      return failure('Analysis limit reached for this hour; try again later', 'limit');
    }
    const settings = await loadSettings(viewer.installationId);
    const siteUrl = await resolveSiteUrl(client, viewer.cloudId, viewer.siteUrl);
    const jira = await collectJiraEvidence(client, { summary: topic }, siteUrl);
    const graph = settings.pullRequestsEnabled
      ? await collectGraphEvidence(client, viewer.cloudId, jira.evidence)
      : { rankingInputs: [], prContext: null };
    const docs = settings.confluenceEnabled
      ? await collectDocEvidence(client, viewer.cloudId, { summary: topic })
      : { rankingInputs: [], truncated: false };
    const visible = await filterEvidenceForViewer({
      installationId: viewer.installationId, cloudId: viewer.cloudId,
      evidence: jira.evidence, rankingInputs: [...jira.rankingInputs, ...graph.rankingInputs, ...docs.rankingInputs], prContext: graph.prContext,
    }, viewer, { settings });
    const visibleKeys = [...new Set(visible.evidence.map(({ key }) => key))];
    const accountKeys = new Map();
    for (const input of visible.rankingInputs) {
      const accountId = input.kind === 'pr-author' || input.kind === 'doc-author' ? input.accountId : input.resolverAccountId;
      if (!accountKeys.has(accountId)) accountKeys.set(accountId, new Set());
      if (input.issueKey) accountKeys.get(accountId).add(input.issueKey);
      else if (input.kind === 'doc-author') for (const key of visibleKeys) accountKeys.get(accountId).add(key);
    }
    let projectsPromise = null;
    const assignable = (await Promise.all([...accountKeys].map(async ([accountId, keys]) => {
      for (const key of keys) {
        if ((await filterAssignableAccounts(client, key, [accountId])).length) return accountId;
      }
      if (!keys.size) {
        projectsPromise ??= readViewerProjectKeys(client);
        for (const projectKey of await projectsPromise) {
          if ((await filterAssignableInProject(client, projectKey, [accountId])).length) return accountId;
        }
      }
      return null;
    }))).filter(Boolean);
    const rankingOptions = { rankingInputs: visible.rankingInputs, assignableAccountIds: assignable, now: Date.now() };
    const ranking = rankCandidates(rankingOptions);
    const expertise = knowledgeConcentration(rankingOptions);
    const inputById = new Map(visible.rankingInputs.map((input) => [input.evidenceId, input]));
    const experts = await Promise.all(ranking.candidates.map(async ({ accountId, score, reasons, evidenceIds }) => {
      const keys = new Set(evidenceIds.map((id) => inputById.get(id)?.issueKey).filter(Boolean));
      return {
        accountId, displayName: await displayNameFor(accountId), score, reasons,
        evidence: visible.evidence.filter(({ key }) => keys.has(key))
          .map(({ key, url }) => ({ key, webUrl: issueLink(key, siteUrl, url) })),
        pulls: (visible.prContext?.pulls || []).filter(({ issueKey }) => keys.has(issueKey))
          .map((pr) => ({ ...pr, counted: evidenceIds.includes(prEvidenceId(pr.id, pr.issueKey, accountId)) })),
        docs: evidenceIds.filter((id) => inputById.get(id)?.kind === 'doc-author').map((id) => {
          const { pageId, title, url, role } = inputById.get(id);
          return { pageId, title, url, role };
        }),
      };
    }));
    return {
      state: ranking.status, topic, experts, explanation: null, ...expertise,
      sources: sourcesLine(settings),
      concentrationMessage: concentrationMessage(expertise.concentration, experts[0]?.displayName || experts[0]?.accountId || null),
      backup: expertise.backup ? experts.find(({ accountId }) => accountId === expertise.backup.accountId) : null,
      truncated: jira.truncated || Boolean(visible.prContext?.truncated) || docs.truncated,
      ...(ranking.status === 'abstain' ? { message: 'Korca abstains: there is not enough visible evidence for an assignable expert on this topic.' } : {}),
    };
  } catch {
    return failure('Korca could not complete this topic search. No expert was suggested and nothing was changed.');
  }
}

export async function rovoSuggestOwner(payload, context) {
  const issueRef = typeof payload?.issueKey === 'string' ? payload.issueKey.trim() : '';
  if (!ISSUE_REF.test(issueRef)) {
    return safeFailure('A Jira issue key or numeric issue ID (for example KORCA-1) is required.');
  }
  try {
    let accountId = context?.accountId || payload?.context?.accountId;
    if (!accountId) {
      const meResponse = await api.asUser().requestJira(route`/rest/api/3/myself`);
      if (meResponse.ok) accountId = (await meResponse.json())?.accountId;
    }
    if (!accountId) return safeFailure();
    const viewer = {
      accountId,
      installationId: context?.installContext,
      cloudId: extractCloudId(null, context),
      siteUrl: context?.siteUrl,
    };
    let issueId = issueRef;
    if (!/^\d+$/.test(issueRef)) {
      const issueResponse = await api.asUser().requestJira(route`/rest/api/3/issue/${issueRef}?fields=key`);
      if (!issueResponse.ok) return safeFailure();
      const resolved = await issueResponse.json();
      if (!resolved?.id) return safeFailure();
      issueId = resolved.id;
    }
    const panel = await readPanel(viewer, issueId);
    const candidates = await Promise.all(panel.candidates.map(async (candidate) => ({
      ...candidate,
      displayName: await displayNameFor(candidate.accountId),
    })));
    const projectKey = panel.issueKey?.includes('-') ? panel.issueKey.split('-')[0] : null;
    const trackRecord = projectKey ? await readTrackRecord(viewer, projectKey) : null;
    console.log('KORCA_ROVO_OWNER', JSON.stringify({
      issueKey: panel.issueKey,
      state: panel.state,
      candidates: candidates.map(({ accountId: id }) => id.slice(0, 8)),
      explanation: panel.explanation ? 'shown' : 'none',
    }));
    return { ...panel, candidates,
      concentrationMessage: concentrationMessage(panel.concentration, candidates[0]?.displayName || candidates[0]?.accountId || null),
      ...(panel.backup ? { backup: candidates.find(({ accountId }) => accountId === panel.backup.accountId) } : {}),
      ...(trackRecord ? { trackRecord, trackRecordMessage: trackRecordMessage(trackRecord) } : {}),
      ...(panel.state === 'not-analysed' ? {
      message: 'Open this issue’s Korca panel and click "Analyse this issue" to request an owner suggestion.',
    } : {}) };
  } catch {
    return safeFailure();
  }
}
