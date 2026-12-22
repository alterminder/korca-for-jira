// Unit tests for the pure seed planning logic (`node --test`).

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  adfParagraph,
  deferredFrom,
  describeEnv,
  extractText,
  issueFields,
  markCompletedSteps,
  parseEnv,
  planIssue,
  selectDoneTransition,
} from './seed-plan.mjs';

const fixtures = JSON.parse(
  await readFile(new URL('./fixtures.json', import.meta.url), 'utf8'),
);
const allSlots = { A: true, B: true, C: true, D: true, E: true };
const fixture = (id) => fixtures.historical_issues.find((f) => f.id === id);

test('plan maps slots to issues from the fixtures: reporter creates, assignee resolves, reviewer reviews', () => {
  const plans = fixtures.historical_issues.map((f) => planIssue(f, allSlots));
  for (const [i, plan] of plans.entries()) {
    const f = fixtures.historical_issues[i];
    const slotOf = (step) => plan.steps.find((s) => s.step === step).slot;
    assert.equal(slotOf('create'), f.reporter_actor);
    assert.equal(slotOf('assign'), f.assignee_actor);
    assert.equal(slotOf('resolveComment'), f.assignee_actor);
    assert.equal(slotOf('transition'), f.assignee_actor);
    assert.equal(slotOf('review'), f.reviewer_actor);
    for (const link of plan.steps.filter((s) => s.step === 'link')) {
      assert.equal(link.slot, f.reporter_actor);
    }
    assert.deepEqual(plan.labels, [...f.labels, `korca-seed-${f.id}`]);
  }
  // README §2 lanes: A creates 5 issues and resolves 4, C resolves 7.
  const created = (slot) => plans.filter((p) => p.steps.find((s) => s.step === 'create').slot === slot).map((p) => p.id);
  const resolved = (slot) => plans.filter((p) => p.steps.find((s) => s.step === 'transition').slot === slot).map((p) => p.id);
  assert.deepEqual(created('A'), ['H01', 'H06', 'H11', 'H16', 'H21']);
  assert.deepEqual(resolved('A'), ['H01', 'H03', 'H04', 'H18']);
  assert.deepEqual(created('E'), ['H05', 'H10', 'H15', 'H20']);
  assert.deepEqual(resolved('C'), ['H07', 'H08', 'H09', 'H10', 'H19', 'H20', 'H22']);
  // Create payload: ADF paragraph text, issue type Task, seed label.
  const fields = issueFields(fixture('H01'), 'KORCA').fields;
  assert.equal(fields.issuetype.name, 'Task');
  assert.equal(fields.project.key, 'KORCA');
  assert.equal(fields.description.content[0].content[0].text, fixture('H01').description);
  assert.equal(extractText(fields.description), fixture('H01').description);
  assert.ok(fields.labels.includes('korca-seed-H01'));
});

test('a missing slot skips only the dependent steps', () => {
  // Assignee A missing (H03: reporter C, assignee A, reviewer B): create and
  // review still run; only the assignee-owned steps are skipped.
  const noA = planIssue(fixture('H03'), { ...allSlots, A: false });
  const statusOf = (step) => noA.steps.find((s) => s.step === step);
  assert.equal(statusOf('create').status, 'planned');
  assert.equal(statusOf('assign').status, 'skipped');
  assert.match(statusOf('assign').reason, /slot A is not available/);
  assert.equal(statusOf('resolveComment').status, 'skipped');
  assert.equal(statusOf('transition').status, 'skipped');
  assert.equal(statusOf('review').status, 'planned');
  // Reviewer B missing (H01: reporter A, assignee A, reviewer B): only review.
  const noB = planIssue(fixture('H01'), { ...allSlots, B: false });
  assert.deepEqual(noB.steps.map((s) => s.status), ['planned', 'planned', 'planned', 'planned', 'skipped']);
  // Reporter C missing (H03): the whole issue is skipped.
  const noC = planIssue(fixture('H03'), { ...allSlots, C: false });
  assert.ok(noC.steps.every((s) => s.status === 'skipped'));
});

test('links are planned per unique reference as the reporter, with duplicates distinguished', () => {
  const sample = { ...fixture('H01'), related_issue_refs: ['H02', 'H03', 'H02'], scenarios: ['duplicate_not_independent_resolution'] };
  const plan = planIssue(sample, allSlots);
  assert.deepEqual(plan.steps.filter((s) => s.step === 'link'), [
    { step: 'link', slot: 'A', status: 'planned', targetRef: 'H02', typeName: 'Duplicate' },
    { step: 'link', slot: 'A', status: 'planned', targetRef: 'H03', typeName: 'Duplicate' },
  ]);
  const relates = planIssue({ ...sample, scenarios: [] }, allSlots);
  assert.ok(relates.steps.filter((s) => s.step === 'link').every((s) => s.typeName === 'Relates'));
  assert.ok(planIssue(sample, { ...allSlots, A: false }).steps.every((s) => s.status === 'skipped'));
});

