import { generateAgentsMdBlock } from '../content';
import template from '../template.json';
import { EMPTY_SKILLS } from '../templateFormat';

describe(generateAgentsMdBlock, () => {
  it('keeps the template intact when no package skills are linked', () => {
    const block = generateAgentsMdBlock({ packageSkills: [] });
    expect(block).toBe(template.lines.join('\n'));
    expect(block).toContain(EMPTY_SKILLS);
    expect(block).toContain('`npx @expo/agent-cli status`');
    expect(block).not.toMatch(/^- (Project|State|SDK|Native|Expo Go|Dev client):/m);
  });

  it('replaces only the empty index with the installed package skills', () => {
    const path = 'node_modules/expo-sqlite/skills/usage/SKILL.md';
    const block = generateAgentsMdBlock({
      packageSkills: [{ packageName: 'expo-sqlite', name: 'usage', path }],
    });
    const [before, after] = template.lines.join('\n').split(EMPTY_SKILLS);
    expect(block.startsWith(before!)).toBe(true);
    expect(block.endsWith(after!)).toBe(true);
    expect(block).toContain(`[${path}](${path})`);
    expect(block).not.toContain(EMPTY_SKILLS);
  });
});
