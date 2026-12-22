import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import api from '@forge/api';
import sql, { migrationRunner } from '@forge/sql';
import { reserveAnalysisJob } from './store.js';
import * as sqlStore from './store.js';
import { readPanel } from './panel.js';
import { load } from 'js-yaml';
import { InvocationErrorCode, Queue } from '@forge/events';
import { JOB_STATUS, canTransition } from './jobs.js';
import { consumeAnalysisJob, consumeAnalysisJobWith, enqueueAnalysisJob, onIssueCreatedWith } from './handlers.js';
import { explainCandidates } from './explain.js';
import { defaultSettings, unavailableSettings } from './settings.js';

const JOB_KEY = 'install-1|10073|v1';

test('consumer manifest: every offline Jira read scope allows impersonation', () => {
  const manifest = load(readFileSync(new URL('../../manifest.yml', import.meta.url), 'utf8'));
  for (const scope of ['read:jira-work', 'read:jira-user']) {
    assert.equal(manifest.permissions.scopes[scope].allowImpersonation, true, scope);
  }
});

test('consumer manifest: the queue handler has a 120-second async timeout', () => {
  const manifest = load(readFileSync(new URL('../../manifest.yml', import.meta.url), 'utf8'));
  const consumer = manifest.modules.consumer.find(({ queue }) => queue === 'analysis-queue');
  const handler = manifest.modules.function.find(({ key }) => key === consumer.function);
  assert.equal(handler.timeoutSeconds, 120);
});

function jobBody(overrides = {}) {
  const body = {
    installationId: 'install-1',
    cloudId: 'db611a1d-b15d-4341-9942-2d055642efca',
    issueId: '10073',
    issueVersion: 'v1',
    actorAccountId: '5b10a2844c20165700ede21g',
    ...overrides,
  };
  return { body: { jobKey: `${body.installationId}|${body.issueId}|${body.issueVersion}`, ...body } };
}

function fakeStore({ failTerminalWrite = false } = {}) {
  const rows = new Map();
  const snapshots = new Map();
  const explanations = new Map();
  const reservations = new Map();
  const issueKeys = new Map();
  const prContexts = new Map();
  let claims = 0;
  return {
    rows,
    snapshots,
    explanations,
    prContexts,
    claimCount: () => claims,
    async claimJob(job) {
      claims += 1;
      if (!rows.has(job.jobKey)) {
        rows.set(job.jobKey, { ...job, status: JOB_STATUS.RECEIVED, errorMessage: null });
      }
      const row = rows.get(job.jobKey);
      if (!row.attemptKey) row.attemptKey = job.attemptKey;
      return { status: row.status, claimed: row.attemptKey === job.attemptKey };
    },
    async renewJobLease(jobKey, attemptKey, status) {
      const row = rows.get(jobKey);
      return row?.attemptKey === attemptKey && row.status === status;
    },
    async releaseJobLease(jobKey, attemptKey) {
      const row = rows.get(jobKey);
      if (row?.attemptKey === attemptKey) row.attemptKey = null;
    },
    async markJobPendingEvidence(jobKey, computedAs, attemptKey) {
      const row = rows.get(jobKey);
      if (row?.attemptKey !== attemptKey || !canTransition(row.status, JOB_STATUS.PENDING_EVIDENCE)) return false;
      row.status = JOB_STATUS.PENDING_EVIDENCE;
      return true;
    },
    async markJobRanked(jobKey, attemptKey) {
      const row = rows.get(jobKey);
      if (row?.attemptKey !== attemptKey || !canTransition(row.status, JOB_STATUS.RANKED)) return false;
      row.status = JOB_STATUS.RANKED;
      return true;
    },
    async markJobFailed(jobKey, errorMessage, attemptKey) {
      if (failTerminalWrite) throw new Error('SQL unavailable');
      const row = rows.get(jobKey);
      if (row?.attemptKey !== attemptKey || !canTransition(row.status, JOB_STATUS.FAILED)) return false;
      row.status = JOB_STATUS.FAILED;
      row.errorMessage = errorMessage;
      return true;
    },
    async saveSnapshot(snapshot) {
      if (!snapshots.has(snapshot.jobKey)) {
        snapshots.set(snapshot.jobKey, snapshot);
        if (snapshot.prContext) prContexts.set(snapshot.jobKey, snapshot.prContext);
      }
    },
    async loadSnapshot(jobKey) { return snapshots.get(jobKey) || null; },
    async claimExplanation(jobKey, issueKey, attemptToken, now) {
      if (rows.get(jobKey)?.status !== 'ranked' || explanations.has(jobKey)) return false;
      explanations.set(jobKey, null);
      reservations.set(jobKey, { ownerToken: attemptToken, reservedAt: now });
      issueKeys.set(jobKey, issueKey);
      return true;
    },
    async loadExplanationReservation(jobKey) { return reservations.get(jobKey) || null; },
    async saveExplanation({ jobKey, issueKey, explanation, attemptToken, now }) {
      const reservation = reservations.get(jobKey);
      const authorized = reservation?.ownerToken === attemptToken || reservation?.reservedAt < now - 120000;
      if (authorized && explanations.has(jobKey) && explanations.get(jobKey) === null) {
        explanations.set(jobKey, explanation);
        if (!issueKeys.get(jobKey)) issueKeys.set(jobKey, issueKey);
      }
    },
    async loadExplanation(jobKey) { return explanations.get(jobKey) || null; },
    async loadExplanationIssueKey(jobKey) { return issueKeys.get(jobKey) || null; },
    async markJobExplained(jobKey, attemptKey) {
      const row = rows.get(jobKey);
      if (row?.attemptKey !== attemptKey || !canTransition(row.status, JOB_STATUS.EXPLAINED)) return false;
      row.status = JOB_STATUS.EXPLAINED;
      return true;
    },
  };
}

function fakeDeps(store, readIssue, options = {}) {
  return {
    ...store,
    readIssue,
    collectEvidence: options.collectEvidence
      || (async () => ({ evidence: [], rankingInputs: [], truncated: false })),
    collectPrContext: options.collectPrContext
      || (async () => ({ prContext: { status: 'ok', pulls: [] }, rankingInputs: [] })),
    collectDocContext: options.collectDocContext
      || (async () => ({ rankingInputs: [], pages: 0, source: null, reason: null, truncated: false })),
    filterAssignable: options.filterAssignable || (async () => []),
    loadSettings: options.loadSettings || (async () => defaultSettings()),
    saveSnapshot: async (snapshot, attemptKey) => {
      await store.saveSnapshot(snapshot, attemptKey);
      if (options.saveSnapshot) await options.saveSnapshot(snapshot);
    },
    explain: options.explain || (async () => ({ status: 'NOT_NEEDED' })),
    rank: options.rank || (() => ({ status: 'abstain', candidates: [], rankingVersion: 'rank-v5' })),
    now: options.now || (() => Date.parse('2026-11-18T00:00:00Z')),
    log: options.log || (() => {}),
  };
}

const readOk = async () => ({ key: 'KORCA-27', summary: 'x', updatedAt: '2026-11-17T00:00:00.000Z' });

test('consumer: duplicate concurrent deliveries converge on one row with no status regression', async () => {
  const store = fakeStore();
  let reads = 0;
  const deps = fakeDeps(store, async () => { reads += 1; return readOk(); });
  await Promise.all([
    consumeAnalysisJobWith(deps, jobBody()),
    consumeAnalysisJobWith(deps, jobBody()),
  ]);
  assert.equal(store.rows.size, 1);
  assert.equal(store.rows.get(JOB_KEY).status, JOB_STATUS.EXPLAINED);
  const late = await consumeAnalysisJobWith(deps, jobBody());
  assert.equal(late.outcome, 'skipped');
  assert.equal(reads, 1);
  assert.equal(store.claimCount(), 3);
});

