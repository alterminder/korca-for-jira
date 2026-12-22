import { stemmer } from 'stemmer';
import { SYNONYMS, canonicalTerm } from './synonyms.js';

export const RANKING_VERSION = 'rank-v5';

export const PR_AUTHOR_WEIGHT = 0.5;

export const DOC_CREATOR_WEIGHT = 0.3;
export const DOC_CONTRIBUTOR_WEIGHT = 0.15;

// Short technical abbreviations kept unstemmed (Porter would strip ios→io,
// aws→aw, dns→dn, sms→sm, gps→gp, k8s→k8) and allowed through similarity()'s
// raw-word length filter even when 2 characters long ('db' also folds to
// 'database' via SYNONYMS; 'pr', 'js', 's3', 'qa', 'ai', 'ml', 'os', 'ts',
// 'go' survive as distinct domain tokens). Unlisted <=3-char English words
// ('key', 'day', 'use') still run through Porter so they match their
// inflections ('keys', 'days', 'uses').
export const SHORT_TECH_TERMS = new Set([
  'ios', 'aws', 'dns', 'sms', 'gps', 'k8s', 'api', 'ui', 'db', 'id',
  'ci', 'cd', 'sso', 'jwt', 'cpu', 'gpu', 'ram', 'url', 'sql', 'ux', 'vpn',
  'pr', 'js', 's3', 'qa', 'ai', 'ml', 'os', 'ts', 'go',
]);

