// @ref llp/0007-deploy-and-headless.rfc.md §new
//
// `@expo/agent-cli new` is the one command that runs before a project exists, so it has no fixture: it
// scaffolds into a fresh temporary directory through a stub `create-expo` on `PATH`. The stub
// stands in for the real scaffolder the same way `node_modules/expo/bin/cli` stands in for the
// Expo CLI (see `e2e/fixtures/README.md`) — no network, no template download, and every
// invocation recorded. Its source lives here rather than in `e2e/fixtures`, because it belongs to
// no fixture project.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import {
  collectOutput,
  executeAgentCliAsync,
  fixturesDir,
  getTemporaryPath,
  installStubBinAsync,
  isSkillLinked,
  killAsync,
  spawnAgentCli,
  waitForAsync,
  waitForExitAsync,
} from '../utils';

/** The shape `new --json` prints, per `src/new/newAsync.ts`. */
type NewProjectReport = {
  projectRoot: string;
  name: string | null;
  created: boolean;
  installed: boolean;
  gitInitialized: boolean;
  agentsMd: { path: string; action: string } | null;
  docs: { status: string; reason?: string } | null;
  errors: string[];
  followups: { id: string; command: string; why: string }[];
};

/** One recorded invocation of the stub `create-expo` bin. */
type StubInvocation = {
  args: string[];
  cwd: string;
  /** Whether the stub was given a terminal on stdin. Always false: headless is the contract. */
  isTTY: boolean;
};

const STUB_LOG_NAME = 'stub-create-expo-invocations.jsonl';

/** One recorded call of a stub package manager. */
type StubInstall = { manager: string; args: string[]; cwd: string };

/** What `npx --package <spec> -c <command>` gives to each process that it starts. */
const OUTER_NPX_ENV = { npm_config_package: '@expo/agent-cli', npm_config_call: 'expo-agent-cli' };

const INSTALL_LOG_NAME = 'stub-package-manager-calls.jsonl';

/**
 * Stub `create-expo` bin. It writes the few files the steps after the scaffold read, so
 * `@expo/agent-cli new` can be tested end to end without downloading a template.
 *
 * Environment variables the tests steer it with:
 * - STUB_CREATE_EXPO_EXIT_CODE: exit code to return (default 0), to test exit code forwarding
 * - STUB_CREATE_EXPO_GIT: `1` to also make a repository with an initial commit when the project has
 *   none, like the real one does
 * - STUB_CREATE_EXPO_SWIFTPM: `1` to scaffold an `ios` directory for Swift Package Manager, like a
 *   bare template with create-expo 5.2
 * - STUB_CREATE_EXPO_DELAY_MS: how long to run before anything is written
 * - STUB_CREATE_EXPO_NO_APP_JSON: `1` to scaffold a project whose config is `app.config.js`
 * - npm_config_user_agent: for Yarn it also sets `nodeLinker`, like the real one does
 */
const STUB_CREATE_EXPO = `#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const args = process.argv.slice(2);
const cwd = process.cwd();
fs.appendFileSync(
  path.join(cwd, ${JSON.stringify(STUB_LOG_NAME)}),
  JSON.stringify({ args, cwd, isTTY: !!process.stdin.isTTY }) + '\\n'
);

// The real npx reads these as its own flags, and then does not find create-expo.
const exitCode =
  process.env.npm_config_package || process.env.npm_config_call
    ? 127
    : Number(process.env.STUB_CREATE_EXPO_EXIT_CODE || 0);
if (exitCode !== 0) {
  // With no terminal, nothing separates the frames of the real spinner.
  process.stderr.write(
    '⠋ Locating project files.⠙ Locating project files.✖ Something went wrong: npm pack exited with code 1\\n'
  );
  process.exit(exitCode);
}

Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.STUB_CREATE_EXPO_DELAY_MS || 0));

const directory = args.find((arg) => !arg.startsWith('-'));
const projectRoot = path.resolve(cwd, directory);
const name = path.basename(projectRoot);
fs.mkdirSync(projectRoot, { recursive: true });
fs.writeFileSync(
  path.join(projectRoot, 'package.json'),
  JSON.stringify({ name, version: '1.0.0', dependencies: { expo: '54.0.0' } }, null, 2)
);
fs.writeFileSync(path.join(projectRoot, '.gitignore'), 'node_modules/\\n');
if (process.env.npm_config_user_agent?.startsWith('yarn')) {
  fs.writeFileSync(path.join(cwd, '.yarnrc.yml'), 'nodeLinker: node-modules\\n');
}
if (process.env.STUB_CREATE_EXPO_AGENTS_MD) {
  fs.writeFileSync(path.join(projectRoot, 'AGENTS.md'), process.env.STUB_CREATE_EXPO_AGENTS_MD);
}
if (process.env.STUB_CREATE_EXPO_NO_APP_JSON === '1') {
  fs.writeFileSync(path.join(projectRoot, 'app.config.js'), 'module.exports = { name: 1 };');
} else {
  const swiftPM = process.env.STUB_CREATE_EXPO_SWIFTPM === '1';
  if (swiftPM) fs.mkdirSync(path.join(projectRoot, 'ios'));
  fs.writeFileSync(
    path.join(projectRoot, 'app.json'),
    JSON.stringify({ expo: { name, slug: name, ...(swiftPM && { ios: { useCocoaPods: false } }) } })
  );
}
if (process.env.STUB_CREATE_EXPO_GIT === '1' && !fs.existsSync(path.join(projectRoot, '.git'))) {
  // Like the real one, it does not stop when git fails.
  for (const gitArgs of [['init'], ['add', '-A'], ['commit', '-m', 'Initial commit']]) {
    require('node:child_process').spawnSync('git', gitArgs, { cwd: projectRoot, stdio: 'ignore' });
  }
}

// The "what to do next" block that ends every scaffold of the real tool
// [observed — packages/create-expo/src/Template.ts].
process.stdout.write('✅ Your project is ready!\\n');
process.stdout.write('\\n');
process.stdout.write(
  'To run your project, navigate to the directory and run one of the following npm commands.\\n'
);
process.stdout.write('\\n- cd ' + directory + '\\n');
process.stdout.write('- npm run android\\n');
process.stdout.write('- npm run ios\\n');
process.stdout.write('- npm run web\\n');
process.stdout.write('⚠️  Before running your app, make sure you have modules installed:\\n');
`;