test('consumer: a late failure never overwrites a settled success', async () => {
  const store = fakeStore();
  await consumeAnalysisJobWith(fakeDeps(store, readOk), jobBody());
  assert.equal(store.rows.get(JOB_KEY).status, JOB_STATUS.EXPLAINED);
  const late = await consumeAnalysisJobWith(
    fakeDeps(store, async () => { throw new Error('Jira timeout'); }),
    { ...jobBody(), retryContext: { retryCount: 3 } },
  );
  assert.equal(late.outcome, 'skipped');
  assert.equal(store.rows.get(JOB_KEY).status, JOB_STATUS.EXPLAINED);
});

test('consumer: a settled failure is never upgraded to pending-evidence', async () => {
  const store = fakeStore();
  await consumeAnalysisJobWith(
    fakeDeps(store, async () => { throw new Error('Jira timeout'); }),
    { ...jobBody(), retryContext: { retryCount: 3 } },
  );
  assert.equal(store.rows.get(JOB_KEY).status, JOB_STATUS.FAILED);
  const late = await consumeAnalysisJobWith(fakeDeps(store, readOk), jobBody());
  assert.equal(late.outcome, 'skipped');
  assert.equal(store.rows.get(JOB_KEY).status, JOB_STATUS.FAILED);
});

test('consumer: the retry cap is enforced at entry without redoing the work', async () => {
  const store = fakeStore();
  let reads = 0;
  const deps = fakeDeps(store, async () => { reads += 1; return readOk(); });
  const result = await consumeAnalysisJobWith(deps, { ...jobBody(), retryContext: { retryCount: 3 } });
  assert.equal(result.outcome, 'failed');
  assert.equal(reads, 0);
  assert.equal(store.claimCount(), 1);
  assert.equal(store.rows.get(JOB_KEY).status, JOB_STATUS.FAILED);
  assert.match(store.rows.get(JOB_KEY).errorMessage, /Retry cap exceeded/);
});

test('consumer: a terminal-write failure rethrows so the delivery is retried', async () => {
  const store = fakeStore({ failTerminalWrite: true });
  const deps = fakeDeps(store, async () => { throw new Error('Jira timeout'); });
  await assert.rejects(
    consumeAnalysisJobWith(deps, { ...jobBody(), retryContext: { retryCount: 3 } }),
    /SQL unavailable/,
  );
  await assert.rejects(
    consumeAnalysisJobWith(deps, { ...jobBody(), retryContext: { retryCount: 5 } }),
    /SQL unavailable/,
  );
});

test('consumer: snapshots evidence and logs KORCA_RANK before settling explained', async () => {
  const store = fakeStore();
  const saved = [];
  const logged = [];
  const evidence = [{
    id: 'resolved-issue:KORCA-3:1001', key: 'KORCA-3', url: null,
    kind: 'resolved-issue', source: 'jira-rest',
    resolverAccountId: 'acct-a', resolvedAt: '2026-01-10T10:00:00.000+0000', summary: 's',
  }];
  const rankingInputs = [{
    evidenceId: 'resolved-issue:KORCA-3:1001', resolverAccountId: 'acct-a',
    similarity: 0.5, resolvedAt: '2026-01-10T10:00:00.000+0000', issueKey: 'KORCA-3', matchedTerms: ['redis'],
  }];
  const deps = fakeDeps(store, readOk, {
    collectEvidence: async () => ({ evidence, rankingInputs, truncated: true }),
    filterAssignable: async (job, issue, accountIds) => {
      assert.deepEqual(accountIds, ['acct-a']);
      return ['acct-a'];
    },
    saveSnapshot: async (snapshot) => { saved.push(snapshot); },
    rank: (params) => {
      assert.deepEqual(params.rankingInputs, rankingInputs);
      assert.deepEqual(params.assignableAccountIds, ['acct-a']);
      return {
        status: 'recommend',
        candidates: [{ accountId: 'acct-abcdefgh', score: 0.4, evidenceIds: [], reasons: [] }],
        rankingVersion: 'rank-v5',
      };
    },
    log: (tag, details) => logged.push([tag, details]),
  });
  const result = await consumeAnalysisJobWith(deps, jobBody());
  assert.equal(result.outcome, 'explained');
  assert.equal(result.status, 'NOT_NEEDED');
  assert.equal(store.rows.get(JOB_KEY).status, JOB_STATUS.EXPLAINED);
  assert.equal(saved.length, 1);
  assert.deepEqual(Object.keys(saved[0]).sort(), [
    'collectedAt', 'computedAs', 'evidence', 'freshnessVersion', 'issueId', 'jobKey', 'prContext', 'rankingInputs', 'rankingVersion', 'truncated',
  ]);
  assert.equal(saved[0].computedAs, '5b10a2844c20165700ede21g');
  assert.equal(saved[0].freshnessVersion, '2026-11-17T00:00:00.000Z');
  const rankLog = logged.find(([tag]) => tag === 'KORCA_RANK');
  assert.ok(rankLog);
  assert.equal(rankLog[1].issueKey, 'KORCA-27');
  assert.equal(rankLog[1].status, 'recommend');
  assert.deepEqual(rankLog[1].candidates, [{ accountId: 'acct-abc', score: 0.4 }]);
  assert.equal(rankLog[1].evidenceCount, 1);
  assert.equal(rankLog[1].truncated, true);
});

const explainEvidence = [{ id: 'jira-1', key: 'KORCA-1', summary: 'Redis timeout', resolverAccountId: 'account-alice' }];
const explainRanking = { status: 'recommend', rankingVersion: 'rank-v5', candidates: [
  { accountId: 'account-alice', score: 1, evidenceIds: ['jira-1'], reasons: ['resolved KORCA-1'] },
] };

function explanationDeps(store, chatFn, options = {}) {
  return fakeDeps(store, readOk, {
    collectEvidence: async () => ({ evidence: explainEvidence, rankingInputs: [], truncated: false }),
    filterAssignable: async () => ['account-alice'],
    rank: () => explainRanking,
    explain: (input) => explainCandidates({ ...input, chatFn,
      listFn: async () => ({ models: [{ model: 'claude-haiku-4-5-20251001', status: 'active' }] }),
    }),
    ...options,
  });
}

test('consumer: ranked moves to explained, logs bounded output and calls the model once for concurrent deliveries', async () => {
  const store = fakeStore();
  let calls = 0;
  const logs = [];
  const summary = 'x'.repeat(500);
  const deps = explanationDeps(store, async () => {
    calls += 1;
    assert.equal(store.rows.get(JOB_KEY).status, 'ranked');
    return { choices: [{ message: { content: JSON.stringify({ summary, sourceIds: ['E1'] }) } }], usage: { total_tokens: 90 } };
  }, { log: (tag, details) => logs.push([tag, details]) });
  await Promise.all([consumeAnalysisJobWith(deps, jobBody()), consumeAnalysisJobWith(deps, jobBody())]);
  assert.equal(calls, 1);
  assert.equal(store.rows.get(JOB_KEY).status, 'explained');
  const saved = store.explanations.get(JOB_KEY);
  assert.equal(saved.status, 'AVAILABLE', saved.reason);
  assert.deepEqual(saved.boundTo, { rankingVersion: 'rank-v5', candidateAccountIds: ['account-alice'] });
  const log = logs.find(([tag]) => tag === 'KORCA_EXPLAIN')[1];
  assert.equal(log.issueKey, 'KORCA-27');
  assert.equal(log.status, 'AVAILABLE');
  assert.equal(log.tokens, 90);
  assert.equal(log.sourceIds, undefined);
  assert.deepEqual(log.citations, { resolvedIssues: 1, prs: 0, docs: 0 });
  assert.deepEqual(log.boundTo, { rankingVersion: 'rank-v5', candidateAccountIds: ['account-'] });
  assert.ok(!JSON.stringify(log).includes(summary));
  if (log.summary) assert.ok(log.summary.length <= 160);
  assert.equal((await consumeAnalysisJobWith(deps, jobBody())).outcome, 'skipped');
  assert.equal(calls, 1);
});

