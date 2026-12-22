import { areaMatchKey, matchAreaName, normaliseAreaName } from './settings.js';
import { areaLlm } from './llmAreas.js';

export { mapNamesWithLlm } from './llmAreas.js';

export const OTHER_AREA = 'Other';

export function validateAreaReply(reply, areaList) {
  const text = normaliseAreaName(typeof reply === 'string' ? reply : '');
  if (!text) return null;
  if (areaMatchKey(text) === 'other') return OTHER_AREA;
  return matchAreaName(text, areaList);
}

function majorityName(namesPerIssue, areaList = null) {
  const counts = new Map();
  const spelling = new Map();
  for (const names of namesPerIssue) {
    const seen = new Set();
    for (const name of names) {
      const key = areaMatchKey(name);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      counts.set(key, (counts.get(key) || 0) + 1);
      if (!spelling.has(key)) spelling.set(key, name);
    }
  }
  let best = null;
  for (const [key, count] of [...counts.entries()].sort((a, b) => (
    b[1] - a[1] || a[0].localeCompare(b[0], 'en') || a[0].localeCompare(b[0])
  ))) {
    if (count > 0) { best = key; break; }
  }
  if (!best) return null;
  return (areaList && matchAreaName(spelling.get(best), areaList)) || spelling.get(best);
}

export function deriveTopicArea(items, areaList = null) {
  const perIssue = new Map();
  for (const item of items || []) {
    if (!item || !item.key || (item.kind && item.kind !== 'resolved-issue')) continue;
    const entry = perIssue.get(item.key) || { labels: [], components: [] };
    const labels = Array.isArray(item.areaLabels) ? item.areaLabels : [];
    const components = Array.isArray(item.components) ? item.components
      : (typeof item.components === 'string' ? [item.components]
        : (item.component ? [item.component] : []));
    for (const label of labels) {
      const name = normaliseAreaName(label);
      if (name) entry.labels.push(name);
    }
    for (const component of components) {
      const name = normaliseAreaName(component);
      if (name) entry.components.push(name);
    }
    perIssue.set(item.key, entry);
  }
  const label = majorityName([...perIssue.values()].map((entry) => entry.labels), areaList);
  if (label) return { area: label, method: 'label' };
  const component = majorityName([...perIssue.values()].map((entry) => entry.components), areaList);
  if (component) return { area: component, method: 'component' };
  return { area: null, method: null };
}

export async function attachRowAreas(rows, ctx, time, { store, llm = (...args) => areaLlm.map(...args) } = {}) {
  if (!ctx || !rows.length) return;
  const needName = [];
  for (const row of rows) {
    const local = deriveTopicArea(row.evidence || [], ctx.list);
    row.area = local.area;
    row.areaMethod = local.method;
    if (!row.area) needName.push(row.topic);
  }
  if (!needName.length) return;
  const names = [...new Set(needName.filter(Boolean))];
  ctx.cache = await time('area-cache', () => store.loadAreaMappings({
    installationId: ctx.installationId, topicNames: names, listHash: ctx.listHash,
  }).catch(() => new Map()));
  const missing = names.filter((name) => !ctx.cache.has(String(name).toLowerCase()));
  if (missing.length) {
    const fresh = [];
    await time('area-llm', () => llm(missing, ctx.list, {
      now: Date.now,
      onMapped: (name, area, computedAs) => {
        ctx.cache.set(String(name).toLowerCase(), area);
        fresh.push({ topicName: name, area, computedAs });
      },
    }).catch(() => ({ attempted: 0 })));
    if (fresh.length) {
      await time('area-save', () => store.saveAreaMappings({
        installationId: ctx.installationId, listHash: ctx.listHash, mappings: fresh,
      }).catch(() => ({ written: 0 })));
    }
  }
  for (const row of rows) {
    if (row.area) continue;
    const cached = ctx.cache.get(String(row.topic).toLowerCase()) || null;
    row.llmArea = (cached && (matchAreaName(cached, ctx.list) || (areaMatchKey(cached) === 'other' ? OTHER_AREA : null))) || null;
    row.area = row.llmArea || OTHER_AREA;
    row.areaMethod = row.llmArea ? 'llm' : 'other';
  }
}
