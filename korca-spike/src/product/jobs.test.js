import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_CONSUMER_RETRIES,
  analysisJobFrom,
  computedAsFor,
  deriveJobKey,
  hasRetriesLeft,
  trustedActor,
} from './jobs.js';

const cloudId = 'db611a1d-b15d-4341-9942-2d055642efca';
const context = { installContext: `ari:cloud:jira::site/${cloudId}` };

function createdEvent(overrides = {}) {
  return {
    eventType: 'avi:jira:created:issue',
    atlassianId: '5b10a2844c20165700ede21g',
    issue: {
      id: '10073',
      key: 'KORCA-1',
      fields: { created: '2026-11-20T10:00:00.000+0100', updated: '2026-11-20T10:00:00.000+0100' },
    },
    ...overrides,
  };
}

test('job key: the same event twice derives the same key', () => {
  const first = analysisJobFrom(createdEvent(), context);
  const second = analysisJobFrom(createdEvent(), context);
  assert.equal(first.jobKey, second.jobKey);
  assert.equal(first.jobKey, deriveJobKey({
    installationId: context.installContext,
    issueId: '10073',
    issueVersion: '2026-11-20T10:00:00.000+0100',
  }));
});

test('job key: a new issue version derives a new key', () => {
  const original = analysisJobFrom(createdEvent(), context);
  const newer = analysisJobFrom(createdEvent({
    issue: {
      id: '10073',
      key: 'KORCA-1',
      fields: { created: '2026-11-20T10:00:00.000+0100', updated: '2026-11-21T09:30:00.000+0100' },
    },
  }), context);
  assert.notEqual(original.jobKey, newer.jobKey);
});

test('job key: missing installation or issue is rejected, and an event with no timestamp at all is rejected', () => {
  assert.throws(() => deriveJobKey({ installationId: '', issueId: '1', issueVersion: 'v' }), /installationId/);
  assert.throws(() => analysisJobFrom(createdEvent({ issue: { id: '10073', fields: {} } }), context), /timestamp/);
});

test('job key: the root event timestamp is the fallback issue version', () => {
  const job = analysisJobFrom(createdEvent({
    issue: { id: '10073', key: 'KORCA-1', fields: {} },
    timestamp: '1763718600000',
  }), context);
  assert.equal(job.issueVersion, '1763718600000');
  assert.equal(job.jobKey, deriveJobKey({
    installationId: context.installContext,
    issueId: '10073',
    issueVersion: '1763718600000',
  }));
});

test('actor selection: a present actor yields its account ID', () => {
  const actor = trustedActor(createdEvent());
  assert.equal(actor, '5b10a2844c20165700ede21g');
  assert.equal(computedAsFor(actor), '5b10a2844c20165700ede21g');
  assert.equal(analysisJobFrom(createdEvent(), context).actorAccountId, '5b10a2844c20165700ede21g');
});

test('actor selection: an absent actor selects the asApp fallback', () => {
  assert.equal(trustedActor(createdEvent({ atlassianId: undefined })), null);
  assert.equal(computedAsFor(null), 'asApp');
  assert.equal(analysisJobFrom(createdEvent({ atlassianId: undefined }), context).actorAccountId, null);
});

test('actor selection: a malformed actor is rejected', () => {
  assert.throws(() => trustedActor(createdEvent({ atlassianId: 42 })), /malformed actor/);
  assert.throws(() => trustedActor(createdEvent({ atlassianId: 'has spaces!' })), /malformed actor/);
  assert.throws(() => trustedActor(createdEvent({ atlassianId: '' })), /malformed actor/);
});

test('retry cap: retries stop at MAX_CONSUMER_RETRIES', () => {
  assert.equal(hasRetriesLeft(undefined), true);
  assert.equal(hasRetriesLeft({ retryCount: 0 }), true);
  assert.equal(hasRetriesLeft({ retryCount: MAX_CONSUMER_RETRIES - 1 }), true);
  assert.equal(hasRetriesLeft({ retryCount: MAX_CONSUMER_RETRIES }), false);
  assert.equal(hasRetriesLeft({ retryCount: MAX_CONSUMER_RETRIES + 5 }), false);
});