test('consumer: an LLM failure logs bounded diagnostics and never retries the model', async () => {
  const store = fakeStore();
  let calls = 0;
  const logs = [];
  const reason = 'LLM unavailable '.repeat(30);
  const deps = explanationDeps(store, async () => { calls += 1; throw new Error(reason); },
    { log: (tag, details) => logs.push([tag, details]) });
  const result = await consumeAnalysisJobWith(deps, jobBody());
  assert.equal(result.outcome, 'explained');
  assert.equal(result.status, 'EXPLANATION_UNAVAILABLE');
  assert.equal(store.rows.get(JOB_KEY).status, 'explained');
  assert.deepEqual(store.explanations.get(JOB_KEY).reasons, ['resolved KORCA-1']);
  const diagnostic = logs.find(([tag]) => tag === 'KORCA_EXPLAIN')[1];
  assert.equal(diagnostic.reason, 'explanation-unavailable');
  assert.equal(diagnostic.finishReason, null);
  assert.equal(diagnostic.summary, undefined);
  await consumeAnalysisJobWith(deps, { ...jobBody(), retryContext: { retryCount: 1 } });
  assert.equal(calls, 1);
});

test('consumer: explanation persistence failure settles on retry without repeating the LLM or collection', async () => {
  const store = fakeStore();
  let calls = 0;
  const deps = explanationDeps(store, async () => {
    calls += 1;
    return { choices: [{ message: { content: '{"summary":"Resolver evidence","sourceIds":["E1"]}' } }] };
  });
  await assert.rejects(consumeAnalysisJobWith({ ...deps,
    saveExplanation: async () => { throw new Error('SQL unavailable'); },
  }, jobBody()), /SQL unavailable/);
  assert.equal(store.rows.get(JOB_KEY).status, 'ranked');
  const retryDeps = { ...deps, collectEvidence: async () => assert.fail('collection must not repeat') };
  const pending = await consumeAnalysisJobWith(retryDeps, { ...jobBody(), retryContext: { retryCount: 1 } });
  assert.equal(pending._retry, true);
  assert.equal(store.rows.get(JOB_KEY).status, 'ranked');
  const result = await consumeAnalysisJobWith({ ...retryDeps, now: () => deps.now() + 120001 },
    { ...jobBody(), retryContext: { retryCount: 2 } });
  assert.equal(result.status, 'EXPLANATION_UNAVAILABLE');
  assert.equal(store.rows.get(JOB_KEY).status, 'explained');
  assert.equal(result.key, 'KORCA-27');
  assert.equal(calls, 1);
});

test('consumer: a ranked job resumes from its saved inputs without collecting evidence again', async () => {
  const store = fakeStore();
  await store.claimJob(jobBody().body);
  await store.markJobPendingEvidence(JOB_KEY);
  await store.saveSnapshot({ jobKey: JOB_KEY, evidence: explainEvidence, rankingInputs: [], rankingVersion: 'rank-v5' });
  await store.markJobRanked(JOB_KEY);
  const deps = explanationDeps(store, async () => ({ choices: [{ message: {
    content: '{"summary":"Resolver evidence","sourceIds":["E1"]}',
  } }] }), { collectEvidence: async () => assert.fail('collection must not repeat') });
  const result = await consumeAnalysisJobWith(deps, jobBody());
  assert.equal(result.status, 'AVAILABLE');
  assert.equal(store.explanations.get(JOB_KEY).boundTo.rankingVersion, 'rank-v5');
});

test('consumer: a retrying twin cannot finalize an active model reservation', async () => {
  const store = fakeStore();
  let entered;
  let release;
  const started = new Promise((resolve) => { entered = resolve; });
  const waiting = new Promise((resolve) => { release = resolve; });
  let calls = 0;
  const deps = explanationDeps(store, async () => {
    calls += 1;
    entered();
    await waiting;
    return { choices: [{ message: { content: '{"summary":"Resolver evidence","sourceIds":["E1"]}' } }] };
  });
  const owner = consumeAnalysisJobWith(deps, jobBody());
  await started;
  try {
    for (const retryCount of [1, 3]) {
      const twin = await consumeAnalysisJobWith({ ...deps, now: () => deps.now() + 120000 },
        { ...jobBody(), retryContext: { retryCount } });
      assert.equal(twin._retry, true);
      assert.equal(twin.retryOptions.retryAfter, 120);
      assert.equal(twin.retryOptions.retryData.stage, 'wait-job-lease');
      assert.equal(store.rows.get(JOB_KEY).status, 'ranked');
      assert.equal(store.explanations.get(JOB_KEY), null);
      assert.equal(calls, 1);
    }
  } finally {
    release();
    await owner;
  }
  assert.equal(store.rows.get(JOB_KEY).status, 'explained');
  assert.equal(store.explanations.get(JOB_KEY).status, 'AVAILABLE');
});

test('consumer: a rank-v2 snapshot mismatches rank-v5: the model is skipped and the job settles unavailable', async () => {
  const store = fakeStore();
  await store.claimJob(jobBody().body);
  await store.markJobPendingEvidence(JOB_KEY);
  await store.saveSnapshot({ jobKey: JOB_KEY, evidence: explainEvidence, rankingInputs: [], rankingVersion: 'rank-v2' });
  await store.markJobRanked(JOB_KEY);
  let calls = 0;
  const deps = explanationDeps(store, async () => {
    calls += 1;
    return { choices: [{ message: { content: '{"summary":"Resolver evidence","sourceIds":["E1"]}' } }] };
  }, { collectEvidence: async () => assert.fail('collection must not repeat') });
  const result = await consumeAnalysisJobWith(deps, jobBody());
  assert.equal(calls, 0);
  assert.equal(result.status, 'EXPLANATION_UNAVAILABLE');
  assert.equal(store.rows.get(JOB_KEY).status, 'explained');
  assert.equal(store.explanations.get(JOB_KEY).reason, 'ranking-version-mismatch');
  assert.equal(store.explanations.get(JOB_KEY).boundTo, undefined);
});

test('consumer: truncated output logs finish reason without summary or raw output', async () => {
  const store = fakeStore();
  const logs = [];
  const raw = '{"summary":"SECRET SUMMARY","sourceIds":["E1"]}';
  const deps = explanationDeps(store, async () => ({ choices: [{
    message: { content: raw }, finish_reason: 'length',
  }] }), { log: (tag, details) => logs.push([tag, details]) });
  await consumeAnalysisJobWith(deps, jobBody());
  const diagnostic = logs.find(([tag]) => tag === 'KORCA_EXPLAIN')[1];
  assert.equal(diagnostic.reason, 'truncated');
  assert.equal(diagnostic.finishReason, 'length');
  assert.ok(!JSON.stringify(logs).includes('SECRET SUMMARY'));
});

