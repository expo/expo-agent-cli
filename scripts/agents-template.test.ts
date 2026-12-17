import { expect, test } from 'bun:test';

import {
  applyManagedBlock,
  BLOCK_START,
  BLOCK_END,
} from '../packages/@expo/agent-cli/src/agents/agentsMd';
import { generateAgentsMdBlock } from '../packages/@expo/agent-cli/src/agents/content';
import { EMPTY_SKILLS } from '../packages/@expo/agent-cli/src/agents/skillIndex';
import template from '../packages/@expo/agent-cli/src/agents/template.json';
import { extractTemplate, templateRevision } from './agents-template';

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

test('pins main except at the exact pre-migration commit', () => {
  const main = 'a'.repeat(40);
  expect(templateRevision(main)).toBe(main);
  expect(templateRevision('4f76f6a5679fd1947db162f3539d225a9030dc98')).toBe(
    '66dbe6c5a8e645928f0b873c0bb57a9c5e82c2b9'
  );
  expect(() => templateRevision('')).toThrow();
});
