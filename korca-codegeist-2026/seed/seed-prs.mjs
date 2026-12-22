// Seed Bitbucket pull requests for the Korca demo (ADR-024), acting as each persona.
// One PR per historical issue authored by its resolver slot, plus one PR by the
// reviewer slot on cross-team / ambiguous-owner fixtures. Idempotent: an existing
// branch or PR is reused. Never prints tokens or emails.
//
// Usage: node seed-prs.mjs [--apply] [--env /path/.env.seed]
import { readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const apply = args.includes('--apply');
const envPath = args.includes('--env') ? args[args.indexOf('--env') + 1] : '.env.seed';
const API = 'https://api.bitbucket.org/2.0/repositories/korca/atlassian-repo';

const env = Object.fromEntries(readFileSync(envPath, 'utf8').split('\n')
  .filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).trim()]));

// Slot -> Bitbucket credentials. Slot D (the admin) uses BITBUCKET_*; others use <NAME>_BB_TOKEN.
function credsFor(slot) {
  const name = env[`SLOT_${slot}`];
  if (!name) return null;
  const email = env[`${name}_EMAIL`];
  const token = env[`${name}_BB_TOKEN`] || (env.BITBUCKET_EMAIL === email ? env.BITBUCKET_TOKEN : undefined);
  return email && token ? 'Basic ' + Buffer.from(`${email}:${token}`).toString('base64') : null;
}

export function planPrs(fixtures) {
  const plans = [];
  for (const h of fixtures.historical_issues) {
    plans.push({ fixtureId: h.id, slot: h.assignee_actor, role: 'resolver', summary: h.summary });
    const cross = (h.scenarios || []).some((s) => ['cross_team', 'ambiguous_owner'].includes(s));
    if (cross && h.reviewer_actor && h.reviewer_actor !== h.assignee_actor) {
      plans.push({ fixtureId: h.id, slot: h.reviewer_actor, role: 'reviewer-contribution', summary: h.summary });
    }
  }
  return plans;
}

function slug(text) {
  return text.replace(/\[Korca synthetic seed\]\s*/i, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
}

async function bb(auth, path, options = {}) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const res = await fetch(API + path, { ...options, headers: { Authorization: auth, Accept: 'application/json', ...(options.headers || {}) } });
    if (res.status !== 429) return res;
    await new Promise((r) => setTimeout(r, 1000 * Number(res.headers.get('retry-after') || 5)));
  }
  throw new Error('rate limited');
}

async function main() {
  const fixtures = JSON.parse(readFileSync(join(here, 'fixtures.json'), 'utf8'));
  const runs = readdirSync(join(here, 'runs')).filter((f) => f.startsWith('seed-run-')).sort();
  const latest = JSON.parse(readFileSync(join(here, 'runs', runs.at(-1)), 'utf8'));
  const keyOf = (id) => latest.issues[id]?.key;
  const results = [];
  for (const plan of planPrs(fixtures)) {
    const key = keyOf(plan.fixtureId);
    const auth = credsFor(plan.slot);
    const branch = `${key}-${plan.role === 'resolver' ? 'fix' : 'assist'}-${slug(plan.summary)}`;
    const title = `${key} ${plan.role === 'resolver' ? 'Fix' : 'Assist'}: ${plan.summary.replace(/\[Korca synthetic seed\]\s*/i, '')}`;
    const row = { fixtureId: plan.fixtureId, key, slot: plan.slot, role: plan.role, branch, status: 'planned' };
    if (!key || !auth) { row.status = `skipped: ${!key ? 'no Jira key' : 'no credentials'}`; results.push(row); continue; }
    if (apply) {
      const existing = await (await bb(auth, `/pullrequests?q=${encodeURIComponent(`source.branch.name="${branch}"`)}&state=OPEN&state=MERGED`)).json();
      if (existing.values?.length) {
        row.status = 'exists'; row.pr = existing.values[0].id;
      } else {
        const form = new FormData();
        form.append('message', `${key} ${plan.role}: synthetic evidence for ${plan.fixtureId}`);
        form.append('branch', branch);
        form.append('parents', 'main');
        form.append(`seed-evidence/${plan.fixtureId.toLowerCase()}-${plan.slot.toLowerCase()}.md`,
          `# ${title}\n\nSynthetic evidence fixture (${plan.fixtureId}, ${plan.role}) for ${key}. Not a production change.\n`);
        const commit = await bb(auth, '/src', { method: 'POST', body: form });
        if (!commit.ok) { row.status = `failed commit ${commit.status}`; results.push(row); console.log(plan.fixtureId, key, plan.slot, row.status); continue; }
        const pr = await bb(auth, '/pullrequests', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title, description: `Synthetic evidence for ${key} (${plan.fixtureId}).`,
            source: { branch: { name: branch } }, destination: { branch: { name: 'main' } } }),
        });
        const body = await pr.json();
        row.status = pr.ok ? 'created' : `failed pr ${pr.status}`;
        row.pr = body.id; row.authorAccountId = String(body.author?.account_id || '').slice(0, 8);
      }
    }
    results.push(row);
    console.log(plan.fixtureId, key, plan.slot, plan.role, row.status, row.pr ?? '');
  }
  if (apply) {
    mkdirSync(join(here, 'runs'), { recursive: true });
    const out = join(here, 'runs', `seed-prs-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
    writeFileSync(out, JSON.stringify({ at: new Date().toISOString(), repo: 'korca/atlassian-repo', results }, null, 2));
    console.log('Run record:', out);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main().catch((e) => { console.error(e.message); process.exit(1); });
