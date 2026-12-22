// Pure planning logic for the Jira seed script (seed.mjs). No I/O and no
// network here: everything in this module is unit-testable with `node --test`.
// Credentials pass through parseEnv but must never appear in any printable
// summary; describeEnv is the only safe way to show env state.

// The five actor slots from fixtures.json.
export const SLOTS = ['A', 'B', 'C', 'D', 'E'];

// Parse the dotenv-style credential file: `<NAME>_EMAIL` / `<NAME>_TOKEN`
// pairs plus `SLOT_A=<NAME>` .. `SLOT_E=<NAME>` mappings. Blank lines and
// `#` comments are ignored; unknown keys are ignored.
export function parseEnv(text) {
  const credentials = {};
  const slots = {};
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    if (!value) continue;
    const slot = key.match(/^SLOT_([A-E])$/);
    if (slot) {
      slots[slot[1]] = value;
      continue;
    }
    const cred = key.match(/^([A-Za-z0-9_-]+)_(EMAIL|TOKEN)$/);
    if (cred) {
      credentials[cred[1]] = credentials[cred[1]] || {};
      credentials[cred[1]][cred[2].toLowerCase()] = value;
    }
  }
  return { slots, credentials };
}

// Printable env summary: slot letters, OK/SKIPPED and persona names only.
// Never include email or token values here.
export function describeEnv(parsed) {
  const summary = {};
  for (const slot of SLOTS) {
    const name = parsed.slots[slot] || null;
    const creds = name ? parsed.credentials[name] : null;
    if (!name) {
      summary[slot] = { status: 'SKIPPED', reason: 'no SLOT_ mapping in the env file' };
    } else if (!creds?.email || !creds?.token) {
      summary[slot] = { status: 'SKIPPED', reason: `credentials for ${name} are incomplete` };
    } else {
      summary[slot] = { status: 'OK', persona: name };
    }
  }
  return summary;
}

// Build the create-issue request fields from a historical fixture: ADF
// paragraph description, the fixture labels plus the idempotency label
// `korca-seed-<ID>`, and issue type Task.
export function issueFields(fixture, projectKey) {
  return {
    fields: {
      project: { key: projectKey },
      summary: fixture.summary,
      description: {
        type: 'doc',
        version: 1,
        content: [{ type: 'paragraph', content: [{ type: 'text', text: fixture.description }] }],
      },
      issuetype: { name: 'Task' },
      labels: [...fixture.labels, `korca-seed-${fixture.id}`],
    },
  };
}

// ADF paragraph wrapper for comment bodies.
export function adfParagraph(text) {
  return { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] };
}

// Flatten an ADF document to plain text so comment idempotency checks can look
// for marker phrases.
export function extractText(node) {
  if (!node || typeof node !== 'object') return '';
  if (typeof node.text === 'string') return node.text;
  return (node.content || []).map(extractText).join('');
}

// Choose the workflow transition that lands in the done status CATEGORY
// (`to.statusCategory.key === 'done'`), never by transition name.
export function selectDoneTransition(transitions) {
  return (transitions || []).find((t) => t.to?.statusCategory?.key === 'done') || null;
}

function makeStep(step, slot, status, reason) {
  return { step, slot, status, ...(reason ? { reason } : {}) };
}

