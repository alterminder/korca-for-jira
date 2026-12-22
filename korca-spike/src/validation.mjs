export function validateExplanation(text, evidenceIds, { requiredEvidenceIds = [], ignoreRanking = false, sourceIdMap } = {}) {
  const cleaned = typeof text === 'string'
    ? text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
    : text;
  const value = JSON.parse(cleaned);
  if (ignoreRanking && value && typeof value === 'object' && !Array.isArray(value)) {
    delete value.boundTo;
    delete value.candidates;
  }
  if (sourceIdMap && Array.isArray(value?.sourceIds)) {
    value.sourceIds = value.sourceIds.map((id) => {
      if (!sourceIdMap.has(id)) throw new Error('LLM response cites an unknown evidence label.');
      return sourceIdMap.get(id);
    });
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).sort().join(',') !== 'sourceIds,summary'
    || typeof value.summary !== 'string' || !value.summary.trim() || value.summary.length > 1000
    || !Array.isArray(value.sourceIds) || !value.sourceIds.length
    || value.sourceIds.some((id) => typeof id !== 'string' || !evidenceIds.includes(id))) {
    throw new Error('LLM response does not match the explanation schema or cites unknown evidence.');
  }
  if (requiredEvidenceIds.some((id) => !value.sourceIds.includes(id))) {
    throw new Error('LLM response omits a required evidence dependency.');
  }
  return value;
}
