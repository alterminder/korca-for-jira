import { TRACK_RECORD_ISSUE_CAP } from './outcomes.js';
import { parseWebUrl } from './links.js';

export function riskRank(row) {
  if (!row || row.status === 'unavailable') return 0;
  if (row.risk === 'single-expert') return 4;
  if (row.risk === 'concentrated') return 3;
  if (!row.experts || !row.experts.length) return 1;
  return 2;
}

export function needsAttention(row) {
  return Boolean(row) && row.status !== 'unavailable'
    && (row.risk === 'single-expert' || row.risk === 'concentrated');
}

export function compareTopicsByUrgency(a, b) {
  return (riskRank(b) - riskRank(a))
    || ((a.busFactor || 0) - (b.busFactor || 0))
    || (a.topic < b.topic ? -1 : a.topic > b.topic ? 1 : 0);
}

export const HOT_FRAGILE_MIN_RECENT = 3;

export function keyPerson(topics) {
  const rows = (topics || []).filter((row) => row && row.status !== 'unavailable');
  const tally = new Map();
  const entryFor = (accountId) => {
    let entry = tally.get(accountId);
    if (!entry) {
      entry = { accountId, only: 0, topConcentrated: 0, backupTopics: 0 };
      tally.set(accountId, entry);
    }
    return entry;
  };
  for (const row of rows) {
    const experts = row.experts || [];
    const top = experts[0];
    if (!top || !top.accountId) continue;
    if (row.busFactor === 1) {
      entryFor(top.accountId).only += 1;
    } else {
      if (row.risk === 'concentrated') entryFor(top.accountId).topConcentrated += 1;
      for (const expert of experts.slice(1)) {
        if (expert && expert.accountId) entryFor(expert.accountId).backupTopics += 1;
      }
    }
  }
  let best = null;
  for (const entry of tally.values()) {
    if (!best
      || entry.only > best.only
      || (entry.only === best.only && entry.topConcentrated > best.topConcentrated)
      || (entry.only === best.only && entry.topConcentrated === best.topConcentrated
        && entry.backupTopics < best.backupTopics)
      || (entry.only === best.only && entry.topConcentrated === best.topConcentrated
        && entry.backupTopics === best.backupTopics && entry.accountId < best.accountId)) {
      best = entry;
    }
  }
  if (!best || best.only === 0) return null;
  return { accountId: best.accountId, only: best.only, backed: best.backupTopics };
}

export function summariseMap(topics, trackRecord) {
  const available = (topics || []).filter((row) => row && row.status !== 'unavailable');
  const evidenced = available.filter((row) => Array.isArray(row.experts) && row.experts.length > 0);
  const single = evidenced.filter((row) => row.risk === 'single-expert').length;
  const concentrated = evidenced.filter((row) => row.risk === 'concentrated').length;
  const atRisk = single + concentrated;
  const hot = evidenced.filter((row) => needsAttention(row)
    && Number(row.recentIssues) >= HOT_FRAGILE_MIN_RECENT).length;

  const key = keyPerson(evidenced);
  let keyDisplayName = null;
  if (key) {
    for (const row of evidenced) {
      const match = (row.experts || []).find((expert) => expert?.accountId === key.accountId && expert.displayName);
      if (match) { keyDisplayName = match.displayName; break; }
    }
  }

  const total = trackRecord && trackRecord.total ? trackRecord.total : 0;
  const trackValue = total ? `${Math.round((trackRecord.top1 / total) * 100)}%` : '\u2014';
  const trackSubline = total
    ? `#1 suggestion resolved ${trackRecord.top1} of ${total} issue${total === 1 ? '' : 's'} \u00b7 top 3: ${trackRecord.top3} of ${total}`
      + (trackRecord.capped ? ` (latest ${TRACK_RECORD_ISSUE_CAP})` : '')
    : 'No resolved issues analysed yet';

  return {
    trackRecord: { value: trackValue, subline: trackSubline },
    atRisk: {
      value: `${atRisk} of ${evidenced.length} topics`,
      subline: `${hot} hot \u00b7 ${HOT_FRAGILE_MIN_RECENT}+ new in 30 days`,
      count: atRisk,
      total: evidenced.length,
      hot,
      single,
      concentrated,
    },
    keyPerson: {
      accountId: key ? key.accountId : null,
      displayName: keyDisplayName,
      count: key ? key.only : 0,
      subline: key
        ? `Single expert in ${key.only} topic${key.only === 1 ? '' : 's'} \u00b7 backup in ${key.backed}`
        : 'Knowledge is spread',
    },
    riskiestArea: riskiestArea(evidenced),
  };
}

export function topSharePercent(row) {
  if (!row || typeof row.topShare !== 'number' || !Number.isFinite(row.topShare) || row.topShare <= 0) {
    return null;
  }
  return Math.round(row.topShare * 100);
}

