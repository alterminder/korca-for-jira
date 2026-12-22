import React, { useEffect, useRef, useState } from 'react';
import ForgeReconciler, {
  Box, Button, Inline, Label, SectionMessage, Select, Spinner, Stack, Text, Textfield, Toggle, User,
} from '@forge/react';
import { invoke } from '@forge/bridge';
import { parseAreaList, parseSpaceKeys, sourcesLine } from '../product/settings.js';
import { SettingToggle } from './SettingControls.jsx';

function formatChangedTime(value) {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

const AdminSettings = () => {
  const [read, setRead] = useState(null);
  const [spaces, setSpaces] = useState(null);
  const [form, setForm] = useState(null);
  const [spaceText, setSpaceText] = useState('');
  const [areaText, setAreaText] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState(null);
  const [meta, setMeta] = useState({ updatedBy: null, updatedAt: null });
  const submitting = useRef(false);

  useEffect(() => {
    let active = true;
    Promise.all([
      invoke('readKorcaSettings').catch(() => ({ state: 'unavailable', message: 'Korca settings could not be read. Nothing was changed.' })),
      invoke('listKorcaSpaces').catch(() => ({ state: 'unavailable' })),
    ]).then(([next, spaceList]) => {
      if (!active) return;
      setRead(next);
      setSpaces(spaceList);
      if (next.state === 'ok') {
        setForm({ ...next.settings });
        setSpaceText((next.settings.confluenceSpaces || []).join(', '));
        setAreaText((next.settings.areas || []).join(', '));
        setMeta({ updatedBy: next.updatedBy, updatedAt: next.updatedAt });
      }
    });
    return () => { active = false; };
  }, []);

  async function save() {
    if (submitting.current || !form) return;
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
    try {
      const result = await invoke('saveKorcaSettings', {
        pullRequestsEnabled: form.pullRequestsEnabled,
        confluenceEnabled: form.confluenceEnabled,
        autoAnalyseEnabled: form.autoAnalyseEnabled,
        confluenceSpaces: keys,
        areas: parsedAreas.areas,
      });
      if (result.state === 'ok') {
        setForm({ ...result.settings });
        setSpaceText((result.settings.confluenceSpaces || []).join(', '));
        setAreaText((result.settings.areas || []).join(', '));
        setMeta({ updatedBy: result.updatedBy, updatedAt: result.updatedAt });
        setNotice(['success', 'Settings saved', 'Changes apply immediately to new reads; no rescan is needed.']);
      } else if (result.state === 'invalid') {
        setNotice(['error', 'Settings not saved', result.message]);
      } else {
        setNotice(['error', 'Settings not saved', result.message || 'Korca settings could not be saved. Nothing was changed.']);
      }
    } catch {
      setNotice(['error', 'Settings not saved', 'Korca settings could not be saved. Nothing was changed.']);
    } finally {
      setBusy(false);
      submitting.current = false;
    }
  }

  if (!read) return <Spinner label="Loading Korca settings" />;
  if (read.state !== 'ok') {
    return (
      <SectionMessage appearance="error" title={read.state === 'forbidden' ? 'Admin permission required' : 'Settings unavailable'}>
        <Text>{read.message}</Text>
      </SectionMessage>
    );
  }
  if (!form) return <Spinner label="Loading Korca settings" />;

  const changedAt = formatChangedTime(meta.updatedAt);
  const usePicker = spaces?.state === 'ok';
  const options = usePicker ? [
    ...spaces.spaces.map(({ key, name }) => ({ label: name === key ? key : `${name} (${key})`, value: key })),
    ...(form.confluenceSpaces || [])
      .filter((key) => !spaces.spaces.some((space) => space.key === key))
      .map((key) => ({ label: key, value: key })),
  ] : [];
  const selected = options.filter(({ value }) => (form.confluenceSpaces || []).includes(value));

  return (
    <Stack space="space.200">
      <Box>
        <Text size="small" color="color.text.subtle">
          Evidence sources and automatic analysis for this Jira site. Changes apply immediately to new reads.
        </Text>
      </Box>
      {notice ? (
        <SectionMessage appearance={notice[0]} title={notice[1]}>
          <Text>{notice[2]}</Text>
        </SectionMessage>
      ) : null}
      <Stack space="space.300">
        <Stack space="space.050">
          <Inline space="space.100" alignBlock="center">
            <Toggle id="korca-resolutions" isChecked isDisabled />
            <Box><Label labelFor="korca-resolutions">Jira resolutions (always on)</Label></Box>
          </Inline>
          <Box><Text size="small" color="color.text.subtle">Resolved similar issues and their actual resolution actors always count.</Text></Box>
        </Stack>
        <SettingToggle
          id="korca-pr-enabled"
          label="Pull requests (Bitbucket/GitHub)"
          description="Linked pull requests and their mapped creators count as evidence. Off: no PR evidence, ranking credit or PR context anywhere."
          checked={form.pullRequestsEnabled}
          disabled={busy}
          onChange={(event) => setForm({ ...form, pullRequestsEnabled: Boolean(event?.target?.checked) })}
        />
        <SettingToggle
          id="korca-confluence-enabled"
          label="Confluence runbooks"
          description="Runbook authorship counts as evidence. Off: no Confluence evidence or ranking credit anywhere."
          checked={form.confluenceEnabled}
          disabled={busy}
          onChange={(event) => setForm({ ...form, confluenceEnabled: Boolean(event?.target?.checked) })}
        />
        <Stack space="space.050">
          <Label labelFor="korca-spaces">Confluence spaces</Label>
          {usePicker ? (
            <Select
              id="korca-spaces"
              inputId="korca-spaces-input"
              isMulti
              isClearable
              isDisabled={busy || !form.confluenceEnabled}
              options={options}
              value={selected}
              placeholder="All spaces"
              onChange={(value) => setForm({ ...form, confluenceSpaces: (value || []).map(({ value: key }) => key) })}
            />
          ) : (
            <Textfield
              id="korca-spaces"
              isDisabled={busy || !form.confluenceEnabled}
              value={spaceText}
              placeholder="All spaces (empty), or comma-separated keys, e.g. KORCADOCS, OPS"
              onChange={(event) => setSpaceText(event?.target?.value ?? '')}
            />
          )}
          <Box>
            <Text size="small" color="color.text.subtle">
              Empty means all spaces. When set, only runbooks in these spaces earn credit.
              {!usePicker ? ' The space list could not be loaded; enter keys manually.' : ''}
            </Text>
          </Box>
        </Stack>
        <Stack space="space.050">
          <Label labelFor="korca-areas">Expertise areas</Label>
          <Textfield
            id="korca-areas"
            isDisabled={busy}
            value={areaText}
            placeholder="Default areas (empty), or comma-separated names, e.g. Backend, Infrastructure, Support"
            onChange={(event) => setAreaText(event?.target?.value ?? '')}
          />
          <Box>
            <Text size="small" color="color.text.subtle">
              {'The fixed list the expertise map groups topics into on its Areas tab. Empty uses the defaults (Backend, Frontend, Infrastructure, Data, Security, Quality, Support, Integrations). Changing the list re-maps topic names to the new list; a topic no area fits shows as Other.'}
            </Text>
          </Box>
        </Stack>
        <SettingToggle
          id="korca-auto-analyse"
          label="Auto-analyse new issues"
          description="Analyse newly created issues automatically. Off: nothing is queued on issue creation; the issue panel keeps its manual Analyse button."
          checked={form.autoAnalyseEnabled}
          disabled={busy}
          onChange={(event) => setForm({ ...form, autoAnalyseEnabled: Boolean(event?.target?.checked) })}
        />
      </Stack>
      <Inline space="space.100" alignBlock="center">
        <Button appearance="primary" isDisabled={busy} onClick={save}>Save</Button>
        <Box><Text size="small" color="color.text.subtle">{sourcesLine({ ...form, confluenceSpaces: usePicker ? form.confluenceSpaces : parseSpaceKeys(spaceText).keys })}</Text></Box>
      </Inline>
      {meta.updatedBy && changedAt ? (
        <Inline space="space.050" alignBlock="center" shouldWrap>
          <Text size="small" color="color.text.subtle">Last changed by</Text>
          <User accountId={meta.updatedBy} />
          <Box><Text size="small" color="color.text.subtle">on {changedAt}</Text></Box>
        </Inline>
      ) : (
        <Box><Text size="small" color="color.text.subtle">Defaults are in use; nothing has been changed yet.</Text></Box>
      )}
    </Stack>
  );
};

ForgeReconciler.render(<AdminSettings />);
