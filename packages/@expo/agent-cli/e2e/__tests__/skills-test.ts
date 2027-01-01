import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { BLOCK_END, BLOCK_START } from '../../src/agents/templateFormat';
import { executeAgentCliAsync, isSkillLinked, readProjectFile, setupFixtureAsync } from '../utils';

const CLAUDE_SKILLS_DIR = path.join('.claude', 'skills');
const AGENTS_SKILLS_DIR = path.join('.agents', 'skills');
const SHIPPED_SKILL = 'node_modules/fake-module-with-skills/skills/usage';

describe('@expo/agent-cli skills', () => {
  let projectRoot: string;

  beforeEach(async () => {
    projectRoot = await setupFixtureAsync('skills-app');
  });

  it('should prune the last missing skill after syncing for a detected agent', async () => {
    await fs.promises.mkdir(path.join(projectRoot, '.claude'), { recursive: true });
    await executeAgentCliAsync(projectRoot, ['skills:sync', '--json']);
    const link = path.join(projectRoot, CLAUDE_SKILLS_DIR, 'usage');
    expect(isSkillLinked(link, path.join(projectRoot, SHIPPED_SKILL))).toBe(true);
    const cache = path.join(projectRoot, '.expo/agent-skill-links.json');
    expect(fs.existsSync(cache)).toBe(false);

    await fs.promises.rm(path.join(projectRoot, 'node_modules/fake-module-with-skills/skills'), {
      recursive: true,
    });

    const dryRun = await executeAgentCliAsync(projectRoot, ['skills:sync', '--dry-run', '--json']);
    expect(JSON.parse(dryRun.stdout).removed).toContain(path.join(CLAUDE_SKILLS_DIR, 'usage'));
    expect(fs.lstatSync(link, { throwIfNoEntry: false })).toBeDefined();

    const result = await executeAgentCliAsync(projectRoot, ['skills:sync', '--json']);
    expect(JSON.parse(result.stdout).removed).toContain(path.join(CLAUDE_SKILLS_DIR, 'usage'));
    expect(() => fs.lstatSync(link)).toThrow();
    expect(fs.existsSync(cache)).toBe(false);
  });

  it('lists the actions of the group with `skills --help`, then the default action’s options', async () => {
    const result = await executeAgentCliAsync(projectRoot, ['skills', '--help']);

    expect(result.exitCode).toBe(0);
    expect(result.all).toContain('skills:sync');
    expect(result.all).toContain('skills:list');
    expect(result.all).toContain('skills:show');
    expect(result.all).toContain('skills:clean');
    // `@expo/agent-cli skills` runs `skills:sync`, so its options are documented here too.
    expect(result.all).toContain('--agent');
    expect(result.all).toContain('--dry-run');
  });

  it('prints the options of an action with `skills:sync --help`', async () => {
    const result = await executeAgentCliAsync(projectRoot, ['skills:sync', '--help']);

    expect(result.exitCode).toBe(0);
    expect(result.all).toContain('--agent');
    expect(result.all).toContain('--dry-run');
  });

  it('should execute the agent-specific sync example printed by help', async () => {
    const help = await executeAgentCliAsync(projectRoot, ['skills:sync', '--help']);
    const example = help.stdout.match(/skills:sync --agent \S+ --json/)?.[0];
    expect(example).toBeDefined();
    const result = await executeAgentCliAsync(projectRoot, example!.split(' '), { reject: false });
    expect(result.exitCode, result.all).toBe(0);
    const link = path.join(projectRoot, CLAUDE_SKILLS_DIR, 'usage');
    expect(isSkillLinked(link, path.join(projectRoot, SHIPPED_SKILL))).toBe(true);
  });

  it('reports the discovered skill with `skills:list`', async () => {
    const result = await executeAgentCliAsync(projectRoot, ['skills:list']);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('fake-module-with-skills');
    expect(result.stdout).toContain('usage');
    expect(result.stdout).toContain('Use the fake module in an Expo app.');
    // A package without a `skills` directory is not a skill provider.
    expect(result.stdout).not.toContain('fake-module-plain');
  });

  it('reports skill metadata with `skills:list --json`', async () => {
    const result = await executeAgentCliAsync(projectRoot, ['skills:list', '--json']);

    // One object on stdout, never a bare array (llp/0006 §Output contract).
    expect(JSON.parse(result.stdout)).toEqual({
      skills: [
        expect.objectContaining({
          package: 'fake-module-with-skills',
          skill: 'usage',
          name: 'Fake Module Usage',
          description: expect.stringContaining('Use the fake module in an Expo app.'),
          linkName: 'usage',
          linkedIn: [],
        }),
      ],
    });
  });

  it('prints the SKILL.md contents with `skills:show`', async () => {
    const result = await executeAgentCliAsync(projectRoot, [
      'skills:show',
      'fake-module-with-skills',
    ]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('Body of usage skill.');
  });

  it('fails `skills:show` for a package without skills', async () => {
    const result = await executeAgentCliAsync(projectRoot, ['skills:show', 'fake-module-plain'], {
      reject: false,
    });

    expect(result.exitCode).not.toBe(0);
    expect(result.all).toContain('fake-module-plain');
  });

  it('fails on an unknown action, after listing the ones there are', async () => {
    const result = await executeAgentCliAsync(projectRoot, ['skills:nope'], {
      reject: false,
    });

    expect(result.exitCode).not.toBe(0);
    expect(result.all).toContain('nope');
    // The listing first, the recovery command last: the last line is what an agent acts on.
    expect(result.all).toContain('skills:sync');
    expect(result.all).toContain('Try: npx @expo/agent-cli skills --help');
  });

  describe('sync', () => {
    const linkPath = (dir: string, name = 'usage') => path.join(dir, name);

    it('links skills with `skills:sync --agent claude-code`', async () => {
      const result = await executeAgentCliAsync(projectRoot, [
        'skills:sync',
        '--agent',
        'claude-code',
      ]);

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain(`+ ${linkPath(CLAUDE_SKILLS_DIR)}`);

      const link = path.join(projectRoot, CLAUDE_SKILLS_DIR, 'usage');
      expect(isSkillLinked(link, path.join(projectRoot, SHIPPED_SKILL))).toBe(true);
    });

    it('replaces the junction of an older version on Windows', async () => {
      const link = path.join(projectRoot, CLAUDE_SKILLS_DIR, 'usage');
      const shipped = path.join(projectRoot, SHIPPED_SKILL);
      await fs.promises.mkdir(path.dirname(link), { recursive: true });
      await fs.promises.symlink(shipped, link, 'junction');

      await executeAgentCliAsync(projectRoot, ['skills:sync', '--agent', 'claude-code']);

      expect(isSkillLinked(link, shipped)).toBe(true);
    });

    it('makes the same links and AGENTS.md when three syncs run at the same time', async () => {
      const args = ['skills:sync', '--agent', 'claude-code', '--agent', 'grok', '--json'];
      const skillsDirs = [CLAUDE_SKILLS_DIR, '.grok/skills'].map((dir) =>
        path.join(projectRoot, dir)
      );
      const agentsMd = path.join(projectRoot, 'AGENTS.md');

      // A conflict of two syncs shows only in some rounds.
      for (let round = 0; round < 5; round++) {
        fs.writeFileSync(agentsMd, `# Mine\n\n${BLOCK_START}\nold\n${BLOCK_END}\n\nMy end\n`);
        for (const dir of skillsDirs) fs.rmSync(dir, { recursive: true, force: true });
        const results = await Promise.all(
          [1, 2, 3].map(() => executeAgentCliAsync(projectRoot, args, { reject: false }))
        );

        for (const result of results) {
          expect(result.exitCode, result.all).toBe(0);
          expect(JSON.parse(result.stdout).skipped).toEqual([]);
        }
        for (const dir of skillsDirs) {
          const link = path.join(dir, 'usage');
          expect(isSkillLinked(link, path.join(projectRoot, SHIPPED_SKILL))).toBe(true);
        }
        const [before, block, ...rest] = fs.readFileSync(agentsMd, 'utf8').split(BLOCK_START);
        expect([before, ...rest]).toEqual(['# Mine\n\n']);
        expect(block).toContain(`/skills/usage/SKILL.md`);
        expect(block!.split(BLOCK_END)[1]).toBe('\n\nMy end\n');
      }
    });

    // Git on Windows checks a link out as a text file.
    it.skipIf(process.platform === 'win32')(
      'makes the directory that a committed `.claude/skills` link names, also below a linked `.claude`',
      async () => {
        await fs.promises.mkdir(path.join(projectRoot, 'tools/claude'), { recursive: true });
        await fs.promises.symlink('tools/claude', path.join(projectRoot, '.claude'));
        await fs.promises.symlink(
          '../agents/skills',
          path.join(projectRoot, 'tools/claude/skills')
        );

        await executeAgentCliAsync(projectRoot, ['skills:sync', '--agent', 'claude-code']);

        const link = path.join(projectRoot, 'tools/agents/skills/usage');
        expect(isSkillLinked(link, path.join(projectRoot, SHIPPED_SKILL))).toBe(true);
      }
    );

    // This is what git makes of a committed link when it cannot make one.
    it('links skills when the directory of another agent is a text file', async () => {
      await fs.promises.mkdir(path.join(projectRoot, '.claude'));
      await fs.promises.writeFile(path.join(projectRoot, CLAUDE_SKILLS_DIR), '../.agents/skills');

      await executeAgentCliAsync(projectRoot, ['skills:sync', '--agent', 'codex']);

      const link = path.join(projectRoot, '.agents/skills/usage');
      expect(isSkillLinked(link, path.join(projectRoot, SHIPPED_SKILL))).toBe(true);
    });

    // F131 [live, wave 31]: the guard that refuses to replace a directory the user created worked,
    // and the run reported `linked: []`, `removed: []` and nothing else, so the object an agent
    // parses said "there was nothing to do" about a run in which a skill this project ships is not
    // linked and only the user can unblock it
    // [`wave31-open-cells/evidence/44-skills-sync-collision.out`, beside the warning that went to
    // stderr]. Read the two together and the report is worse than silence: it is reassuring.
    it('reports a skill it could not link because the name is taken', async () => {
      const own = path.join(projectRoot, CLAUDE_SKILLS_DIR, 'usage');
      await fs.promises.mkdir(own, { recursive: true });
      await fs.promises.writeFile(path.join(own, 'SKILL.md'), '# my own skill\n');

      const result = await executeAgentCliAsync(projectRoot, [
        'skills:sync',
        '--agent',
        'claude-code',
        '--json',
      ]);

      expect(result.exitCode).toBe(0);
      const payload = JSON.parse(result.stdout);
      expect(payload.linked).toEqual([]);
      expect(payload.removed).toEqual([]);
      expect(payload.skipped).toEqual([
        {
          link: linkPath(CLAUDE_SKILLS_DIR),
          package: 'fake-module-with-skills',
          skill: 'usage',
          reason: 'occupied',
        },
      ]);
      // The user's file is what the guard exists for, and it is untouched.
      expect(await fs.promises.readFile(path.join(own, 'SKILL.md'), 'utf8')).toBe(
        '# my own skill\n'
      );
      // The reason is still on stderr for a person, which is where it always was.
      expect(result.stderr).toContain('was not created by Expo');
    });

    it('counts skills, not links, in the summary of `skills:sync` and `install`', async () => {
      const summary = '1 skill(s) from 1 package(s) linked for: Claude Code, Cursor';
      const sync = ['skills:sync', '--agent', 'claude-code', '--agent', 'cursor'];
      const run = async (...args: string[]) =>
        (await executeAgentCliAsync(projectRoot, args)).stdout;

      expect(await run(...sync)).toContain(summary);
      await run('skills:clean');
      expect(await run('install', 'fake-module-with-skills')).toContain(summary);

      const shipped = path.join(projectRoot, 'node_modules/fake-module-with-skills/skills');
      await fs.promises.rename(shipped, `${shipped}-moved`);
      expect(await run(...sync)).toContain('1 skill(s) removed: usage');
      await fs.promises.rename(`${shipped}-moved`, shipped);

      // The first line says "linked", which is not true for a name that the user already owns.
      for (const skillsDir of [CLAUDE_SKILLS_DIR, '.agents/skills']) {
        const own = path.join(projectRoot, skillsDir, 'usage');
        await fs.promises.mkdir(own, { recursive: true });
        await fs.promises.writeFile(path.join(own, 'SKILL.md'), '# my own skill\n');
      }
      expect(await run(...sync)).toContain(
        `${summary}\n1 of those skill(s) is not linked: fake-module-with-skills/usage (occupied)`
      );
    });

    // @ref llp/0009-smart-followups.rfc.md §Examples per command — `skills:sync`.
    it('ends with a Next section pointing at the skill list', async () => {
      const result = await executeAgentCliAsync(projectRoot, [
        'skills:sync',
        '--agent',
        'claude-code',
      ]);

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('Suggested next:');
      expect(result.stdout).toContain('npx @expo/agent-cli skills:list');
    });

    it('leaves the Next section out with --no-followups', async () => {
      const result = await executeAgentCliAsync(projectRoot, [
        'skills:sync',
        '--agent',
        'claude-code',
        '--no-followups',
      ]);

      expect(result.exitCode).toBe(0);
      expect(result.stdout).not.toContain('Suggested next:');
    });

    it('emits one cli:followups event for a driving agent', async () => {
      const eventsFile = path.join(projectRoot, 'skills-events.jsonl');
      const result = await executeAgentCliAsync(
        projectRoot,
        ['skills:sync', '--agent', 'claude-code'],
        { env: { LOG_EVENTS: eventsFile } }
      );

      expect(result.exitCode).toBe(0);
      const events = fs
        .readFileSync(eventsFile, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      // `2g` names the event in the `_e` field of every JSONL line.
      const followups = events.filter((entry) => entry._e === 'cli:followups');
      expect(followups).toHaveLength(1);
      expect(followups[0]).toMatchObject({ command: 'skills:sync' });
    });

    it('treats `skills` without an action as `skills:sync`', async () => {
      const result = await executeAgentCliAsync(projectRoot, ['skills', '--agent', 'claude-code']);

      expect(result.exitCode).toBe(0);
      expect(fs.existsSync(path.join(projectRoot, CLAUDE_SKILLS_DIR, 'usage'))).toBe(true);
    });

    // The colon is canonical, the space form resolves to the same command: an agent that types
    // `skills sync` is never wrong (llp/0006 §The `@expo/agent-cli` launcher).
    it('resolves the space form `skills sync` to the same command', async () => {
      const result = await executeAgentCliAsync(projectRoot, [
        'skills',
        'sync',
        '--agent',
        'claude-code',
      ]);

      expect(result.exitCode).toBe(0);
      expect(fs.existsSync(path.join(projectRoot, CLAUDE_SKILLS_DIR, 'usage'))).toBe(true);
      expect(result.stdout).toContain('npx @expo/agent-cli skills:list');
    });

    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=e2e', '-c', 'user.email=e2e@example.com', ...args], {
        cwd: projectRoot,
        encoding: 'utf8',
      });
    const status = () => git('status', '--porcelain', '--untracked-files=all');

    // The links belong to one checkout. The project's `.gitignore` belongs to the team, and the
    // native fingerprint hashes it, so a sync that writes it makes a fresh build stale.
    it('keeps the links out of git and leaves the .gitignore of the project alone', async () => {
      // The block of an older CLI in a Windows checkout, with a row for an agent this run has not.
      const gitIgnore = [
        readProjectFile(projectRoot, '.gitignore'),
        'node_modules/',
        '.expo-home/',
        '# @generated expo skills start',
        '.grok/skills/other',
        '# @generated expo skills end',
        '',
      ]
        .join('\n')
        .replace(/\r?\n/g, '\r\n');
      await fs.promises.writeFile(path.join(projectRoot, '.gitignore'), gitIgnore);
      await fs.promises.mkdir(path.join(projectRoot, '.claude'));
      git('init', '-q');
      git('add', '-A');
      git('commit', '-q', '-m', 'project');

      await executeAgentCliAsync(projectRoot, ['install', 'fake-module-with-skills', '--json']);
      expect(fs.existsSync(path.join(projectRoot, CLAUDE_SKILLS_DIR, 'usage'))).toBe(true);
      expect(status()).toBe('');
      await executeAgentCliAsync(projectRoot, ['skills:sync', '--agent', 'grok', '--json']);
      expect(fs.existsSync(path.join(projectRoot, '.grok/skills/usage'))).toBe(true);
      expect(status()).toBe('');

      const own = path.join(projectRoot, CLAUDE_SKILLS_DIR, 'my-own-skill');
      await fs.promises.mkdir(own);
      await fs.promises.writeFile(path.join(own, 'SKILL.md'), '# mine\n');
      await executeAgentCliAsync(projectRoot, ['skills:clean', '--json']);
      expect(status()).toBe('?? .claude/skills/my-own-skill/SKILL.md\n');
      expect(fs.readdirSync(path.join(projectRoot, CLAUDE_SKILLS_DIR))).toEqual(['my-own-skill']);
      expect(readProjectFile(projectRoot, '.gitignore')).toBe(gitIgnore);
    });

    it('owns the link to a skill of a workspace package', async () => {
      const shipped = path.join(projectRoot, 'node_modules/fake-module-with-skills');
      await fs.promises.mkdir(path.join(projectRoot, 'packages'));
      await fs.promises.rename(shipped, path.join(projectRoot, 'packages/mine'));
      await fs.promises.symlink(path.join(projectRoot, 'packages/mine'), shipped, 'junction');
      await fs.promises.writeFile(path.join(projectRoot, '.gitignore'), 'node_modules\n.expo*\n');
      git('init', '-q');
      git('add', '-A');
      git('commit', '-q', '-m', 'project');
      const sync = async () =>
        JSON.parse(
          (
            await executeAgentCliAsync(projectRoot, [
              'skills:sync',
              '--agent',
              'claude-code',
              '--json',
            ])
          ).stdout
        );

      expect(await sync()).toMatchObject({ linked: [linkPath(CLAUDE_SKILLS_DIR)], skipped: [] });
      expect(await sync()).toMatchObject({ linked: [], skipped: [] });
      expect(status()).toBe('');

      await fs.promises.rm(path.join(projectRoot, 'packages/mine/skills'), { recursive: true });
      expect(await sync()).toMatchObject({ removed: [linkPath(CLAUDE_SKILLS_DIR)] });
    });

    // A copy on Windows ignores itself, whatever the ignore file of the user says.
    it.skipIf(process.platform === 'win32')(
      'names the lines to add to an ignore file of the user, until git ignores the links',
      async () => {
        const own = path.join(projectRoot, CLAUDE_SKILLS_DIR, '.gitignore');
        await fs.promises.mkdir(path.dirname(own), { recursive: true });
        await fs.promises.writeFile(own, 'drafts/\n');
        git('init', '-q');
        const sync = async () =>
          (await executeAgentCliAsync(projectRoot, ['skills:sync', '--agent', 'claude-code']))
            .stderr;

        for (const run of ['the sync that adds the link', 'the next sync']) {
          expect(await sync(), run).toContain('Add these lines to it: /usage');
        }
        await fs.promises.appendFile(own, '/usage\n');

        expect(await sync()).not.toContain('.gitignore');
        expect(await fs.promises.readFile(own, 'utf8')).toBe('drafts/\n/usage\n');
        expect(status()).not.toContain('.claude/skills/usage');
      }
    );

    it('caches the explicit agent selection', async () => {
      await executeAgentCliAsync(projectRoot, ['skills:sync', '--agent', 'claude-code']);

      expect(JSON.parse(readProjectFile(projectRoot, '.expo', 'agent-skill-links.json')!)).toEqual({
        agents: ['claude-code'],
      });
    });

    it('links into the shared agents directory with `--agent cursor`', async () => {
      await executeAgentCliAsync(projectRoot, ['skills:sync', '--agent', 'cursor']);

      expect(fs.existsSync(path.join(projectRoot, AGENTS_SKILLS_DIR, 'usage'))).toBe(true);
    });

    it('creates nothing on a repeated run', async () => {
      await executeAgentCliAsync(projectRoot, ['skills:sync', '--agent', 'claude-code']);
      const result = await executeAgentCliAsync(projectRoot, [
        'skills:sync',
        '--agent',
        'claude-code',
      ]);

      expect(result.exitCode).toBe(0);
      expect(result.stdout).not.toContain('+ ');
      expect(fs.existsSync(path.join(projectRoot, CLAUDE_SKILLS_DIR, 'usage'))).toBe(true);
    });

    it('changes nothing with `--dry-run`', async () => {
      const result = await executeAgentCliAsync(projectRoot, [
        'skills',
        '--agent',
        'claude-code',
        '--dry-run',
      ]);

      expect(result.stdout).toContain('[dry-run]');
      expect(fs.existsSync(path.join(projectRoot, CLAUDE_SKILLS_DIR))).toBe(false);
    });

    it('prunes the link of a removed skill', async () => {
      await executeAgentCliAsync(projectRoot, ['skills:sync', '--agent', 'claude-code']);
      await fs.promises.rm(
        path.join(projectRoot, 'node_modules', 'fake-module-with-skills', 'skills', 'usage'),
        { recursive: true, force: true }
      );

      const result = await executeAgentCliAsync(projectRoot, [
        'skills:sync',
        '--agent',
        'claude-code',
      ]);

      expect(result.stdout).toContain(`- ${linkPath(CLAUDE_SKILLS_DIR)}`);
      expect(fs.existsSync(path.join(projectRoot, CLAUDE_SKILLS_DIR, 'usage'))).toBe(false);
    });
  });

  describe('clean', () => {
    beforeEach(async () => {
      await executeAgentCliAsync(projectRoot, ['skills:sync', '--agent', 'claude-code']);
    });

    it('changes nothing with `--dry-run`', async () => {
      const result = await executeAgentCliAsync(projectRoot, ['skills:clean', '--dry-run']);

      expect(result.stdout).toContain('[dry-run]');
      expect(fs.existsSync(path.join(projectRoot, CLAUDE_SKILLS_DIR, 'usage'))).toBe(true);
    });
  });
});

