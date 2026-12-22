#!/usr/bin/env node
// Jira seed runner: creates real multi-account history from fixtures.json,
// acting as operator-controlled persona accounts (each request uses one
// persona's own API token). Default mode is a DRY RUN that only resolves
// accountIds and prints the planned operations; `--apply` performs the writes.
//
// Usage:
//   node seed.mjs [--env <path>] [--site <url>] [--project <KEY>] [--only H01,H02] [--apply]
//
// Safety rules: never print, log or write a token or email; run requests
// sequentially; stop an issue on HTTP 403 with a clear permission message.

import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SLOTS,
  adfParagraph,
  deferredFrom,
  describeEnv,
  extractText,
  issueFields,
  markCompletedSteps,
  parseEnv,
  planIssue,
  selectDoneTransition,
  summaryLine,
} from './seed-plan.mjs';

const SEED_DIR = dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const args = {
    envPath: '.env.seed',
    site: 'https://korca.atlassian.net',
    project: 'KORCA',
    only: null,
    apply: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--apply') args.apply = true;
    else if (arg === '--env' || arg === '--site' || arg === '--project' || arg === '--only') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) throw new Error(`Missing value for ${arg}`);
      i += 1;
      if (arg === '--env') args.envPath = value;
      else if (arg === '--site') args.site = value.replace(/\/$/, '');
      else if (arg === '--project') args.project = value;
      else args.only = new Set(value.split(',').map((s) => s.trim()).filter(Boolean));
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return args;
}

