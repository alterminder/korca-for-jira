const aliasIndex = (name) => Number(/\d+$/.exec(name)?.[0]);
const byIndex = (a, b) => aliasIndex(a) - aliasIndex(b);

async function fanOut(handler, names, singleArgs, aliasesOf) {
  const data = {};
  const errors = [];
  for (const name of names) {
    const args = singleArgs(name);
    const response = await handler(args.query, args.variables, args.opName);
    if (!response.ok) return response;
    const body = await response.json();
    const aliases = aliasesOf(name);
    if (body.errors?.length) {
      for (const err of body.errors) errors.push({ ...err, path: [aliases[0][0], ...(err.path || [])] });
      for (const [alias] of aliases) data[alias] = null;
    } else {
      for (const [alias, field] of aliases) data[alias] = body.data?.[field] ?? null;
    }
  }
  return { ok: true, status: 200, json: async () => (errors.length ? { data, errors } : { data }) };
}

export function withGraphBatching(handler) {
  return async (query, variables, opName) => {
    if (opName === 'korca_issuePullRequestsBatch') {
      return fanOut(handler, Object.keys(variables).filter((k) => /^ari\d+$/.test(k)).sort(byIndex),
        (name) => ({ query: 'korca_issuePullRequests', variables: { issueAri: variables[name] }, opName: 'korca_issuePullRequests' }),
        (name) => [[`i${aliasIndex(name)}`, 'jiraWorkItemLinkedExternalPullRequests']]);
    }
    if (opName === 'korca_prCreatorBatch') {
      return fanOut(handler, Object.keys(variables).filter((k) => /^params\d+$/.test(k)).sort(byIndex),
        (name) => ({ query: 'korca_prCreator', variables: { queryKey: variables.queryKey, queryParams: variables[name] }, opName: 'korca_prCreator' }),
        (name) => [[`c${aliasIndex(name)}`, 'customQuery']]);
    }
    if (opName === 'korca_pageAuthorshipBatch') {
      return fanOut(handler, Object.keys(variables).filter((k) => /^pageAri\d+$/.test(k)).sort(byIndex),
        (name) => ({ query: 'korca_pageAuthorship', variables: { pageAri: variables[name] }, opName: 'korca_pageAuthorship' }),
        (name) => [[`c${aliasIndex(name)}`, 'confluencePageCreator'], [`t${aliasIndex(name)}`, 'confluencePageContributors']]);
    }
    return handler(query, variables, opName);
  };
}
