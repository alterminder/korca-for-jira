// Seed 25 synthetic Confluence SOPs/runbooks (confluence-fixtures.json) into space
// KORCADOCS, each page created AS its author persona. Second contributors add a
// "Review notes" section via a version-incrementing PUT as that persona.
// Idempotent: space and pages are looked up by key/title before creating.
// Never prints tokens or emails. Usage: node seed-confluence.mjs
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const SITE = 'https://korca.atlassian.net';
const env = Object.fromEntries(readFileSync('.env.seed', 'utf8').split('\n')
  .filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).trim()]));
const basic = (slot) => {
  const name = env[`SLOT_${slot}`];
  return 'Basic ' + Buffer.from(`${env[`${name}_EMAIL`]}:${env[`${name}_TOKEN`]}`).toString('base64');
};
const auth = Object.fromEntries(['A', 'B', 'C', 'D', 'E'].map((s) => [s, basic(s)]));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function req(slot, method, path, body) {
  const res = await fetch(SITE + path, {
    method,
    headers: { Authorization: auth[slot], Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) {
    const snippet = text.replace(/\s+/g, ' ').slice(0, 200);
    const err = new Error(`${method} ${path.split('?')[0]} -> ${res.status}: ${snippet}`);
    err.status = res.status;
    throw err;
  }
  return text ? JSON.parse(text) : {};
}

const accountIds = {};
async function accountId(slot) {
  if (!accountIds[slot]) accountIds[slot] = (await req(slot, 'GET', '/rest/api/3/myself')).accountId;
  return accountIds[slot];
}

const fixtures = JSON.parse(readFileSync(join(here, 'confluence-fixtures.json'), 'utf8'));
const SPACE = fixtures.space;
const FOOTER = fixtures.footer;
const REVIEW_HEADING = '<h2>Review notes</h2>';
const errors = [];

async function ensureSpace() {
  const found = await req(SPACE.adminSlot, 'GET', `/wiki/api/v2/spaces?keys=${SPACE.key}`);
  if (found.results?.length) return { id: found.results[0].id, created: false };
  try {
    const created = await req(SPACE.adminSlot, 'POST', '/wiki/api/v2/spaces', {
      key: SPACE.key, name: SPACE.name,
      description: { value: 'Synthetic Korca demo documentation. All content is fictional.', representation: 'plain' },
    });
    return { id: created.id, created: true, via: 'v2' };
  } catch (e) {
    if (![400, 404, 405].includes(e.status)) throw e;
    const created = await req(SPACE.adminSlot, 'POST', '/wiki/rest/api/space', { key: SPACE.key, name: SPACE.name });
    return { id: String(created.id), created: true, via: 'v1' };
  }
}

async function ensurePermissions() {
  for (const slot of ['A', 'B', 'C', 'D', 'E']) {
    if (slot === SPACE.adminSlot) continue;
    const id = await accountId(slot);
    for (const key of ['read', 'administer']) {
      try {
        await req(SPACE.adminSlot, 'POST', `/wiki/rest/api/space/${SPACE.key}/permission`, {
          subject: { type: 'user', identifier: id }, operation: { key, target: 'space' },
        });
      } catch (e) {
        if (e.status !== 400) errors.push({ step: 'permission', slot, operation: key, error: e.message });
      }
    }
  }
}

async function findPage(slot, spaceId, title) {
  const res = await req(slot, 'GET', `/wiki/api/v2/spaces/${spaceId}/pages?title=${encodeURIComponent(title)}&body-format=storage&limit=5`);
  return (res.results || []).find((p) => p.title === title) || null;
}

async function ensureLabels(slot, pageId, topics) {
  const want = [...fixtures.labels, ...topics.map((t) => `korca-topic-${t}`)];
  const existing = await req(slot, 'GET', `/wiki/rest/api/content/${pageId}/label`);
  const have = new Set((existing.results || []).map((l) => l.name));
  const missing = want.filter((l) => !have.has(l));
  if (missing.length) {
    await req(slot, 'POST', `/wiki/rest/api/content/${pageId}/label`, missing.map((name) => ({ prefix: 'global', name })));
  }
  return want;
}

async function contributorEdit(page, existing) {
  const slot = page.contributorSlot;
  if (existing.body?.storage?.value?.includes(REVIEW_HEADING)) return 'already-present';
  const full = await req(slot, 'GET', `/wiki/api/v2/pages/${existing.id}?body-format=storage`);
  const body = full.body?.storage?.value || '';
  const section = `${REVIEW_HEADING}<p>${page.contributorNote}</p>`;
  const newBody = body.includes(FOOTER) ? body.replace(FOOTER, section + FOOTER) : body + section;
  await req(slot, 'PUT', `/wiki/api/v2/pages/${existing.id}`, {
    id: existing.id, status: 'current', title: page.title, spaceId: String(existing.spaceId),
    body: { representation: 'storage', value: newBody },
    version: { number: full.version.number + 1, message: 'Add review notes (synthetic Korca seed)' },
  });
  return 'applied';
}

const space = await ensureSpace();
console.log(`space ${SPACE.key} id=${space.id} created=${space.created}${space.via ? ` via=${space.via}` : ''}`);
if (space.created) await ensurePermissions();

const results = [];
for (const page of fixtures.pages) {
  const row = { fixtureId: page.id, title: page.title, kind: page.kind, topics: page.topics, authorSlot: page.authorSlot, contributorSlots: page.contributorSlot ? [page.contributorSlot] : [] };
  try {
    let existing = await findPage(page.authorSlot, space.id, page.title);
    if (existing) {
      row.action = 'reused';
    } else {
      existing = await req(page.authorSlot, 'POST', '/wiki/api/v2/pages', {
        spaceId: String(space.id), status: 'current', title: page.title,
        body: { representation: 'storage', value: page.body + FOOTER },
      });
      row.action = 'created';
      await sleep(200);
    }
    row.pageId = existing.id;
    row.url = existing._links?.webui ? `${SITE}/wiki${existing._links.webui}` : `${SITE}/wiki/spaces/${SPACE.key}/pages/${existing.id}`;
    row.labels = await ensureLabels(page.authorSlot, existing.id, page.topics);
    if (page.contributorSlot) {
      row.contributorEdit = await contributorEdit(page, existing);
      await sleep(200);
    }
    row.version = (await req(page.authorSlot, 'GET', `/wiki/api/v2/pages/${existing.id}`)).version?.number;
  } catch (e) {
    row.action = row.action || 'failed';
    row.error = e.message;
    errors.push({ page: page.id, error: e.message });
  }
  results.push(row);
  console.log(page.id, row.action, row.pageId || '-', page.kind, `author=${page.authorSlot}`, row.error || '');
}

const by = (key) => results.reduce((acc, r) => { const k = r[key]; acc[k] = (acc[k] || 0) + 1; return acc; }, {});
const record = {
  at: new Date().toISOString(),
  dataset_id: fixtures.dataset_id,
  space: { key: SPACE.key, name: SPACE.name, id: space.id, created: space.created, url: `${SITE}/wiki/spaces/${SPACE.key}` },
  totals: { pages: results.length, ok: results.filter((r) => !r.error).length, byKind: by('kind'), byAuthorSlot: by('authorSlot'), byAction: by('action'), contributorEdits: results.filter((r) => r.contributorEdit === 'applied').length },
  pages: results,
  errors,
};
mkdirSync(join(here, 'runs'), { recursive: true });
const file = join(here, 'runs', `seed-confluence-${record.at.replace(/[:.]/g, '-')}.json`);
writeFileSync(file, JSON.stringify(record, null, 2));
console.log('run record:', file);
console.log('totals:', JSON.stringify(record.totals));
if (errors.length) { console.log('ERRORS:', errors.length); process.exitCode = 1; }