test('consumer: PR context is collected BEFORE ranking and its pr-author inputs join the snapshot inputs (ADR-024)', async () => {
  const store = fakeStore();
  let ranked = false;
  const saved = [];
  const logged = [];
  const evidence = [{
    id: 'resolved-issue:KORCA-3:1001', key: 'KORCA-3', issueId: '20003', url: null,
    kind: 'resolved-issue', source: 'jira-rest',
    resolverAccountId: 'acct-a', resolvedAt: '2026-01-10T10:00:00.000+0000', similarity: 0.5, summary: 's',
  }];
  const resolverInput = { evidenceId: evidence[0].id, resolverAccountId: 'acct-a',
    similarity: 0.5, resolvedAt: '2026-01-10T10:00:00.000+0000', issueKey: 'KORCA-3', matchedTerms: [] };
  const prAuthorInput = {
    kind: 'pr-author', evidenceId: 'pr:pr-1@KORCA-3#acct-b', accountId: 'acct-b', issueKey: 'KORCA-3',
    similarity: 0.5, resolvedAt: '2026-01-10T10:00:00.000+0000', title: 'Fix',
  };
  const prContext = { status: 'ok', pulls: [{ id: 'pr-1', title: 'Fix', url: 'https://example/pr-1', status: 'OPEN',
    author: { kind: 'atlassian', accountId: 'acct-b' }, issueKey: 'KORCA-3' }], truncated: false };
  const deps = fakeDeps(store, readOk, {
    collectEvidence: async () => ({ evidence, rankingInputs: [resolverInput], truncated: false }),
    filterAssignable: async (job, issue, accountIds) => {
      assert.deepEqual([...accountIds].sort(), ['acct-a', 'acct-b']);
      return accountIds;
    },
    rank: (params) => {
      assert.equal(ranked, false);
      ranked = true;
      assert.deepEqual(params.rankingInputs, [resolverInput, prAuthorInput]);
      return { status: 'recommend', rankingVersion: 'rank-v5',
        candidates: [{ accountId: 'acct-b', score: 0.25, evidenceIds: ['pr:pr-1@KORCA-3#acct-b'], reasons: ["authored PR 'Fix' on KORCA-3"] }] };
    },
    collectPrContext: async (job, resolvedEvidence) => {
      assert.equal(ranked, false);
      assert.deepEqual(resolvedEvidence, evidence);
      return { prContext, rankingInputs: [prAuthorInput], mappedAuthors: 1, creatorLookups: 1, creatorsFound: 1 };
    },
    saveSnapshot: async (snapshot) => { saved.push(snapshot); },
    log: (tag, details) => logged.push([tag, details]),
  });
  await consumeAnalysisJobWith(deps, jobBody());
  assert.equal(store.rows.get(JOB_KEY).status, JOB_STATUS.EXPLAINED);
  assert.equal(store.prContexts.get(JOB_KEY), prContext);
  assert.deepEqual(saved[0].rankingInputs, [resolverInput, prAuthorInput]);
  assert.equal(saved[0].prContext, prContext);
  const prLog = logged.find(([tag]) => tag === 'KORCA_PR_CONTEXT');
  assert.deepEqual(prLog[1], {
    issueKey: 'KORCA-27',
    status: 'ok',
    pulls: 1,
    prAuthorInputs: 1,
    authorKinds: { atlassian: 1 },
    creatorLookups: 1,
    creatorsFound: 1,
    reason: null,
    mappedAuthors: 1,
    truncated: false,
  });
});

test('consumer: scoring inputs and PR context share ONE first-write-wins write across twin deliveries (finding 5)', async () => {
  const store = fakeStore();
  let call = 0;
  const deps = fakeDeps(store, readOk, {
    collectPrContext: async () => {
      call += 1;
      return call === 1
        ? { prContext: { status: 'unavailable' }, rankingInputs: [], mappedAuthors: 0 }
        : {
          prContext: { status: 'ok', pulls: [{ id: 'pr-late', issueKey: 'KORCA-3' }], truncated: false },
          rankingInputs: [{ kind: 'pr-author', evidenceId: 'pr:pr-late@KORCA-3#acct-b', accountId: 'acct-b', issueKey: 'KORCA-3' }],
          mappedAuthors: 1,
        };
    },
  });
  await Promise.all([
    consumeAnalysisJobWith(deps, jobBody()),
    consumeAnalysisJobWith(deps, jobBody()),
  ]);
  const persisted = await store.loadSnapshot(JOB_KEY);
  assert.deepEqual(persisted.rankingInputs, []);
  assert.deepEqual(persisted.prContext, { status: 'unavailable' });
});

test('consumer: PRs by unmapped authors never change scores or order (ADR-024 regression)', async () => {
  const run = async (collectPrContext) => {
    const store = fakeStore();
    const rankParams = [];
    const rankLogs = [];
    const deps = fakeDeps(store, readOk, {
      collectEvidence: async () => ({ evidence: [], rankingInputs: [{ evidenceId: 'e1', issueKey: 'KORCA-3' }], truncated: false }),
      filterAssignable: async () => ['acct-a'],
      collectPrContext,
      rank: (params) => {
        rankParams.push(params);
        return { status: 'recommend', rankingVersion: 'rank-v5',
          candidates: [{ accountId: 'acct-a', score: 0.4, evidenceIds: [], reasons: ['r'] }] };
      },
      log: (tag, details) => { if (tag === 'KORCA_RANK') rankLogs.push(details); },
    });
    await consumeAnalysisJobWith(deps, jobBody());
    return { rankParams, rankLogs };
  };
  const withPrs = await run(async () => ({ prContext: { status: 'ok', pulls: [{ id: 'pr-1', title: 'Fix', url: 'u',
    status: 'OPEN', author: { kind: 'thirdParty' }, issueKey: 'KORCA-3' }] }, rankingInputs: [] }));
  const withoutPrs = await run(async () => ({ prContext: { status: 'unavailable' }, rankingInputs: [] }));
  assert.deepEqual(withPrs.rankParams, withoutPrs.rankParams);
  assert.deepEqual(withPrs.rankLogs, withoutPrs.rankLogs);
});

test('consumer: an actorless job is Jira-only: TWG and Confluence are skipped and no pr/doc input can exist', async () => {
  const store = fakeStore();
  let graphCalls = 0;
  let docCalls = 0;
  const saved = [];
  const deps = fakeDeps(store, readOk, {
    collectEvidence: async () => ({ evidence: [], rankingInputs: [{ evidenceId: 'e1', issueKey: 'KORCA-3' }], truncated: false }),
    collectPrContext: async () => { graphCalls += 1; return null; },
    collectDocContext: async () => { docCalls += 1; return null; },
    rank: (params) => {
      assert.deepEqual(params.rankingInputs.map(({ kind }) => kind ?? 'resolver'), ['resolver']);
      return { status: 'abstain', candidates: [], rankingVersion: 'rank-v5' };
    },
    saveSnapshot: async (snapshot) => { saved.push(snapshot); },
  });
  const result = await consumeAnalysisJobWith(deps, jobBody({ actorAccountId: null }));
  assert.equal(result.outcome, 'explained');
  assert.equal(graphCalls, 0);
  assert.equal(docCalls, 0);
  assert.equal(store.prContexts.size, 0);
  assert.equal(saved[0].rankingInputs.filter((input) => input.kind === 'pr-author' || input.kind === 'doc-author').length, 0);
  assert.equal(store.rows.get(JOB_KEY).status, JOB_STATUS.EXPLAINED);
});

test('consumer: doc-author inputs join the ONE first-write-wins snapshot before ranking (ADR-025)', async () => {
  const store = fakeStore();
  const saved = [];
  const logged = [];
  let ranked = false;
  const evidence = [{
    id: 'resolved-issue:KORCA-3:1001', key: 'KORCA-3', issueId: '20003', url: null,
    kind: 'resolved-issue', source: 'jira-rest',
    resolverAccountId: 'acct-a', resolvedAt: '2026-01-10T10:00:00.000+0000', similarity: 0.5, summary: 's',
  }];
  const resolverInput = { evidenceId: evidence[0].id, resolverAccountId: 'acct-a',
    similarity: 0.5, resolvedAt: '2026-01-10T10:00:00.000+0000', issueKey: 'KORCA-3', matchedTerms: [] };
  const docAuthorInput = {
    kind: 'doc-author', evidenceId: 'doc:1441960#acct-c', accountId: 'acct-c', role: 'creator',
    pageId: '1441960', title: 'Redis runbook', url: 'https://korca.atlassian.net/wiki/spaces/KORCADOCS/pages/1441960',
    similarity: 0.5, modifiedAt: '2026-11-17T00:00:00.000Z',
  };
  const deps = fakeDeps(store, readOk, {
    collectEvidence: async () => ({ evidence, rankingInputs: [resolverInput], truncated: false }),
    filterAssignable: async (job, issue, accountIds) => {
      assert.deepEqual([...accountIds].sort(), ['acct-a', 'acct-c']);
      return accountIds;
    },
    collectDocContext: async (job, issue) => {
      assert.equal(ranked, false);
      assert.equal(issue.key, 'KORCA-27');
      return { rankingInputs: [docAuthorInput], pages: 1, source: 'twg', reason: null, truncated: false };
    },
    rank: (params) => {
      assert.equal(ranked, false);
      ranked = true;
      assert.deepEqual(params.rankingInputs, [resolverInput, docAuthorInput]);
      return { status: 'recommend', rankingVersion: 'rank-v5',
        candidates: [{ accountId: 'acct-c', score: 0.15, evidenceIds: ['doc:1441960#acct-c'], reasons: ["authored runbook 'Redis runbook'"] }] };
    },
    saveSnapshot: async (snapshot) => { saved.push(snapshot); },
    log: (tag, details) => logged.push([tag, details]),
  });
  await consumeAnalysisJobWith(deps, jobBody());
  assert.equal(store.rows.get(JOB_KEY).status, JOB_STATUS.EXPLAINED);
  assert.deepEqual(saved[0].rankingInputs, [resolverInput, docAuthorInput]);
  assert.deepEqual(Object.keys(saved[0]).sort(), [
    'collectedAt', 'computedAs', 'evidence', 'freshnessVersion', 'issueId', 'jobKey', 'prContext', 'rankingInputs', 'rankingVersion', 'truncated',
  ]);
  const docLog = logged.find(([tag]) => tag === 'KORCA_DOC_CONTEXT');
  assert.deepEqual(docLog[1], { issueKey: 'KORCA-27', pages: 1, docAuthorInputs: 1, source: 'twg', reason: null, truncated: false });
});

