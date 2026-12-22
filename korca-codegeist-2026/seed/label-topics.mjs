#!/usr/bin/env node
// Data-only fix: add `korca-topic-<slug>` labels to the seeded HISTORY issues
// (H01-H24, contrast T1-T3 history, benchmark v1 history) so the expertise map
// discovers real topics and joins with the Confluence SOP labels. Evaluation
// issues are never touched. Acts as slot D (admin). Default is a dry run;
// `--apply` performs the writes. Idempotent: existing labels are left in place.
//
// Usage:
//   node label-topics.mjs [--env <path>] [--site <url>] [--apply]
//
// Safety rules: never print, log or write a token or email; requests run
// sequentially with bounded 429 handling.

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from './seed-plan.mjs';

const SEED_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = dirname(SEED_DIR);
const RUNS_DIR = join(SEED_DIR, 'runs');

function parseArgs(argv) {
  const args = {
    envPath: '.env.seed',
    site: 'https://korca.atlassian.net',
    apply: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--apply') args.apply = true;
    else if (arg === '--env' || arg === '--site') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) throw new Error(`Missing value for ${arg}`);
      i += 1;
      if (arg === '--env') args.envPath = value;
      else args.site = value.replace(/\/$/, '');
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return args;
}

const readJson = async (path) => JSON.parse(await readFile(path, 'utf8'));

async function latestRun(prefix) {
  const { readdir } = await import('node:fs/promises');
  const names = (await readdir(RUNS_DIR)).filter((n) => n.startsWith(prefix) && n.endsWith('.json')).sort();
  if (!names.length) throw new Error(`no run records matching ${prefix} in seed/runs`);
  return { file: join('seed', 'runs', names[names.length - 1]), data: await readJson(join(RUNS_DIR, names[names.length - 1])) };
}

