import { expect, test } from 'bun:test';

import { applyManagedBlock } from '../packages/@expo/agent-cli/src/agents/agentsMd';
import { generateAgentsMdBlock } from '../packages/@expo/agent-cli/src/agents/content';
import {
  BLOCK_START,
  BLOCK_END,
  EMPTY_SKILLS,
} from '../packages/@expo/agent-cli/src/agents/templateFormat';
import template from '../packages/@expo/agent-cli/src/agents/template.json';
import { extractTemplate, templateDiff, templatePath } from './agents-template';

const source = [
  'App instructions',
  BLOCK_START,
  ...template.lines,
  '',
  BLOCK_END,
  'App footer',
  '',
].join('\n');

test('only the managed body ships, and an empty index leaves the source unchanged', () => {
  expect(extractTemplate(source)).toEqual(template.lines);
  expect(applyManagedBlock(source, generateAgentsMdBlock({ packageSkills: [] }))).toBe(source);
});

test.each([
  source.replace(BLOCK_END, ''),
  source + BLOCK_START,
  source.replace(EMPTY_SKILLS, ''),
  source.replace(EMPTY_SKILLS, EMPTY_SKILLS + '\n' + EMPTY_SKILLS),
  source.replace(EMPTY_SKILLS, '') + EMPTY_SKILLS + '\n',
  source.replace('\n\n' + BLOCK_END, '\n' + BLOCK_END),
])('refuses a malformed release template %#', (markdown) => {
  expect(() => extractTemplate(markdown)).toThrow('expo-app/AGENTS.md');
});

test('previews the proposed instructions without modifying the snapshot', () => {
  const next = { ...template, lines: [...template.lines, 'New instructions'] };
  const diff = templateDiff(templatePath, JSON.stringify(next, null, 2) + '\n');
  expect(diff).toContain('+    "New instructions"');
});