test('consumer: a Confluence failure degrades to Jira+PR inputs; a version-history fallback logs its source', async () => {
  const run = async (docResult) => {
    const store = fakeStore();
    const logged = [];
    const deps = fakeDeps(store, readOk, {
      collectEvidence: async () => ({ evidence: [], rankingInputs: [{ evidenceId: 'e1', issueKey: 'KORCA-3' }], truncated: false }),
      collectDocContext: async () => docResult,
      rank: (params) => {
        assert.deepEqual(params.rankingInputs.map(({ kind }) => kind ?? 'resolver'),
          docResult.rankingInputs.length ? ['resolver', 'doc-author'] : ['resolver']);
        return { status: 'abstain', candidates: [], rankingVersion: 'rank-v5' };
      },
      log: (tag, details) => logged.push([tag, details]),
    });
    const result = await consumeAnalysisJobWith(deps, jobBody());
    assert.equal(result.outcome, 'explained');
    return logged.find(([tag]) => tag === 'KORCA_DOC_CONTEXT')[1];
  };
  const degraded = await run({ rankingInputs: [], pages: 0, source: null, reason: 'search failed', truncated: false });
  assert.deepEqual(degraded, { issueKey: 'KORCA-27', pages: 0, docAuthorInputs: 0, source: null, reason: 'confluence-unavailable', truncated: false });
  const fallbackInput = { kind: 'doc-author', evidenceId: 'doc:1441960#acct-c', accountId: 'acct-c', role: 'creator',
    pageId: '1441960', title: 'Redis runbook', url: null, similarity: 0.5, modifiedAt: '2026-11-17T00:00:00.000Z' };
  const fallback = await run({ rankingInputs: [fallbackInput], pages: 1, source: 'version-history', reason: 'twg failed', truncated: false });
  assert.deepEqual(fallback, { issueKey: 'KORCA-27', pages: 1, docAuthorInputs: 1, source: 'version-history', reason: 'confluence-unavailable', truncated: false });
});

const createdIssueEvent = {
  eventType: 'avi:jira:created:issue',
  issue: { id: '10073', fields: { created: '2026-11-18T00:00:00.000Z' } },
  atlassianId: 'event-actor',
};
const createdIssueContext = { installContext: 'install-1', cloudId: 'db611a1d-b15d-4341-9942-2d055642efca' };

const viewerAccountId = '712020:12345678-1234-1234-1234-123456789abc';

function resolverFixture(t, options = {}) {
  const f = enqueueFixture(t);
  const requests = [];
  let reads = 0;
  t.mock.method(api, 'asUser', (...args) => {
    assert.ok(args.length === 0 || (args.length === 1 && typeof args[0] === 'string' && args[0]),
      'api.asUser is only ever called ambiently or for one named viewer');
    return { requestJira: async (path) => {
      requests.push(path.value);
      if (options.noAccess) return { ok: false, status: 403 };
      reads += 1;
      return { ok: true, json: async () => ({ id: path.value.split('/').pop().split('?')[0], key: 'KORCA-27', fields: {
        updated: options.changedVersion && reads > 1 ? '2026-11-18T00:01:00.000Z' : createdIssueEvent.issue.fields.created,
        summary: 'Redis timeout', project: { key: 'KORCA' },
      } }) };
    } };
  });
  return { ...f, requests, invoke: async (payload = {}, issueId = '10073', installationId = 'install-1') => {
    const { handler } = await import('../resolvers/index.js');
    return handler({ call: { functionKey: 'analyseOwner', payload }, context: {
      cloudId: createdIssueContext.cloudId, extension: { issue: { id: issueId } },
    } }, { installContext: installationId, principal: { accountId: viewerAccountId } });
  } };
}

test('analyseOwner ignores payload identity and enqueues once for repeated concurrent viewer requests', async (t) => {
  const f = resolverFixture(t);
  const spoofed = { issueId: '99999', accountId: 'attacker', viewerAccountId: 'attacker', installationId: 'other', cloudId: 'other' };
  const results = await Promise.all([f.invoke(spoofed), f.invoke(spoofed), f.invoke(spoofed)]);
  results.push(await f.invoke(spoofed));
  assert.ok(results.every(({ state }) => state === 'pending'));
  assert.equal(f.queued.length, 1);
  assert.deepEqual(f.queued[0].body, {
    jobKey: 'install-1|10073|2026-11-18T00:00:00.000Z', installationId: 'install-1', cloudId: createdIssueContext.cloudId,
    issueId: '10073', issueVersion: '2026-11-18T00:00:00.000Z', actorAccountId: viewerAccountId,
  });
  assert.ok(f.requests.every((path) => !path.includes('99999')));
  assert.equal(f.db.prepare('SELECT computed_as FROM product_jobs').get().computed_as, viewerAccountId);
  const offlineActors = [];
  t.mock.method(api, 'asUser', (accountId) => {
    offlineActors.push(accountId);
    return { requestJira: async () => ({ ok: false, status: 403 }) };
  });
  await assert.rejects(consumeAnalysisJob(f.queued[0]), { message: 'Error:NO_ACCESS' });
  assert.deepEqual(offlineActors, [viewerAccountId]);
});

for (const legacy of [true, false]) {
  test(`analysis lease recovers ${legacy ? 'a legacy NULL active key' : 'a crash after reservation'} without reviving the old delivery`, async (t) => {
    const f = resolverFixture(t);
    const body = jobBody({ issueVersion: createdIssueEvent.issue.fields.created }).body;
    await reserveAnalysisJob({ ...body, computedAs: body.actorAccountId });
    f.db.prepare('UPDATE product_jobs SET status = ?, updated_at = ?, active_issue_key = CASE WHEN ? THEN NULL ELSE active_issue_key END')
      .run(legacy ? 'pending-evidence' : 'received', new Date(Date.now() - 900001).toISOString(), legacy ? 1 : 0);
    const viewer = { installationId: 'install-1', cloudId: createdIssueContext.cloudId, accountId: viewerAccountId };
    if (legacy) assert.equal((await readPanel(viewer, '10073')).state, 'failed');
    assert.equal((await f.invoke()).state, 'pending');
    assert.equal(f.queued.length, 1);
    const abandoned = f.db.prepare('SELECT * FROM product_jobs WHERE job_key = ?').get(body.jobKey);
    assert.equal(abandoned.status, 'failed');
    assert.equal(abandoned.error_message, 'abandoned');
    assert.equal(abandoned.active_issue_key, null);
    assert.notEqual(f.queued[0].body.jobKey, body.jobKey);
    assert.equal((await f.invoke()).state, 'pending');
    assert.equal(f.queued.length, 1);
    const late = await consumeAnalysisJob({ body });
    assert.equal(late.outcome, 'skipped');
    const delivery = await consumeAnalysisJobWith(fakeDeps(fakeStore(), readOk), f.queued[0]);
    assert.equal(delivery.outcome, 'explained');
  });
}

