import { siteOrigin } from './links.js';

export const MAX_CONSUMER_RETRIES = 3;

export const JOB_STATUS = {
  RECEIVED: 'received',
  PENDING_EVIDENCE: 'pending-evidence',
  RANKED: 'ranked',
  EXPLAINED: 'explained',
  FAILED: 'failed',
};

export const ALLOWED_PREDECESSORS = {
  [JOB_STATUS.PENDING_EVIDENCE]: [JOB_STATUS.RECEIVED],
  [JOB_STATUS.RANKED]: [JOB_STATUS.PENDING_EVIDENCE],
  [JOB_STATUS.EXPLAINED]: [JOB_STATUS.RANKED],
  [JOB_STATUS.FAILED]: [JOB_STATUS.RECEIVED, JOB_STATUS.PENDING_EVIDENCE],
};

export const EXPERTISE_STATUS = {
  PENDING: 'pending',
  DONE: 'done',
  FAILED: 'failed',
};

export function isExpertiseSettled(status) {
  return status === EXPERTISE_STATUS.DONE || status === EXPERTISE_STATUS.FAILED;
}

export function canTransition(fromStatus, toStatus) {
  return (ALLOWED_PREDECESSORS[toStatus] || []).includes(fromStatus);
}

export function isSettled(status) {
  return status !== JOB_STATUS.RECEIVED && status !== JOB_STATUS.PENDING_EVIDENCE && status !== JOB_STATUS.RANKED;
}

const ACCOUNT_ID_PATTERN = /^[A-Za-z0-9:._-]{1,128}$/;

export function extractCloudId(event, context) {
  if (context?.cloudId) return context.cloudId;
  if (event?.context?.cloudId) return event.context.cloudId;
  if (typeof context?.installContext === 'string') {
    const match = context.installContext.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
    if (match) return match[1];
  }
  return undefined;
}

export function trustedActor(event) {
  const raw = event?.atlassianId;
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string' || !ACCOUNT_ID_PATTERN.test(raw)) {
    throw new Error('Issue event carries a malformed actor; refusing to derive a trusted account.');
  }
  return raw;
}

export function computedAsFor(actor) {
  return actor || 'asApp';
}

export function deriveJobKey({ installationId, issueId, issueVersion, attemptId }) {
  for (const [name, value] of Object.entries({ installationId, issueId, issueVersion })) {
    if (typeof value !== 'string' || !value.trim()) {
      throw new Error(`Cannot derive a job key without a ${name}.`);
    }
  }
  return `${installationId}|${issueId}|${issueVersion}${attemptId ? `|${attemptId}` : ''}`;
}

export function analysisJobFrom(event, context) {
  if (!event || typeof event !== 'object') {
    throw new Error('An issue event object is required.');
  }
  if (event.eventType !== undefined && event.eventType !== 'avi:jira:created:issue') {
    throw new Error(`Unexpected event type for issue-created analysis: ${event.eventType}`);
  }
  const issueId = event.issue?.id;
  if (typeof issueId !== 'string' || !issueId.trim()) {
    throw new Error('Issue event is missing the issue ID.');
  }
  const issueVersion = event.issue?.fields?.updated || event.issue?.fields?.created || event.timestamp;
  if (typeof issueVersion !== 'string' || !issueVersion.trim()) {
    throw new Error('Issue event has no timestamp (fields.updated, fields.created or root timestamp); cannot derive an issue version.');
  }
  const cloudId = extractCloudId(event, context);
  const installationId = context?.installContext || cloudId;
  if (!cloudId || !installationId) {
    throw new Error('Issue event context is missing the installation/cloud ID.');
  }
  const actorAccountId = trustedActor(event);
  return {
    jobKey: deriveJobKey({ installationId, issueId, issueVersion }),
    installationId,
    cloudId,
    issueId,
    issueVersion,
    actorAccountId,
    ...(siteOrigin(context?.siteUrl) ? { siteUrl: context.siteUrl } : {}),
  };
}

export function parseJobBody(event) {
  const body = event?.body;
  const ok = body && typeof body === 'object'
    && ['jobKey', 'installationId', 'cloudId', 'issueId', 'issueVersion'].every(
      (field) => typeof body[field] === 'string' && body[field].trim(),
    )
    && (body.actorAccountId === null || typeof body.actorAccountId === 'string');
  if (!ok || (body.attemptId !== undefined && (typeof body.attemptId !== 'string'
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(body.attemptId)))
    || deriveJobKey(body) !== body.jobKey) return null;
  return body;
}

export function retryCountFrom(retryContext) {
  const count = retryContext?.retryCount;
  return Number.isInteger(count) && count >= 0 ? count : 0;
}

export function hasRetriesLeft(retryContext) {
  return retryCountFrom(retryContext) < MAX_CONSUMER_RETRIES;
}