/**
 * Stub package manager: records the call, then writes the lockfile and the `expo` that a real
 * install writes. In a repository it also adds a hook that refuses each commit, like the `prepare`
 * script of a template with husky. `STUB_INSTALL_FAILS=1` prints npm's `ERESOLVE`, installs nothing
 * and exits 1.
 * `STUB_INSTALL_DELAY_MS` is how long a child of it runs before it writes `package-lock.json`.
 */
const STUB_PACKAGE_MANAGER = `
const fs = require('node:fs');
const path = require('node:path');
const manager = path.basename(__filename, '-stub.js');
fs.appendFileSync(
  path.join(__dirname, '..', ${JSON.stringify(INSTALL_LOG_NAME)}),
  JSON.stringify({ manager, args: process.argv.slice(2), cwd: process.cwd() }) + '\\n'
);
// What pnpm and Yarn 2 and later refuse.
const unlockFlag = { pnpm: '--no-frozen-lockfile', yarnpkg: '--no-immutable' }[manager];
if (process.env.CI && unlockFlag && !process.argv.includes(unlockFlag)) {
  process.stdout.write('YN0028: The lockfile would have been modified by this install\\n');
  process.exit(1);
}
if (process.env.STUB_INSTALL_FAILS === '1') {
  process.stderr.write('npm error code ERESOLVE\\nnpm error Could not resolve dependency:\\n');
  process.exit(1);
}
const writeLockfile = "require('fs').writeFileSync('package-lock.json', '{}')";
const delay = Number(process.env.STUB_INSTALL_DELAY_MS || 0);
require('node:child_process').spawnSync(
  process.execPath,
  ['-e', 'setTimeout(() => ' + writeLockfile + ', ' + delay + ')'],
  { stdio: 'ignore' }
);
// Without this setting, Yarn 2 and later write no node_modules.
const isPnP = manager === 'yarnpkg' && !fs.existsSync('.yarnrc.yml') && !fs.existsSync('../.yarnrc.yml');
if (isPnP) process.exit(0);
if (fs.existsSync('.git')) {
  fs.mkdirSync('.git/hooks', { recursive: true });
  fs.writeFileSync('.git/hooks/pre-commit', '#!/bin/sh\\nexit 1\\n', { mode: 0o755 });
}
fs.mkdirSync('node_modules/expo', { recursive: true });
fs.writeFileSync('node_modules/expo/package.json', '{"name":"expo","version":"54.0.0"}');
`;

/** An identity for the commits of the stub `create-expo` and of `new`, for a machine with none. */
const GIT_IDENTITY = {
  GIT_AUTHOR_NAME: 'e2e',
  GIT_AUTHOR_EMAIL: 'e2e@example.com',
  GIT_COMMITTER_NAME: 'e2e',
  GIT_COMMITTER_EMAIL: 'e2e@example.com',
};

/**
 * A fresh working directory with the stub `create-expo` and the stub package managers on the `PATH`
 * of every `@expo/agent-cli` run.
 *
 * `.stub-bin` is the directory `stubExpoEnv()` prepends to `PATH`, and the stub is installed with
 * the same shim pair npm writes (see {@link installStubBinAsync}), so the bin the resolver looks
 * for exists on every platform.
 */