// Basic auth header; the encoded value carries the token and must never be logged.
function authHeader(creds) {
  return `Basic ${Buffer.from(`${creds.email}:${creds.token}`).toString('base64')}`;
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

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

// Build the fixture -> {key, topic} plan for HISTORY issues only, plus the set
// of evaluation keys that must never be labelled.
async function buildPlan() {
  const fixtures = await readJson(join(SEED_DIR, 'fixtures.json'));
  const contrast = await readJson(join(SEED_DIR, 'contrast-fixtures.json'));
  const confluence = await readJson(join(SEED_DIR, 'confluence-fixtures.json'));
  const benchmark = await readJson(join(ROOT, 'bench', 'benchmark-v1.json'));
  const historyRun = await latestRun('seed-run-');
  const contrastRun = await latestRun('seed-contrast-');
  const benchRun = await readJson(join(ROOT, 'bench', 'seed-run.json'));

  // Exact topic slugs used by the Confluence labels (korca-topic-<topic>).
  const confluenceTopics = new Set(confluence.pages.flatMap((p) => p.topics || []));

  const entries = [];
  const missing = [];
  const evalKeys = new Set();

  const push = (fixtureId, key, topic, source) => {
    if (!key) {
      missing.push({ fixtureId, topic, source });
      return;
    }
    // Topics with docs must use the exact Confluence slug; the fixture topic
    // strings already are those slugs, so a membership check is sufficient.
    const slug = topic;
    entries.push({ fixtureId, key, topic, slug, label: `korca-topic-${slug}`, hasDoc: confluenceTopics.has(topic), source });
  };

  for (const issue of fixtures.historical_issues) {
    push(issue.id, historyRun.data.issues?.[issue.id]?.key, issue.topic, historyRun.file);
  }
  for (const id of Object.keys(historyRun.data.issues || {})) {
    if (id.startsWith('E')) evalKeys.add(historyRun.data.issues[id].key);
  }

  const contrastById = new Map(contrastRun.data.history.map((h) => [h.label, h]));
  for (const topic of contrast.topics) {
    topic.history.forEach((summary, i) => {
      const label = `korca-contrast-${topic.id}-${i + 1}`;
      push(`${topic.id}-${i + 1}`, contrastById.get(label)?.key, topic.topic, contrastRun.file);
    });
  }
  for (const e of contrastRun.data.eval || []) evalKeys.add(e.key);

  const benchTopics = new Map(benchmark.topics.map((t) => [t.id, t]));
  for (const h of benchRun.history || []) {
    if (!benchTopics.has(h.topicId)) throw new Error(`bench run history has unknown topic ${h.topicId}`);
    push(`bench-${h.topicId}-${h.index}`, h.key, h.topicId, 'bench/seed-run.json');
  }
  for (const e of benchRun.eval || []) evalKeys.add(e.key);

  const seen = new Set();
  for (const entry of entries) {
    if (evalKeys.has(entry.key)) throw new Error(`refusing to label evaluation issue ${entry.key}`);
    if (seen.has(entry.key)) throw new Error(`duplicate key in plan: ${entry.key}`);
    seen.add(entry.key);
  }

  return { entries, missing, evalKeyCount: evalKeys.size, sources: [historyRun.file, contrastRun.file, 'bench/seed-run.json'] };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const parsed = parseEnv(await readFile(args.envPath, 'utf8'));
  const persona = parsed.slots.D;
  const creds = persona ? parsed.credentials[persona] : null;
  if (!creds?.email || !creds?.token) throw new Error('slot D credentials are missing from the env file');
  const auth = authHeader(creds);

  const plan = await buildPlan();
  console.log(`mode: ${args.apply ? 'apply' : 'dry-run'} | slot D | history issues: ${plan.entries.length} | eval keys excluded: ${plan.evalKeyCount}`);
  for (const m of plan.missing) console.log(`MISSING KEY MAPPING: ${m.fixtureId} (topic ${m.topic})`);

  const results = [];
  for (const entry of plan.entries) {
    const record = { key: entry.key, fixtureId: entry.fixtureId, topic: entry.topic, label: entry.label, hasDoc: entry.hasDoc };
    if (!args.apply) {
      record.action = 'planned';
      results.push(record);
      console.log(`plan ${entry.key} ${entry.fixtureId} +${entry.label}`);
      continue;
    }
    const current = await request(auth, `${args.site}/rest/api/3/issue/${entry.key}?fields=labels`);
    if (!current.ok) throw new Error(`reading ${entry.key} failed: HTTP ${current.status}`);
    const labels = (await current.json()).fields?.labels || [];
    if (labels.includes(entry.label)) {
      record.action = 'already-present';
      results.push(record);
      console.log(`skip ${entry.key} ${entry.fixtureId} ${entry.label} (already present)`);
      continue;
    }
    const update = await request(auth, `${args.site}/rest/api/3/issue/${entry.key}`, {
      method: 'PUT',
      body: { update: { labels: [{ add: entry.label }] } },
    });
    if (update.status !== 204) {
      const text = await update.text();
      throw new Error(`labelling ${entry.key} failed: HTTP ${update.status} ${text.slice(0, 300)}`);
    }
    record.action = 'added';
    results.push(record);
    console.log(`add  ${entry.key} ${entry.fixtureId} +${entry.label}`);
  }

  const perTopic = {};
  for (const r of results) perTopic[r.topic] = (perTopic[r.topic] || 0) + 1;

  const at = new Date().toISOString();
  const runRecord = {
    at,
    mode: args.apply ? 'apply' : 'dry-run',
    site: args.site,
    slot: 'D',
    sources: plan.sources,
    totals: { issues: results.length, added: results.filter((r) => r.action === 'added').length, alreadyPresent: results.filter((r) => r.action === 'already-present').length, planned: results.filter((r) => r.action === 'planned').length },
    perTopic,
    missingKeyMappings: plan.missing,
    issues: results,
  };
  await mkdir(RUNS_DIR, { recursive: true });
  const runPath = join(RUNS_DIR, `label-topics-${at.replace(/[:.]/g, '-')}.json`);
  await writeFile(runPath, `${JSON.stringify(runRecord, null, 2)}\n`);
  console.log(`per-topic counts: ${JSON.stringify(perTopic)}`);
  console.log(`run record: ${runPath}`);
}

main().catch((error) => {
  console.error(`label-topics failed: ${error.message}`);
  process.exit(1);
});