export function evidenceCountsText(counts) {
  const value = counts || {};
  const issues = Number.isFinite(value.issues) ? value.issues : 0;
  const prs = Number.isFinite(value.prs) ? value.prs : 0;
  const docs = Number.isFinite(value.docs) ? value.docs : 0;
  const plural = (n) => (n === 1 ? '' : 's');
  return `${issues}\u00a0issue${plural(issues)} \u00b7 ${prs}\u00a0PR${plural(prs)} \u00b7 ${docs}\u00a0doc${plural(docs)}`;
}

export function dedupePulls(pulls) {
  const order = [];
  const byKey = new Map();
  (pulls || []).forEach((pr, index) => {
    if (!pr) return;
    const key = pr.id || pr.url || `pull-${index}`;
    const seen = byKey.get(key);
    if (!seen) {
      byKey.set(key, { ...pr });
      order.push(key);
      return;
    }
    seen.counted = Boolean(seen.counted) || Boolean(pr.counted);
    seen.title = seen.title || pr.title;
    seen.url = seen.url || pr.url;
    seen.status = seen.status || pr.status;
  });
  return order.map((key) => byKey.get(key));
}

const PULL_SOURCES = [
  ['github.com', 'GitHub'],
  ['bitbucket.org', 'Bitbucket'],
  ['gitlab.com', 'GitLab'],
];

export function pullSource(url) {
  const parsed = parseWebUrl(url);
  if (!parsed) return null;
  const host = parsed.hostname;
  const found = PULL_SOURCES.find(([domain]) => host === domain || host.endsWith(`.${domain}`));
  return found ? found[1] : null;
}

export function matchesSearch(row, query) {
  const needle = String(query ?? '').trim().toLowerCase();
  if (!needle) return true;
  if (!row) return false;
  if (String(row.topic || '').toLowerCase().includes(needle)) return true;
  return (row.experts || []).some((expert) => String((expert && expert.displayName) || '')
    .toLowerCase().includes(needle));
}

export function personTopicCounts(person) {
  const only = Math.max((person && person.sole) || 0, 0);
  const top = Math.max(((person && person.leads) || 0) - only, 0);
  const backup = Math.max((person && person.contributes) || 0, 0);
  return { only, top, backup };
}

export function personTopicsSortKey(person) {
  const { only, top, backup } = personTopicCounts(person);
  return only * 1e6 + top * 1e3 + backup;
}

const IMPACT_RISK_RANK = {
  'no-one': 4,
  'single-expert': 3,
  concentrated: 2,
  shared: 1,
};

export function compareImpactTopics(a, b) {
  const riskDiff = (IMPACT_RISK_RANK[b?.riskAfter] || 0) - (IMPACT_RISK_RANK[a?.riskAfter] || 0);
  if (riskDiff) return riskDiff;
  const rankDiff = (Number(a?.rank) || 0) - (Number(b?.rank) || 0);
  if (rankDiff) return rankDiff;
  return String(a?.topic || '').localeCompare(String(b?.topic || ''), 'en');
}

export function summariseAreas(rows) {
  const byArea = new Map();
  for (const row of rows || []) {
    if (!row?.area || row.status === 'unavailable') continue;
    if (!Array.isArray(row.experts) || !row.experts.length) continue;
    let entry = byArea.get(row.area);
    if (!entry) {
      entry = { area: row.area, topics: 0, atRisk: 0, single: 0, concentrated: 0, shared: 0, people: new Map() };
      byArea.set(row.area, entry);
    }
    entry.topics += 1;
    if (row.risk === 'single-expert') { entry.single += 1; entry.atRisk += 1; }
    else if (row.risk === 'concentrated') { entry.concentrated += 1; entry.atRisk += 1; }
    else entry.shared += 1;
    const top = row.experts[0];
    if (top?.accountId) {
      const person = entry.people.get(top.accountId)
        || { accountId: top.accountId, topics: 0, score: 0, displayName: null };
      person.topics += 1;
      person.score += top.score || 0;
      entry.people.set(top.accountId, person);
    }
  }
  const list = [...byArea.values()].map((entry) => ({
    area: entry.area,
    topics: entry.topics,
    atRisk: entry.atRisk,
    single: entry.single,
    concentrated: entry.concentrated,
    shared: entry.shared,
    topPeople: [...entry.people.values()]
      .sort((a, b) => b.topics - a.topics || b.score - a.score
        || (a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : 0))
      .slice(0, 3),
  }));
  list.sort((a, b) => b.single - a.single || b.atRisk - a.atRisk || b.topics - a.topics
    || String(a.area).localeCompare(String(b.area), 'en'));
  return list;
}

