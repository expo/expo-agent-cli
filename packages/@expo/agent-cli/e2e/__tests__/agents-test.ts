// @ref llp/0006-agent-native-cli-surface.rfc.md §Surface improvements
//
// `@expo/agent-cli agents:setup` links the agent skills and maintains one managed block in the project's
// AGENTS.md. These tests run it through the CLI it is published as, on a copy of the
// `skills-app` fixture.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import {
  executeAgentCliAsync,
  installStubExpoAsync,
  readProjectFile,
  setupFixtureAsync,
} from '../utils';

const BLOCK_START = '<!-- BEGIN EXPO AGENT CLI MANAGED BLOCK -->';
const BLOCK_END = '<!-- END EXPO AGENT CLI MANAGED BLOCK -->';

/** The shape `agents:setup --json` prints, per `src/agents/types.ts`. */
type SetupReport = {
  projectRoot: string;
  skills: {
    synced: boolean;
    discovered: number;
    packages: number;
    agents: string[];
    skillsDirs: string[];
  } | null;
  agentsMd: {
    path: string;
    action: 'created' | 'updated' | 'skipped';
    rewrittenLines: { line: number; before: string; after: string }[];
  } | null;
  agents: string[];
  notes: string[];
};

describe('@expo/agent-cli agents:setup', () => {
  let projectRoot: string;

  beforeEach(async () => {
    projectRoot = await setupFixtureAsync('skills-app');
  });

  it('should print usage with `agents:setup --help`', async () => {
    const result = await executeAgentCliAsync(projectRoot, [
      'agents:setup',
      '--yes',
      '--no-plugins',
      '--help',
    ]);

    expect(result.exitCode).toBe(0);
    expect(result.all).toContain('--agent');
    expect(result.all).toContain('--no-agents-md');
    expect(result.all).toContain('--no-agent-skills');
    expect(result.all).toContain('--json');
    expect(result.stdout).toContain('Outside the AGENTS.md managed block, setup rewrites');
  });

  it('should execute the project-only setup example from help without a terminal', async () => {
    const help = await executeAgentCliAsync(projectRoot, ['agents:setup', '--help']);
    const example = help.stdout
      .split('\n')
      .find(
        (line) =>
          line.includes('$ npx @expo/agent-cli agents:setup') && line.includes('--no-plugins')
      );
    expect(example).toBeDefined();
    const argv = example!.split('@expo/agent-cli ')[1]!.trim().split(/\s+/);
    const result = await executeAgentCliAsync(projectRoot, argv, { reject: false });
    expect(result.exitCode, result.all).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      cancelled: false,
      plugins: [],
      errors: [],
      skills: { synced: true, agents: ['claude-code'] },
    });
    expect(readProjectFile(projectRoot, 'AGENTS.md')).toContain(BLOCK_START);
    expect(readProjectFile(projectRoot, 'CLAUDE.md')).toContain('@AGENTS.md');
  });

  it('should link the skills and creates AGENTS.md with the managed block', async () => {
    const result = await executeAgentCliAsync(projectRoot, [
      'agents:setup',
      '--yes',
      '--no-plugins',
      '--agent',
      'claude-code',
    ]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('AGENTS.md');
    expect(result.stdout).toContain('created');

    // The skill sync of `skills:sync` ran.
    expect(fs.existsSync(path.join(projectRoot, '.claude', 'skills', 'usage'))).toBe(true);

    const agentsMd = readProjectFile(projectRoot, 'AGENTS.md')!;
    expect(agentsMd).toContain(BLOCK_START);
    expect(agentsMd).toContain(BLOCK_END);
    // The project name, and no fact that an install changes: the fixture's SDK is 54.0.0.
    expect(agentsMd).toContain('- Project: skills-app');
    expect(agentsMd).not.toContain('54.0.0');
    // The command cheat sheet.
    expect(agentsMd).toContain('@expo/agent-cli status');
    expect(agentsMd).toContain('@expo/agent-cli status --json');
    expect(agentsMd).toContain('add --plan to print the steps without running them');
    expect(agentsMd).toContain('@expo/agent-cli install');
    expect(agentsMd).toContain('@expo/agent-cli runtime:eval');
    expect(agentsMd).toContain('@expo/agent-cli navigate');
    expect(agentsMd).toContain('@expo/agent-cli skills:list');
    // The package's own skill file.
    expect(agentsMd).toContain(
      '[node_modules/fake-module-with-skills/skills/usage/SKILL.md](node_modules/fake-module-with-skills/skills/usage/SKILL.md)'
    );
    expect(readProjectFile(projectRoot, 'CLAUDE.md')).toBe('@AGENTS.md\n');
  });

  it('should write a byte-identical AGENTS.md on a rerun', async () => {
    await executeAgentCliAsync(projectRoot, [
      'agents:setup',
      '--yes',
      '--no-plugins',
      '--agent',
      'claude-code',
    ]);
    const first = readProjectFile(projectRoot, 'AGENTS.md')!;

    const result = await executeAgentCliAsync(projectRoot, [
      'agents:setup',
      '--yes',
      '--no-plugins',
      '--agent',
      'claude-code',
    ]);

    expect(result.exitCode).toBe(0);
    expect(readProjectFile(projectRoot, 'AGENTS.md')).toBe(first);
    expect(result.stdout).toContain('skipped');
  });

  it('should link and index package skills for Grok Build and migrate template install commands', async () => {
    fs.writeFileSync(
      path.join(projectRoot, 'AGENTS.md'),
      '# Rules\nUse `bunx expo install expo-camera`.\n'
    );
    const result = await executeAgentCliAsync(projectRoot, [
      'agents:setup',
      '--yes',
      '--no-plugins',
      '--agent',
      'grok',
      '--json',
    ]);
    expect(JSON.parse(result.stdout)).toMatchObject({
      agents: ['grok'],
      skills: { synced: true, skillsDirs: ['.grok/skills'] },
      agentsMd: { path: 'AGENTS.md', action: 'updated' },
      errors: [],
    });
    expect(fs.existsSync(path.join(projectRoot, '.grok', 'skills', 'usage', 'SKILL.md'))).toBe(
      true
    );
    const instructions = readProjectFile(projectRoot, 'AGENTS.md')!;
    expect(instructions).toContain('Use `bunx @expo/agent-cli install expo-camera`.');
    expect(instructions).toContain('(node_modules/fake-module-with-skills/skills/usage/SKILL.md)');
  });

  it('should preserve user content outside the managed block', async () => {
    const before = ['# House rules', '', 'Never force push.', ''].join('\n');
    await fs.promises.writeFile(path.join(projectRoot, 'AGENTS.md'), before);

    await executeAgentCliAsync(projectRoot, [
      'agents:setup',
      '--yes',
      '--no-plugins',
      '--agent',
      'claude-code',
    ]);
    const withBlock = readProjectFile(projectRoot, 'AGENTS.md')!;

    expect(withBlock.startsWith(before)).toBe(true);
    expect(withBlock).toContain(BLOCK_START);

    // A second run rewrites only the block, so the user content stays byte for byte.
    await executeAgentCliAsync(projectRoot, [
      'agents:setup',
      '--yes',
      '--no-plugins',
      '--agent',
      'claude-code',
    ]);
    expect(readProjectFile(projectRoot, 'AGENTS.md')).toBe(withBlock);
  });

  it.each([
    { format: 'text', eol: '\n' },
    { format: 'json', eol: '\r\n' },
    { format: 'json', eol: '\r' },
  ])('should report external command rewrites in $format output', async ({ format, eol }) => {
    const start = 'Use `npx expo start` to develop.';
    const doctor = 'Run `npx expo-doctor` to diagnose issues.';
    const before = [start, BLOCK_START, 'npx expo install expo-camera', BLOCK_END, doctor, ''];
    const rewrites = [
      { line: 1, before: start, after: 'Use `npx @expo/agent-cli start` to develop.' },
      { line: 5, before: doctor, after: 'Run `npx @expo/agent-cli doctor` to diagnose issues.' },
    ];
    await fs.promises.writeFile(path.join(projectRoot, 'AGENTS.md'), before.join(eol));

    const args = ['agents:setup', '--yes', '--no-plugins', '--agent', 'claude-code'];
    const result = await executeAgentCliAsync(projectRoot, [
      ...args,
      ...(format === 'json' ? ['--json'] : []),
    ]);
    if (format === 'json') {
      expect(JSON.parse(result.stdout).agentsMd.rewrittenLines).toEqual(rewrites);
    } else {
      expect(result.stdout).toContain('Rewrote commands outside the managed block');
      for (const { line, before, after } of rewrites) {
        expect(result.stdout).toContain(
          `line ${line}: ${JSON.stringify(before)} -> ${JSON.stringify(after)}`
        );
      }
      expect(result.stdout).not.toContain('npx expo install expo-camera');
    }
    const contents = readProjectFile(projectRoot, 'AGENTS.md')!;
    expect(contents.startsWith(rewrites[0]!.after + eol)).toBe(true);
    expect(contents.endsWith(eol + rewrites[1]!.after + eol)).toBe(true);

    expect(contents.split(BLOCK_START)).toHaveLength(2);
    expect(new Set(contents.match(/\r\n|[\r\n]/g))).toEqual(new Set([eol]));

    const rerun = await executeAgentCliAsync(projectRoot, [...args, '--json']);
    expect(JSON.parse(rerun.stdout).agentsMd).toMatchObject({
      action: 'skipped',
      rewrittenLines: [],
    });
  });

  it.each([true, false])(
    'should protect instructions with legacy duplicate blocks (both closed: %s)',
    async (bothClosed) => {
      const localRule = 'Keep fixture data local.';
      const legacyBlock = [BLOCK_START, 'Use `expo start` here.', BLOCK_END, ''].join('\n');
      const before =
        [
          BLOCK_START,
          'Older instructions.',
          ...(bothClosed ? [BLOCK_END] : []),
          localRule,
          '',
        ].join('\r\n') + legacyBlock;
      await fs.promises.writeFile(path.join(projectRoot, 'AGENTS.md'), before);
      const result = await executeAgentCliAsync(
        projectRoot,
        ['agents:setup', '--yes', '--agent', 'codex', '--no-plugins', '--json'],
        { reject: false }
      );
      const report = JSON.parse(result.stdout);
      const after = readProjectFile(projectRoot, 'AGENTS.md');
      if (bothClosed) {
        expect(result.exitCode, result.all).toBe(0);
        expect(report.agentsMd.rewrittenLines).toEqual([]);
        expect(after).toContain(localRule + '\r\n' + legacyBlock);
      } else {
        expect(result.exitCode, result.all).toBe(20);
        expect(report).toMatchObject({
          agentsMd: null,
          errors: [expect.stringContaining('without a matching')],
        });
        expect(after).toBe(before);
      }
    }
  );

  it('should append a block after a fenced CRLF marker example', async () => {
    const example = ['# Project', '```md', BLOCK_START, '```', ''].join('\r\n');
    await fs.promises.writeFile(path.join(projectRoot, 'AGENTS.md'), example);
    const result = await executeAgentCliAsync(
      projectRoot,
      ['agents:setup', '--yes', '--agent', 'codex', '--no-plugins', '--json'],
      { reject: false }
    );
    expect(result.exitCode, result.all).toBe(0);
    expect(readProjectFile(projectRoot, 'AGENTS.md')).toContain(example + '\n' + BLOCK_START);
  });

  it.each([
    ['HTML comment', ['<!-- Draft notes', '```sh', '-->']],
    ['raw HTML', ['<pre>', '```sh', '</pre>']],
  ])('should recognize a managed block after fence-like text in %s', async (_label, prefix) => {
    const before = [
      ...prefix,
      BLOCK_START,
      'npx expo install expo-camera',
      BLOCK_END,
      'Keep fixture data local.',
      '',
      '```',
      'normal example',
      '```',
      '',
    ].join('\r\n');
    await fs.promises.writeFile(path.join(projectRoot, 'AGENTS.md'), before);
    const result = await executeAgentCliAsync(projectRoot, [
      'agents:setup',
      '--yes',
      '--agent',
      'codex',
      '--no-plugins',
      '--json',
    ]);
    expect(JSON.parse(result.stdout).agentsMd.rewrittenLines).toEqual([]);
    const after = readProjectFile(projectRoot, 'AGENTS.md')!;
    expect(after.split(BLOCK_START)).toHaveLength(2);
    expect(after).toContain('Keep fixture data local.');
    expect(after).not.toContain('npx expo install expo-camera');
  });

  it.each([
    [
      'a disclosure',
      '<details>\n<summary>Project notes</summary>\n' + BLOCK_START + '\n</details>\n',
    ],
    ['a trailing HTML comment', '<details>notes</details>\n<!-- End of project notes -->\n'],
    ['trailing prose', '<details>notes</details>\nProject notes continue here.\n'],
    ['a void element', '<hr>\n'],
  ])('should keep the managed block after %s without a blank line', async (_label, prefix) => {
    const args = ['agents:setup', '--yes', '--agent', 'codex', '--no-plugins', '--json'];
    await executeAgentCliAsync(projectRoot, args);
    const file = path.join(projectRoot, 'AGENTS.md');
    const before = prefix + readProjectFile(projectRoot, 'AGENTS.md');
    await fs.promises.writeFile(file, before);

    const rerun = await executeAgentCliAsync(projectRoot, args);
    expect(JSON.parse(rerun.stdout).agentsMd).toMatchObject({
      action: 'skipped',
      rewrittenLines: [],
    });
    expect(readProjectFile(projectRoot, 'AGENTS.md')).toBe(before);
  });

  it('should append a Claude import while preserving its existing rules', async () => {
    const claudeMd = '# Rules for this project\n';
    await fs.promises.writeFile(path.join(projectRoot, 'CLAUDE.md'), claudeMd);

    const result = await executeAgentCliAsync(projectRoot, [
      'agents:setup',
      '--yes',
      '--no-plugins',
      '--agent',
      'claude-code',
    ]);

    expect(readProjectFile(projectRoot, 'CLAUDE.md')).toBe(claudeMd + '\n@AGENTS.md\n');
    expect(result.all).toContain('CLAUDE.md');
  });

  it('should write only AGENTS.md with `--no-agent-skills`', async () => {
    const result = await executeAgentCliAsync(projectRoot, [
      'agents:setup',
      '--yes',
      '--no-plugins',
      '--no-agent-skills',
    ]);

    expect(result.exitCode).toBe(0);
    expect(readProjectFile(projectRoot, 'AGENTS.md')).toContain(BLOCK_START);
    expect(fs.existsSync(path.join(projectRoot, '.claude', 'skills', 'usage'))).toBe(false);
  });

  it('should link only the skills with `--no-agents-md`', async () => {
    const result = await executeAgentCliAsync(projectRoot, [
      'agents:setup',
      '--yes',
      '--no-plugins',
      '--agent',
      'claude-code',
      '--no-agents-md',
    ]);

    expect(result.exitCode).toBe(0);
    expect(fs.existsSync(path.join(projectRoot, 'AGENTS.md'))).toBe(false);
    expect(fs.existsSync(path.join(projectRoot, '.claude', 'skills', 'usage'))).toBe(true);
  });

  it('should print exactly one JSON object with `--json`', async () => {
    const result = await executeAgentCliAsync(projectRoot, [
      'agents:setup',
      '--yes',
      '--no-plugins',
      '--agent',
      'claude-code',
      '--json',
    ]);

    expect(result.exitCode).toBe(0);
    const report: SetupReport = JSON.parse(result.stdout);
    // Top-level keys are the stable contract of the command (llp/0006 §Output contract).
    expect(Object.keys(report).sort()).toEqual([
      'agents',
      'agentsMd',
      'cancelled',
      'claudeMd',
      'docs',
      'errors',
      'notes',
      'plugins',
      'projectRoot',
      'scope',
      'skills',
    ]);
    expect(report.agents).toEqual(['claude-code']);
    expect(report.agentsMd).toEqual({ path: 'AGENTS.md', action: 'created', rewrittenLines: [] });
    expect(report.skills).toEqual({
      synced: true,
      discovered: 1,
      packages: 1,
      agents: ['claude-code'],
      skillsDirs: ['.claude/skills'],
    });
  });

  it('should report an unknown agent', async () => {
    const result = await executeAgentCliAsync(
      projectRoot,
      ['agents:setup', '--yes', '--no-plugins', '--agent', 'nope'],
      {
        reject: false,
      }
    );

    expect(result.exitCode).not.toBe(0);
    expect(result.all).toContain('nope');
  });
  it('should refresh the skill index on sync and keep package rows after link cleanup', async () => {
    await fs.promises.writeFile(path.join(projectRoot, 'AGENTS.md'), '# User rules\n');
    await executeAgentCliAsync(projectRoot, [
      'agents:setup',
      '--yes',
      '--no-plugins',
      '--agent',
      'codex',
    ]);
    const initial = readProjectFile(projectRoot, 'AGENTS.md')!;
    expect(readProjectFile(projectRoot, 'CLAUDE.md')).toBeNull();
    const packageDir = path.join(projectRoot, 'node_modules/fake-module-with-skills');
    const extraDir = path.join(packageDir, 'skills/extra');
    await fs.promises.mkdir(extraDir);
    await fs.promises.writeFile(path.join(extraDir, 'SKILL.md'), '# Extra guidance');
    await executeAgentCliAsync(projectRoot, ['skills:sync', '--dry-run', '--json']);
    expect(readProjectFile(projectRoot, 'AGENTS.md')).toBe(initial);
    await executeAgentCliAsync(projectRoot, ['skills:sync', '--json']);
    const updated = readProjectFile(projectRoot, 'AGENTS.md')!;
    expect(updated).toContain('| fake-module-with-skills | extra |');
    expect(updated).toContain('| fake-module-with-skills | usage |');
    expect(updated.startsWith('# User rules\n')).toBe(true);
    await executeAgentCliAsync(projectRoot, ['skills:clean', '--dry-run', '--json']);
    expect(readProjectFile(projectRoot, 'AGENTS.md')).toBe(updated);
    await fs.promises.rm(extraDir, { recursive: true });
    await executeAgentCliAsync(projectRoot, ['skills:sync', '--json']);
    expect(readProjectFile(projectRoot, 'AGENTS.md')).toBe(initial);
    await executeAgentCliAsync(projectRoot, ['skills:clean', '--json']);
    expect(fs.existsSync(path.join(projectRoot, '.agents/skills/usage'))).toBe(false);
    expect(readProjectFile(projectRoot, 'AGENTS.md')).toBe(initial);
  });

  // AGENTS.md is committed and the agent links are gitignored, so a new worktree has no links.
  it('should keep package skill rows when installing in a new git worktree', async () => {
    await executeAgentCliAsync(projectRoot, [
      'agents:setup',
      '--yes',
      '--no-plugins',
      '--agent',
      'claude-code',
    ]);
    const git = (cwd: string, ...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=e2e', '-c', 'user.email=e2e@example.com', ...args], {
        cwd,
        stdio: 'pipe',
      });
    git(projectRoot, 'init', '-q');
    git(projectRoot, 'config', 'core.autocrlf', 'true');
    // The fixture's node_modules is committed too, and stands in for the worktree's dependency install.
    git(projectRoot, 'add', '-A');
    git(projectRoot, 'add', '-f', 'node_modules');
    git(projectRoot, 'commit', '-q', '-m', 'setup');
    const worktree = `${projectRoot}-worktree`;
    git(projectRoot, 'worktree', 'add', '-q', '--detach', worktree);
    try {
      const link = path.join(worktree, '.claude/skills/usage');
      expect(fs.existsSync(link)).toBe(false);
      await fs.promises.mkdir(path.dirname(path.dirname(link)), { recursive: true });
      await installStubExpoAsync(worktree);
      const gitIgnore = readProjectFile(worktree, '.gitignore');
      await executeAgentCliAsync(worktree, ['install', 'fake-module-plain', '--json'], {
        env: { GROK_HOME: path.join(worktree, 'no-grok-config') },
      });
      expect(readProjectFile(worktree, '.gitignore')).toBe(gitIgnore);
      const index = readProjectFile(worktree, 'AGENTS.md')!.split('## Package skills')[1]!;
      const links = [...index.matchAll(/\]\(([^)]+)\)/g)].map((match) => match[1]!);
      expect(links).toEqual(['node_modules/fake-module-with-skills/skills/usage/SKILL.md']);
      expect(await fs.promises.readFile(path.join(worktree, links[0]!), 'utf8')).toBeTruthy();
      expect(fs.existsSync(link)).toBe(false);
    } finally {
      await fs.promises.rm(worktree, { recursive: true, force: true });
    }
  });

  // An older CLI wrote the project facts into the block; the next skill sync replaces them.
  it('should replace an old block that states project facts on the next skill sync', async () => {
    const oldBlock = [
      BLOCK_START,
      '## Expo project',
      '',
      '- Expo Go: compatible (Expo Go can run this project)',
      '- Dev client: `expo-dev-client` is not installed',
      '',
      '<!-- BEGIN EXPO PACKAGE SKILLS -->',
      'No linked package skills are available.',
      '<!-- END EXPO PACKAGE SKILLS -->',
      BLOCK_END,
    ].join('\n');
    await fs.promises.writeFile(
      path.join(projectRoot, 'AGENTS.md'),
      `# User rules\n\n${oldBlock}\n`
    );

    await executeAgentCliAsync(projectRoot, ['skills:sync', '--agent', 'claude-code', '--json']);

    const agentsMd = readProjectFile(projectRoot, 'AGENTS.md')!;
    expect(agentsMd).not.toContain('Expo Go: compatible');
    expect(agentsMd).toContain('- State: run `npx @expo/agent-cli status`');
    expect(agentsMd).toContain('| fake-module-with-skills | usage |');
    expect(agentsMd.startsWith(`# User rules\n\n${BLOCK_START}\n`)).toBe(true);
  });

  it('should not refresh either instruction file when setup opts out', async () => {
    await executeAgentCliAsync(projectRoot, [
      'agents:setup',
      '--yes',
      '--no-plugins',
      '--agent',
      'claude-code',
    ]);
    const before = readProjectFile(projectRoot, 'AGENTS.md');
    const claude = readProjectFile(projectRoot, 'CLAUDE.md');
    const extraDir = path.join(projectRoot, 'node_modules/fake-module-with-skills/skills/extra');
    await fs.promises.mkdir(extraDir);
    await fs.promises.writeFile(path.join(extraDir, 'SKILL.md'), '# Extra guidance');
    await executeAgentCliAsync(projectRoot, [
      'agents:setup',
      '--yes',
      '--no-plugins',
      '--agent',
      'claude-code',
      '--no-agents-md',
    ]);
    expect(readProjectFile(projectRoot, 'AGENTS.md')).toBe(before);
    expect(readProjectFile(projectRoot, 'CLAUDE.md')).toBe(claude);
    expect(fs.existsSync(path.join(projectRoot, '.claude/skills/extra'))).toBe(true);
  });

  it('should index the package file when a user skill occupies the automatic discovery path', async () => {
    await fs.promises.mkdir(path.join(projectRoot, '.agents/skills/usage'), { recursive: true });
    await fs.promises.writeFile(
      path.join(projectRoot, '.agents/skills/usage/SKILL.md'),
      '# User guidance'
    );
    await executeAgentCliAsync(projectRoot, [
      'agents:setup',
      '--yes',
      '--no-plugins',
      '--agent',
      'codex',
    ]);
    expect(readProjectFile(projectRoot, 'AGENTS.md')).toContain(
      '(node_modules/fake-module-with-skills/skills/usage/SKILL.md)'
    );
    expect(readProjectFile(projectRoot, '.agents/skills/usage/SKILL.md')).toBe('# User guidance');
  });
  it.skipIf(process.platform === 'win32')(
    'should reuse a root CLAUDE.md target through setup and skill cleanup',
    async () => {
      await fs.promises.writeFile(path.join(projectRoot, 'CLAUDE.md'), '# Shared user rules\n');
      await fs.promises.symlink('CLAUDE.md', path.join(projectRoot, 'AGENTS.md'));
      await executeAgentCliAsync(projectRoot, [
        'agents:setup',
        '--yes',
        '--no-plugins',
        '--agent',
        'claude-code',
      ]);
      const contents = readProjectFile(projectRoot, 'CLAUDE.md')!;
      expect(contents).toContain(BLOCK_START);
      expect(contents).toContain('(node_modules/fake-module-with-skills/skills/usage/SKILL.md)');
      expect(contents).not.toContain('@AGENTS.md');
      await executeAgentCliAsync(projectRoot, ['skills:clean', '--json']);
      expect(readProjectFile(projectRoot, 'CLAUDE.md')).toBe(contents);
      expect((await fs.promises.lstat(path.join(projectRoot, 'AGENTS.md'))).isSymbolicLink()).toBe(
        true
      );
    }
  );
});