describe('@expo/agent-cli', () => {
  let projectRoot: string;

  beforeAll(async () => {
    projectRoot = await setupFixtureAsync('skills-app');
  });

  // The top-level listing is grouped by the job at hand, not alphabetically: an agent reading it
  // has to be able to pick a command (llp/0006 §The `@expo/agent-cli` launcher).
  //
  // @ref llp/0024-cli-ui.rfc.md §The workflow map
  // The sections were renamed and the commands are one line each with their summary, so the
  // assertion is on the section titles and on every command being present — which is what this
  // test was always for. The comma-joined line it used to pin was the rendering, not the rule.
  it('prints the sectioned command listing with `--help`', async () => {
    const result = await executeAgentCliAsync(projectRoot, ['--help']);

    expect(result.exitCode).toBe(0);
    for (const title of [
      'Develop',
      'Understand the project',
      'Debug a running app',
      'Create a project',
      'Deployment',
      'Agent setup',
      'Learn',
      'Expo CLI (fallback to npx expo <command>)',
    ]) {
      expect(result.all).toContain(title);
    }
    for (const command of [
      'dev',
      'dev:logs',
      'dev:stop',
      'typecheck',
      'start',
      'install',
      'status',
      'new',
      'deploy',
      'runtime:eval',
      'runtime:errors',
      'runtime:reload',
      'runtime:stop',
      'navigate',
      'agents:setup',
      'skills:sync',
      'help',
    ]) {
      expect(result.all).toContain(command);
    }
  });

  // @ref llp/0024-cli-ui.rfc.md §The workflow map
  // The listing says which commands exist. The pointer above it names the on-ramp, which says
  // which one to run first, so a caller who reads only the top of the screen still finds it.
  it('puts the on-ramp above the listing, and leaves the steps to it', async () => {
    const result = await executeAgentCliAsync(projectRoot, ['--help']);

    expect(result.exitCode).toBe(0);
    // The map lives in `help workflow` alone [confirmed, 2026-08-28].
    expect(result.all).not.toContain('What to run, in order');
    expect(result.all).toContain('New here? npx @expo/agent-cli help workflow');
    expect(result.all.indexOf('New here?')).toBeLessThan(result.all.indexOf('Develop'));
  });

  it('prints the package version with `--version`', async () => {
    const result = await executeAgentCliAsync(projectRoot, ['--version']);

    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe(require('../../package.json').version);
  });
});
