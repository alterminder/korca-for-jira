import React from 'react';
import { Badge, Box, Inline, Link, Lozenge, Stack, Text, User } from '@forge/react';
import { dedupePulls, evidenceCountsText, pullSource } from '../product/summary.js';
import { siteOrigin, safeHttpUrl } from '../product/links.js';

export function scoreBadge(score) {
  return <Badge>{score.toFixed(2)}</Badge>;
}

export function jiraIssuesSearchUrl(evidence) {
  const withUrl = (evidence || []).find((item) => item && item.webUrl);
  const origin = withUrl ? siteOrigin(withUrl.webUrl) : null;
  if (!origin) return null;
  const keys = (evidence || []).map((item) => item.key).filter(Boolean);
  if (!keys.length) return null;
  return `${origin}/issues/?jql=${encodeURIComponent(`key in (${keys.join(',')})`)}`;
}

export function EvidenceGroup({ label, children }) {
  return (
    <Stack space="space.050">
      <Box>
        <Text size="small" color="color.text.subtle">{label}</Text>
      </Box>
      <Box>{children}</Box>
    </Stack>
  );
}

const GROUP_CAP = 5;

const titleCap = (chips) => (chips >= 3 ? '40%' : (chips === 2 ? '55%' : '72%'));

export function personEvidenceCounts(person) {
  const evidence = person?.evidence || [];
  const pulls = dedupePulls(person?.pulls);
  const docs = person?.docs || [];
  return person?.counts || {
    issues: evidence.length,
    prs: pulls.length,
    docs: docs.length,
  };
}

export function PersonIdentity({ person }) {
  const counts = personEvidenceCounts(person);
  return (
    <Inline space="space.100" alignBlock="center" shouldWrap>
      <User accountId={person.accountId} />
      {scoreBadge(person.score || 0)}
      <Box><Text size="small" color="color.text.subtle">{evidenceCountsText(counts)}</Text></Box>
    </Inline>
  );
}

export function PersonEvidenceGroups({ person }) {
  const evidence = person.evidence || [];
  const pulls = dedupePulls(person.pulls);
  const docs = person.docs || [];
  const shownEvidence = evidence.slice(0, GROUP_CAP);
  const moreEvidence = evidence.length - shownEvidence.length;
  const searchUrl = moreEvidence > 0 ? jiraIssuesSearchUrl(evidence) : null;
  const shownPulls = pulls.slice(0, GROUP_CAP);
  const morePulls = pulls.length - shownPulls.length;
  const shownDocs = docs.slice(0, GROUP_CAP);
  const moreDocs = docs.length - shownDocs.length;

  const resolvedLine = [];
  shownEvidence.forEach((item, index) => {
    if (index > 0) resolvedLine.push(<Box key={`sep-${item.key}`}><Text>{'·'}</Text></Box>);
    const issueHref = safeHttpUrl(item.webUrl);
    resolvedLine.push(issueHref
      ? <Link key={item.key} href={issueHref} openNewTab>{item.key}</Link>
      : <Box key={item.key}><Text>{item.key}</Text></Box>);
  });

  if (!shownEvidence.length && !shownPulls.length && !shownDocs.length) {
    return <Text size="small" color="color.text.subtle">No visible evidence</Text>;
  }

  return (
    <Stack space="space.100">
      {shownEvidence.length ? (
        <EvidenceGroup label="Linked issues">
          <Stack space="space.050">
            <Inline space="space.050" alignBlock="baseline" shouldWrap>{resolvedLine}</Inline>
            {searchUrl ? (
              <Box><Link href={searchUrl} openNewTab>{`Show all ${evidence.length} in Jira`}</Link></Box>
            ) : null}
          </Stack>
        </EvidenceGroup>
      ) : null}
      {shownPulls.length ? (
        <EvidenceGroup label="Pull requests">
          <Stack space="space.050">
            {shownPulls.map((pr) => {
              const source = pullSource(pr.url);
              const prHref = safeHttpUrl(pr.url);
              return (
                <Inline key={`${pr.id}@${pr.issueKey}`} space="space.100" alignBlock="start" shouldWrap>
                  <Box xcss={{ maxWidth: titleCap((pr.status ? 1 : 0) + (pr.counted ? 0 : 1) + (source ? 1 : 0)) }}>
                    {prHref ? <Link href={prHref} openNewTab>{pr.title || prHref}</Link> : <Text>{pr.title || pr.id}</Text>}
                  </Box>
                  {source ? (
                    <Box><Text size="small" color="color.text.subtle">{source}</Text></Box>
                  ) : null}
                  {pr.status ? <Lozenge>{pr.status}</Lozenge> : null}
                  {pr.counted ? null : <Lozenge appearance="default">context only</Lozenge>}
                </Inline>
              );
            })}
            {morePulls > 0 ? (
              <Text size="small" color="color.text.subtle">{`+${morePulls} more`}</Text>
            ) : null}
          </Stack>
        </EvidenceGroup>
      ) : null}
      {shownDocs.length ? (
        <EvidenceGroup label="Runbooks">
          <Stack space="space.050">
            {shownDocs.map((doc) => {
              const docHref = safeHttpUrl(doc.url);
              return (
                <Inline key={`${doc.pageId}-${doc.role}`} space="space.100" alignBlock="start" shouldWrap>
                  <Box xcss={{ maxWidth: titleCap(1) }}>
                    {docHref ? <Link href={docHref} openNewTab>{doc.title || docHref}</Link> : <Text>{doc.title || doc.pageId}</Text>}
                  </Box>
                  <Lozenge>{doc.role === 'creator' ? 'author' : 'contributor'}</Lozenge>
                </Inline>
              );
            })}
            {moreDocs > 0 ? (
              <Text size="small" color="color.text.subtle">{`+${moreDocs} more`}</Text>
            ) : null}
          </Stack>
        </EvidenceGroup>
      ) : null}
    </Stack>
  );
}

export function PersonEvidence({ person }) {
  return (
    <Stack space="space.100">
      <PersonIdentity person={person} />
      <PersonEvidenceGroups person={person} />
    </Stack>
  );
}
