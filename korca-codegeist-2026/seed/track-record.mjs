#!/usr/bin/env node
// Track-record runner: creates the NEW issues planned in
// runs/track-record-plan.json and later resolves each one as its designated
// fixer persona (the plan is written before any creation or analysis, so the
// fixer choice is auditable and never derived from a Korca suggestion).
// Reuses the seed tooling's persona handling (seed-plan.mjs); each request
// uses one persona's own API token. Default mode is a DRY RUN.
//
// Usage:
//   node track-record.mjs --phase create  [--apply]   # create + assign
//   node track-record.mjs --phase resolve [--apply]   # comment + Done as fixer
//   options: --env <path> --site <url> --project <KEY> --only TR01,TR02
//            --gap <ms>  (pause between Done transitions, default 30000)
//
// Safety rules: never print, log or write a token, email or account name;
// run requests sequentially; slot letters only in output and run records.

import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SLOTS, adfParagraph, extractText, parseEnv, selectDoneTransition } from './seed-plan.mjs';

const SEED_DIR = dirname(fileURLToPath(import.meta.url));
const RUNS_DIR = join(SEED_DIR, 'runs');

function parseArgs(argv) {
  const args = {
    envPath: '.env.seed',
    site: 'https://korca.atlassian.net',
    project: 'KORCA',
    planPath: join(RUNS_DIR, 'track-record-plan.json'),
    phase: null,
    only: null,
    gapMs: 30000,
    apply: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--apply') args.apply = true;
    else if (['--env', '--site', '--project', '--plan', '--phase', '--only', '--gap'].includes(arg)) {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) throw new Error(`Missing value for ${arg}`);
      i += 1;
      if (arg === '--env') args.envPath = value;
      else if (arg === '--site') args.site = value.replace(/\/$/, '');
      else if (arg === '--project') args.project = value;
      else if (arg === '--plan') args.planPath = resolve(value);
      else if (arg === '--phase') args.phase = value;
      else if (arg === '--gap') args.gapMs = Number(value);
      else args.only = new Set(value.split(',').map((s) => s.trim()).filter(Boolean));
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!['create', 'resolve'].includes(args.phase)) throw new Error('--phase must be create or resolve');
  if (!Number.isFinite(args.gapMs) || args.gapMs < 0) throw new Error('--gap must be a non-negative number of ms');
  return args;
}