async function setupWorkDirAsync(): Promise<string> {
  const workDir = getTemporaryPath();
  const binDir = path.join(workDir, '.stub-bin');
  await fs.promises.mkdir(binDir, { recursive: true });
  // The stub is a Node script the shims run, not a bin itself: Windows can execute neither a
  // shebang script nor an extensionless file.
  const stubScript = path.join(binDir, 'create-expo-stub.js');
  await fs.promises.writeFile(stubScript, STUB_CREATE_EXPO);
  await installStubBinAsync(binDir, 'create-expo', stubScript);
  for (const manager of ['npm', 'pnpm', 'bun', 'yarnpkg']) {
    const script = path.join(binDir, `${manager}-stub.js`);
    await fs.promises.writeFile(script, STUB_PACKAGE_MANAGER);
    await installStubBinAsync(binDir, manager, script);
  }
  // The real path, because that is what a subprocess reports as its working directory: on macOS
  // the temporary directory is reached through a symlink.
  return fs.promises.realpath(workDir);
}

/** Every invocation of the stub `create-expo` bin recorded in a working directory. */
const readStubInvocations = (workDir: string) => readLog<StubInvocation>(workDir, STUB_LOG_NAME);

/** Every call of a stub package manager recorded in a working directory. */
const readInstalls = (workDir: string) => readLog<StubInstall>(workDir, INSTALL_LOG_NAME);

