import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateExplanation } from './validation.mjs';

test('LLM explanation requires the exact schema and citations supplied as evidence', () => {
  const valid = { summary: 'The smoke evidence was supplied.', sourceIds: ['probe-evidence'] };
  assert.deepEqual(validateExplanation(JSON.stringify(valid), ['probe-evidence']), valid);
  assert.deepEqual(validateExplanation(`\`\`\`json\n${JSON.stringify(valid)}\n\`\`\``, ['probe-evidence']), valid);
  for (const value of ['not JSON', '{}', '{"summary":"Invented","sourceIds":["unknown"]}', '{"summary":"No citation","sourceIds":[]}', '{"summary":"Extra","sourceIds":["probe-evidence"],"assign":true}']) {
    assert.throws(() => validateExplanation(value, ['probe-evidence']));
  }
});