test('T11c manual analyse re-runs on a ranking-version mismatch even with unchanged updatedAt', async (t) => {
  const f = resolverFixture(t);
  const body = jobBody({ issueVersion: createdIssueEvent.issue.fields.created }).body;
  await reserveAnalysisJob({ ...body, computedAs: body.actorAccountId });
  f.db.prepare('UPDATE product_jobs SET status = ?').run('explained');
  f.db.prepare('INSERT INTO product_snapshots (job_key, issue_id, evidence_json, ranking_inputs_json, ranking_version, collected_at, freshness_version) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(body.jobKey, '10073', JSON.stringify(explainEvidence), '[]', 'rank-v4', '2026-11-18T00:00:00.000Z', createdIssueEvent.issue.fields.created);
  const result = await f.invoke();
  assert.equal(result.state, 'pending');
  assert.equal(f.queued.length, 1);
  assert.notEqual(f.queued[0].body.jobKey, body.jobKey);
});

test('analysis lease leaves a fresh unfinished legacy job pending', async (t) => {
  const f = resolverFixture(t);
  const body = jobBody().body;
  await reserveAnalysisJob({ ...body, computedAs: body.actorAccountId });
  f.db.prepare('UPDATE product_jobs SET status = ?, active_issue_key = NULL, updated_at = ?')
    .run('pending-evidence', new Date(Date.now() - 899000).toISOString());
  assert.equal((await f.invoke()).state, 'pending');
  assert.equal(f.queued.length, 0);
});

test('analysis lease never abandons a delivery that progresses before the conditional update', async (t) => {
  const f = resolverFixture(t);
  const body = jobBody().body;
  await reserveAnalysisJob({ ...body, computedAs: body.actorAccountId });
  f.db.prepare('UPDATE product_jobs SET updated_at = ?').run(new Date(Date.now() - 900001).toISOString());
  const prepare = sql.prepare;
  let raced = false;
  t.mock.method(sql, 'prepare', (statement) => {
    if (!raced && statement.startsWith('UPDATE product_jobs')) {
      raced = true;
      f.db.prepare('UPDATE product_jobs SET status = ?, updated_at = ?').run('pending-evidence', new Date().toISOString());
    }
    return prepare(statement);
  });
  assert.equal((await f.invoke()).state, 'pending');
  assert.equal(raced, true);
  assert.equal(f.db.prepare('SELECT status FROM product_jobs').get().status, 'pending-evidence');
  assert.equal(f.queued.length, 0);
});

test('a resumed ranked delivery renews its lease before status reads and manual admissions', async (t) => {
  const now = Date.parse('2026-11-18T12:00:00Z');
  t.mock.timers.enable({ apis: ['Date'], now });
  const f = resolverFixture(t);
  const body = jobBody({ issueVersion: createdIssueEvent.issue.fields.created }).body;
  await reserveAnalysisJob({ ...body, computedAs: body.actorAccountId });
  f.db.prepare('UPDATE product_jobs SET status = ?, updated_at = ?')
    .run('ranked', new Date(now - 900001).toISOString());
  f.db.prepare('INSERT INTO product_snapshots (job_key, evidence_json, ranking_inputs_json, ranking_version) VALUES (?, ?, ?, ?)')
    .run(body.jobKey, JSON.stringify(explainEvidence), '[]', 'rank-v5');
  let calls = 0;
  let observedStatus;
  let admission;
  let twin;
  const deps = explanationDeps(sqlStore, async () => {
    calls += 1;
    if (calls === 1) twin = await consumeAnalysisJobWith(deps, { body });
    return { choices: [{ message: { content: '{"summary":"Resolver evidence","sourceIds":["E1"]}' } }] };
  });
  deps.readIssue = async () => {
    observedStatus = await sqlStore.loadLatestJobStatus(body, body.issueId);
    admission = await f.invoke();
    return readOk();
  };
  const result = await consumeAnalysisJobWith(deps, { body });
  assert.equal(observedStatus, 'ranked');
  assert.equal(admission.state, 'pending');
  assert.equal(f.queued.length, 0);
  assert.equal(result.status, 'AVAILABLE');
  assert.equal(twin._retry, true);
  await consumeAnalysisJobWith(deps, { body });
  assert.equal(calls, 1);
});

test('ownership lost during model discovery prevents the actual model request', async (t) => {
  const f = enqueueFixture(t);
  let calls = 0;
  const deps = fakeDeps(sqlStore, readOk, {
    collectEvidence: async () => ({ evidence: explainEvidence, rankingInputs: [], truncated: false }),
    rank: () => explainRanking,
    explain: (input) => explainCandidates({
      ...input,
      listFn: async () => {
        f.db.prepare('UPDATE product_jobs SET attempt_key = ?').run('replacement');
        return { models: [{ model: 'claude-haiku-4-5-20251001', status: 'active' }] };
      },
      chatFn: async () => {
        calls += 1;
        return { choices: [{ message: { content: '{"summary":"Resolver evidence","sourceIds":["E1"]}' } }] };
      },
    }),
  });
  const result = await consumeAnalysisJobWith(deps, jobBody());
  assert.equal(calls, 0);
  assert.equal(result.outcome, 'skipped');
  assert.equal(f.db.prepare('SELECT COUNT(*) AS count FROM product_explanations WHERE explanation_json IS NOT NULL').get().count, 0);
});

for (const phase of ['readIssue', 'collectEvidence', 'rank', 'explain']) {
  test(`a delivery that loses ownership during ${phase} stops before subsequent writes or model calls`, async (t) => {
    const f = enqueueFixture(t);
    const body = jobBody().body;
    let calls = 0;
    let expectedRow;
    const loseLease = () => {
      f.db.prepare('UPDATE product_jobs SET attempt_key = ?').run('new-delivery');
      expectedRow = f.db.prepare('SELECT * FROM product_jobs').get();
    };
    const deps = fakeDeps(sqlStore, readOk, {
      collectEvidence: async () => ({ evidence: explainEvidence, rankingInputs: [], truncated: false }),
      rank: () => explainRanking,
      explain: async () => { calls += 1; return { status: 'AVAILABLE' }; },
    });
    const runPhase = deps[phase];
    deps[phase] = async (...args) => {
      const result = await runPhase(...args);
      loseLease();
      return result;
    };
    const result = await consumeAnalysisJobWith(deps, { body });
    assert.equal(result.outcome, 'skipped');
    assert.equal(calls, phase === 'explain' ? 1 : 0);
    assert.deepEqual(f.db.prepare('SELECT * FROM product_jobs').get(), expectedRow);
    assert.equal(f.db.prepare('SELECT COUNT(*) AS count FROM product_explanations WHERE explanation_json IS NOT NULL').get().count, 0);
    if (['readIssue', 'collectEvidence'].includes(phase)) {
      assert.equal(f.db.prepare('SELECT COUNT(*) AS count FROM product_snapshots').get().count, 0);
    }
  });
}

test('abandonment cannot fail a replacement attempt even when its timestamp and status match the stale read', async (t) => {
  const f = enqueueFixture(t);
  const body = jobBody().body;
  await reserveAnalysisJob({ ...body, computedAs: body.actorAccountId });
  f.db.prepare('UPDATE product_jobs SET updated_at = ?, attempt_key = ?')
    .run(new Date(Date.now() - 900001).toISOString(), 'old-delivery');
  const prepare = sql.prepare;
  let raced = false;
  t.mock.method(sql, 'prepare', (statement) => {
    if (!raced && statement.startsWith('UPDATE product_jobs')) {
      raced = true;
      f.db.prepare('UPDATE product_jobs SET attempt_key = ?').run('replacement');
    }
    return prepare(statement);
  });
  assert.equal(await sqlStore.loadLatestJobStatus(body, body.issueId), 'received');
  assert.equal(raced, true);
});

test('an issue-created event retries an unpublished manual reservation rejected by the budget', async (t) => {
  const f = resolverFixture(t);
  f.db.prepare('INSERT INTO product_analysis_budget VALUES (?, ?, ?)')
    .run('install-1', Math.floor(Date.now() / 3600000), 20);
  const prepare = sql.prepare;
  const entered = Promise.withResolvers();
  const released = Promise.withResolvers();
  t.mock.method(sql, 'prepare', (statement) => {
    const prepared = prepare(statement);
    if (!statement.includes('INSERT INTO product_analysis_budget')) return prepared;
    return { bindParams: (...params) => ({ execute: async () => {
      entered.resolve();
      await released.promise;
      return prepared.bindParams(...params).execute();
    } }) };
  });
  const manual = f.invoke();
  await entered.promise;
  let eventResult;
  try {
    eventResult = await onIssueCreatedWith({ enqueue: enqueueAnalysisJob }, createdIssueEvent, createdIssueContext);
  } finally {
    released.resolve();
  }
  assert.equal((await manual).state, 'limit');
  assert.equal(eventResult._retry, true);
  assert.equal(eventResult.retryOptions.retryReason, InvocationErrorCode.FUNCTION_RETRY_REQUEST);
  assert.equal(f.queued.length, 0);
  const retryEvent = { ...createdIssueEvent, retryContext: { retryCount: 1 } };
  const published = await onIssueCreatedWith({ enqueue: enqueueAnalysisJob }, retryEvent, createdIssueContext);
  assert.equal(published.queueJobId, 'queue-1');
  const duplicate = await onIssueCreatedWith({ enqueue: enqueueAnalysisJob }, retryEvent, createdIssueContext);
  assert.equal(duplicate._retry, undefined);
  assert.equal(f.queued.length, 1);
});

test('manual analysis refuses admission 21, excludes events, isolates installations and resets next hour', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-18T12:15:00Z') });
  const f = resolverFixture(t);
  await enqueueAnalysisJob(createdIssueEvent, createdIssueContext);
  for (let i = 0; i < 20; i += 1) assert.equal((await f.invoke({}, String(20000 + i))).state, 'pending');
  const denied = await f.invoke({}, '30000');
  assert.equal(denied.state, 'limit');
  assert.equal(denied.message, 'Analysis limit reached for this hour; try again later');
  assert.equal(f.queued.length, 21);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS count FROM product_jobs WHERE issue_id = ?').get('30000').count, 0);
  assert.equal((await f.invoke({}, '30000', 'install-2')).state, 'pending');
  t.mock.timers.setTime(Date.parse('2026-11-18T13:00:00Z'));
  assert.equal((await f.invoke({}, '30000')).state, 'pending');
});