export function riskiestArea(rows) {
  const candidates = summariseAreas(rows).filter((entry) => entry.atRisk > 0);
  if (!candidates.length) {
    return { area: null, value: 'None', subline: 'No area at risk', atRisk: 0, topics: 0, single: 0 };
  }
  candidates.sort((a, b) => (b.atRisk - a.atRisk)
    || (b.single - a.single)
    || (b.atRisk * a.topics - a.atRisk * b.topics)
    || String(a.area).localeCompare(String(b.area), 'en'));
  const best = candidates[0];
  return {
    area: best.area,
    value: best.area,
    subline: `${best.atRisk} of ${best.topics} topics at risk \u00b7 ${best.single} single-expert`,
    atRisk: best.atRisk,
    topics: best.topics,
    single: best.single,
  };
}

function riskAfterLeaving(row, leavingIndex) {
  const remaining = (row.experts || []).filter((_, index) => index !== leavingIndex);
  const peopleAfter = Math.max((row.busFactor || 0) - 1, 0);
  if (peopleAfter === 0) return 'no-one';
  if (peopleAfter === 1) return 'single-expert';
  if (peopleAfter === remaining.length) {
    const total = remaining.reduce((sum, expert) => sum + (expert.score || 0), 0);
    const topShare = total ? (remaining[0].score || 0) / total : 0;
    return topShare >= 0.8 ? 'concentrated' : 'shared';
  }
  return row.risk === 'concentrated' ? 'concentrated' : 'shared';
}

export function personExposure(topics) {
  const rows = (topics || []).filter((row) => row && row.status !== 'unavailable');
  const people = new Map();
  for (const row of rows) {
    (row.experts || []).forEach((expert, index) => {
      if (!expert || !expert.accountId) return;
      let person = people.get(expert.accountId);
      if (!person) {
        person = { accountId: expert.accountId, displayName: expert.displayName ?? null, sole: 0, leads: 0, contributes: 0, topics: [] };
        people.set(expert.accountId, person);
      }
      if (row.busFactor === 1) person.sole += 1;
      if (index === 0) person.leads += 1;
      else person.contributes += 1;
      const next = row.experts[index + 1] || (index > 0 ? row.experts[0] : null);
      person.topics.push({
        topicKey: row.topicKey ?? null,
        topic: row.topic,
        rank: index + 1,
        score: expert.score || 0,
        backup: next && next.accountId ? { accountId: next.accountId, displayName: next.displayName ?? null, score: next.score || 0 } : null,
        busFactorAfter: Math.max((row.busFactor || 0) - 1, 0),
        riskAfter: riskAfterLeaving(row, index),
      });
    });
  }
  const list = [...people.values()];
  for (const person of list) {
    person.exposure = person.sole > 0 ? 'high'
      : person.topics.some((detail) => detail.rank === 1 && detail.busFactorAfter > 0) ? 'medium'
        : 'low';
  }
  return list.sort((a, b) => (b.sole - a.sole) || (b.leads - a.leads)
    || (a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : 0));
}

export function checkedStatusLabel({ checkedAt, legacy = false, refreshing = false } = {}) {
  if (checkedAt) {
    if (legacy) return `First-run scan: ${checkedAt}`;
    return refreshing
      ? `Checked for you at ${checkedAt} \u00b7 refreshing\u2026`
      : `Checked for you at ${checkedAt}`;
  }
  return refreshing ? 'Checking your access again now\u2026' : null;
}

export function pageNumbers(pages) {
  const count = Math.max(1, Math.floor(Number(pages) || 1));
  return Array.from({ length: count }, (_, index) => index + 1);
}

export function pageFromIndex(index, pages) {
  const count = Math.max(1, Math.floor(Number(pages) || 1));
  const picked = Math.floor(Number(index) || 0) + 1;
  return Math.min(Math.max(picked, 1), count);
}

export function selectedFilterLabel(options, value) {
  const list = options || [];
  const picked = list.find((option) => option.value === value);
  return ((picked || list[0] || {}).label) || '';
}

export function pollDecision({
  state, awaiting = false, refreshing = false, reading = false, checkedAt = null, checkedBefore = null,
  askedAt = 0, now = 0, pollUntil = 0,
}) {
  const polling = state === 'building' || state === 'checking' || state === 'pending' || awaiting || (state === 'done' && refreshing);
  if (!polling) return { action: 'idle' };
  if (reading) return { action: 'wait' };
  const advanced = checkedBefore
    ? Boolean(checkedAt && checkedAt !== checkedBefore)
    : Date.parse(checkedAt || 0) >= askedAt;
  if ((awaiting || (state === 'done' && refreshing)) && state === 'done' && advanced) return { action: 'settled' };
  if (now >= pollUntil) return { action: 'expired' };
  return state === 'done'
    ? { action: 'schedule', delayMs: 5000, mode: 'status' }
    : { action: 'schedule', delayMs: 5000, mode: 'full' };
}