// Basic auth header from one persona's credentials; never logged.
function authHeader(creds) {
  return `Basic ${Buffer.from(`${creds.email}:${creds.token}`).toString('base64')}`;
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

// Sequential fetch with bounded 429 handling (same policy as seed.mjs).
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

const labelsFor = (issue) => [`korca-topic-${issue.topic}`, 'korca-track-record', `korca-track-${issue.id}`];

const resolutionComment = (issue) => `Synthetic track-record fixture ${issue.id}: verified the diagnosis in the test scenario `
  + 'and applied the chosen fix. This is simulated resolution evidence, not proof of production expertise.';

async function findExisting(auth, args, issue) {
  const search = await request(auth, `${args.site}/rest/api/3/search/jql`, {
    method: 'POST',
    body: {
      jql: `project = ${args.project} AND labels = korca-track-${issue.id}`,
      fields: ['key'],
      maxResults: 1,
    },
  });
  if (!search.ok) throw new Error(`idempotency search failed: HTTP ${search.status}`);
  return (await search.json()).issues?.[0]?.key || null;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const plan = JSON.parse(await readFile(args.planPath, 'utf8'));
  const env = parseEnv(await readFile(args.envPath, 'utf8'));

  // Verify every persona token; output carries slot letters only.
  const personas = {};
  const slotReport = {};
  for (const slot of SLOTS) {
    const name = env.slots[slot];
    const creds = name ? env.credentials[name] : null;
    if (!creds?.email || !creds?.token) {
      slotReport[slot] = 'SKIPPED (credentials incomplete)';
      console.log(`Slot ${slot}: SKIPPED (credentials incomplete)`);
      continue;
    }
    const response = await request(authHeader(creds), `${args.site}/rest/api/3/myself`);
    if (response.ok) {
      personas[slot] = { accountId: (await response.json()).accountId, creds };
      slotReport[slot] = 'OK';
      console.log(`Slot ${slot}: OK`);
    } else {
      slotReport[slot] = `SKIPPED (token check HTTP ${response.status})`;
      console.log(`Slot ${slot}: SKIPPED (token check HTTP ${response.status})`);
    }
  }
  const authFor = (slot) => {
    if (!personas[slot]) throw new Error(`slot ${slot} is not available`);
    return authHeader(personas[slot].creds);
  };

  const selected = plan.issues.filter((issue) => !args.only || args.only.has(issue.id));
  const results = [];
  let lastTransitionAt = 0;

  for (const issue of selected) {
    const result = {
      id: issue.id,
      topic: issue.topic,
      fixerSlot: issue.fixerSlot,
      reporterSlot: issue.reporterSlot,
      key: null,
      url: null,
      steps: [],
    };
    const step = (name, slot, status, reason) => {
      result.steps.push({ step: name, slot, status, ...(reason ? { reason } : {}), at: new Date().toISOString() });
    };
    try {
      const reporterAuth = authFor(issue.reporterSlot);
      result.key = await findExisting(reporterAuth, args, issue);
      if (result.key) result.url = `${args.site}/browse/${result.key}`;

      if (args.phase === 'create') {
        if (!args.apply) {
          step('create', issue.reporterSlot, 'planned');
          step('assign', issue.reporterSlot, 'planned');
        } else if (result.key) {
          step('create', issue.reporterSlot, 'done', 'existing issue reused');
        } else {
          const created = await request(reporterAuth, `${args.site}/rest/api/3/issue`, {
            method: 'POST',
            body: {
              fields: {
                project: { key: args.project },
                summary: issue.title,
                description: adfParagraph(issue.description),
                issuetype: { name: 'Task' },
                labels: labelsFor(issue),
              },
            },
          });
          if (!created.ok) throw new Error(`create failed: HTTP ${created.status}`);
          result.key = (await created.json()).key;
          result.url = `${args.site}/browse/${result.key}`;
          step('create', issue.reporterSlot, 'done');
          const assigned = await request(reporterAuth, `${args.site}/rest/api/3/issue/${result.key}/assignee`, {
            method: 'PUT',
            body: { accountId: personas[issue.fixerSlot].accountId },
          });
          if (!assigned.ok) throw new Error(`assign failed: HTTP ${assigned.status}`);
          step('assign', issue.reporterSlot, 'done');
        }
      } else {
        // resolve: the fixer persona authors the comment and the Done transition.
        if (!result.key) throw new Error('no existing issue found; run --phase create first');
        const fixerAuth = authFor(issue.fixerSlot);
        const detail = await request(fixerAuth, `${args.site}/rest/api/3/issue/${result.key}?fields=status`);
        if (!detail.ok) throw new Error(`read failed: HTTP ${detail.status}`);
        const alreadyDone = (await detail.json()).fields?.status?.statusCategory?.key === 'done';
        const commentsRes = await request(fixerAuth, `${args.site}/rest/api/3/issue/${result.key}/comment`);
        if (!commentsRes.ok) throw new Error(`comment read failed: HTTP ${commentsRes.status}`);
        const marker = `Synthetic track-record fixture ${issue.id}`;
        const hasComment = (await commentsRes.json()).comments?.some((c) => extractText(c.body).includes(marker));
        if (!args.apply) {
          step('resolveComment', issue.fixerSlot, alreadyDone || hasComment ? 'done' : 'planned');
          step('transition', issue.fixerSlot, alreadyDone ? 'done' : 'planned');
        } else {
          if (hasComment) {
            step('resolveComment', issue.fixerSlot, 'done', 'comment already present');
          } else {
            const commented = await request(fixerAuth, `${args.site}/rest/api/3/issue/${result.key}/comment`, {
              method: 'POST',
              body: { body: adfParagraph(resolutionComment(issue)) },
            });
            if (!commented.ok) throw new Error(`comment failed: HTTP ${commented.status}`);
            step('resolveComment', issue.fixerSlot, 'done');
          }
          if (alreadyDone) {
            step('transition', issue.fixerSlot, 'done', 'issue already in the done category');
          } else {
            // Keep about 30 s between Done transitions so outcome events arrive spaced out.
            const waitMs = args.gapMs - (Date.now() - lastTransitionAt);
            if (lastTransitionAt && waitMs > 0) await sleep(waitMs);
            const transitionsRes = await request(fixerAuth, `${args.site}/rest/api/3/issue/${result.key}/transitions`);
            if (!transitionsRes.ok) throw new Error(`transitions read failed: HTTP ${transitionsRes.status}`);
            const done = selectDoneTransition((await transitionsRes.json()).transitions);
            if (!done) throw new Error('no transition to a done status is available');
            const moved = await request(fixerAuth, `${args.site}/rest/api/3/issue/${result.key}/transitions`, {
              method: 'POST',
              body: { transition: { id: done.id } },
            });
            if (!moved.ok) throw new Error(`transition failed: HTTP ${moved.status}`);
            lastTransitionAt = Date.now();
            step('transition', issue.fixerSlot, 'done');
          }
        }
      }
    } catch (error) {
      step(args.phase === 'create' ? 'create' : 'resolve', args.phase === 'create' ? issue.reporterSlot : issue.fixerSlot, 'failed', error.message);
    }
    results.push(result);
    console.log(`${issue.id} ${result.key || '(no key)'} fixer=${issue.fixerSlot} ${result.steps.map((s) => `${s.step}=${s.status}`).join(' ')}`);
  }

  if (args.apply) {
    const at = new Date().toISOString();
    const runRecord = {
      at,
      phase: args.phase,
      mode: 'apply',
      site: args.site,
      project: args.project,
      envFile: basename(args.envPath),
      planFile: relative(join(SEED_DIR, '..'), args.planPath),
      slots: slotReport,
      gapMs: args.phase === 'resolve' ? args.gapMs : undefined,
      issues: results,
    };
    await mkdir(RUNS_DIR, { recursive: true });
    const runPath = join(RUNS_DIR, `track-record-run-${at.replace(/[:.]/g, '-')}.json`);
    await writeFile(runPath, `${JSON.stringify(runRecord, null, 2)}\n`, 'utf8');
    console.log(`Run record: ${runPath}`);
  }
  if (results.some((r) => r.steps.some((s) => s.status === 'failed'))) process.exitCode = 1;
}

main().catch((error) => {
  console.error(`track-record run failed: ${error.message}`);
  process.exit(1);
});