test('concurrent manual admissions never publish more than twenty jobs in an installation hour', async (t) => {
  const f = resolverFixture(t);
  const results = await Promise.all(Array.from({ length: 40 }, (_, i) => f.invoke({}, String(20000 + i))));
  assert.equal(results.filter(({ state }) => state === 'pending').length, 20);
  assert.equal(results.filter(({ state }) => state === 'limit').length, 20);
  assert.equal(f.queued.length, 20);
  assert.equal(f.db.prepare('SELECT admissions FROM product_analysis_budget').get().admissions, 20);
});

test('the Forge consumer boundary never exposes raw provider errors to platform logs', async (t) => {
  const f = resolverFixture(t);
  await f.invoke();
  t.mock.method(api, 'asUser', () => ({ requestJira: async () => {
    throw Object.assign(new Error('provider rejected service-user:long-opaque-account-id'), { status: 503 });
  } }));
  await assert.rejects(consumeAnalysisJob(f.queued[0]), { message: 'Error:HTTP_503' });
});

test('analyseOwner rejects an unreadable issue before reserving or enqueueing', async (t) => {
  const f = resolverFixture(t, { noAccess: true });
  assert.equal((await f.invoke()).state, 'no-access');
  assert.equal(f.queued.length, 0);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS count FROM product_jobs').get().count, 0);
});

test('analysis admission permits only one active version per issue across click and event races', async (t) => {
  const f = resolverFixture(t, { changedVersion: true });
  await Promise.all([f.invoke(), onIssueCreatedWith({ enqueue: enqueueAnalysisJob }, createdIssueEvent, createdIssueContext), f.invoke()]);
  assert.equal(f.queued.length, 1);
  assert.equal((await f.invoke()).state, 'pending');
  assert.equal(f.queued.length, 1);
  await consumeAnalysisJobWith(fakeDeps(sqlStore, readOk), f.queued[0]);
  await f.invoke();
  assert.equal(f.queued.length, 2);
  assert.equal(f.queued[1].body.issueVersion, '2026-11-18T00:01:00.000Z');
});

test('analysis enqueue rejection releases its reservation so the event retry can publish', async (t) => {
  const f = enqueueFixture(t);
  const push = t.mock.method(Queue.prototype, 'push', async () => { throw new Error('queue down'); });
  await assert.rejects(enqueueAnalysisJob(createdIssueEvent, createdIssueContext), /queue down/);
  push.mock.restore();
  await enqueueAnalysisJob(createdIssueEvent, createdIssueContext);
  assert.equal(f.queued.length, 1);
});

test('a failed analysis is terminal for the same issue version but releases the issue admission slot', async (t) => {
  const f = enqueueFixture(t);
  await enqueueAnalysisJob(createdIssueEvent, createdIssueContext);
  await consumeAnalysisJobWith(fakeDeps(sqlStore, readOk), { ...f.queued[0], retryContext: { retryCount: 3 } });
  await enqueueAnalysisJob(createdIssueEvent, createdIssueContext);
  assert.equal(f.queued.length, 1);
  await enqueueAnalysisJob({ ...createdIssueEvent, issue: { ...createdIssueEvent.issue,
    fields: { updated: '2026-11-18T00:01:00.000Z' } } }, createdIssueContext);
  assert.equal(f.queued.length, 2);
});

test('enqueue, consumer and explanation logs omit full actor and creator IDs and raw bodies', async (t) => {
  const f = enqueueFixture(t);
  const creator = 'service-user:long-opaque-account-id';
  await enqueueAnalysisJob({ ...createdIssueEvent, atlassianId: viewerAccountId }, createdIssueContext);
  const sourceIds = ['resolved-issue:KORCA-3:1001', `pr:pr-1@KORCA-3#${creator}`];
  const store = fakeStore();
  const deps = fakeDeps(store, readOk, {
    collectEvidence: async () => ({ evidence: [{ id: sourceIds[0], key: 'KORCA-3', resolverAccountId: viewerAccountId }], rankingInputs: [], truncated: false }),
    collectPrContext: async () => ({ prContext: { status: 'ok', pulls: [{ author: { kind: 'atlassian', accountId: creator } }] },
      rankingInputs: [{ kind: 'pr-author', evidenceId: sourceIds[1], accountId: creator, issueKey: 'KORCA-3' }], reason: `creator ${creator}` }),
    rank: () => ({ rankingVersion: 'rank-v5', status: 'recommend', candidates: [{ accountId: viewerAccountId, score: 1, reasons: [] }] }),
    explain: async () => ({ status: 'AVAILABLE', sourceIds,
      boundTo: { rankingVersion: 'rank-v5', candidateAccountIds: [viewerAccountId, creator] }, reason: `actor ${viewerAccountId}` }),
    log: (tag, details) => f.logs.push([tag, details]),
  });
  await consumeAnalysisJobWith(deps, jobBody({ actorAccountId: viewerAccountId }));
  await consumeAnalysisJobWith(deps, { ...jobBody({ issueVersion: 'v2', actorAccountId: viewerAccountId }), retryContext: { retryCount: 3 } });
  await consumeAnalysisJobWith(deps, { body: { actorAccountId: creator, privateBody: 'DO_NOT_LOG' } });
  await onIssueCreatedWith({ enqueue: async () => { throw Object.assign(new Error(`queue failure for ${creator}`), { status: 503 }); } }, createdIssueEvent, createdIssueContext);
  for (const [, details] of f.logs) {
    assert.ok(!JSON.stringify(details).includes(creator));
    assert.doesNotMatch(JSON.stringify(details), /\d{6}:[0-9a-f-]{36}|557058:[A-Za-z0-9-]{2,}/i);
    assert.ok(!JSON.stringify(details).includes('DO_NOT_LOG'));
  }
  const explanationLog = f.logs.find(([tag]) => tag === 'KORCA_EXPLAIN')[1];
  assert.equal(explanationLog.sourceIds, undefined);
  assert.deepEqual(explanationLog.citations, { resolvedIssues: 1, prs: 1, docs: 0 });
  assert.equal(f.logs.find(([tag]) => tag === 'KORCA_JOB_ENQUEUED')[1].computedAs, viewerAccountId.slice(0, 8));
});