const PANEL_STATUS_LABELS = {
  recommend: 'Recommended',
  ambiguous: 'Close candidates',
  abstain: 'No suggestion',
  failed: 'Analysis did not complete',
  'not-analysed': 'Not analysed',
  pending: 'Pending',
  limit: 'Limit reached',
  unavailable: 'Unavailable',
  'no-access': 'No access',
};

export function panelStatusLabel(state) {
  if (typeof state !== 'string' || !state.trim()) return 'Unavailable';
  return PANEL_STATUS_LABELS[state] || state;
}

export function suggestedExpertsHeading(candidates) {
  const count = Math.min(Array.isArray(candidates) ? candidates.length : 0, 3);
  return `Suggested experts (${count})`;
}

// T12: accessible label for the outer suggestions accordion chevron toggle.
// UI Kit Pressable drops aria-expanded in the host reconciler, so the button's
// accessible name states the action (which implies the current state) directly.
export function accordionToggleLabel(expanded) {
  return expanded ? 'Collapse suggested experts' : 'Expand suggested experts';
}

export function candidateLabel(candidate, index = 0) {
  if (typeof candidate?.displayName === 'string' && candidate.displayName.trim()) {
    return candidate.displayName.trim();
  }
  if (typeof candidate?.name === 'string' && candidate.name.trim()) {
    return candidate.name.trim();
  }
  const authoredPr = (Array.isArray(candidate?.pulls) ? candidate.pulls : []).find(
    (pr) => pr?.author?.accountId && pr.author.accountId === candidate?.accountId
      && typeof pr.author.name === 'string' && pr.author.name.trim(),
  );
  if (authoredPr) return authoredPr.author.name.trim();
  if (typeof candidate?.accountId === 'string' && candidate.accountId.trim()) {
    return candidate.accountId.trim();
  }
  return `expert ${index + 1}`;
}

export function expertToggleLabel(candidate, expanded, index = 0) {
  const name = candidateLabel(candidate, index);
  return expanded ? `Hide evidence for ${name}` : `Show evidence for ${name}`;
}

export function hasVisibleEvidence(person) {
  if (!person || typeof person !== 'object') return false;
  const issues = Array.isArray(person.evidence) ? person.evidence.length : 0;
  const prs = dedupePulls(person.pulls).length;
  const docs = Array.isArray(person.docs) ? person.docs.length : 0;
  return issues > 0 || prs > 0 || docs > 0;
}

export function defaultExpandedExperts(candidates) {
  const expanded = {};
  (Array.isArray(candidates) ? candidates : []).slice(0, 3).forEach((candidate, index) => {
    if (candidate && typeof candidate.accountId === 'string' && candidate.accountId) {
      expanded[candidate.accountId] = index === 0;
    }
  });
  return expanded;
}

export function mergeExpandedExperts(currentExpanded, candidates) {
  const next = {};
  (Array.isArray(candidates) ? candidates : []).slice(0, 3).forEach((candidate, index) => {
    if (candidate && typeof candidate.accountId === 'string' && candidate.accountId) {
      const hasChoice = Boolean(
        currentExpanded && typeof currentExpanded[candidate.accountId] === 'boolean',
      );
      next[candidate.accountId] = hasChoice ? currentExpanded[candidate.accountId] : index === 0;
    }
  });
  return next;
}

export function candidateSetChanged(prevCandidates, nextCandidates) {
  if (!Array.isArray(prevCandidates) || !Array.isArray(nextCandidates)) return true;
  const prevIds = prevCandidates.slice(0, 3).map((c) => c?.accountId || '').filter(Boolean);
  const nextIds = nextCandidates.slice(0, 3).map((c) => c?.accountId || '').filter(Boolean);
  if (prevIds.length !== nextIds.length) return true;
  return prevIds.some((id, index) => id !== nextIds[index]);
}

export function nextAccordionOpen(currentOpen, prevCandidates, nextCandidates) {
  if (candidateSetChanged(prevCandidates, nextCandidates)) return true;
  return Boolean(currentOpen);
}

export function isExpertExpanded(expanded, accountId, index = 0) {
  if (expanded && typeof accountId === 'string' && typeof expanded[accountId] === 'boolean') {
    return expanded[accountId];
  }
  return index === 0;
}

export function toggleExpertExpanded(expanded, accountId, index = 0) {
  const next = { ...(expanded || {}) };
  if (typeof accountId === 'string' && accountId) {
    next[accountId] = !isExpertExpanded(expanded, accountId, index);
  }
  return next;
}