test('existing outward links suppress only the matching type and referenced issue', () => {
  const plan = planIssue({ ...fixture('H01'), related_issue_refs: ['H02', 'H03'], scenarios: ['duplicate_not_independent_resolution'] }, allSlots);
  const completed = markCompletedSteps(plan, {
    issueKeys: { H02: 'KORCA-88', H03: 'KORCA-99' },
    issueLinks: [
      { type: { name: 'Duplicate' }, outwardIssue: { key: 'KORCA-88' } },
      { type: { name: 'Duplicate' }, inwardIssue: { key: 'KORCA-99' } },
      { type: { name: 'Relates' }, outwardIssue: { key: 'KORCA-99' } },
    ],
  });
  assert.deepEqual(completed.steps.filter((s) => s.step === 'link').map((s) => s.status), ['done', 'planned']);
  const symmetric = planIssue({ ...fixture('H01'), related_issue_refs: ['H03'] }, allSlots);
  assert.equal(markCompletedSteps(symmetric, {
    issueKeys: { H03: 'KORCA-99' },
    issueLinks: [{ type: { name: 'Relates' }, inwardIssue: { key: 'KORCA-99' } }],
  }).steps.find((s) => s.step === 'link').status, 'done');
});

test('env parser ignores comments and blank lines and no printable summary contains a token', () => {
  const text = [
    '# Seed credentials',
    '',
    'JEV_EMAIL=jev@example.test',
    'JEV_TOKEN=tok-secret-1',
    '',
    '  # indented comment',
    'ALICE_EMAIL=alice@example.test',
    'ALICE_TOKEN=tok-secret-2',
    'SLOT_A=JEV',
    'SLOT_B=ALICE',
    'SLOT_C=',
    'UNKNOWN_KEY=ignored',
  ].join('\n');
  const parsed = parseEnv(text);
  assert.deepEqual(parsed.slots, { A: 'JEV', B: 'ALICE' });
  assert.equal(parsed.credentials.JEV.email, 'jev@example.test');
  assert.equal(parsed.credentials.JEV.token, 'tok-secret-1');
  const summary = describeEnv(parsed);
  const printable = JSON.stringify(summary);
  assert.ok(!printable.includes('tok-secret-1') && !printable.includes('tok-secret-2'));
  assert.ok(!printable.includes('jev@example.test') && !printable.includes('alice@example.test'));
  assert.deepEqual(summary.A, { status: 'OK', persona: 'JEV' });
  assert.equal(summary.B.status, 'OK');
  assert.equal(summary.C.status, 'SKIPPED');
  assert.match(summary.C.reason, /no SLOT_ mapping/);
  assert.equal(summary.E.status, 'SKIPPED');
});

test('done-transition selection uses the status category, not the transition name', () => {
  const transitions = [
    { id: '11', name: 'Done', to: { name: 'Done', statusCategory: { key: 'new' } } },
    { id: '21', name: 'Reopen-ish', to: { name: 'Closed', statusCategory: { key: 'done' } } },
  ];
  assert.equal(selectDoneTransition(transitions).id, '21');
  assert.equal(selectDoneTransition([{ id: '1', name: 'Done', to: { statusCategory: { key: 'indeterminate' } } }]), null);
  assert.equal(selectDoneTransition([]), null);
  assert.equal(selectDoneTransition(undefined), null);
});

test('an issue that already exists is reused, not recreated, and done steps are skipped', () => {
  const plan = planIssue(fixture('H01'), allSlots);
  const reused = markCompletedSteps(plan, {
    exists: true,
    assigneeAccountId: 'acct-assignee',
    targetAssigneeAccountId: 'acct-assignee',
    statusCategoryKey: 'done',
    commentTexts: ['Synthetic fixture H01: verified the stated diagnosis.'],
  });
  const statusOf = (step) => reused.steps.find((s) => s.step === step);
  assert.equal(statusOf('create').status, 'done');
  assert.match(statusOf('create').reason, /reused/);
  assert.equal(statusOf('assign').status, 'done');
  assert.equal(statusOf('resolveComment').status, 'done');
  assert.equal(statusOf('transition').status, 'done');
  // No review marker yet, so the review is still planned.
  assert.equal(statusOf('review').status, 'planned');
  // An existing issue with nothing done only marks create as reused.
  const fresh = markCompletedSteps(plan, { exists: true });
  assert.equal(fresh.steps.find((s) => s.step === 'create').status, 'done');
  assert.deepEqual(fresh.steps.filter((s) => s.step !== 'create').map((s) => s.status), ['planned', 'planned', 'planned', 'planned']);
  // Review marker also suppresses the review step.
  const fullyDone = markCompletedSteps(plan, {
    exists: true,
    commentTexts: ['Synthetic review H01: checked.'],
  });
  assert.equal(fullyDone.steps.find((s) => s.step === 'review').status, 'done');
});

test('comments round-trip through ADF text extraction and the review keeps the word synthetic', () => {
  const plan = planIssue(fixture('H02'), allSlots);
  const body = adfParagraph(plan.reviewComment);
  assert.equal(extractText(body), plan.reviewComment);
  assert.match(plan.reviewComment, /synthetic/);
  assert.ok(plan.reviewComment.includes(plan.markers.review));
  const deferred = deferredFrom(fixtures);
  assert.deepEqual(deferred.confluenceDocuments, ['D01', 'D02', 'D03', 'D04', 'D05']);
  assert.deepEqual(deferred.pullRequests, ['PR01']);
  assert.deepEqual(deferred.evaluationCases, ['E01', 'E02', 'E03', 'E04', 'E05']);
  assert.equal(deferred.teamTransferScenario, 'deferred');
});
