import { generateAgentsMdBlock } from '../content';

describe(generateAgentsMdBlock, () => {
  it('should point to status for the project state, and state none of it', () => {
    const block = generateAgentsMdBlock({
      packageSkills: [
        {
          packageName: 'expo-sqlite',
          name: 'usage',
          path: 'node_modules/expo-sqlite/skills/usage/SKILL.md',
        },
      ],
    });

    expect(block).not.toContain('## Expo project');
    expect(block).toContain(
      '`npx @expo/agent-cli status` — the SDK version, the native directories, whether Expo Go can run the app, and suggested next steps'
    );
    expect(block).not.toMatch(/^- (Project|State|SDK|Native|Expo Go|Dev client):/m);
    expect(block).toContain('(node_modules/expo-sqlite/skills/usage/SKILL.md)');
  });

  it('should list the everyday workflow and point to help for the rest', () => {
    const block = generateAgentsMdBlock({
      packageSkills: [],
    });

    for (const command of [
      '`npx @expo/agent-cli status`',
      '`npx @expo/agent-cli install <pkg>`',
      '`install --fix`',
      '`npx @expo/agent-cli dev --ios` (or `--android` or `--web`)',
      'Add `--plan`',
      '`npx @expo/agent-cli smoke --ios` (or `--android`)',
      'in place of the equivalent commands elsewhere in this file',
      'Use `bunx` instead of `npx` when `bun.lock` is present',
      '`npx @expo/agent-cli help workflow`',
      '`npx @expo/agent-cli help <command>`',
    ]) {
      expect(block).toContain(command);
    }
    expect(block).not.toContain('runtime:eval');
    expect(block).not.toMatch(/exit 20/);
  });

  it('should point at the local docs after the commands, without a machine path', () => {
    const block = generateAgentsMdBlock({
      packageSkills: [],
    });

    expect(block).toContain('## Expo docs');
    expect(block.indexOf('## Commands')).toBeLessThan(block.indexOf('## Expo docs'));
    expect(block.indexOf('## Expo docs')).toBeLessThan(block.indexOf('## Expo skills'));
    const search = block.indexOf('`npx @expo/agent-cli docs:search <query>`');
    expect(search).toBeGreaterThan(block.indexOf('## Expo docs'));
    expect(search).toBeLessThan(block.indexOf('`npx @expo/agent-cli docs:sync`'));
    expect(block).toContain('open `<path>.md` under the docs root');
    expect(block).not.toContain('agent-cli/docs');
  });

  it('should tell the agent when and how to send feedback, last in the block', () => {
    const block = generateAgentsMdBlock({
      packageSkills: [],
    });

    expect(block.indexOf('## Expo skills')).toBeLessThan(block.indexOf('## Feedback'));
    expect(block).toContain('`npx @expo/agent-cli feedback`');
    expect(block).not.toContain('Example: `npx @expo/agent-cli feedback');
    expect(block).toContain('Never include secrets or personal data.');
    expect(block).toContain('Show the user the message and get their consent before sending.');
    expect(block).toContain('If they decline, do not ask again this session.');
  });

  it('should point at skill sync when no verified skills are linked', () => {
    const block = generateAgentsMdBlock({
      packageSkills: [],
    });

    expect(block).toContain('@expo/agent-cli skills:sync');
    expect(block).toContain('No package skills');
    expect(block).not.toContain('SKILL.md');
  });

  it('should point to expo-overview before the package index even when no package skills are linked', () => {
    const block = generateAgentsMdBlock({
      packageSkills: [],
    });

    expect(block).toContain('start with the `expo-overview` skill.');
    expect(block).toContain(
      'If unavailable, ask the user whether to run `npx @expo/agent-cli agents:setup` to install Expo skills for their user account.'
    );
    expect(block.indexOf('`expo-overview`')).toBeLessThan(block.indexOf('## Package skills'));
    expect(block).toContain('No package skills are available.');
    expect(block).not.toContain('/.codex/plugins/');
  });

  it('should generate the same block twice, so a rerun rewrites nothing', () => {
    const context = {
      packageSkills: [
        {
          packageName: 'expo-sqlite',
          name: 'usage',
          path: 'node_modules/expo-sqlite/skills/usage/SKILL.md',
        },
      ],
    };

    expect(generateAgentsMdBlock(context)).toBe(generateAgentsMdBlock(context));
  });
});
