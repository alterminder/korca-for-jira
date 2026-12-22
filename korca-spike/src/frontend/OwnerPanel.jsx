import React, { useEffect, useRef, useState } from 'react';
import ForgeReconciler, {
  Box, Button, Icon, Inline, Lozenge, Modal, ModalBody, ModalFooter,
  ModalHeader, ModalTitle, ModalTransition, Popup, Pressable, SectionMessage, Spinner, Stack, Text, User,
} from '@forge/react';
import { invoke } from '@forge/bridge';
import { outcomeMatchText } from '../product/outcomes.js';
import {
  accordionToggleLabel, expertToggleLabel, hasVisibleEvidence, isExpertExpanded,
  mergeExpandedExperts, nextAccordionOpen, panelStatusLabel, suggestedExpertsHeading, toggleExpertExpanded,
} from '../product/summary.js';
import { PersonEvidenceGroups, PersonIdentity } from './EvidenceGroups.jsx';

function formatAnalysisTime(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'an earlier version';
  return date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

const STATE_MESSAGES = {
  'not-analysed': ['Analysis not started', 'This issue has not been analysed yet.'],
  pending: ['Analysis pending', 'Analysis is running. Suggestions refresh automatically for up to one minute; you can also refresh manually.'],
  failed: ['Analysis did not complete', 'No owner was suggested or assigned.'],
  limit: ['Analysis limit reached', 'Analysis limit reached for this hour; try again later'],
  abstain: ['No suggested owner', 'There is not enough visible resolver evidence for an assignable owner.'],
  unavailable: ['Recommendation unavailable', 'The evidence could not be parsed, or a visibility or permission check could not finish. No cached recommendation is shown.'],
  'no-access': ['No access', 'You do not have access to this Jira issue.'],
};
const RESULT_MESSAGES = {
  assigned: ['success', 'Assignment verified', 'Jira confirms the selected owner is assigned. Refresh Jira to see the assignee field update.'],
  denied: ['error', 'Assignment denied', 'Assignment could not be authorized or checked. No assignment was confirmed.'],
  stale: ['warning', 'Suggestion changed', 'This owner is no longer a current candidate. Refresh and review the suggestions again.'],
  uncertain: ['warning', 'Assignment uncertain', 'Inspect the current Jira assignee before taking another action. This request will not be automatically repeated.'],
};
const APPEARANCES = {
  recommend: 'success',
  ambiguous: 'inprogress',
  'low-confidence': 'inprogress',
  failed: 'removed',
  unavailable: 'removed',
  'no-access': 'removed',
};
const CHEVRON_PRESSABLE_XCSS = {
  display: 'block',
  borderStyle: 'none',
  borderRadius: 'radius.small',
  ':hover': { backgroundColor: 'color.background.neutral.subtle.hovered' },
  ':active': { backgroundColor: 'color.background.neutral.subtle.pressed' },
};

const OwnerPanel = () => {
  const [panel, setPanel] = useState(null);
  const [busy, setBusy] = useState(false);
  const [confirmation, setConfirmation] = useState(null);
  const [result, setResult] = useState(null);
  const [accordionOpen, setAccordionOpen] = useState(true);
  const [expandedExperts, setExpandedExperts] = useState({});
  const [outcomeInfoOpen, setOutcomeInfoOpen] = useState(false);
  const prevCandidatesRef = useRef(null);
  const submitting = useRef(false);

  function applyPanel(next) {
    const nextCandidates = next?.candidates;
    setAccordionOpen((open) => nextAccordionOpen(open, prevCandidatesRef.current, nextCandidates));
    prevCandidatesRef.current = Array.isArray(nextCandidates) ? nextCandidates : null;
    setExpandedExperts((current) => mergeExpandedExperts(current, nextCandidates));
    setPanel(next);
  }

  useEffect(() => {
    let active = true;
    invoke('readOwnerPanel').then((next) => {
      if (active) applyPanel(next);
    }).catch(() => {
      if (active) applyPanel({ state: 'unavailable', candidates: [], explanation: null });
    });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (panel?.state !== 'pending') return;
    let active = true;
    let timer;
    let attempts = 0;
    const deadline = Date.now() + 60000;
    async function poll() {
      if (!active || Date.now() >= deadline) return;
      attempts += 1;
      try {
        const next = await invoke('readOwnerPanel');
        if (!active) return;
        applyPanel(next);
        if (next.state === 'pending' && attempts < 12 && Date.now() < deadline) {
          timer = setTimeout(poll, 5000);
        }
      } catch {
        if (active) applyPanel({ state: 'unavailable', candidates: [], explanation: null });
      }
    }
    timer = setTimeout(poll, 5000);
    return () => { active = false; clearTimeout(timer); };
  }, [panel?.state]);

  async function analyse() {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    try {
      applyPanel(await invoke('analyseOwner'));
    } catch {
      applyPanel({ state: 'unavailable', candidates: [], explanation: null });
    } finally {
      setBusy(false);
      submitting.current = false;
    }
  }

  async function refresh() {
    setBusy(true);
    setConfirmation(null);
    try {
      applyPanel(await invoke('readOwnerPanel'));
    } catch {
      applyPanel({ state: 'unavailable', candidates: [], explanation: null });
    } finally {
      setBusy(false);
    }
  }

  function review(candidate) {
    const requestId = typeof globalThis.crypto?.randomUUID === 'function'
      ? globalThis.crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    setConfirmation({ accountId: candidate.accountId, requestId });
  }

  async function approve() {
    if (submitting.current || !confirmation) return;
    submitting.current = true;
    setBusy(true);
    try {
      setResult(await invoke('approveOwner', confirmation));
    } catch {
      setResult({ result: 'uncertain' });
    } finally {
      setConfirmation(null);
      setBusy(false);
      submitting.current = false;
    }
  }

  if (!panel) return <Spinner label="Loading suggested experts" />;
  const message = STATE_MESSAGES[panel.state];
  const assignment = result ? RESULT_MESSAGES[result.result] || RESULT_MESSAGES.uncertain : null;
  const assignmentLocked = ['assigned', 'uncertain'].includes(result?.result);
  const shownCandidates = (panel.candidates || []).slice(0, 3);
  const showAnalyse = ['not-analysed', 'failed', 'limit'].includes(panel.state) || Boolean(panel.stale);
  const staleText = panel.stale
    ? (panel.staleReason === 'ranking-version'
      ? 'Analysed with an older Korca version; analyse again for current results.'
      : `Analysed ${formatAnalysisTime(panel.freshnessVersion)}; the issue has changed since.`)
    : null;
  const hasFooterMeta = Boolean(panel.sources || staleText);

  return (
    <Stack space="space.200">
      <Inline space="space.100" alignBlock="center">
        <Lozenge appearance={APPEARANCES[panel.state] || 'default'}>{panelStatusLabel(panel.state)}</Lozenge>
      </Inline>
      {assignment ? (
        <SectionMessage appearance={assignment[0]} title={assignment[1]}>
          <Text>{assignment[2]}</Text>
        </SectionMessage>
      ) : null}
      {message ? (
        <SectionMessage appearance={panel.state === 'no-access' ? 'error' : 'information'} title={message[0]}>
          <Text>{message[1]}</Text>
        </SectionMessage>
      ) : null}
      {panel.autoAnalyseEnabled === false && !panel.settingsUnavailable ? (
        <Text size="small" color="color.text.subtle">Auto-analysis is off for this site; use “Analyse this issue” to request a suggestion.</Text>
      ) : null}
      {panel.outcome ? (
        <Inline space="space.050" alignBlock="center" shouldWrap>
          <Text>Resolved by</Text>
          <User accountId={panel.outcome.resolverAccountId} />
          <Box><Text>— {outcomeMatchText(panel.outcome)}</Text></Box>
          <Popup
            isOpen={outcomeInfoOpen}
            onClose={() => setOutcomeInfoOpen(false)}
            placement="bottom-end"
            role="dialog"
            label="About this outcome"
            trigger={(triggerProps) => (
              <Pressable
                {...triggerProps}
                padding="space.025"
                backgroundColor={outcomeInfoOpen ? 'color.background.neutral.subtle.pressed' : 'color.background.neutral.subtle'}
                xcss={CHEVRON_PRESSABLE_XCSS}
                onClick={() => setOutcomeInfoOpen((open) => !open)}
              >
                <Inline space="space.0" alignBlock="center">
                  <Icon
                    glyph="information-circle"
                    size="small"
                    color="color.text.subtle"
                    label="About this outcome"
                  />
                </Inline>
              </Pressable>
            )}
            content={() => (
              <Box xcss={{ width: '260px', padding: 'space.150' }}>
                <Text size="small">This resolution now counts as evidence for future similar issues.</Text>
              </Box>
            )}
          />
        </Inline>
      ) : null}
      {panel.state === 'ambiguous' ? (
        <SectionMessage appearance="warning" title="Similar resolver evidence">
          <Text>The leading candidates have similar scores. Review their evidence before choosing an owner.</Text>
        </SectionMessage>
      ) : null}
      {shownCandidates.length ? (
        <Stack space="space.150">
          {panel.explanation?.summary ? <Text>{panel.explanation.summary}</Text> : null}
          <Box
            xcss={{
              backgroundColor: 'elevation.surface',
              borderWidth: 'border.width',
              borderStyle: 'solid',
              borderColor: 'color.border',
              borderRadius: 'radius.large',
              overflow: 'hidden',
            }}
          >
            <Stack space="space.0">
              <Box
                xcss={{
                  backgroundColor: 'elevation.surface',
                  padding: 'space.150',
                  ...(accordionOpen ? {
                    borderBottomWidth: 'border.width',
                    borderBottomStyle: 'solid',
                    borderBottomColor: 'color.border',
                  } : {}),
                }}
              >
                <Inline space="space.100" alignBlock="center" spread="space-between">
                  <Box><Text weight="semibold">{suggestedExpertsHeading(shownCandidates)}</Text></Box>
                  <Pressable
                    padding="space.050"
                    backgroundColor="color.background.neutral.subtle"
                    xcss={CHEVRON_PRESSABLE_XCSS}
                    onClick={() => setAccordionOpen((open) => !open)}
                  >
                    <Inline space="space.0" alignBlock="center">
                      <Icon
                        glyph={accordionOpen ? 'chevron-down' : 'chevron-right'}
                        size="medium"
                        label={accordionToggleLabel(accordionOpen)}
                      />
                    </Inline>
                  </Pressable>
                </Inline>
              </Box>
              {accordionOpen ? (
                <Box
                  xcss={{
                    backgroundColor: 'elevation.surface.sunken',
                    padding: 'space.150',
                  }}
                >
                  <Stack space="space.100">
                    {shownCandidates.map((candidate, index) => {
                      const expanded = isExpertExpanded(expandedExperts, candidate.accountId, index);
                      const canAssign = hasVisibleEvidence(candidate);
                      return (
                        <Box
                          key={candidate.accountId}
                          xcss={{
                            backgroundColor: 'elevation.surface',
                            borderWidth: 'border.width',
                            borderStyle: 'solid',
                            borderColor: 'color.border',
                            borderRadius: 'radius.medium',
                            padding: 'space.150',
                          }}
                        >
                          <Stack space="space.100">
                            <Inline space="space.100" alignBlock="start" spread="space-between">
                              <PersonIdentity person={candidate} />
                              <Box xcss={{ height: '48px' }}>
                                <Inline space="space.0" alignBlock="center">
                                  <Pressable
                                    padding="space.050"
                                    backgroundColor="color.background.neutral.subtle"
                                    xcss={CHEVRON_PRESSABLE_XCSS}
                                    onClick={() => setExpandedExperts((current) => toggleExpertExpanded(current, candidate.accountId, index))}
                                  >
                                    <Inline space="space.0" alignBlock="center">
                                      <Icon
                                        glyph={expanded ? 'chevron-down' : 'chevron-right'}
                                        size="small"
                                        label={expertToggleLabel(candidate, expanded, index)}
                                      />
                                    </Inline>
                                  </Pressable>
                                  <Box xcss={{ width: '0px', height: '48px' }} />
                                </Inline>
                              </Box>
                            </Inline>
                            {expanded ? (
                              <Stack space="space.100">
                                <PersonEvidenceGroups person={candidate} />
                                {canAssign ? (
                                  <Inline alignInline="end">
                                    <Button appearance="primary" isDisabled={busy || assignmentLocked} onClick={() => review(candidate)}>Assign</Button>
                                  </Inline>
                                ) : null}
                              </Stack>
                            ) : null}
                          </Stack>
                        </Box>
                      );
                    })}
                  </Stack>
                </Box>
              ) : null}
              {accordionOpen ? (
                <Box
                  xcss={{
                    backgroundColor: 'elevation.surface',
                    borderTopWidth: 'border.width',
                    borderTopStyle: 'solid',
                    borderTopColor: 'color.border',
                    padding: 'space.150',
                  }}
                >
                  <Inline
                    space="space.100"
                    alignBlock="center"
                    spread={hasFooterMeta ? 'space-between' : undefined}
                    alignInline={hasFooterMeta ? undefined : 'end'}
                    shouldWrap
                  >
                    {hasFooterMeta ? (
                      <Stack space="space.050">
                        {panel.sources ? (
                          <Text size="small" color="color.text.subtle">{panel.sources}</Text>
                        ) : null}
                        {staleText ? (
                          <Text size="small" color="color.text.subtle">{staleText}</Text>
                        ) : null}
                      </Stack>
                    ) : null}
                    <Inline space="space.100" alignBlock="center" shouldWrap>
                      {showAnalyse
                        ? <Button isDisabled={busy} onClick={analyse}>Analyse this issue</Button>
                        : <Button isDisabled={busy} onClick={refresh}>Refresh suggestions</Button>}
                    </Inline>
                  </Inline>
                </Box>
              ) : null}
            </Stack>
          </Box>
        </Stack>
      ) : null}
      {panel.singleExpert && shownCandidates.length ? (
        <SectionMessage appearance="warning">
          {(panel.concentration?.people ?? 1) === 1 ? (
            <Inline space="space.050" alignBlock="center" shouldWrap>
              <Text>Knowledge concentration:</Text>
              <User accountId={shownCandidates[0].accountId} />
              <Box><Text>is the only person with credited evidence (resolved issues, authored PRs or runbook authorship) for similar work.</Text></Box>
            </Inline>
          ) : (
            <Inline space="space.050" alignBlock="center" shouldWrap>
              <User accountId={shownCandidates[0].accountId} />
              <Box><Text>holds {Math.round((panel.concentration?.topShare || 0) * 100)}% of the credited evidence for similar work.</Text></Box>
            </Inline>
          )}
          {panel.backup?.accountId ? (
            <Inline space="space.050" alignBlock="center">
              <Text>Possible backup:</Text>
              <User accountId={panel.backup.accountId} />
            </Inline>
          ) : <Text>No backup with evidence</Text>}
        </SectionMessage>
      ) : null}
      {!shownCandidates.length && hasFooterMeta ? (
        <Stack space="space.050">
          {panel.sources ? (
            <Text size="small" color="color.text.subtle">{panel.sources}</Text>
          ) : null}
          {staleText ? (
            <Text size="small" color="color.text.subtle">{staleText}</Text>
          ) : null}
        </Stack>
      ) : null}
      {!shownCandidates.length ? (
        <Inline space="space.100" alignBlock="center" shouldWrap>
          {showAnalyse
            ? <Button isDisabled={busy} onClick={analyse}>Analyse this issue</Button>
            : <Button isDisabled={busy} onClick={refresh}>Refresh suggestions</Button>}
        </Inline>
      ) : null}
      <ModalTransition>
        {confirmation ? (
          <Modal onClose={() => { if (!busy) setConfirmation(null); }}>
            <ModalHeader><ModalTitle>Confirm assignment</ModalTitle></ModalHeader>
            <ModalBody>
              <Stack space="space.100">
                <Text>Assign {panel.issueKey || 'this issue'} to the selected owner?</Text>
                <User accountId={confirmation.accountId} />
                <Text>Your Jira permissions and the current recommendation will be checked again before assignment.</Text>
              </Stack>
            </ModalBody>
            <ModalFooter>
              <Button isDisabled={busy} onClick={() => setConfirmation(null)}>Cancel</Button>
              <Button appearance="primary" isDisabled={busy} onClick={approve}>Confirm and assign</Button>
            </ModalFooter>
          </Modal>
        ) : null}
      </ModalTransition>
    </Stack>
  );
};

ForgeReconciler.render(<OwnerPanel />);
