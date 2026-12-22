const ISSUE_ID = /^\d{1,64}$/;
const ISSUE_KEY = /^[A-Z][A-Z0-9_]{1,63}-\d{1,64}$/;
const PROJECT_KEY = /^[A-Z][A-Z0-9_]{1,63}$/;

function isoTimestamp(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const ms = /^\d+$/.test(value) ? Number(value) : Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

export function resolutionFromEvent(event) {
  if (!event || typeof event !== 'object') return null;
  if (event.eventType !== undefined && event.eventType !== 'avi:jira:updated:issue') return null;
  const issue = event.issue;
  const issueId = issue?.id;
  const issueKey = issue?.key;
  const status = issue?.fields?.status;
  if (typeof issueId !== 'string' || !ISSUE_ID.test(issueId)) return null;
  if (typeof issueKey !== 'string' || !ISSUE_KEY.test(issueKey)) return null;
  if (status?.statusCategory?.key !== 'done' || status?.id == null) return null;
  const changelogId = event.changelog?.id;
  if (typeof changelogId !== 'string' || !changelogId.trim()) return null;
  const items = event.changelog?.items;
  if (!Array.isArray(items)) return null;
  const movedToDone = items.some((item) => (item?.field === 'status' || item?.fieldId === 'status')
    && item.to != null && String(item.to) === String(status.id));
  if (!movedToDone) return null;
  const projectKey = issue?.fields?.project?.key || issueKey.split('-')[0];
  if (typeof projectKey !== 'string' || !PROJECT_KEY.test(projectKey)) return null;
  // The event changelog carries no created field, so the resolution time is
  // the issue's updated timestamp, falling back to the root event timestamp.
  const resolvedAt = isoTimestamp(issue?.fields?.updated) || isoTimestamp(event.timestamp);
  if (!resolvedAt) return null;
  return { issueId, issueKey, projectKey, changelogId, resolvedAt };
}

export function matchFromRanking(ranking, resolverAccountId) {
  const suggested = (ranking?.candidates || []).map(({ accountId }) => accountId);
  const index = suggested.indexOf(resolverAccountId);
  const resolverRank = index === -1 ? null : index + 1;
  return {
    suggestedTop1: suggested[0] || null,
    suggestedTop3: suggested.slice(0, 3),
    resolverRank,
    matchTop1: resolverRank === 1,
    matchTop3: resolverRank !== null && resolverRank <= 3,
  };
}

export function outcomeMatchText(outcome) {
  if (outcome?.matchTop1) return 'Korca\u2019s #1 suggestion \u2713';
  if (outcome?.matchTop3) return `in Korca\u2019s top 3 (#${outcome.resolverRank})`;
  return 'not among Korca\u2019s suggestions';
}

export const TRACK_RECORD_ISSUE_CAP = 99;

export function trackRecordFrom(outcomes) {
  return {
    total: outcomes.length,
    top1: outcomes.filter(({ matchTop1 }) => matchTop1).length,
    top3: outcomes.filter(({ matchTop3 }) => matchTop3).length,
  };
}

export function trackRecordMessage(record) {
  if (!record || !record.total) return null;
  const scope = record.capped
    ? `Korca track record (latest ${TRACK_RECORD_ISSUE_CAP} resolved issues)`
    : 'Korca track record';
  return `${scope}: top-1 matched ${record.top1} of ${record.total} resolved issues \u00b7 top-3 ${record.top3} of ${record.total}`;
}