// Basic auth header from one persona's credentials. The encoded value carries
// the token, so it must never be logged.
function authHeader(creds) {
  return `Basic ${Buffer.from(`${creds.email}:${creds.token}`).toString('base64')}`;
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

// Sequential fetch with bounded 429 handling: honour Retry-After (fall back to
// 5 s), at most 5 tries. Returns the final response for the caller to judge.
async function request(auth, url, options = {}) {
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    const response = await fetch(url, {
      method: options.method || 'GET',
      headers: {
        Authorization: auth,
        Accept: 'application/json',
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: options.body ? JSON.stringify(options.body) : undefined,
    });
    if (response.status !== 429) return response;
    if (attempt === 5) return response;
    const retryAfter = Number(response.headers.get('Retry-After'));
    await sleep((Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : 5) * 1000);
  }
  throw new Error('unreachable');
}

function permissionMessage(slot, project) {
  return `HTTP 403: slot ${slot} may lack Browse, Create or Transition permission in ${project}`;
}

// Read the current state of an existing seeded issue for idempotency checks.
async function readIssueState(auth, site, key) {
  const detail = await request(auth, `${site}/rest/api/3/issue/${key}?fields=assignee,status`);
  if (!detail.ok) throw new Error(`reading ${key} failed: HTTP ${detail.status}`);
  const detailJson = await detail.json();
  const commentsRes = await request(auth, `${site}/rest/api/3/issue/${key}/comment`);
  if (!commentsRes.ok) throw new Error(`reading ${key} comments failed: HTTP ${commentsRes.status}`);
  const commentsJson = await commentsRes.json();
  return {
    exists: true,
    assigneeAccountId: detailJson.fields?.assignee?.accountId || null,
    statusCategoryKey: detailJson.fields?.status?.statusCategory?.key || null,
    commentTexts: (commentsJson.comments || []).map((c) => extractText(c.body)),
  };
}

// Execute one planned issue sequentially. On HTTP 403 the issue is stopped:
// the failing step is `failed` with a permission message and the remaining
// steps are `skipped`.
async function executeIssue(plan, fixture, personas, authFor, args) {
  const steps = plan.steps.map((s) => ({ ...s, startedAt: null, finishedAt: null }));
  const result = {
    fixtureId: fixture.id,
    key: null,
    url: null,
    slots: {
      reporter: fixture.reporter_actor,
      assignee: fixture.assignee_actor,
      reviewer: fixture.reviewer_actor,
    },
    accountIds: {
      reporter: personas[fixture.reporter_actor]?.accountId || null,
      assignee: personas[fixture.assignee_actor]?.accountId || null,
      reviewer: personas[fixture.reviewer_actor]?.accountId || null,
    },
    steps,
    startedAt: new Date().toISOString(),
    finishedAt: null,
  };
  const stepByName = (name) => steps.find((s) => s.step === name);
  let stopped = false;
  let stopReason = null;

  // Idempotency: find an existing issue by its seed label and skip completed steps.
  if (stepByName('create').status === 'planned') {
    const search = await request(authFor(fixture.reporter_actor), `${args.site}/rest/api/3/search/jql`, {
      method: 'POST',
      body: {
        jql: `project = ${args.project} AND labels = korca-seed-${fixture.id}`,
        fields: ['key'],
        maxResults: 1,
      },
    });
    if (!search.ok) {
      stepByName('create').status = 'failed';
      stepByName('create').reason = search.status === 403
        ? permissionMessage(fixture.reporter_actor, args.project)
        : `idempotency search failed: HTTP ${search.status}`;
      stopped = true;
      stopReason = stepByName('create').reason;
    } else {
      const found = (await search.json()).issues?.[0]?.key || null;
      if (found) {
        const state = await readIssueState(authFor(fixture.reporter_actor), args.site, found);
        const targetAssignee = result.accountIds.assignee;
        Object.assign(plan, markCompletedSteps(plan, { ...state, targetAssigneeAccountId: targetAssignee }));
        plan.steps.forEach((s, i) => Object.assign(steps[i], s));
        result.key = found;
        result.url = `${args.site}/browse/${found}`;
      }
    }
  }

  const runStep = async (name, slot, action) => {
    const step = stepByName(name);
    if (step.status !== 'planned') return;
    if (stopped) {
      step.status = 'skipped';
      step.reason = `stopped: ${stopReason}`;
      return;
    }
    step.startedAt = new Date().toISOString();
    try {
      const response = await action();
      if (response.ok) {
        step.status = 'done';
      } else if (response.status === 403) {
        step.status = 'failed';
        step.reason = permissionMessage(slot, args.project);
        stopped = true;
        stopReason = step.reason;
      } else {
        step.status = 'failed';
        step.reason = `HTTP ${response.status}`;
      }
    } catch (error) {
      step.status = 'failed';
      step.reason = error.message;
    }
    step.finishedAt = new Date().toISOString();
  };

  // 1. Create as the reporter persona.
  await runStep('create', fixture.reporter_actor, async () => {
    const response = await request(authFor(fixture.reporter_actor), `${args.site}/rest/api/3/issue`, {
      method: 'POST',
      body: issueFields(fixture, args.project),
    });
    if (response.ok) {
      const created = await response.json();
      result.key = created.key;
      result.url = `${args.site}/browse/${created.key}`;
    }
    return response;
  });
  if (!result.key) {
    // Without a created or reused issue none of the later steps can run.
    stopped = true;
    stopReason = stopReason || 'issue was not created';
  }

  // 2. Assign to the assignee persona (done by the reporter, who created it).
  await runStep('assign', fixture.assignee_actor, () => request(
    authFor(fixture.reporter_actor),
    `${args.site}/rest/api/3/issue/${result.key}/assignee`,
    { method: 'PUT', body: { accountId: result.accountIds.assignee } },
  ));

  // 3a. Resolution comment as the assignee persona.
  await runStep('resolveComment', fixture.assignee_actor, () => request(
    authFor(fixture.assignee_actor),
    `${args.site}/rest/api/3/issue/${result.key}/comment`,
    { method: 'POST', body: { body: adfParagraph(plan.resolutionComment) } },
  ));

  // 3b. Done transition as the assignee persona (changelog actor = resolver).
  await runStep('transition', fixture.assignee_actor, async () => {
    const transitionsRes = await request(
      authFor(fixture.assignee_actor),
      `${args.site}/rest/api/3/issue/${result.key}/transitions`,
    );
    if (!transitionsRes.ok) return transitionsRes;
    const done = selectDoneTransition((await transitionsRes.json()).transitions);
    if (!done) {
      throw new Error('no transition to a done status is available');
    }
    return request(
      authFor(fixture.assignee_actor),
      `${args.site}/rest/api/3/issue/${result.key}/transitions`,
      { method: 'POST', body: { transition: { id: done.id } } },
    );
  });

  // 4. Review comment as the reviewer persona.
  await runStep('review', fixture.reviewer_actor, () => request(
    authFor(fixture.reviewer_actor),
    `${args.site}/rest/api/3/issue/${result.key}/comment`,
    { method: 'POST', body: { body: adfParagraph(plan.reviewComment) } },
  ));

  for (const step of steps) {
    if (step.status === 'planned' && (step.step !== 'link' || stopped)) {
      step.status = 'skipped';
      step.reason = `stopped: ${stopReason || 'a previous step failed'}`;
    }
  }
  result.finishedAt = new Date().toISOString();
  return result;
}

async function latestIssueKeys(args) {
  const files = (await readdir(join(SEED_DIR, 'runs'))).filter((name) => /^seed-run-.*\.json$/.test(name)).sort().reverse();
  for (const file of files) {
    const record = JSON.parse(await readFile(join(SEED_DIR, 'runs', file), 'utf8'));
    if (record.mode === 'apply' && record.site === args.site && record.project === args.project) {
      return Object.fromEntries(Object.entries(record.issues).filter(([, issue]) => issue.key).map(([id, issue]) => [id, issue.key]));
    }
  }
  return {};
}

async function executeLinks(result, args, authFor, issueKeys) {
  const links = result.steps.filter((step) => step.step === 'link' && step.status === 'planned');
  if (!links.length) return;
  if (!result.key) {
    for (const step of links) Object.assign(step, { status: 'skipped', reason: 'issue was not created' });
    return;
  }
  const auth = authFor(result.slots.reporter);
  let stopped = false;
  for (const step of links) {
    if (stopped) {
      Object.assign(step, { status: 'skipped', reason: 'stopped after link permission failure' });
      continue;
    }
    step.startedAt = new Date().toISOString();
    try {
      if (!issueKeys[step.targetRef]) {
        const search = await request(auth, `${args.site}/rest/api/3/search/jql`, {
          method: 'POST', body: { jql: `project = ${args.project} AND labels = korca-seed-${step.targetRef}`, fields: ['key'], maxResults: 1 },
        });
        if (!search.ok) throw new Error(`link target search failed: HTTP ${search.status}`);
        issueKeys[step.targetRef] = (await search.json()).issues?.[0]?.key;
      }
      const targetKey = issueKeys[step.targetRef];
      if (!targetKey) throw new Error(`no seeded issue found for ${step.targetRef}`);
      const detail = await request(auth, `${args.site}/rest/api/3/issue/${result.key}?fields=issuelinks`);
      if (!detail.ok) throw new Error(`link read failed: HTTP ${detail.status}`);
      const issueLinks = (await detail.json()).fields?.issuelinks || [];
      const checked = markCompletedSteps({ steps: [step], markers: {} }, { issueLinks, issueKeys });
      if (checked.steps[0].status === 'done') {
        Object.assign(step, checked.steps[0], { created: false });
        continue;
      }
      const types = await request(auth, `${args.site}/rest/api/3/issueLinkType`);
      if (!types.ok) throw new Error(`link type read failed: HTTP ${types.status}`);
      const type = (await types.json()).issueLinkTypes?.find((item) => item.name === step.typeName);
      if (!type || (step.typeName === 'Duplicate' && type.outward.toLowerCase() !== 'duplicates')) {
        throw new Error(`required link type ${step.typeName} is unavailable`);
      }
      const response = await request(auth, `${args.site}/rest/api/3/issueLink`, {
        method: 'POST', body: { type: { id: type.id }, inwardIssue: { key: result.key }, outwardIssue: { key: targetKey } },
      });
      if (!response.ok) throw new Error(`link create failed: HTTP ${response.status}`);
      step.created = true;
      const verify = await request(auth, `${args.site}/rest/api/3/issue/${result.key}?fields=issuelinks`);
      if (!verify.ok) throw new Error(`link verification failed: HTTP ${verify.status}`);
      const verified = markCompletedSteps({ steps: [step], markers: {} }, {
        issueKeys, issueLinks: (await verify.json()).fields?.issuelinks || [],
      });
      if (verified.steps[0].status !== 'done') throw new Error('created link has unexpected direction or is not visible');
      step.status = 'done';
    } catch (error) {
      step.status = 'failed';
      step.reason = error.message;
      stopped = /HTTP 403/.test(error.message);
    } finally {
      step.finishedAt = new Date().toISOString();
    }
  }
  result.finishedAt = new Date().toISOString();
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const envText = await readFile(args.envPath, 'utf8').catch(() => null);
  if (envText === null) {
    console.error(`Env file not found: ${args.envPath}`);
    process.exit(1);
  }
  const env = parseEnv(envText);
  const envSummary = describeEnv(env);

  // Resolve each mapped persona's accountId and verify its token (dry run does
  // exactly this and nothing else).
  const personas = {};
  const slotReport = {};
  for (const slot of SLOTS) {
    const info = envSummary[slot];
    if (info.status !== 'OK') {
      slotReport[slot] = { status: 'SKIPPED', reason: info.reason };
      console.log(`Slot ${slot}: SKIPPED (${info.reason})`);
      continue;
    }
    const response = await request(authHeader(env.credentials[info.persona]), `${args.site}/rest/api/3/myself`);
    if (response.ok) {
      const me = await response.json();
      personas[slot] = { accountId: me.accountId, name: info.persona };
      slotReport[slot] = { status: 'OK', accountId: me.accountId };
      console.log(`Slot ${slot}: OK (account ${me.accountId.slice(0, 8)})`);
    } else {
      slotReport[slot] = { status: 'SKIPPED', reason: `token check failed: HTTP ${response.status}` };
      console.log(`Slot ${slot}: SKIPPED (token check failed: HTTP ${response.status})`);
    }
  }

  const fixtures = JSON.parse(await readFile(join(SEED_DIR, 'fixtures.json'), 'utf8'));
  const knownIds = new Set(fixtures.historical_issues.map((i) => i.id));
  if (args.only) {
    for (const id of args.only) {
      if (!knownIds.has(id)) {
        console.error(`Unknown fixture ID in --only: ${id}`);
        process.exit(1);
      }
    }
  }
  const selected = args.only
    ? fixtures.historical_issues.filter((i) => args.only.has(i.id))
    : fixtures.historical_issues;

  const availableSlots = Object.fromEntries(
    SLOTS.map((slot) => [slot, slotReport[slot].status === 'OK']),
  );
  const authFor = (slot) => authHeader(env.credentials[personas[slot].name]);

  const issues = {};
  for (const fixture of selected) {
    const plan = planIssue(fixture, availableSlots);
    // eslint-disable-next-line no-await-in-loop -- requests must run sequentially
    const result = args.apply
      ? await executeIssue(plan, fixture, personas, authFor, args)
      : {
        fixtureId: fixture.id,
        key: null,
        url: null,
        slots: {
          reporter: fixture.reporter_actor,
          assignee: fixture.assignee_actor,
          reviewer: fixture.reviewer_actor,
        },
        accountIds: {
          reporter: personas[fixture.reporter_actor]?.accountId || null,
          assignee: personas[fixture.assignee_actor]?.accountId || null,
          reviewer: personas[fixture.reviewer_actor]?.accountId || null,
        },
        steps: plan.steps,
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
      };
    issues[fixture.id] = result;
    console.log(summaryLine(result));
  }

  if (args.apply) {
    const issueKeys = { ...await latestIssueKeys(args), ...Object.fromEntries(Object.entries(issues).filter(([, issue]) => issue.key).map(([id, issue]) => [id, issue.key])) };
    for (const result of Object.values(issues)) {
      await executeLinks(result, args, authFor, issueKeys);
      if (result.steps.some((step) => step.step === 'link')) console.log(summaryLine(result));
    }
  }
  const linksCreated = Object.values(issues).flatMap((issue) => issue.steps).filter((step) => step.step === 'link' && step.created).length;
  const runRecord = {
    linksCreated,
    startedAt: new Date().toISOString(),
    mode: args.apply ? 'apply' : 'dry-run',
    site: args.site,
    project: args.project,
    envFile: basename(args.envPath),
    slots: slotReport,
    issues,
    deferred: deferredFrom(fixtures),
  };
  await mkdir(join(SEED_DIR, 'runs'), { recursive: true });
  const runPath = join(SEED_DIR, 'runs', `seed-run-${runRecord.startedAt.replace(/[:.]/g, '-')}.json`);
  await writeFile(runPath, `${JSON.stringify(runRecord, null, 2)}\n`, 'utf8');
  console.log(`Run record: ${runPath}`);
  console.log(`Links created: ${linksCreated}`);
  if (Object.values(issues).some((issue) => issue.steps.some((step) => step.status === 'failed'))) process.exitCode = 1;
  console.log(`Deferred: Confluence ${runRecord.deferred.confluenceDocuments.join(',')}; `
    + `PRs ${runRecord.deferred.pullRequests.join(',')}; `
    + `evaluation cases ${runRecord.deferred.evaluationCases.join(',')}; team-transfer scenario`);
}

main().catch((error) => {
  console.error(`Seed run failed: ${error.message}`);
  process.exit(1);
});