// Plan one historical issue: create as the reporter, assign to the assignee,
// resolve (comment + done transition) as the assignee, review as the reviewer.
// A missing slot skips only the steps that depend on it; a missing reporter
// skips the whole issue because nothing can be created.
export function planIssue(fixture, availableSlots) {
  const has = (slot) => Boolean(availableSlots?.[slot]);
  const reporterOk = has(fixture.reporter_actor);
  const steps = [
    makeStep('create', fixture.reporter_actor,
      reporterOk ? 'planned' : 'skipped',
      reporterOk ? undefined : `slot ${fixture.reporter_actor} is not available`),
  ];
  const dependencies = [
    ['assign', fixture.assignee_actor],
    ['resolveComment', fixture.assignee_actor],
    ['transition', fixture.assignee_actor],
    ['review', fixture.reviewer_actor],
  ];
  for (const [step, slot] of dependencies) {
    if (!reporterOk) {
      steps.push(makeStep(step, slot, 'skipped', `slot ${fixture.reporter_actor} is not available; issue will not be created`));
    } else if (!has(slot)) {
      steps.push(makeStep(step, slot, 'skipped', `slot ${slot} is not available`));
    } else {
      steps.push(makeStep(step, slot, 'planned'));
    }
  }
  for (const targetRef of new Set(fixture.related_issue_refs || [])) {
    steps.push({
      ...makeStep('link', fixture.reporter_actor, reporterOk ? 'planned' : 'skipped',
        reporterOk ? undefined : `slot ${fixture.reporter_actor} is not available`),
      targetRef,
      typeName: fixture.scenarios?.includes('duplicate_not_independent_resolution') ? 'Duplicate' : 'Relates',
    });
  }
  return {
    id: fixture.id,
    summary: fixture.summary,
    labels: [...fixture.labels, `korca-seed-${fixture.id}`],
    description: fixture.description,
    resolutionComment: fixture.resolution_comment,
    reviewComment: `Synthetic review ${fixture.id}: checked the fixture description and the resolution comment. `
      + 'This is synthetic simulated review evidence, not proof of production expertise.',
    markers: {
      resolution: `Synthetic fixture ${fixture.id}`,
      review: `Synthetic review ${fixture.id}`,
    },
    steps,
  };
}

// Idempotency: fold what already exists in Jira into the plan so a re-run
// skips steps that are already done instead of repeating them. `state` is
// { exists, assigneeAccountId, targetAssigneeAccountId, statusCategoryKey,
// commentTexts } gathered from the live issue.
export function markCompletedSteps(plan, state = {}) {
  const doneReason = {
    create: 'existing issue reused',
    assign: 'assignee already set',
    resolveComment: 'resolution comment already present',
    transition: 'issue status already in the done category',
    review: 'review comment already present',
    link: 'issue link already present',
  };
  const completed = {
    create: Boolean(state.exists),
    assign: Boolean(state.targetAssigneeAccountId)
      && state.assigneeAccountId === state.targetAssigneeAccountId,
    resolveComment: (state.commentTexts || []).some((t) => t.includes(plan.markers.resolution)),
    transition: state.statusCategoryKey === 'done',
    review: (state.commentTexts || []).some((t) => t.includes(plan.markers.review)),
  };
  const linkExists = (step) => (state.issueLinks || []).some((link) =>
    link.type?.name === step.typeName && Boolean(state.issueKeys?.[step.targetRef])
    && (link.outwardIssue?.key === state.issueKeys[step.targetRef]
      || (step.typeName === 'Relates' && link.inwardIssue?.key === state.issueKeys[step.targetRef])));
  return {
    ...plan,
    steps: plan.steps.map((s) => (s.status === 'planned' && (s.step === 'link' ? linkExists(s) : completed[s.step])
      ? { ...s, status: 'done', reason: doneReason[s.step] }
      : s)),
  };
}

// Out-of-scope seed material, reported as `deferred` in every run output.
export function deferredFrom(fixtures) {
  return {
    confluenceDocuments: (fixtures.documents || []).map((d) => d.id),
    pullRequests: (fixtures.pull_requests || []).map((p) => p.id),
    evaluationCases: (fixtures.evaluation_cases || []).map((e) => e.id),
    teamTransferScenario: 'deferred',
  };
}

// One printable line per issue for the console summary.
export function summaryLine(result) {
  const steps = result.steps.map((s) => `${s.step}=${s.status}`).join(' ');
  return `${result.fixtureId} ${result.key || '(no key)'} ${steps}`;
}