export function normaliseTerm(term) {
  const raw = String(term).toLowerCase();
  const phrase = canonicalTerm(raw);
  if (phrase !== raw) return phrase;
  const word = raw.replace(/['’]s$/, '').replace(/[^a-z0-9]/g, '');
  if (SYNONYMS.has(word)) return SYNONYMS.get(word);
  if (SHORT_TECH_TERMS.has(word)) return word;
  return canonicalTerm(stemmer(word));
}

export const HALF_LIFE_DAYS = 180;

// Jaccard overlap of two term lists (compared as sets). The >=3-character
// filter is applied to the raw word (except for SHORT_TECH_TERMS), never to
// the Porter stem, so >=3-char words whose stem is shorter ('use'/'uses'→'us')
// still survive (T11d).
export function similarity(termsA, termsB) {
  const toSet = (terms) => {
    const out = new Set();
    for (const term of terms || []) {
      const raw = String(term).toLowerCase().replace(/['’]s$/, '').replace(/[^a-z0-9]/g, '');
      if (raw.length >= 3 || SHORT_TECH_TERMS.has(raw)) {
        out.add(normaliseTerm(term));
      }
    }
    return out;
  };
  const a = toSet(termsA);
  const b = toSet(termsB);
  const union = new Set([...a, ...b]);
  if (union.size === 0) return 0;
  let shared = 0;
  for (const term of a) if (b.has(term)) shared += 1;
  return shared / union.size;
}

export function recencyWeight(resolvedAt, now, halfLifeDays = HALF_LIFE_DAYS) {
  const resolvedMs = Date.parse(resolvedAt);
  const nowMs = typeof now === 'number' ? now : Date.parse(now);
  if (!Number.isFinite(resolvedMs) || !Number.isFinite(nowMs)) return 0;
  const ageDays = Math.max(0, (nowMs - resolvedMs) / 86400000);
  return 0.5 ** (ageDays / halfLifeDays);
}

function scoreCandidates({ rankingInputs, assignableAccountIds, now, minSimilarity = 0.2 }) {
  const assignable = new Set(assignableAccountIds || []);
  const seenIssues = new Set();
  const seenPrAuthors = new Set();
  const seenDocAuthors = new Set();
  const byResolver = new Map();
  const groupFor = (accountId) => {
    const group = byResolver.get(accountId) || {
      accountId, score: 0, evidenceIds: [], resolverEvidenceIds: [], issueKeys: [], terms: new Set(), pulls: [], docs: [],
    };
    byResolver.set(accountId, group);
    return group;
  };
  for (const input of rankingInputs || []) {
    if (input?.kind === 'doc-author') {
      if (!input.accountId || !assignable.has(input.accountId)) continue;
      if (!(input.similarity >= minSimilarity)) continue;
      const roleWeight = input.role === 'creator' ? DOC_CREATOR_WEIGHT : DOC_CONTRIBUTOR_WEIGHT;
      const weight = roleWeight * input.similarity * recencyWeight(input.modifiedAt, now);
      if (!(weight > 0)) continue;
      if (seenDocAuthors.has(input.evidenceId)) continue;
      seenDocAuthors.add(input.evidenceId);
      const group = groupFor(input.accountId);
      group.score += weight;
      group.evidenceIds.push(input.evidenceId);
      group.docs.push({ title: input.title, role: input.role, evidenceId: input.evidenceId });
      continue;
    }
    if (input?.kind === 'pr-author') {
      if (!input.accountId || !assignable.has(input.accountId)) continue;
      if (!(input.similarity >= minSimilarity)) continue;
      const weight = PR_AUTHOR_WEIGHT * input.similarity * recencyWeight(input.resolvedAt, now);
      if (!(weight > 0)) continue;
      const authorIssue = `${input.accountId}|${input.issueKey || input.evidenceId}`;
      if (seenPrAuthors.has(authorIssue)) continue;
      seenPrAuthors.add(authorIssue);
      const group = groupFor(input.accountId);
      group.score += weight;
      group.evidenceIds.push(input.evidenceId);
      group.pulls.push({ title: input.title, issueKey: input.issueKey, evidenceId: input.evidenceId });
      continue;
    }
    if (!input?.resolverAccountId || !assignable.has(input.resolverAccountId)) continue;
    if (!(input.similarity >= minSimilarity)) continue;
    const weight = recencyWeight(input.resolvedAt, now);
    if (!(weight > 0)) continue;
    const issueRef = input.issueKey || input.evidenceId;
    if (!issueRef || seenIssues.has(issueRef)) continue;
    seenIssues.add(issueRef);
    const group = groupFor(input.resolverAccountId);
    group.score += input.similarity * weight;
    group.evidenceIds.push(input.evidenceId);
    group.resolverEvidenceIds.push(input.evidenceId);
    if (input.issueKey) group.issueKeys.push(input.issueKey);
    for (const term of input.matchedTerms || []) group.terms.add(term);
  }
  const candidates = [...byResolver.values()]
    .filter((group) => group.score > 0)
    .map((group) => ({
      accountId: group.accountId,
      score: group.score,
      evidenceIds: [...group.evidenceIds].sort(),
      reasons: [
        ...(group.resolverEvidenceIds.length
          ? [`resolved ${[...group.issueKeys].sort().join(', ') || [...group.resolverEvidenceIds].sort().join(', ')}`
            + ` (similar: ${[...group.terms].sort().join(', ')})`]
          : []),
        ...group.pulls
          .map(({ title, issueKey, evidenceId }) => `authored PR '${title || evidenceId}' on ${issueKey}`)
          .sort(),
        ...group.docs
          .map(({ title, role, evidenceId }) => (role === 'creator'
            ? `authored runbook '${title || evidenceId}'`
            : `contributed to runbook '${title || evidenceId}'`))
          .sort(),
      ],
    }))
    .sort((a, b) => (b.score - a.score) || (a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : 0));
  return candidates;
}

export function knowledgeConcentration(inputs) {
  const candidates = scoreCandidates(inputs);
  const totalScore = candidates.reduce((total, candidate) => total + candidate.score, 0);
  const topShare = totalScore ? candidates[0].score / totalScore : 0;
  const evidenceCount = new Set(candidates.flatMap(({ evidenceIds }) => evidenceIds)).size;
  return {
    concentration: { people: candidates.length, topShare, evidenceCount },
    singleExpert: candidates.length === 1 || (topShare >= 0.8 && evidenceCount >= 2),
    backup: candidates[1] || null,
  };
}

export function rankCandidates(inputs) {
  const candidates = scoreCandidates(inputs).slice(0, 3);
  let status = 'recommend';
  if (candidates.length === 0) status = 'abstain';
  else if (candidates.length >= 2 && candidates[1].score >= 0.8 * candidates[0].score) status = 'ambiguous';
  return { status, candidates, rankingVersion: RANKING_VERSION };
}
