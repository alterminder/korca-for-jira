import React from 'react';
import { Box, Inline, Label, Stack, Text, Toggle } from '@forge/react';

export function SettingToggle({ id, label, description, checked, disabled, onChange }) {
  return (
    <Stack space="space.050">
      <Inline space="space.100" alignBlock="center">
        <Toggle id={id} isChecked={checked} isDisabled={disabled} onChange={onChange} />
        <Box><Label labelFor={id}>{label}</Label></Box>
      </Inline>
      <Box><Text size="small" color="color.text.subtle">{description}</Text></Box>
    </Stack>
  );
}
