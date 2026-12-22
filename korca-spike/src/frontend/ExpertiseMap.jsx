import React, { useEffect, useRef, useState } from 'react';
import ForgeReconciler, {
  Badge, Box, Button, DynamicTable, EmptyState, Heading, HorizontalStackBarChart, Icon, Inline, Label,
  Lozenge, Modal, ModalBody, ModalFooter, ModalHeader, ModalTitle, ModalTransition, Pagination, Popup, Pressable,
  SectionMessage, Select, Spinner, Stack, Text, Textfield, Toggle, Tooltip, User,
} from '@forge/react';
import { invoke } from '@forge/bridge';
import {
  checkedStatusLabel, compareImpactTopics, evidenceCountsText, pageFromIndex, pageNumbers, personTopicCounts,
  personTopicsSortKey, pollDecision, riskRank, selectedFilterLabel, topSharePercent,
} from '../product/summary.js';
import { parseAreaList, parseSpaceKeys, sourcesLine } from '../product/settings.js';
import { SettingToggle } from './SettingControls.jsx';
import { PersonEvidence, scoreBadge } from './EvidenceGroups.jsx';

function formatScanTime(value) {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

const AREA_CHART_WIDTH = 740;

const AREA_CHART_LIMIT = 15;
const MAP_PAGE_SIZE = 10;
const PAGE_SIZE_OPTIONS = [
  { value: '10', label: '10' },
  { value: '20', label: '20' },
];

// The Areas chart's risk-band colours, matched to the risk lozenges everywhere
// else: single expert = removed red, concentrated = inprogress blue, shared =
// success green. colorPalette takes browser-valid CSS colours keyed by the
// colorAccessor value — design-token name strings are NOT resolved here and
// render black, so these are the light-theme hex values of the bold background
// tokens the bold lozenges use (color.background.danger.bold /
// color.background.information.bold / color.background.success.bold).
// The array order also fixes the legend: single expert, concentrated, shared.
const AREA_RISK_PALETTE = [
  { key: 'single-expert', value: '#C9372C' },
  { key: 'concentrated', value: '#1868DB' },
  { key: 'shared', value: '#5B7F24' },
];

const STATE_MESSAGES = {
  'build-failed': ['warning', 'The map did not start building', 'Korca could not start building the map for this project.'],
  unavailable: ['error', 'Expertise map unavailable', 'Korca could not read the expertise map. Nothing was changed.'],
  'no-access': ['error', 'No access', 'You do not have access to this Jira project.'],
};

const EMPTY_MAP_TEXT = 'Korca learns from resolved issues: label resolved issues with korca-topic-<name>, and the map fills in automatically.';

const MAP_VIEWS = ['topics', 'areas', 'people'];
const VIEW_LABELS = { topics: 'Topics', areas: 'Areas', people: 'People' };

const TOPIC_SORTS = [
  { value: 'urgency', label: 'Most urgent' },
  { value: 'topic', label: 'Topic A\u2013Z' },
  { value: 'people', label: 'Fewest people' },
  { value: 'active', label: 'Most active (30 d)' },
];
const PEOPLE_SORTS = [
  { value: 'urgency', label: 'Most exposed' },
  { value: 'topic', label: 'Name A-Z' },
  { value: 'people', label: 'Most topics' },
];

function riskLozenge(row) {
  if (row.status === 'unavailable') return <Lozenge>unavailable</Lozenge>;
  if (!row.experts.length) return <Lozenge>no evidence</Lozenge>;
  if (row.risk === 'single-expert') return <Lozenge appearance="removed" isBold>single expert</Lozenge>;
  if (row.risk === 'concentrated') return <Lozenge appearance="inprogress" isBold>concentrated</Lozenge>;
  return <Lozenge appearance="success">shared</Lozenge>;
}

function riskTooltipText(row) {
  const people = row.busFactor || row.experts.length;
  if (people <= 1) return '1 person has evidence';
  const top = row.experts[0];
  const name = (top && top.displayName) || 'the top expert';
  const share = Math.round((row.topShare || 0) * 100);
  return `${people} people have evidence \u00b7 ${name} holds ${share}%`;
}

function peopleEvidenceText(count) {
  const people = Math.max(Number(count) || 0, 0);
  return people === 1 ? '1 person has evidence' : `${people} people have evidence`;
}

function exposureLozenge(exposure) {
  if (exposure === 'high') return <Lozenge appearance="removed" isBold>high</Lozenge>;
  if (exposure === 'medium') return <Lozenge appearance="inprogress" isBold>medium</Lozenge>;
  return <Lozenge appearance="success">low</Lozenge>;
}

function riskAfterLozenge(risk) {
  if (risk === 'no-one') return <Lozenge appearance="removed" isBold>no one left</Lozenge>;
  if (risk === 'single-expert') return <Lozenge appearance="removed" isBold>single expert</Lozenge>;
  if (risk === 'concentrated') return <Lozenge appearance="inprogress" isBold>concentrated</Lozenge>;
  return <Lozenge appearance="success">shared</Lozenge>;
}

// One aligned item in the Expert / Score / Evidence columns (and the modal
// rows). Every item in every column is the SAME fixed-height box with its
// content vertically centred, so item k sits level across the columns. This
// UI Kit's xcss has no flex/alignItems (display only takes block/inline/
// inline-block/none), so centring comes from Inline's alignBlock="center":
// the zero-width 40px sizer below gives the Inline the full item height, and
// alignBlock then centres every real child on the item's midline. Without
// the sizer the Inline shrink-wraps its tallest child and sits top-aligned,
// which left the score badge and counts ~8px above the avatar centre. xcss
// height takes a length (space tokens are padding/margin only); 40px
// comfortably fits the avatar chip. The same Stack spacing is used in all
// three columns. `height` is a prop because the summary cards reuse this
// centring box at 48px, where the key person's <User/> chip and a Heading must
// land on the same optical line.
function ExpertItem({ children, height = '40px' }) {
  return (
    <Box xcss={{ height }}>
      <Inline space="space.050" alignBlock="center">
        {children}
        <Box xcss={{ width: '0px', height }} />
      </Inline>
    </Box>
  );
}

function expertAvatar(expert) {
  return (
    <Tooltip content={expert.displayName || expert.accountId}>
      <User accountId={expert.accountId} hideDisplayName />
    </Tooltip>
  );
}

function SummaryCard({ label, icon, tooltip = null, value, subline }) {
  return (
    <Box xcss={{
      borderWidth: 'border.width',
      borderStyle: 'solid',
      borderColor: 'color.border',
      borderRadius: 'radius.large',
      padding: 'space.200',
      backgroundColor: 'elevation.surface.raised',
      width: '100%',
      '@media (min-width: 30rem)': { width: '48%' },
      '@media (min-width: 48rem)': { width: '24%' },
    }}
    >
      <Stack space="space.075">
        <Inline space="space.100" alignBlock="start" spread="space-between">
          <Inline space="space.050" alignBlock="center">
            <Heading size="small">{label}</Heading>
            {tooltip ? (
              <Tooltip content={tooltip}>
                <Box>
                  <Icon glyph="information-circle" label={tooltip} size="small" color="color.text.subtle" />
                </Box>
              </Tooltip>
            ) : null}
          </Inline>
          <Box xcss={{ backgroundColor: 'color.background.neutral', borderRadius: 'radius.small', padding: 'space.050', width: '32px', height: '32px' }}>
            <Icon glyph={icon} label="" color="color.icon.subtle" />
          </Box>
        </Inline>
        <ExpertItem height="48px">
          {typeof value === 'string' ? <Heading size="large">{value}</Heading> : value}
        </ExpertItem>
        <Text size="small" color="color.text.subtle">{subline}</Text>
      </Stack>
    </Box>
  );
}

function FilterDropdown({ label, value, options, disabled, onSelect }) {
  const [open, setOpen] = useState(false);
  // This UI Kit's Button drops unknown props (live-verified: aria-label never
  // reaches the DOM), so the accessible name is composed from real content:
  // a visually-hidden 1px Box holds the label Text, and the chevron Icon's
  // own label is empty so it adds nothing to the button's name. The visible
  // value stays medium-weight like Jira's filter dropdowns.
  return (
    <Popup
      isOpen={open}
      onClose={() => setOpen(false)}
      placement="bottom-start"
      autoFocus={false}
      trigger={(triggerProps) => (
        <Button
          {...triggerProps}
          appearance="subtle"
          isSelected={open}
          isDisabled={disabled}
          onClick={() => setOpen(!open)}
        >
          <Inline space="space.050" alignBlock="center">
            <Box xcss={{ width: '1px', height: '1px', overflow: 'hidden' }}>
              <Text size="small">{label}</Text>
            </Box>
            <Text as="span" weight="medium">{selectedFilterLabel(options, value)}</Text>
            <Icon glyph="chevron-down" label="" size="small" />
          </Inline>
        </Button>
      )}
      content={() => (
        <Stack space="space.025">
          {options.map((option) => (
            <Button
              key={option.value}
              appearance="subtle"
              shouldFitContainer
              isSelected={option.value === value}
              iconBefore={option.value === value ? 'check' : undefined}
              onClick={() => { onSelect(option.value); setOpen(false); }}
            >
              {option.label}
            </Button>
          ))}
        </Stack>
      )}
    />
  );
}

function MapPager({ id, map, view, pageSize, disabled, noun, onPageSize, onPage }) {
  if (!map.matched) return null;
  const selectedRows = PAGE_SIZE_OPTIONS.find((option) => option.value === String(pageSize)) || PAGE_SIZE_OPTIONS[0];
  return (
    <Inline space="space.150" alignBlock="center" spread="space-between" shouldWrap>
      <Box>
        <Text size="small" color="color.text.subtle">{`Showing ${map.from} – ${map.to} of ${map.matched} ${noun}`}</Text>
      </Box>
      <Inline space="space.150" alignBlock="center" shouldWrap>
        <Inline space="space.050" alignBlock="center">
          <Box><Label labelFor={id}>Rows</Label></Box>
          <Select
            id={id}
            appearance="subtle"
            spacing="compact"
            options={PAGE_SIZE_OPTIONS}
            value={selectedRows}
            isDisabled={disabled}
            onChange={(next) => { if (next?.value) onPageSize(Number(next.value)); }}
          />
        </Inline>
        {/* The page list and index mapping are the pure helpers the tests
            cover (pageNumbers / pageFromIndex). Forge's Pagination onChange
            receives the page VALUE (the number in the pages array), not an
            index — unlike the underlying Atlaskit signature — so the value
            maps straight to the server page param. The server clamps a stale
            page on its side too, so a click racing a shrinking set still
            lands on a real page. T10 review P2: onChange is guarded while
            disabled/loading — right after a view switch the pager still
            shows the OLD view's page count until the new read lands, and an
            unguarded click would send a stale page for the new view. The
            `key` on the view remounts the pager on every switch so no
            internal selection state survives into the new view. */}
        <Pagination
          key={view}
          label={`${noun} pages`}
          pages={pageNumbers(map.pages)}
          selectedIndex={Math.max((map.page || 1) - 1, 0)}
          onChange={(page) => {
            if (disabled) return;
            onPage(pageFromIndex(Number(page) - 1, map.pages));
          }}
        />
      </Inline>
    </Inline>
  );
}

function SettingsPopup({ open, onOpenChange, map, onSaved }) {
  const [read, setRead] = useState(null);
  const [spaces, setSpaces] = useState(null);
  const [form, setForm] = useState(null);
  const [spaceText, setSpaceText] = useState('');
  const [areaText, setAreaText] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState(null);
  const submitting = useRef(false);
  const openingId = useRef(0);
  const pendingWrite = useRef(null);

  useEffect(() => {
    if (!open) return undefined;
    openingId.current += 1;
    const myOpening = openingId.current;
    let active = true;
    setRead(null);
    setSpaces(null);
    setForm(null);
    setSpaceText('');
    setAreaText('');
    setNotice(null);
    const readFresh = () => {
      Promise.all([
        invoke('readKorcaMapSettings').catch(() => ({ state: 'unavailable', message: 'Korca settings could not be read. Nothing was changed.' })),
        invoke('listKorcaSpaces').catch(() => ({ state: 'unavailable' })),
      ]).then(([next, spaceList]) => {
        if (!active || openingId.current !== myOpening) return;
        setRead(next);
        setSpaces(spaceList);
        if (next.state === 'ok') {
          setForm({ ...next.settings });
          setSpaceText((next.settings.confluenceSpaces || []).join(', '));
          setAreaText((next.settings.areas || []).join(', '));
        }
      });
    };
    if (pendingWrite.current) {
      setBusy(true);
      pendingWrite.current.catch(() => {}).finally(() => {
        if (!active || openingId.current !== myOpening) return;
        setBusy(false);
        readFresh();
      }).catch((error) => {
        console.error('Korca settings popup: fresh read after pending save failed', error);
      });
    } else {
      setBusy(false);
      readFresh();
    }
    return () => { active = false; };
  }, [open]);

  async function save() {
    if (submitting.current || pendingWrite.current || !form || read?.state !== 'ok') return;
    let keys = form.confluenceSpaces || [];
    if (spaces?.state !== 'ok') {
      const parsed = parseSpaceKeys(spaceText);
      if (parsed.invalid.length) {
        setNotice(['error', 'Invalid space keys', `These tokens are not valid space keys (uppercase letters and digits only): ${parsed.invalid.join(', ')}`]);
        return;
      }
      keys = parsed.keys;
    }
    const parsedAreas = parseAreaList(areaText);
    if (parsedAreas.invalid.length) {
      setNotice(['error', 'Invalid areas', `These tokens are not valid area names (plain names without commas, "Other" is reserved, ${parsedAreas.invalid.join(', ')}).`]);
      return;
    }
    submitting.current = true;
    setBusy(true);
    setNotice(null);
    const myOpening = openingId.current;
    const write = invoke('saveKorcaSettings', {
      pullRequestsEnabled: form.pullRequestsEnabled,
      confluenceEnabled: form.confluenceEnabled,
      autoAnalyseEnabled: form.autoAnalyseEnabled,
      confluenceSpaces: keys,
      areas: parsedAreas.areas,
    });
    write.catch(() => {});
    pendingWrite.current = write;
    try {
      const result = await write;
      if (result.state === 'ok') {
        onSaved();
        if (openingId.current !== myOpening) return;
        setForm({ ...result.settings });
        setSpaceText((result.settings.confluenceSpaces || []).join(', '));
        setAreaText((result.settings.areas || []).join(', '));
        setNotice(['success', 'Settings saved', 'Changes apply immediately to new reads; the map is refreshing.']);
      } else {
        if (openingId.current !== myOpening) return;
        setNotice(['error', 'Settings not saved', result.message || 'Korca settings could not be saved. Nothing was changed.']);
      }
    } catch {
      if (openingId.current !== myOpening) return;
      setNotice(['error', 'Settings not saved', 'Korca settings could not be saved. Nothing was changed.']);
    } finally {
      if (pendingWrite.current === write) pendingWrite.current = null;
      submitting.current = false;
      if (openingId.current === myOpening) {
        setBusy(false);
      }
    }
  }

  const flags = map.sourceFlags || {};
  const loading = open && read === null;
  const saving = open && busy && read === null;
  const admin = read?.state === 'ok' && read.admin === true;
  const settings = (read?.state === 'ok' && form) ? form : {
    pullRequestsEnabled: flags.pullRequestsEnabled !== false,
    confluenceEnabled: flags.confluenceEnabled !== false,
    autoAnalyseEnabled: flags.autoAnalyseEnabled !== false,
    confluenceSpaces: [],
    areas: [],
  };
  const usePicker = admin && spaces?.state === 'ok';
  const options = usePicker ? [
    ...spaces.spaces.map(({ key, name }) => ({ label: name === key ? key : `${name} (${key})`, value: key })),
    ...(settings.confluenceSpaces || [])
      .filter((key) => !spaces.spaces.some((space) => space.key === key))
      .map((key) => ({ label: key, value: key })),
  ] : [];
  const selected = options.filter(({ value }) => (settings.confluenceSpaces || []).includes(value));

  return (
    <Popup
      isOpen={open}
      onClose={() => onOpenChange(false)}
      placement="bottom-end"
      role="dialog"
      label="Korca settings"
      trigger={(triggerProps) => (
        <Box xcss={{
          width: '40px',
          height: '40px',
          borderWidth: 'border.width',
          borderStyle: 'solid',
          borderColor: 'color.border',
          borderRadius: 'radius.medium',
        }}
        >
          <Tooltip content="Korca settings">
            <Pressable
              {...triggerProps}
              backgroundColor={open ? 'color.background.neutral.subtle.pressed' : 'elevation.surface'}
              paddingInline="space.075"
              xcss={{ display: 'block', width: '38px', height: '38px', borderRadius: 'radius.medium' }}
              onClick={() => onOpenChange(!open)}
            >
              <Icon glyph="settings" label="Korca settings" />
            </Pressable>
          </Tooltip>
        </Box>
      )}
      content={() => (
        <Box xcss={{ width: '360px', padding: 'space.200' }}>
          <Stack space="space.200">
            <Heading size="small">Korca settings</Heading>
            {saving ? (
              <Inline space="space.100" alignBlock="center">
                <Spinner label="Saving Korca settings" />
                <Box><Text size="small" color="color.text.subtle">Saving… the previous change is still being written.</Text></Box>
              </Inline>
            ) : loading ? (
              <Inline space="space.100" alignBlock="center">
                <Spinner label="Loading Korca settings" />
                <Box><Text size="small" color="color.text.subtle">Reading the current settings…</Text></Box>
              </Inline>
            ) : null}
            {read?.state === 'unavailable' ? (
              <SectionMessage appearance="error" title="Settings unavailable">
                <Text>{read.message}</Text>
              </SectionMessage>
            ) : null}
            {notice ? (
              <SectionMessage appearance={notice[0]} title={notice[1]}>
                <Text>{notice[2]}</Text>
              </SectionMessage>
            ) : null}
            <SettingToggle
              id="map-settings-pr"
              label="Pull requests"
              description="Linked PRs and their creators count as evidence."
              checked={settings.pullRequestsEnabled}
              disabled={!admin || busy || loading}
              onChange={(event) => setForm({ ...form, pullRequestsEnabled: Boolean(event?.target?.checked) })}
            />
            <SettingToggle
              id="map-settings-confluence"
              label="Confluence runbooks"
              description="Runbook authorship counts as evidence."
              checked={settings.confluenceEnabled}
              disabled={!admin || busy || loading}
              onChange={(event) => setForm({ ...form, confluenceEnabled: Boolean(event?.target?.checked) })}
            />
            <Stack space="space.050">
              <Label labelFor="map-settings-spaces">Confluence spaces</Label>
              {usePicker ? (
                <Select
                  id="map-settings-spaces"
                  inputId="map-settings-spaces-input"
                  isMulti
                  isClearable
                  isDisabled={busy || loading || !settings.confluenceEnabled}
                  options={options}
                  value={selected}
                  placeholder="All spaces"
                  onChange={(value) => setForm({ ...form, confluenceSpaces: (value || []).map(({ value: key }) => key) })}
                />
              ) : (
                <Textfield
                  id="map-settings-spaces"
                  isDisabled={!admin || busy || loading || !settings.confluenceEnabled}
                  value={admin ? spaceText : (settings.confluenceSpaces || []).join(', ')}
                  placeholder="All spaces (empty), or comma-separated keys"
                  onChange={(event) => setSpaceText(event?.target?.value ?? '')}
                />
              )}
              <Box><Text size="small" color="color.text.subtle">Empty means all spaces.</Text></Box>
            </Stack>
            <Stack space="space.050">
              <Label labelFor="map-settings-areas">Expertise areas</Label>
              <Textfield
                id="map-settings-areas"
                isDisabled={!admin || busy || loading}
                value={admin ? areaText : (settings.areas || []).join(', ')}
                placeholder="Default areas (empty), or comma-separated names"
                onChange={(event) => setAreaText(event?.target?.value ?? '')}
              />
              <Box><Text size="small" color="color.text.subtle">Empty uses the default areas; unmatched topics show as Other.</Text></Box>
            </Stack>
            <SettingToggle
              id="map-settings-auto"
              label="Auto-analyse new issues"
              description="Analyse newly created issues automatically."
              checked={settings.autoAnalyseEnabled}
              disabled={!admin || busy || loading}
              onChange={(event) => setForm({ ...form, autoAnalyseEnabled: Boolean(event?.target?.checked) })}
            />
            {admin ? (
              <Inline space="space.100" alignBlock="center">
                <Button appearance="primary" isDisabled={busy || loading || !form} onClick={save}>{busy ? 'Saving…' : 'Save'}</Button>
                <Box><Text size="small" color="color.text.subtle">{sourcesLine({ ...settings, confluenceSpaces: usePicker ? settings.confluenceSpaces : parseSpaceKeys(spaceText).keys })}</Text></Box>
              </Inline>
            ) : (
              <Box><Text size="small" color="color.text.subtle">Only Jira admins can change these settings.</Text></Box>
            )}
          </Stack>
        </Box>
      )}
    />
  );
}

const ExpertiseMap = () => {
  const [map, setMap] = useState(null);
  const [busy, setBusy] = useState(false);
  const [reading, setReading] = useState(false);
  const [detail, setDetail] = useState(null);
  const [leaving, setLeaving] = useState(null);
  const [admin, setAdmin] = useState(false);
  const [rebuild, setRebuild] = useState(null);
  const [params, setParams] = useState({
    view: 'topics', query: '', attention: false, sort: 'urgency', page: 1, pageSize: MAP_PAGE_SIZE, area: '',
  });
  const [queryDraft, setQueryDraft] = useState('');
  const [tick, setTick] = useState(0);
  const [statusTick, setStatusTick] = useState(0);
  const submitting = useRef(false);
  const seq = useRef(0);
  const pollUntil = useRef(0);
  const askedAt = useRef(0);
  const checkedBefore = useRef(null);
  const [awaiting, setAwaiting] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);

  useEffect(() => {
    let active = true;
    invoke('readKorcaAdmin').then((next) => { if (active) setAdmin(Boolean(next?.admin)); })
      .catch(() => { if (active) setAdmin(false); });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => {
      setParams((prev) => (prev.query === queryDraft ? prev : { ...prev, query: queryDraft, page: 1 }));
    }, 300);
    return () => clearTimeout(timer);
  }, [queryDraft]);

  useEffect(() => {
    const mine = seq.current + 1;
    seq.current = mine;
    const startedAt = Date.now();
    setReading(true);
    invoke('readExpertiseMap', params).then((next) => {
      if (seq.current !== mine) return;
      const needsPoll = next?.state === 'building' || next?.state === 'checking' || next?.state === 'pending'
        || (next?.state === 'done' && Boolean(next?.refreshing));
      if (needsPoll && pollUntil.current === 0) {
        pollUntil.current = startedAt + 180000;
        if (next?.state === 'done' && next?.refreshing) {
          askedAt.current = startedAt;
          checkedBefore.current = next?.checkedAt || null;
        }
      }
      setMap(next);
    }).catch(() => {
      if (seq.current !== mine) return;
      setMap({ state: 'unavailable', topics: [], people: [], matched: 0 });
    }).finally(() => {
      if (seq.current === mine) setReading(false);
    });
  }, [params, tick]);

  useEffect(() => {
    const decision = pollDecision({
      state: map?.state,
      awaiting,
      refreshing: Boolean(map?.refreshing),
      reading,
      checkedAt: map?.checkedAt || null,
      checkedBefore: checkedBefore.current,
      askedAt: askedAt.current,
      now: Date.now(),
      pollUntil: pollUntil.current,
    });
    if (decision.action === 'idle' || decision.action === 'settled') {
      pollUntil.current = 0;
      checkedBefore.current = null;
      if (awaiting) setAwaiting(false);
      return undefined;
    }
    if (decision.action === 'expired') {
      if (awaiting) setAwaiting(false);
      return undefined;
    }
    if (decision.action !== 'schedule') return undefined;
    if (decision.mode === 'status') {
      let active = true;
      const timer = setTimeout(() => {
        invoke('readExpertiseMap', { ...params, statusOnly: true }).then((next) => {
          if (!active) return;
          if (next?.state && next.state !== 'building' && next.state !== 'status') {
            setTick((n) => n + 1);
            return;
          }
          const advanced = checkedBefore.current
            ? Boolean(next?.checkedAt && next.checkedAt !== checkedBefore.current)
            : Date.parse(next?.checkedAt || 0) >= askedAt.current;
          if (next?.state === 'status' && (!next.refreshing || advanced)) {
            setAwaiting(false);
            setTick((n) => n + 1);
            return;
          }
          setStatusTick((n) => n + 1);
        }).catch(() => {
          if (active) setStatusTick((n) => n + 1);
        });
      }, decision.delayMs);
      return () => { active = false; clearTimeout(timer); };
    }
    const timer = setTimeout(() => setTick((n) => n + 1), decision.delayMs);
    return () => clearTimeout(timer);
  }, [map?.state, map?.checkedAt, map?.refreshing, awaiting, reading, tick, statusTick, params]);

  const setView = (view) => {
    setQueryDraft('');
    setParams((prev) => ({
      ...prev, view, query: '', area: '', attention: false, page: 1,
      sort: view === 'people' && prev.sort === 'active' ? 'urgency' : prev.sort,
    }));
  };
  const openAreaTopics = (area) => {
    setQueryDraft('');
    setParams((prev) => ({
      ...prev, view: 'topics', area, query: '', attention: false, page: 1,
    }));
  };
  const setSort = (sort) => setParams((prev) => ({ ...prev, sort, page: 1 }));
  const setPage = (page) => setParams((prev) => ({ ...prev, page }));
  const setPageSize = (pageSize) => setParams((prev) => (prev.pageSize === pageSize ? prev : { ...prev, pageSize, page: 1 }));
  const setAttention = (attention) => setParams((prev) => ({ ...prev, attention, page: 1 }));
  const setArea = (area) => setParams((prev) => ({ ...prev, area, page: 1 }));

  async function buildNow() {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    try {
      const receipt = await invoke('buildExpertiseMapNow');
      if (receipt?.ok) {
        pollUntil.current = Date.now() + 180000;
        setMap((prev) => ({ ...(prev || {}), state: 'building', message: null }));
      } else {
        setMap((prev) => ({ ...(prev || {}), state: 'build-failed', message: receipt?.message || null }));
      }
    } catch {
      setMap((prev) => ({ ...(prev || {}), state: 'build-failed', message: 'Korca could not start building the map for this project.' }));
    } finally {
      setBusy(false);
      submitting.current = false;
    }
  }

  async function check() {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    try {
      const next = await invoke('checkExpertiseMap');
      if (next?.state === 'checking') {
        askedAt.current = Date.now();
        checkedBefore.current = map?.checkedAt || next?.publishedAt || null;
        pollUntil.current = Date.now() + 180000;
        setAwaiting(true);
        if (map?.state === 'done') {
          setMap((prev) => (prev ? { ...prev, refreshing: true } : prev));
          return;
        }
      }
      setTick((n) => n + 1);
    } catch {
      setMap((prev) => (prev ? { ...prev, checkFailed: true } : prev));
    } finally {
      setBusy(false);
      submitting.current = false;
    }
  }

  async function rebuildIndex() {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    try {
      setRebuild((await invoke('rebuildExpertiseIndex')) || null);
    } catch {
      setRebuild({ ok: false, message: 'Korca could not queue the index rebuild.' });
    } finally {
      setBusy(false);
      submitting.current = false;
    }
  }

  async function refresh() {
    if (submitting.current) return;
    submitting.current = true;
    const mine = seq.current + 1;
    seq.current = mine;
    pollUntil.current = 0;
    checkedBefore.current = null;
    const startedAt = Date.now();
    setBusy(true);
    setReading(true);
    try {
      const next = await invoke('readExpertiseMap', params);
      if (seq.current !== mine) return;
      if (next?.state === 'building' || next?.state === 'checking' || next?.state === 'pending'
        || (next?.state === 'done' && Boolean(next?.refreshing))) {
        pollUntil.current = startedAt + 180000;
        if (next?.state === 'done' && next?.refreshing) {
          askedAt.current = startedAt;
          checkedBefore.current = next?.checkedAt || null;
        }
      }
      setMap(next);
    } catch {
      if (seq.current !== mine) return;
      setMap({ state: 'unavailable', topics: [], people: [], matched: 0 });
    } finally {
      if (seq.current === mine) setReading(false);
      setBusy(false);
      submitting.current = false;
    }
  }

  async function openTopic(row) {
    const key = row.topicKey || row.label;
    setDetail({ key, row, state: 'loading' });
    try {
      const next = await invoke('readTopicDetail', { topicKey: key });
      setDetail((prev) => (prev?.key !== key
        ? prev
        : { key, row, state: next.state, topic: next.topic, changed: next.changed, truncated: next.truncated }));
    } catch {
      setDetail((prev) => (prev?.key === key ? { ...prev, state: 'unavailable' } : prev));
    }
  }

  async function openImpact(person) {
    setLeaving({ person, state: 'loading' });
    try {
      const next = await invoke('readTopicImpact', { accountId: person.accountId });
      setLeaving((prev) => (prev?.person?.accountId !== person.accountId
        ? prev
        : { person, state: next.state, impacted: next.person, changed: next.changed, truncated: next.truncated }));
    } catch {
      setLeaving((prev) => (prev?.person?.accountId === person.accountId ? { ...prev, state: 'unavailable' } : prev));
    }
  }

  if (!map) return <Spinner label="Loading expertise map" />;
  const message = STATE_MESSAGES[map.state];
  const checkedAt = formatScanTime(map.checkedAt);
  const hasIndex = !['building', 'empty', 'build-failed'].includes(map.state);
  if (map.state === 'building') {
    return (
      <Box xcss={{ paddingBlockStart: 'space.300' }}>
        <Stack space="space.200">
          <Inline space="space.100" alignBlock="center">
            <Spinner label="Building the expertise map" />
            <Box><Text>Building the expertise map…</Text></Box>
          </Inline>
          <Box>
            <Text size="small" color="color.text.subtle">
              Korca is reading this project’s resolved issues. The map appears on its own when the build finishes; this usually takes about a minute for a small project.
            </Text>
          </Box>
        </Stack>
      </Box>
    );
  }
  if (map.state === 'empty') {
    return (
      <Box xcss={{ paddingBlockStart: 'space.300' }}>
        <EmptyState header="No topics yet" description={EMPTY_MAP_TEXT} />
      </Box>
    );
  }
  if (map.state === 'build-failed') {
    return (
      <Box xcss={{ paddingBlockStart: 'space.300' }}>
        <Stack space="space.200">
          <SectionMessage appearance="warning" title={STATE_MESSAGES['build-failed'][1]}>
            <Text>{map.message || STATE_MESSAGES['build-failed'][2]}</Text>
          </SectionMessage>
          <Inline space="space.100" alignBlock="center">
            <Button appearance="primary" isDisabled={busy} onClick={buildNow}>Build the map now</Button>
          </Inline>
        </Stack>
      </Box>
    );
  }
  if (map.state === 'checking') {
    return (
      <Box xcss={{ paddingBlockStart: 'space.300' }}>
        <Stack space="space.200">
          <Inline space="space.100" alignBlock="center">
            <Spinner label="Checking your access" />
            <Box><Text>Checking your access…</Text></Box>
          </Inline>
          <Box>
            <Text size="small" color="color.text.subtle">
              {'Korca is reading this project as you. The map appears once your own access to its evidence has been checked; nothing here is an estimate from someone else\u2019s view.'}
            </Text>
          </Box>
        </Stack>
      </Box>
    );
  }
  const summary = map.cards;
  const topics = map.topics || [];
  const rows = topics.map((row) => {
    const top = row.experts[0] || null;
    const others = row.experts.slice(1, 3);
    const share = topSharePercent(row);
    return {
      key: row.topicKey || row.label,
      cells: [
        {
          key: row.topic,
          content: (
            <Stack space="space.050">
              <Text>{row.topic}</Text>
              {(row.notes || []).map((note, index) => <Text key={index} size="small">{note}</Text>)}
            </Stack>
          ),
        },
        {
          key: 'top-expert',
          content: top ? (
            <Inline space="space.050" alignBlock="center" shouldWrap>
              <User accountId={top.accountId} />
              {share !== null
                ? <Box><Text size="small" color="color.text.subtle">{`\u00b7 ${share}%`}</Text></Box>
                : scoreBadge(top.score || 0)}
            </Inline>
          ) : <Text color="color.text.subtle">{'\u2014'}</Text>,
        },
        {
          key: 'other-experts',
          content: others.length ? (
            <Inline space="space.050" alignBlock="center" shouldWrap>
              {others.map((expert) => (
                <Box key={expert.accountId}>{expertAvatar(expert)}</Box>
              ))}
              {row.busFactor > 3 ? (
                <Tooltip content="More people have evidence; open View for all experts.">
                  <Badge>{`+${row.busFactor - 3}`}</Badge>
                </Tooltip>
              ) : null}
            </Inline>
          ) : <Text color="color.text.subtle">{'\u2014'}</Text>,
        },
        {
          key: 'counts',
          content: top
            ? <Box><Text>{evidenceCountsText(top.counts)}</Text></Box>
            : <Text color="color.text.subtle">No credited evidence</Text>,
        },
        {
          key: 'active',
          content: (
            <Tooltip content="Done issues created in the last 30 days, from the evidence checked for you">
              <Box><Text>{row.recentIssues > 0 ? row.recentIssues : '\u2014'}</Text></Box>
            </Tooltip>
          ),
        },
        {
          key: riskRank(row),
          content: row.experts.length
            ? <Tooltip content={riskTooltipText(row)}>{riskLozenge(row)}</Tooltip>
            : riskLozenge(row),
        },
        {
          key: 'evidence',
          content: <Button appearance="link" onClick={() => openTopic(row)}>View</Button>,
        },
      ],
    };
  });
  const showCards = Boolean(summary) && (map.state === 'done' || topics.length > 0);
  const exposureRank = { high: 3, medium: 2, low: 1 };
  const peopleRows = (map.people || []).map((person) => {
    const counts = personTopicCounts(person);
    const badges = [];
    if (counts.only > 0) {
      badges.push(<Badge key="only" appearance="removed">{`${counts.only} single expert`}</Badge>);
    }
    if (counts.top > 0) {
      badges.push(<Badge key="top" appearance="information">{`${counts.top} top expert`}</Badge>);
    }
    if (counts.backup > 0) {
      badges.push(<Badge key="backup">{`${counts.backup} backup`}</Badge>);
    }
    return {
      key: person.accountId,
      cells: [
        { key: person.accountId, content: <User accountId={person.accountId} /> },
        {
          key: personTopicsSortKey(person),
          content: badges.length
            ? <Inline space="space.050" shouldWrap>{badges}</Inline>
            : <Text>{'\u2014'}</Text>,
        },
        { key: exposureRank[person.exposure], content: exposureLozenge(person.exposure) },
        {
          key: 'leave',
          content: <Button appearance="link" onClick={() => openImpact(person)}>Impact</Button>,
        },
      ],
    };
  });

  const areas = map.areas || [];
  const areaRows = areas.map((entry) => ({
    key: entry.area,
    cells: [
      {
        key: entry.area,
        content: (
          <Button appearance="link" spacing="none" onClick={() => openAreaTopics(entry.area)}>
            {entry.area}
          </Button>
        ),
      },
      { key: entry.topics, content: <Text>{entry.topics}</Text> },
      { key: entry.atRisk, content: <Text>{`${entry.atRisk} of ${entry.topics}`}</Text> },
      {
        key: 'people',
        content: entry.topPeople.length ? (
          <Inline space="space.150" alignBlock="center" shouldWrap>
            {entry.topPeople.map((person) => (
              <User key={person.accountId} accountId={person.accountId} />
            ))}
          </Inline>
        ) : <Text>{'\u2014'}</Text>,
      },
    ],
  }));
  const areaChartData = map.areaChart || [];
  const areaChartCount = new Set(areaChartData.map((entry) => entry.area)).size;
  const viewLoading = reading || (Boolean(map.view) && map.view !== params.view);
  const areaChartSubtitle = 'Topics per risk band by area, in your checked evidence. Single expert and concentrated bands are the at-risk ones.'
    + (areaChartCount >= AREA_CHART_LIMIT
      ? ` Showing the ${AREA_CHART_LIMIT} riskiest areas.`
      : '');
  const areaFilterOptions = [
    { value: '', label: 'All areas' },
    ...(map.areaOptions || []).map((option) => ({ value: option.area, label: `${option.area} (${option.count})` })),
  ];
  const selectedArea = map.area ?? params.area;
  if (selectedArea && !areaFilterOptions.some((option) => option.value === selectedArea)) {
    areaFilterOptions.push({ value: selectedArea, label: `${selectedArea} (0)` });
  }
  const selectedAreaOption = areaFilterOptions.find(
    (option) => option.value === selectedArea,
  ) || areaFilterOptions[0];

  const impactTopics = [...(leaving?.impacted?.topics || [])].sort(compareImpactTopics);
  const orphaned = impactTopics.filter((entry) => entry.busFactorAfter === 0).length;
  const backed = impactTopics.length - orphaned;

  return (
    // layout: basic removes Jira's page header AND its content padding, so
    // the toolbar would sit flush against the project tab bar; this restores
    // the breathing room a native Jira page has above its first control.
    // paddingInlineEnd: Jira's shell gives the app frame a 40px left inset
    // but only ~15px on the right (its scrollbar gutter), so the page adds
    // space.300 (24px) on the right to land every row ~40px from the
    // viewport's right edge, matching the left. Measured live at both Jira
    // sidebar widths; the left inset comes from the shell, not from here.
    <Box xcss={{ paddingBlockStart: 'space.300', paddingInlineEnd: 'space.300' }}>
      <Stack space="space.200">
        <Inline space="space.100" alignBlock="center" shouldWrap>
          {hasIndex ? <Button appearance="primary" isDisabled={busy || awaiting} onClick={check}>Check again</Button> : null}
          {hasIndex ? <Button isDisabled={busy} onClick={refresh}>Refresh</Button> : null}
          {hasIndex && admin ? <Button isDisabled={busy} onClick={rebuildIndex}>Rebuild index</Button> : null}
          {checkedStatusLabel({ checkedAt, refreshing: Boolean(map.refreshing) }) ? (
            <Box>
              <Text size="small" color="color.text.subtle">
                {checkedStatusLabel({ checkedAt, refreshing: Boolean(map.refreshing) })}
              </Text>
            </Box>
          ) : null}
          {map.coverage === 'topics' ? (
            <Box><Text size="small" color="color.text.subtle">{`Checked ${map.topicsCovered} of your topics; totals cover those`}</Text></Box>
          ) : null}
          {map.coverage === 'sources' ? (
            <Box><Text size="small" color="color.text.subtle">Checked every topic for you; a pull request or runbook source could not be read.</Text></Box>
          ) : null}
          {hasIndex && map.sources ? <Box><Text size="small" color="color.text.subtle">{map.sources}</Text></Box> : null}
        </Inline>
        {rebuild ? (
          <SectionMessage appearance={rebuild.ok ? 'success' : 'warning'} title={rebuild.ok ? 'Rebuild queued' : 'Rebuild not started'}>
            <Text>{rebuild.ok
              ? 'Korca is re-reading this project. Your map refreshes on its own as your access is checked.'
              : rebuild.message || 'Korca could not start the rebuild.'}</Text>
          </SectionMessage>
        ) : null}
        {message ? (
          <SectionMessage appearance={message[0]} title={message[1]}>
            <Text>{map.message || message[2]}</Text>
          </SectionMessage>
        ) : null}
        {map.changed ? (
          <SectionMessage appearance="warning" title="Some results changed since your last check">
            <Text>
              {'Some evidence on this page could no longer be checked as you, so those results are not listed. Korca is re-checking your access now; refresh in a moment for counts that include them.'}
            </Text>
          </SectionMessage>
        ) : null}
        {map.recheckFailed ? (
          <SectionMessage appearance="error" title="This page could not be re-checked">
            <Text>{'Korca could not verify this page\u2019s evidence against your current access, so no rows are listed. Nothing was changed in Jira.'}</Text>
          </SectionMessage>
        ) : null}
        {showCards ? (
          <Inline space="space.0" rowSpace="space.200" spread="space-between" alignBlock="stretch" shouldWrap>
            <SummaryCard
              label="Suggestion accuracy"
              icon="target"
              tooltip="When an issue is resolved, Korca checks whether the person who resolved it was its #1 (or a top-3) suggestion. Counts only resolved issues you can see."
              value={summary.trackRecord.value}
              subline={summary.trackRecord.subline}
            />
            <SummaryCard
              label="Fragile topics"
              icon="link-broken"
              tooltip="Counts only topics with checked evidence. Topics with no evidence or unavailable status are excluded, matching the Areas view."
              value={summary.atRisk.value}
              subline={summary.atRisk.subline}
            />
            <SummaryCard
              label="Key person"
              icon="person-warning"
              value={summary.keyPerson.accountId ? <User accountId={summary.keyPerson.accountId} /> : 'None'}
              subline={summary.keyPerson.subline}
            />
            <SummaryCard
              label="Riskiest area"
              icon="focus-area"
              value={(summary.riskiestArea && summary.riskiestArea.value) || 'None'}
              subline={(summary.riskiestArea && summary.riskiestArea.subline) || 'No area at risk'}
            />
          </Inline>
        ) : null}
        {map.state === 'done' && !map.query && !map.attention && (map.cards?.atRisk?.total ?? 0) === 0 ? (
          <SectionMessage appearance="information" title="Nothing in your checked evidence yet">
            <Text>{'No topic in this project has evidence Korca could check as you yet. Issues you can see, PRs Korca can read and runbooks you can open all count.'}</Text>
          </SectionMessage>
        ) : null}
        {map.state === 'done' || topics.length || peopleRows.length || areaRows.length ? (
          <Stack space="space.200">
            <Inline space="space.150" alignBlock="center" spread="space-between" shouldWrap>
              <Heading size="small">{VIEW_LABELS[params.view] || 'Topics'}</Heading>
              <Inline space="space.100" alignBlock="center">
                <Box xcss={{
                  borderWidth: 'border.width',
                  borderStyle: 'solid',
                  borderColor: 'color.border',
                  borderRadius: 'radius.medium',
                  padding: 'space.050',
                }}
                >
                  <Inline space="space.100" alignBlock="center">
                    {MAP_VIEWS.map((view) => {
                      const active = params.view === view;
                      return (
                        <Pressable
                          key={view}
                          paddingBlock="space.050"
                          paddingInline="space.150"
                          backgroundColor={active ? 'color.background.selected' : 'color.background.neutral.subtle'}
                          xcss={{
                            display: 'block',
                            borderRadius: 'radius.small',
                            borderWidth: 'border.width',
                            borderStyle: active ? 'solid' : 'none',
                            borderColor: 'color.border.selected',
                            ':hover': { backgroundColor: active ? 'color.background.selected.hovered' : 'color.background.neutral.subtle.hovered' },
                          }}
                          onClick={() => setView(view)}
                        >
                          <Text as="span" weight="regular" color={active ? 'color.text.selected' : 'color.text'}>{VIEW_LABELS[view]}</Text>
                        </Pressable>
                      );
                    })}
                  </Inline>
                </Box>
                <SettingsPopup
                  open={settingsOpen}
                  onOpenChange={setSettingsOpen}
                  map={map}
                  onSaved={() => setTick((n) => n + 1)}
                />
              </Inline>
            </Inline>
            {params.view === 'topics' ? (
              <Box xcss={{ paddingBlockStart: 'space.200' }}>
                <Stack space="space.150">
                  <Inline space="space.150" alignBlock="center" shouldWrap>
                    <Box xcss={{ width: '240px' }}>
                      <Textfield
                        id="topic-search"
                        width="240px"
                        placeholder="Search topic names"
                        value={queryDraft}
                        onChange={(event) => setQueryDraft(event?.target?.value ?? '')}
                      />
                    </Box>
                    <FilterDropdown
                      label="Sort topics"
                      value={map.sort || params.sort}
                      options={TOPIC_SORTS}
                      disabled={reading || busy}
                      onSelect={setSort}
                    />
                    <FilterDropdown
                      label="Filter by area"
                      value={selectedAreaOption.value}
                      options={areaFilterOptions}
                      disabled={reading || busy}
                      onSelect={setArea}
                    />
                    <Box><Toggle
                      id="needs-attention-only"
                      isChecked={Boolean(map.attention)}
                      onChange={(event) => setAttention(Boolean(event?.target?.checked))}
                    /></Box>
                    <Box><Label labelFor="needs-attention-only">Needs attention only</Label></Box>
                  </Inline>
                  <Box xcss={{ width: '100%' }}>
                    <DynamicTable
                      label="Project expertise map: topics, top expert, other experts, evidence, active in 30 days and risk"
                      rowsPerPage={Math.max(map.pageSize || params.pageSize, rows.length, 1)}
                      page={1}
                      isLoading={viewLoading}
                      isFixedSize
                      emptyView={viewLoading ? undefined : (map.query ? 'No topic in your checked evidence matches that search.' : 'No topics in your checked evidence.')}
                      head={{
                        cells: [
                          { key: 'topic', content: 'Topic', width: 16 },
                          { key: 'top-expert', content: 'Top expert', width: 20 },
                          { key: 'other-experts', content: 'Other experts', width: 10 },
                          { key: 'counts', content: 'Evidence', width: 22 },
                          { key: 'active', content: 'Active (30 d)', width: 9 },
                          { key: 'risk', content: 'Risk', width: 15 },
                          { key: 'evidence', content: 'View', width: 8 },
                        ],
                      }}
                      rows={rows}
                    />
                  </Box>
                  <MapPager
                    id="topics-rows"
                    map={map}
                    view={params.view}
                    pageSize={params.pageSize}
                    disabled={reading || busy}
                    noun="topics"
                    onPageSize={setPageSize}
                    onPage={setPage}
                  />
                </Stack>
              </Box>
            ) : null}
            {params.view === 'areas' ? (
              <Box xcss={{ paddingBlockStart: 'space.200' }}>
                <Stack space="space.150">
                  {areaChartData.length ? (
                    <Box xcss={{ width: '100%' }}>
                      <HorizontalStackBarChart
                        title="Riskiest areas"
                        subtitle={areaChartSubtitle}
                        data={areaChartData}
                        xAccessor="area"
                        yAccessor="topics"
                        colorAccessor="risk"
                        colorPalette={AREA_RISK_PALETTE}
                        width={AREA_CHART_WIDTH}
                        height={Math.max(320, Math.min(720, 160 + areaChartCount * 34))}
                      />
                    </Box>
                  ) : !viewLoading ? (
                    <Box><Text size="small" color="color.text.subtle">No topic in your checked evidence has an area and credited experts to chart.</Text></Box>
                  ) : null}
                  <Box xcss={{ width: '100%' }}>
                    <DynamicTable
                      label="Areas in your checked evidence: topics, at-risk topics and top people"
                      rowsPerPage={Math.max(map.pageSize || params.pageSize, areaRows.length, 1)}
                      page={1}
                      isLoading={viewLoading}
                      isFixedSize
                      emptyView={viewLoading ? undefined : 'No topic in your checked evidence maps to an area yet.'}
                      head={{
                        cells: [
                          { key: 'area', content: 'Area', width: 24 },
                          { key: 'topics', content: 'Topics', width: 14 },
                          { key: 'atRisk', content: 'At risk', width: 18 },
                          { key: 'people', content: 'Top people', width: 44 },
                        ],
                      }}
                      rows={areaRows}
                    />
                  </Box>
                  <MapPager
                    id="areas-rows"
                    map={map}
                    view={params.view}
                    pageSize={params.pageSize}
                    disabled={reading || busy}
                    noun="areas"
                    onPageSize={setPageSize}
                    onPage={setPage}
                  />
                  <Inline space="space.050" alignBlock="start">
                    <Box><Icon glyph="information-circle" label="" size="small" color="color.text.subtle" /></Box>
                    <Box>
                      <Text size="small" color="color.text.subtle">
                        {'An area names the part of the system a topic belongs to, derived from the evidence checked for you: a korca-area- label, then the majority component, then the topic name. Top people lists each area\u2019s leading experts by topic count.'}
                      </Text>
                    </Box>
                  </Inline>
                </Stack>
              </Box>
            ) : null}
            {params.view === 'people' ? (
              <Box xcss={{ paddingBlockStart: 'space.200' }}>
              <Stack space="space.150">
                <Inline space="space.150" alignBlock="center" shouldWrap>
                  <Box xcss={{ width: '240px' }}>
                    <Textfield
                      id="people-search"
                      width="240px"
                      placeholder="Search people"
                      value={queryDraft}
                      onChange={(event) => setQueryDraft(event?.target?.value ?? '')}
                    />
                  </Box>
                  <FilterDropdown
                    label="Sort people"
                    value={map.sort || params.sort}
                    options={PEOPLE_SORTS}
                    disabled={reading || busy}
                    onSelect={setSort}
                  />
                </Inline>
                <Box xcss={{ width: '100%' }}>
                  <DynamicTable
                    label="People with credited expertise in your checked evidence: topics they own, lead or back up, and departure exposure"
                    rowsPerPage={Math.max(map.pageSize || params.pageSize, peopleRows.length, 1)}
                    page={1}
                    isLoading={viewLoading}
                    isFixedSize
                    emptyView={viewLoading ? undefined : (map.query ? 'No person in your checked evidence matches that search.' : 'No people with credited evidence.')}
                    head={{
                      cells: [
                        { key: 'person', content: 'Person', width: 26 },
                        { key: 'topics', content: 'Topics', width: 40 },
                        { key: 'exposure', content: 'Exposure', width: 16 },
                        { key: 'leave', content: 'If they leave', width: 18 },
                      ],
                    }}
                    rows={peopleRows}
                  />
                </Box>
                <MapPager
                  id="people-rows"
                  map={map}
                  view={params.view}
                  pageSize={params.pageSize}
                  disabled={reading || busy}
                  noun="people"
                  onPageSize={setPageSize}
                  onPage={setPage}
                />
                <Inline space="space.050" alignBlock="start">
                  <Box><Icon glyph="information-circle" label="" size="small" color="color.text.subtle" /></Box>
                  <Box>
                    <Text size="small" color="color.text.subtle">
                      {'Single expert: nobody else has evidence. Top expert: ranked #1, others also know it. Backup: ranked #2\u20133, could take over. Counts cover each topic\u2019s top 3 experts.'}
                    </Text>
                  </Box>
                </Inline>
              </Stack>
              </Box>
            ) : null}
          </Stack>
        ) : null}
        {map.recheckLimited > 0 ? (
          <Box><Text size="small" color="color.text.subtle">{`Some of this page's topics (${map.recheckLimited}) were beyond this read\u2019s check budget and are not listed. Check again covers them.`}</Text></Box>
        ) : null}
        {map.namesTruncated ? (
          <Box><Text size="small" color="color.text.subtle">{'Some names are beyond this read\u2019s lookup budget, so those people show as avatars only.'}</Text></Box>
        ) : null}
        {map.truncated ? (
          <Box><Text size="small" color="color.text.subtle">Some evidence was beyond the read budget; counts may be partial.</Text></Box>
        ) : null}
        <ModalTransition>
          {detail ? (
            <Modal onClose={() => setDetail(null)}>
              <ModalHeader>
                <ModalTitle isMultiline={false}>
                  <Inline space="space.100" alignBlock="center" shouldWrap>
                    <Text>{(detail.topic || detail.row).topic}</Text>
                    {detail.topic ? riskLozenge(detail.topic) : null}
                  </Inline>
                </ModalTitle>
              </ModalHeader>
              <ModalBody>
                {detail.state === 'loading' ? (
                  <Inline space="space.100" alignBlock="center">
                    <Spinner label="Re-checking this topic" />
                    <Box><Text size="small" color="color.text.subtle">Re-checking this topic as you…</Text></Box>
                  </Inline>
                ) : detail.state === 'gone' ? (
                  <SectionMessage appearance="warning" title="No longer in your checked evidence">
                    <Text>{'This topic\u2019s evidence could not be checked as you just now, so nothing is listed. Nothing was changed in Jira.'}</Text>
                  </SectionMessage>
                ) : detail.state === 'unavailable' ? (
                  <SectionMessage appearance="error" title="Could not re-check this topic">
                    <Text>Korca could not read the topic right now. Nothing was changed.</Text>
                  </SectionMessage>
                ) : (
                  <Stack space="space.300">
                    <Stack space="space.100">
                      <Text size="small" color="color.text.subtle">{peopleEvidenceText(detail.topic.busFactor)}</Text>
                      {detail.changed ? (
                        <Text size="small">{'Some of this topic\u2019s evidence changed since your last check, so it is not counted here.'}</Text>
                      ) : null}
                      {(detail.topic.notes || []).map((note, index) => <Text key={index} size="small">{note}</Text>)}
                    </Stack>
                    {detail.topic.experts.length ? detail.topic.experts.map((expert) => (
                      <PersonEvidence key={expert.accountId} person={expert} />
                    )) : <Text>No credited evidence for this topic.</Text>}
                  </Stack>
                )}
              </ModalBody>
              <ModalFooter>
                <Button onClick={() => setDetail(null)}>Close</Button>
              </ModalFooter>
            </Modal>
          ) : null}
        </ModalTransition>
        <ModalTransition>
          {leaving ? (
            <Modal width="large" onClose={() => setLeaving(null)}>
              <ModalHeader>
                <ModalTitle isMultiline={false}>
                  {(leaving.impacted || leaving.person).displayName
                    ? `If ${(leaving.impacted || leaving.person).displayName} leaves`
                    : 'If they leave'}
                </ModalTitle>
              </ModalHeader>
              <ModalBody>
                {leaving.state === 'loading' ? (
                  <Inline space="space.100" alignBlock="center">
                    <Spinner label="Re-checking this person" />
                    <Box><Text size="small" color="color.text.subtle">{'Re-checking this person\u2019s topics as you…'}</Text></Box>
                  </Inline>
                ) : leaving.state === 'gone' ? (
                  <SectionMessage appearance="warning" title="No longer in your checked evidence">
                    <Text>{'This person\u2019s topics could not be checked as you just now, so nothing is listed. Nothing was changed in Jira.'}</Text>
                  </SectionMessage>
                ) : leaving.state === 'unavailable' ? (
                  <SectionMessage appearance="error" title="Could not re-check this person">
                    <Text>Korca could not read the impact right now. Nothing was changed.</Text>
                  </SectionMessage>
                ) : (
                  <Stack space="space.200">
                    {orphaned > 0 ? (
                      <SectionMessage
                        appearance="warning"
                        title={`${orphaned} topic${orphaned === 1 ? '' : 's'} would have nobody with evidence`}
                      >
                        <Text>{backed} have a backup.</Text>
                      </SectionMessage>
                    ) : (
                      <Text>{`All ${impactTopics.length} topics have a backup.`}</Text>
                    )}
                    {leaving.changed ? (
                      <Text size="small">{'Some evidence changed since your last check, so it is not counted here.'}</Text>
                    ) : null}
                    <Box xcss={{ width: '100%' }}>
                      <DynamicTable
                        label={`Topics ${leaving.person.accountId} contributes to, with their rank, risk after leaving and backup`}
                        rowsPerPage={10}
                        isFixedSize
                        head={{
                          cells: [
                            { key: 'topic', content: 'Topic', width: 30 },
                            { key: 'rank', content: 'Their rank', width: 16 },
                            { key: 'riskAfter', content: 'Risk after', width: 24 },
                            { key: 'backup', content: 'Backup', width: 30 },
                          ],
                        }}
                        rows={impactTopics.map((entry) => ({
                          key: entry.topicKey || entry.topic,
                          cells: [
                            {
                              key: entry.topic,
                              content: <ExpertItem><Box><Text>{entry.topic}</Text></Box></ExpertItem>,
                            },
                            {
                              key: entry.rank,
                              content: (
                                <ExpertItem>
                                  <Tooltip content={`Score ${entry.score.toFixed(2)}`}>
                                    <Inline space="space.050" alignBlock="baseline">
                                      <Box><Text weight="bold">{`#${entry.rank}`}</Text></Box>
                                      <Box><Text color="color.text.subtle">{`of ${entry.busFactorAfter + 1}`}</Text></Box>
                                    </Inline>
                                  </Tooltip>
                                </ExpertItem>
                              ),
                            },
                            {
                              key: entry.riskAfter || 'shared',
                              content: (
                                <ExpertItem>
                                  {riskAfterLozenge(entry.riskAfter)}
                                </ExpertItem>
                              ),
                            },
                            {
                              key: entry.backup ? entry.backup.accountId : 'none',
                              content: entry.backup ? (
                                <ExpertItem>
                                  <User accountId={entry.backup.accountId} />
                                </ExpertItem>
                              ) : (
                                <ExpertItem>
                                  <Box><Text color="color.text.subtle">{'\u2014'}</Text></Box>
                                </ExpertItem>
                              ),
                            },
                          ],
                        }))}
                      />
                    </Box>
                    {leaving.truncated ? (
                      <Text size="small" color="color.text.subtle">
                        {'Some of this person\u2019s topics were beyond this read\u2019s budget and are not listed.'}
                      </Text>
                    ) : null}
                    <Text size="small" color="color.text.subtle">
                      {'Backup is the next person in line with evidence; the lozenge is the topic\u2019s risk without them.'}
                    </Text>
                  </Stack>
                )}
              </ModalBody>
              <ModalFooter>
                <Button onClick={() => setLeaving(null)}>Close</Button>
              </ModalFooter>
            </Modal>
          ) : null}
        </ModalTransition>
      </Stack>
    </Box>
  );
};

ForgeReconciler.render(<ExpertiseMap />);