function enqueueFixture(t) {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE product_jobs (
    job_key TEXT PRIMARY KEY, installation_id TEXT, cloud_id TEXT, issue_id TEXT,
    issue_version TEXT, computed_as TEXT, status TEXT, created_at TEXT, updated_at TEXT,
    error_message TEXT, active_issue_key TEXT UNIQUE, attempt_key TEXT, published INTEGER NOT NULL DEFAULT 0,
    lease_revision INTEGER NOT NULL DEFAULT 0
  )`);
  db.exec(`CREATE TABLE product_analysis_budget (
    installation_id TEXT, hour_bucket INTEGER, admissions INTEGER NOT NULL,
    PRIMARY KEY (installation_id, hour_bucket)
  );
  CREATE TABLE product_snapshots (
    job_key TEXT PRIMARY KEY, issue_id TEXT, computed_as TEXT, evidence_json TEXT,
    ranking_inputs_json TEXT, ranking_version TEXT, collected_at TEXT, truncated INTEGER,
    freshness_version TEXT, pr_context_json TEXT
  );
  CREATE TABLE product_explanations (
    job_key TEXT PRIMARY KEY, issue_key TEXT, explanation_json TEXT, owner_token TEXT, reserved_at INTEGER
  );
  CREATE TABLE korca_settings (
    installation_id TEXT PRIMARY KEY, settings_json TEXT NOT NULL, updated_by TEXT NOT NULL, updated_at TEXT NOT NULL
  )`);
  db.function('IF', (condition, yes, no) => condition ? yes : no);
  t.after(() => db.close());
  sql.prepare ||= sql.default.prepare;
  api.asUser ||= api.default.asUser;
  t.mock.method(migrationRunner, 'run', async () => []);
  t.mock.method(sql, 'prepare', (statement) => ({ bindParams: (...params) => ({ execute: async () => {
    const query = db.prepare(statement.replace('ON DUPLICATE KEY UPDATE', 'ON CONFLICT DO UPDATE SET'));
    if (statement.trim().startsWith('SELECT')) return { rows: query.all(...params) };
    const table = statement.match(/(?:INSERT INTO|UPDATE|DELETE FROM)\s+(\w+)/)[1];
    const before = JSON.stringify(db.prepare(`SELECT * FROM ${table}`).all());
    const changed = query.run(...params).changes;
    const after = JSON.stringify(db.prepare(`SELECT * FROM ${table}`).all());
    return { rows: { affectedRows: before === after ? 0 : changed } };
  } }) }));
  const queued = [];
  t.mock.method(Queue.prototype, 'push', async (event) => { queued.push(event); return { jobId: `queue-${queued.length}` }; });
  const logs = [];
  t.mock.method(console, 'log', (tag, details) => logs.push([tag, JSON.parse(details)]));
  return { db, queued, logs };
}

test('trigger: an enqueue failure returns the platform retry request and the retry publishes once', async (t) => {
  const f = enqueueFixture(t);
  const push = t.mock.method(Queue.prototype, 'push', async () => { throw new Error('queue down'); });
  const result = await onIssueCreatedWith({ enqueue: enqueueAnalysisJob }, createdIssueEvent, createdIssueContext);
  assert.deepEqual(result, {
    _retry: true,
    retryOptions: {
      retryAfter: 60,
      retryReason: InvocationErrorCode.FUNCTION_RETRY_REQUEST,
      retryData: { stage: 'enqueue-analysis-job', error: 'Error' },
    },
  });
  push.mock.restore();
  const retryEvent = { ...createdIssueEvent, retryContext: { retryCount: 1 } };
  const published = await onIssueCreatedWith({ enqueue: enqueueAnalysisJob }, retryEvent, createdIssueContext);
  assert.equal(published.queueJobId, 'queue-1');
  await onIssueCreatedWith({ enqueue: enqueueAnalysisJob }, retryEvent, createdIssueContext);
  assert.equal(f.queued.length, 1);
});

test('trigger: a created issue enqueues the trusted analysis job and returns only its receipt', async (t) => {
  enqueueFixture(t);
  const queued = [];
  t.mock.method(Queue.prototype, 'push', async (event) => {
    queued.push(event);
    return { jobId: 'queue-job-1' };
  });
  const result = await onIssueCreatedWith({ enqueue: enqueueAnalysisJob }, createdIssueEvent, createdIssueContext);
  assert.deepEqual(queued, [{ body: {
    jobKey: 'install-1|10073|2026-11-18T00:00:00.000Z',
    installationId: 'install-1',
    cloudId: 'db611a1d-b15d-4341-9942-2d055642efca',
    issueId: '10073',
    issueVersion: '2026-11-18T00:00:00.000Z',
    actorAccountId: 'event-actor',
  } }]);
  assert.deepEqual(result, {
    jobKey: 'install-1|10073|2026-11-18T00:00:00.000Z',
    queueJobId: 'queue-job-1',
  });
});

test('trigger: auto-analyse off enqueues nothing for a created issue (ADR-027)', async (t) => {
  const f = enqueueFixture(t);
  f.db.prepare('INSERT INTO korca_settings (installation_id, settings_json, updated_by, updated_at) VALUES (?, ?, ?, ?)')
    .run('install-1', JSON.stringify({ autoAnalyseEnabled: false }), 'admin-1', '2026-11-19T00:00:00Z');
  const result = await onIssueCreatedWith({ enqueue: enqueueAnalysisJob }, createdIssueEvent, createdIssueContext);
  assert.equal(f.queued.length, 0);
  assert.deepEqual(result, { skipped: 'auto-analyse-off' });
  assert.ok(f.logs.some(([tag, details]) => tag === 'KORCA_JOB_SKIPPED' && details.reason === 'auto-analyse-off'));
});

test('trigger: the manual panel path still enqueues when auto-analyse is off', async (t) => {
  const f = enqueueFixture(t);
  f.db.prepare('INSERT INTO korca_settings (installation_id, settings_json, updated_by, updated_at) VALUES (?, ?, ?, ?)')
    .run('install-1', JSON.stringify({ autoAnalyseEnabled: false }), 'admin-1', '2026-11-19T00:00:00Z');
  const result = await enqueueAnalysisJob(createdIssueEvent, createdIssueContext, { manual: true });
  assert.equal(f.queued.length, 1);
  assert.ok(result.queueJobId);
});

test('trigger: a settings read failure enqueues nothing (fail closed, never defaults)', async (t) => {
  const f = enqueueFixture(t);
  f.db.exec('DROP TABLE korca_settings');
  const result = await onIssueCreatedWith({ enqueue: enqueueAnalysisJob }, createdIssueEvent, createdIssueContext);
  assert.equal(f.queued.length, 0);
  assert.deepEqual(result, { skipped: 'settings-unavailable' });
  assert.ok(f.logs.some(([tag, details]) => tag === 'KORCA_JOB_SKIPPED' && details.reason === 'settings-unavailable'));
  assert.ok(f.logs.some(([tag, details]) => tag === 'KORCA_SETTINGS_READ' && details.code === 'read-failed'));
});

test('consumer: a settings read failure collects Jira evidence only (fail closed)', async (t) => {
  const store = fakeStore();
  let prCalls = 0;
  let docCalls = 0;
  const deps = fakeDeps(store, readOk, {
    loadSettings: async () => unavailableSettings(),
    collectPrContext: async () => { prCalls += 1; return { prContext: { status: 'ok', pulls: [] }, rankingInputs: [] }; },
    collectDocContext: async () => { docCalls += 1; return { rankingInputs: [], pages: 0, source: null, reason: null, truncated: false }; },
  });
  const result = await consumeAnalysisJobWith(deps, jobBody());
  assert.equal(result.outcome, 'explained');
  assert.equal(prCalls, 0);
  assert.equal(docCalls, 0);
});
