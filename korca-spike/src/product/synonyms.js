export const SYNONYM_FAMILIES = {
  timeout: [],
  payment: ['checkout', 'billing'],
  auth: ['authentication', 'login'],
  database: ['db'],
  perf: ['performance', 'slow', 'latency', 'slowly'],
  error: ['failure', 'fail', 'failing'],
};

const SYNONYM_INFLECTIONS = {
  timeout: ['timeouts'],
  payment: ['payments', 'checkouts'],
  auth: ['authenticate', 'authenticates', 'authenticated', 'authenticating', 'logins'],
  database: ['databases', 'dbs'],
  perf: ['performances', 'slower', 'slowest', 'latencies'],
  error: ['errors', 'failures', 'fails', 'failed'],
};

export const SYNONYMS = new Map(
  Object.entries(SYNONYM_FAMILIES).flatMap(([canonical, variants]) => [
    [canonical, canonical],
    ...variants.map((v) => [v, canonical]),
    ...(SYNONYM_INFLECTIONS[canonical] || []).map((v) => [v, canonical]),
  ]),
);

export const SEARCH_PHRASE_SYNONYMS = [
  ['time out', 'timeout'],
  ['timed out', 'timeout'],
  ['timing out', 'timeout'],
  ['billing charge', 'payment'],
  ['sign in', 'auth'],
  ['log in', 'auth'],
];

export const PHRASE_SYNONYMS = [
  ...SEARCH_PHRASE_SYNONYMS,
  ['times out', 'timeout'],
  ['billing charges', 'payment'],
  ['logged in', 'auth'],
  ['logging in', 'auth'],
  ['log on', 'auth'],
  ['logs in', 'auth'],
];

export function canonicalTerm(term) {
  const lower = String(term).toLowerCase();
  for (const [phrase, canonical] of PHRASE_SYNONYMS) {
    if (lower === phrase) return canonical;
  }
  const spaced = lower.replace(/-/g, ' ');
  for (const [phrase, canonical] of PHRASE_SYNONYMS) {
    if (spaced === phrase) return canonical;
  }
  return SYNONYMS.get(lower) || lower;
}

export function familyWords(canonical) {
  const words = [canonical];
  for (const variant of SYNONYM_FAMILIES[canonical] || []) {
    if (!words.includes(variant)) words.push(variant);
  }
  for (const [phrase, target] of SEARCH_PHRASE_SYNONYMS) {
    if (target === canonical && !words.includes(phrase)) words.push(phrase);
  }
  return words;
}