function readLog<T>(workDir: string, name: string): T[] {
  const logPath = path.join(workDir, name);
  if (!fs.existsSync(logPath)) {
    return [];
  }
  return fs
    .readFileSync(logPath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

/**
 * Whether a directory sits inside a git repository.
 *
 * The temporary directory usually does not, but `EXPO_E2E_TEMP_DIR` can put it anywhere, and
 * `@expo/agent-cli new` deliberately does not nest a repository inside another one.
 */
function isInsideGitRepo(dir: string): boolean {
  for (let current = dir; ; current = path.dirname(current)) {
    if (fs.existsSync(path.join(current, '.git'))) {
      return true;
    }
    if (path.dirname(current) === current) {
      return false;
    }
  }
}

describe('@expo/agent-cli new', () => {
  it('should link newly installed skills after creating an app without agent setup', async () => {
    const workDir = await setupWorkDirAsync();
    const homeDir = path.join(workDir, 'home');
    await fs.promises.mkdir(path.join(homeDir, '.codex'), { recursive: true });
    const env = { HOME: homeDir, USERPROFILE: homeDir };

    const created = await executeAgentCliAsync(
      workDir,
      ['new', '-t', 'default@sdk-58', 'sdk58', '--json'],
      { env }
    );
    const projectRoot = JSON.parse(created.stdout).projectRoot as string;
    expect(JSON.parse(created.stdout)).toMatchObject({ created: true, errors: [] });
    const cache = path.join(projectRoot, '.expo/agent-skill-links.json');
    const link = path.join(projectRoot, '.agents/skills/usage');
    const source = path.join(projectRoot, 'node_modules/fake-module-with-skills');
    expect(fs.existsSync(cache)).toBe(false);
    expect(fs.existsSync(link)).toBe(false);
    expect(fs.existsSync(source)).toBe(false);
    expect(fs.existsSync(path.join(projectRoot, '.codex'))).toBe(false);

    // Keep the install across a real process boundary: the package appears only when Expo runs.
    const fixtureModules = path.join(fixturesDir, 'skills-app/node_modules');
    const expoDir = path.join(projectRoot, 'node_modules/expo');
    await fs.promises.cp(path.join(fixtureModules, 'expo'), expoDir, { recursive: true });
    const installStub = path.join(expoDir, 'bin/cli');
    await fs.promises.mkdir(path.dirname(installStub), { recursive: true });
    await fs.promises.writeFile(
      installStub,
      `
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
assert.deepEqual(process.argv.slice(2), ['install', 'fake-module-with-skills']);
const root = process.cwd();
const target = path.join(root, 'node_modules/fake-module-with-skills');
fs.cpSync(process.env.STUB_SKILL_PACKAGE, target, { recursive: true });
const references = path.join(target, 'skills/usage/references');
fs.mkdirSync(references);
fs.writeFileSync(path.join(references, 'guide.md'), '# Package reference');
const manifestPath = path.join(root, 'package.json');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
manifest.dependencies['fake-module-with-skills'] = '1.0.0';
fs.writeFileSync(manifestPath, JSON.stringify(manifest));
// npm writes this file when it completes an install.
fs.writeFileSync(path.join(root, 'node_modules/.package-lock.json'), '{}');
`
    );
    await installStubBinAsync(path.join(projectRoot, 'node_modules/.bin'), 'expo', installStub);

    const installed = await executeAgentCliAsync(
      projectRoot,
      ['install', 'fake-module-with-skills', '--json'],
      { env: { ...env, STUB_SKILL_PACKAGE: path.join(fixtureModules, 'fake-module-with-skills') } }
    );

    expect(JSON.parse(installed.stdout)).toMatchObject({
      installed: true,
      skillPackages: ['fake-module-with-skills'],
    });
    expect(isSkillLinked(link, path.join(source, 'skills/usage'))).toBe(true);
    expect(fs.readFileSync(path.join(link, 'references/guide.md'), 'utf8')).toBe(
      '# Package reference'
    );
    expect(fs.readFileSync(path.join(projectRoot, '.agents/skills/.gitignore'), 'utf8')).toContain(
      '/usage'
    );
    const instructions = fs.readFileSync(path.join(projectRoot, 'AGENTS.md'), 'utf8');
    expect(instructions).toContain('| fake-module-with-skills | usage |');
    expect(instructions).toContain('(node_modules/fake-module-with-skills/skills/usage/SKILL.md)');
    expect(fs.existsSync(cache)).toBe(false);
  });

  it.each([
    ['--template', '--template', 'blank-typescript'],
    ['-t', '--template', 'default@sdk-55'],
    ['--example', '--example', 'with-router'],
    ['-e', '--example', 'with-router'],
  ])('should forward %s to create-expo as %s', async (flag, forwardedFlag, value) => {
    const workDir = await setupWorkDirAsync();
    const result = await executeAgentCliAsync(workDir, [
      'new',
      'my-app',
      flag,
      value,
      '--no-install',
      '--no-git',
      '--json',
    ]);

    expect(readStubInvocations(workDir)).toEqual([
      {
        args: ['my-app', '--yes', '--no-install', forwardedFlag, value],
        cwd: workDir,
        isTTY: false,
      },
    ]);
    expect(JSON.parse(result.stdout)).toMatchObject({ created: true, installed: false });
  });

  it.each([['--template'], ['-e', ''], ['--template', 'blank', '--example', 'with-router']])(
    'should reject invalid scaffold selection %j before spawning',
    async (...flags) => {
      const workDir = await setupWorkDirAsync();
      const result = await executeAgentCliAsync(workDir, ['new', 'my-app', ...flags], {
        reject: false,
      });

      expect(result.exitCode).toBe(1);
      expect(readStubInvocations(workDir)).toEqual([]);
    }
  );

  it(`should scaffold with create-expo, install the dependencies itself, and say what to do next`, async () => {
    const workDir = await setupWorkDirAsync();
    const projectRoot = path.join(workDir, 'my-app');

    const result = await executeAgentCliAsync(workDir, ['new', 'my-app']);

    // The scaffolder ran as a subprocess, in the working directory, with the prompts answered.
    expect(readStubInvocations(workDir)).toEqual([
      { args: ['my-app', '--yes', '--no-install'], cwd: workDir, isTTY: false },
    ]);
    expect(readInstalls(workDir)).toEqual([
      { manager: 'npm', args: ['install'], cwd: projectRoot },
    ]);
    expect(result.stdout).toContain(projectRoot);
    // One set of instructions for the project, not two.
    expect(result.stdout).toContain('Suggested next:');
    expect(result.stdout).toContain('cd my-app && npx @expo/agent-cli status');
    expect(result.all).not.toContain('npm run ios');
    expect(result.all).not.toContain('make sure you have modules installed');
  });

  it(`should not give the flags of the npx that started it to the npx that it starts`, async () => {
    const workDir = await setupWorkDirAsync();

    const result = await executeAgentCliAsync(workDir, ['new', 'my-app', '--json'], {
      env: OUTER_NPX_ENV,
    });

    expect(JSON.parse(result.stdout)).toMatchObject({ created: true });
  });

  it(`should print one JSON object with a stable key set`, async () => {
    const workDir = await setupWorkDirAsync();

    const result = await executeAgentCliAsync(workDir, ['new', 'my-app', '--json']);
    const report: NewProjectReport = JSON.parse(result.stdout);

    // The top-level key set is the contract of the command (llp/0006 §Output contract): a
    // renamed or dropped field has to fail a test, not a caller.
    expect(Object.keys(report).sort()).toEqual([
      'agentsMd',
      'created',
      'docs',
      'errors',
      'followups',
      'gitInitialized',
      'installed',
      'name',
      'projectRoot',
    ]);
    expect(report).toMatchObject({
      projectRoot: path.join(workDir, 'my-app'),
      name: null,
      created: true,
      installed: true,
      agentsMd: { path: 'AGENTS.md', action: 'created' },
      errors: [],
    });
    expect(report.followups.map((followup) => followup.id)).toEqual([
      'status',
      'dev',
      'agents-setup',
    ]);
    const instructions = fs.readFileSync(path.join(workDir, 'my-app', 'AGENTS.md'), 'utf8');
    expect(instructions).toContain('BEGIN EXPO AGENT CLI MANAGED BLOCK');
    expect(instructions).toContain('npx @expo/agent-cli install <pkg>');
  });

  it.each([{ flags: [] }, { flags: ['--no-install'] }])(
    'should rewrite template Expo commands with flags $flags',
    async ({ flags }) => {
      const workDir = await setupWorkDirAsync();
      const result = await executeAgentCliAsync(workDir, ['new', 'my-app', ...flags, '--json'], {
        env: {
          STUB_CREATE_EXPO_AGENTS_MD:
            '# Template rules\nUse `bunx expo install expo-camera`.\n' +
            'Run `bunx expo start --clear`, `npx expo lint`, and `npx expo-doctor@latest`.\n' +
            'Build with `npx expo prebuild --clean` and `bunx expo run:ios`.\n' +
            'Keep this rule.\n',
        },
      });
      expect(JSON.parse(result.stdout)).toMatchObject({
        created: true,
        installed: !flags.includes('--no-install'),
        agentsMd: { path: 'AGENTS.md', action: 'updated' },
        errors: [],
      });
      const instructions = fs.readFileSync(path.join(workDir, 'my-app', 'AGENTS.md'), 'utf8');
      expect(instructions).toContain(
        '# Template rules\nUse `bunx @expo/agent-cli install expo-camera`.\n' +
          'Run `bunx @expo/agent-cli start --clear`, `npx @expo/agent-cli lint`, and `npx @expo/agent-cli doctor`.\n' +
          'Build with `npx @expo/agent-cli prebuild --clean` and `bunx @expo/agent-cli run:ios`.\n' +
          'Keep this rule.\n'
      );
      expect(instructions).toContain('BEGIN EXPO AGENT CLI MANAGED BLOCK');
    }
  );

  it('should report instruction failures without losing the created project or template rules', async () => {
    const workDir = await setupWorkDirAsync();
    const original = '<!-- BEGIN EXPO AGENT CLI MANAGED BLOCK -->\nKeep this rule.\n';
    const result = await executeAgentCliAsync(workDir, ['new', 'my-app', '--json'], {
      env: { STUB_CREATE_EXPO_AGENTS_MD: original },
      reject: false,
    });
    expect(result.exitCode).toBe(20);
    expect(JSON.parse(result.stdout)).toMatchObject({
      created: true,
      agentsMd: null,
      errors: [expect.stringContaining('AGENTS.md')],
    });
    expect(fs.readFileSync(path.join(workDir, 'my-app', 'AGENTS.md'), 'utf8')).toBe(original);
  });

  it(`should keep the repository create-expo initialized`, async () => {
    const workDir = await setupWorkDirAsync();

    const result = await executeAgentCliAsync(workDir, ['new', 'my-app'], {
      env: { STUB_CREATE_EXPO_GIT: '1', ...GIT_IDENTITY },
    });

    expect(result.stdout).toContain('initialized by create-expo');
  });

  it(`should put the lockfile and every file it wrote in the initial commit`, async () => {
    const workDir = await setupWorkDirAsync();
    const projectRoot = path.join(workDir, 'my-app');

    await executeAgentCliAsync(workDir, ['new', 'my-app', '--name', 'My App', '--json'], {
      env: { STUB_CREATE_EXPO_GIT: '1', ...GIT_IDENTITY },
    });

    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: projectRoot, encoding: 'utf8' }).trim();
    expect(git('status', '--porcelain')).toBe('');
    expect(git('ls-files').split('\n')).toEqual(
      expect.arrayContaining(['AGENTS.md', 'package-lock.json'])
    );
    expect(git('show', 'HEAD:app.json')).toContain('My App');
    expect(git('log', '--format=%s')).toBe('Initial commit');
  });

  it(`should not change a commit that was there before the command`, async () => {
    const workDir = await setupWorkDirAsync();
    const projectRoot = path.join(workDir, 'my-app');
    const git = (...args: string[]) =>
      execFileSync('git', args, {
        cwd: projectRoot,
        encoding: 'utf8',
        env: { ...process.env, ...GIT_IDENTITY },
      }).trim();
    fs.mkdirSync(projectRoot);
    git('init');
    git('commit', '--allow-empty', '-m', 'Mine');
    const before = git('rev-parse', 'HEAD');

    await executeAgentCliAsync(workDir, ['new', 'my-app', '--json'], { env: GIT_IDENTITY });

    expect(git('rev-parse', 'HEAD')).toBe(before);
  });

  it(`should stage every file it wrote when git refuses the commit of create-expo`, async () => {
    const workDir = await setupWorkDirAsync();

    await executeAgentCliAsync(workDir, ['new', 'my-app', '--json'], {
      env: { STUB_CREATE_EXPO_GIT: '1', ...GIT_IDENTITY, GIT_AUTHOR_NAME: '' },
    });

    const status = execFileSync('git', ['status', '--porcelain'], {
      cwd: path.join(workDir, 'my-app'),
      encoding: 'utf8',
    });
    expect(status.trim().split('\n')).toEqual(
      expect.arrayContaining(['A  AGENTS.md', 'A  package-lock.json', 'A  package.json'])
    );
    expect(status).not.toContain('??');
  });

  it.each([
    { before: 'no directory', gitInitialized: false },
    { before: 'an empty directory', gitInitialized: false },
    { before: 'a repository', gitInitialized: true },
  ])(
    'should leave no repository of create-expo with --no-git in $before',
    async ({ before, gitInitialized }) => {
      const workDir = await setupWorkDirAsync();
      const projectRoot = path.join(workDir, 'my-app');
      const history = path.join(projectRoot, '.git', 'refs', 'heads', 'mine');
      if (before === 'an empty directory') fs.mkdirSync(projectRoot);
      if (before === 'a repository') fs.mkdirSync(history, { recursive: true });
      const trace = path.join(workDir, 'git-trace.log');

      const result = await executeAgentCliAsync(workDir, ['new', 'my-app', '--no-git', '--json'], {
        env: { STUB_CREATE_EXPO_GIT: '1', GIT_TRACE: trace, ...GIT_IDENTITY },
      });

      if (!gitInitialized) {
        // A commit starts this in the background, and it writes into `.git` during the removal.
        expect(fs.readFileSync(trace, 'utf8')).toContain('Initial commit');
        expect(fs.readFileSync(trace, 'utf8')).not.toMatch(/maintenance run|gc --auto/);
      }
      expect(JSON.parse(result.stdout)).toMatchObject({ created: true, gitInitialized });
      expect(fs.existsSync(path.join(projectRoot, 'package.json'))).toBe(true);
      expect(fs.existsSync(path.join(projectRoot, '.git'))).toBe(gitInitialized);
      expect(fs.existsSync(history)).toBe(gitInitialized);
    }
  );

  it(`should say that it removed the repository of create-expo`, async () => {
    const workDir = await setupWorkDirAsync();

    const result = await executeAgentCliAsync(workDir, ['new', 'my-app', '--no-git'], {
      env: { STUB_CREATE_EXPO_GIT: '1', ...GIT_IDENTITY },
    });

    expect(result.stdout).toContain('its repository was removed');
  });

  it(`should initialize a repository when the scaffolder left none`, async () => {
    const workDir = await setupWorkDirAsync();

    const result = await executeAgentCliAsync(workDir, ['new', 'my-app', '--json']);
    const report: NewProjectReport = JSON.parse(result.stdout);

    if (isInsideGitRepo(workDir)) {
      // A project created inside another repository must not become a nested one.
      expect(report.gitInitialized).toBe(false);
    } else {
      expect(report.gitInitialized).toBe(true);
      expect(fs.existsSync(path.join(workDir, 'my-app', '.git'))).toBe(true);
    }
  });

  it(`should forward every flag of a headless creation`, async () => {
    const workDir = await setupWorkDirAsync();

    const result = await executeAgentCliAsync(workDir, [
      'new',
      'my-app',
      '--name',
      'My App',
      '--no-install',
      '--no-git',
      '--json',
    ]);
    const report: NewProjectReport = JSON.parse(result.stdout);

    expect(readStubInvocations(workDir)[0]!.args).toEqual(['my-app', '--yes', '--no-install']);
    expect(report).toMatchObject({ name: 'My App', installed: false, gitInitialized: false });
    // `--name` is the one thing the directory cannot say, so it lands in the app config.
    const appJson = JSON.parse(
      fs.readFileSync(path.join(workDir, 'my-app', 'app.json'), 'utf8')
    ) as { expo: { name: string; slug: string } };
    expect(appJson.expo).toEqual({ name: 'My App', slug: 'my-app' });
    expect(fs.existsSync(path.join(workDir, 'my-app', '.git'))).toBe(false);
    // Nothing can run before the dependencies are there, so that is the first follow-up.
    expect(report.followups[0]!.id).toBe('install-dependencies');
  });

  it(`should warn, and still create the project, when the template has no app.json`, async () => {
    const workDir = await setupWorkDirAsync();

    const result = await executeAgentCliAsync(workDir, ['new', 'my-app', '--name', 'My App'], {
      env: { STUB_CREATE_EXPO_NO_APP_JSON: '1' },
    });

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain('--name');
  });

  // `expo` resolves from the parent directory in the second case, and the install still failed.
  it.each([{ expoInParent: false }, { expoInParent: true }])(
    'should report a failed install with expoInParent $expoInParent',
    async ({ expoInParent }) => {
      const workDir = await setupWorkDirAsync();
      if (expoInParent) {
        const hoisted = path.join(workDir, 'node_modules', 'expo');
        await fs.promises.mkdir(hoisted, { recursive: true });
        await fs.promises.writeFile(path.join(hoisted, 'package.json'), '{"name":"expo"}');
      }

      const result = await executeAgentCliAsync(workDir, ['new', 'My Projects/my-app', '--json'], {
        env: { STUB_INSTALL_FAILS: '1' },
        reject: false,
      });
      const report: NewProjectReport = JSON.parse(result.stdout);

      expect(result.exitCode).toBe(20);
      expect(report).toMatchObject({ created: true, installed: false });
      expect(report.errors).toEqual([expect.stringContaining('"npm install" exited with code 1')]);
      expect(report.errors[0]).toContain('--- BEGIN UNTRUSTED APP OUTPUT ---');
      expect(report.errors[0]).toContain('npm error code ERESOLVE');
      expect(report.errors[0]).not.toContain('npm run ios');
      expect(report.followups[0]).toMatchObject({
        id: 'install-dependencies',
        command: "cd 'My Projects/my-app' && npm install",
        why: expect.stringContaining('install failed'),
      });
      expect(report.errors[0]).toContain(report.followups[0]!.command);
    }
  );

  it(`should say in the text report that the install failed`, async () => {
    const workDir = await setupWorkDirAsync();

    const result = await executeAgentCliAsync(workDir, ['new', 'my-app'], {
      env: { STUB_INSTALL_FAILS: '1' },
      reject: false,
    });

    expect(result.exitCode).toBe(20);
    expect(result.stdout).toContain('failed (see errors)');
    expect(result.stderr).toContain('Dependencies are not installed');
    // Once: the package manager printed it.
    expect(result.all.split('npm error code ERESOLVE')).toHaveLength(2);
  });

  it.each([
    { started: 'pnpm', env: { npm_config_user_agent: 'pnpm/10.33.0 npm/? node/v24.3.0' } },
    { started: 'bun', env: { npm_config_user_agent: 'bun/1.3.14 npm/? node/v24.3.0' } },
  ])('should install with $started when $started started the command', async ({ started, env }) => {
    const workDir = await setupWorkDirAsync();

    const result = await executeAgentCliAsync(workDir, ['new', 'my-app', '--json'], { env });

    expect(JSON.parse(result.stdout)).toMatchObject({ installed: true, errors: [] });
    // On CI, pnpm also gets `--no-frozen-lockfile`.
    expect(readInstalls(workDir)).toEqual([
      {
        manager: started,
        args: expect.arrayContaining(['install']),
        cwd: path.join(workDir, 'my-app'),
      },
    ]);
  });

  it.each([
    { file: 'bun.lock', manager: 'bun' },
    { file: 'yarn.lock', manager: 'yarnpkg' },
    // A workspace with no lockfile yet.
    { file: 'pnpm-workspace.yaml', manager: 'pnpm' },
  ])(
    'should install a workspace member from the root, with the manager of $file',
    async ({ file, manager }) => {
      const workDir = await setupWorkDirAsync();
      fs.writeFileSync(
        path.join(workDir, 'package.json'),
        JSON.stringify({ name: 'root', private: true, workspaces: ['apps/*'] })
      );
      fs.writeFileSync(
        path.join(workDir, file),
        file.endsWith('.yaml') ? 'packages: ["apps/*"]' : ''
      );

      const result = await executeAgentCliAsync(workDir, ['new', 'apps/my-app', '--json'], {
        env: { npm_config_user_agent: 'npm/11.21.3 node/v24.3.0' },
      });

      expect(JSON.parse(result.stdout)).toMatchObject({ installed: true, errors: [] });
      // With no network, yarn also gets `--offline`.
      expect(readInstalls(workDir)).toContainEqual({
        manager,
        args: expect.arrayContaining(['install']),
        cwd: workDir,
      });
    }
  );

  // Each e2e run has `CI=1`.
  it.each([
    { manager: 'pnpm', step: 'pnpm install --no-frozen-lockfile' },
    { manager: 'yarn', step: 'yarn install --no-immutable' },
    { manager: 'npm', step: 'npm install' },
  ])('should name an install that can change the lockfile on CI: $step', async (row) => {
    const workDir = await setupWorkDirAsync();

    const result = await executeAgentCliAsync(
      workDir,
      ['new', 'my-app', '--no-install', '--json'],
      {
        env: { npm_config_user_agent: `${row.manager}/1.0.0` },
      }
    );

    const { followups }: NewProjectReport = JSON.parse(result.stdout);
    expect(followups[0]!.command).toBe(`cd my-app && ${row.step}`);
  });

  it(`should name the iOS setup that create-expo leaves to its caller`, async () => {
    const workDir = await setupWorkDirAsync();

    const result = await executeAgentCliAsync(workDir, ['new', 'my-app', '--json'], {
      env: { STUB_CREATE_EXPO_SWIFTPM: '1' },
    });

    const { followups }: NewProjectReport = JSON.parse(result.stdout);
    // Swift Package Manager needs macOS.
    expect(followups[0]).toMatchObject(
      process.platform === 'darwin'
        ? {
            id: 'ios-setup',
            command: 'cd my-app && npx @expo/agent-cli prebuild --platform ios',
          }
        : { id: 'status' }
    );
  });

  // Windows has no SIGTERM: a kill there ends the process with no handler.
  describe.skipIf(process.platform === 'win32')('stopped by SIGTERM', () => {
    const stopAsync = async (env: Record<string, string>, log: string) => {
      const workDir = await setupWorkDirAsync();
      const child = spawnAgentCli(workDir, ['new', 'my-app', '--json'], { env });
      const output = collectOutput(child);
      const exited = waitForExitAsync(child, output);
      try {
        expect(await waitForAsync(() => fs.existsSync(path.join(workDir, log)), 30_000)).toBe(true);
        child.kill('SIGTERM');
        return { workDir, result: await exited };
      } finally {
        await killAsync(child);
      }
    };

    it('should not install after a scaffold that was stopped', async () => {
      const { workDir, result } = await stopAsync(
        { STUB_CREATE_EXPO_DELAY_MS: '3000' },
        STUB_LOG_NAME
      );

      expect(result.exitCode, result.all).toBe(143);
      expect(JSON.parse(result.stdout)).toMatchObject({ created: false, installed: false });
      expect(result.stderr).toContain('create-expo was stopped by SIGTERM');
      expect(result.stderr).toContain('How: remove');
      expect(readInstalls(workDir)).toEqual([]);
    });

    it('should stop the install too, and report it as not finished', async () => {
      const { workDir, result } = await stopAsync(
        { STUB_INSTALL_DELAY_MS: '3000' },
        INSTALL_LOG_NAME
      );

      expect(result.exitCode, result.all).toBe(20);
      const report: NewProjectReport = JSON.parse(result.stdout);
      expect(report).toMatchObject({
        created: true,
        installed: false,
        docs: { status: 'skipped', reason: 'SIGTERM stopped the install' },
      });
      expect(report.errors).toEqual([
        expect.stringContaining('"npm install" was stopped by SIGTERM'),
      ]);
      // An install that still runs writes the lockfile when its delay ends.
      await new Promise((resolve) => setTimeout(resolve, 3500));
      expect(fs.existsSync(path.join(workDir, 'my-app', 'package-lock.json'))).toBe(false);
    });
  });

  it(`should forward the exit code of a failed scaffold`, async () => {
    const workDir = await setupWorkDirAsync();

    const result = await executeAgentCliAsync(workDir, ['new', 'my-app', '--json'], {
      env: { STUB_CREATE_EXPO_EXIT_CODE: '3' },
      reject: false,
    });

    expect(result.exitCode).toBe(3);
    // Even a failure prints exactly one object, or a caller parsing stdout has nothing to read.
    expect(JSON.parse(result.stdout)).toMatchObject({ created: false, followups: [] });
    expect(fs.existsSync(path.join(workDir, 'my-app', 'AGENTS.md'))).toBe(false);
    expect(result.stderr).toContain('✖ Something went wrong: npm pack exited with code 1');
    expect(result.stderr).not.toContain('Locating project files.');
  });

  it(`should answer a missing directory with the command that works`, async () => {
    const workDir = await setupWorkDirAsync();

    const result = await executeAgentCliAsync(workDir, ['new'], { reject: false });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('Missing directory');
    // Errors are prompts (llp/0006): the last line is what an agent runs next.
    expect(result.stderr).toContain('Try: npx @expo/agent-cli new <directory>');
    expect(readStubInvocations(workDir)).toEqual([]);
  });

  it(`should run with no TTY on any stream`, async () => {
    // The e2e runner attaches no stdin at all (see `spawnAgentCli`), which is the shape an agent
    // runs the CLI in: a prompt would be an EOF failure, not a hang.
    const workDir = await setupWorkDirAsync();

    const result = await executeAgentCliAsync(workDir, ['new', 'my-app']);

    expect(result.exitCode).toBe(0);
    expect(readStubInvocations(workDir)[0]!.isTTY).toBe(false);
  });
});
