// @ref llp/0010-agent-conventions.rfc.md §Forwarded codes, and the exception
//
// A fresh clone has no node_modules, so `expo install` cannot read the SDK. A bare `install` then
// runs the package manager's own install, and a named package is refused until it has.
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

import {
  bin,
  collectOutput,
  executeAgentCliAsync,
  getTemporaryPath,
  installStubBinAsync,
  isolatedPath,
  killAsync,
  pathEnvVars,
  setupFixtureAsync,
  spawnAgentCli,
  stubExpoEnv,
  waitForAsync,
  waitForExitAsync,
} from '../utils';
import { INSTALL_DEPENDENCIES_COMMAND } from '../../src/project/expoApp';

// Records each call. A plain `install` writes the lockfile, as npm does. On success it installs an
// expo the way a real install does, unless told not to. `canAsk` is there when a person can answer
// it: npm reads stdin, and ssh opens the terminal itself.
const STUB_PACKAGE_MANAGER = `const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
let canAsk;
try {
  fs.closeSync(fs.openSync('/dev/tty', 'r+'));
  canAsk = process.stdin.isTTY;
} catch {}
fs.appendFileSync(process.env.STUB_PM_LOG, JSON.stringify({ args, cwd: process.cwd(), canAsk }) + '\\n');
if (process.env.STUB_PM_KILLED) process.kill(process.pid, 'SIGKILL');
const code = Number(process.env.STUB_PM_EXIT_CODE ?? 0);
if (process.env.STUB_PM_DELAY_MS) {
  // npm catches a signal and exits 1.
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => process.exit(1));
  setTimeout(run, Number(process.env.STUB_PM_DELAY_MS));
} else {
  run();
}
function run() {
if (code === 0 && args.join(' ') === 'install') {
  fs.writeFileSync('package-lock.json', '{}');
}
if (code === 0 && !process.env.STUB_PM_SKIP_EXPO) {
  fs.mkdirSync(path.join('node_modules', 'expo'), { recursive: true });
  fs.writeFileSync(path.join('node_modules', 'expo', 'package.json'), '{"name":"expo","version":"54.0.0"}');
}
process.exit(code);
}
`;

interface UninstalledProjectOptions {
  /** The project's own lockfile, or null for none. */
  lockfile?: string | null;
  /** The directory above the project, with its package.json and its lockfile. */
  parent?: { manifest: object; lockfile: string };
}

/** A go-app copy with no installed `expo`, and a stub `npm` that records each call. */
async function setupUninstalledProjectAsync({
  lockfile = 'package-lock.json',
  parent,
}: UninstalledProjectOptions = {}) {
  const projectRoot = await setupFixtureAsync('go-app');
  await fs.promises.rm(path.join(projectRoot, 'node_modules', 'expo'), { recursive: true });
  if (lockfile) {
    await fs.promises.writeFile(path.join(projectRoot, lockfile), '');
  }
  const parentDir = path.dirname(projectRoot);
  if (parent) {
    await fs.promises.writeFile(
      path.join(parentDir, 'package.json'),
      JSON.stringify(parent.manifest)
    );
    await fs.promises.writeFile(path.join(parentDir, parent.lockfile), '');
  }

  const binDir = path.join(getTemporaryPath(), 'pm-bin');
  const script = path.join(binDir, 'stub-pm.js');
  await fs.promises.mkdir(binDir, { recursive: true });
  await fs.promises.writeFile(script, STUB_PACKAGE_MANAGER);
  await installStubBinAsync(binDir, 'npm', script);
  const log = path.join(binDir, 'calls.jsonl');
  const env = {
    ...pathEnvVars(`${binDir}${path.delimiter}${stubExpoEnv(projectRoot).PATH}`),
    STUB_PM_LOG: log,
  };
  const calls = (): { args: string[]; cwd: string; canAsk?: boolean }[] =>
    fs.existsSync(log)
      ? fs
          .readFileSync(log, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
      : [];
  return { projectRoot, parentDir: fs.realpathSync.native(parentDir), env, calls };
}

describe('@expo/agent-cli install with no installed dependencies', () => {
  it.each<[string, UninstalledProjectOptions, 'project' | 'parent']>([
    ['its own lockfile', {}, 'project'],
    ['no lockfile', { lockfile: null }, 'project'],
    [
      'the lockfile of the workspace it belongs to',
      {
        lockfile: null,
        parent: { manifest: { workspaces: ['go-app'] }, lockfile: 'package-lock.json' },
      },
      'parent',
    ],
    // An install in the wrong directory deletes that directory's node_modules.
    [
      'a parent lockfile that is not its workspace',
      { lockfile: null, parent: { manifest: { name: 'outer' }, lockfile: 'package-lock.json' } },
      'project',
    ],
  ])(`should install a project with %s`, async (_, options, where) => {
    const { projectRoot, parentDir, env, calls } = await setupUninstalledProjectAsync(options);

    await executeAgentCliAsync(projectRoot, ['install'], { env });

    const cwd = where === 'parent' ? parentDir : fs.realpathSync.native(projectRoot);
    expect(calls()).toEqual([{ args: ['install'], cwd }]);
  });

  it.skipIf(process.platform !== 'darwin')(
    'clones a real npm install only when it can preserve npm behavior',
    async () => {
      const fixture = getTemporaryPath();
      const main = path.join(fixture, 'main');
      const clone = path.join(fixture, 'clone');
      const noBins = path.join(fixture, 'no bin links');
      const externalLink = path.join(fixture, 'external link');
      const shrinkwrap = path.join(fixture, 'shrinkwrap');
      const lifecycle = path.join(fixture, 'lifecycle');
      const manifest = { name: 'worktree-app', version: '1.0.0', dependencies: { expo: '54.0.0' } };
      const execAsync = promisify(execFile);
      const git = (...args: string[]) => execFileSync('git', args, { cwd: main, stdio: 'pipe' });
      const config = path.join(fixture, 'npmrc');
      const env = {
        npm_config_userconfig: config,
        npm_config_audit: 'false',
        npm_config_fund: 'false',
        npm_config_prefer_offline: 'true',
      };
      fs.mkdirSync(main, { recursive: true });

      try {
        fs.writeFileSync(config, '');
        fs.writeFileSync(path.join(main, 'package.json'), JSON.stringify(manifest));
        await execAsync('npm', ['install'], { cwd: main, env: { ...process.env, ...env } });
        git('init');
        git('add', 'package.json', 'package-lock.json');
        git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'fixture');
        git('worktree', 'add', '--detach', clone);
        git('worktree', 'add', '--detach', noBins);
        git('worktree', 'add', '--detach', externalLink);
        git('worktree', 'add', '--detach', shrinkwrap);

        const args = ['install', '--json', '--no-agent-skills'];
        const result = await executeAgentCliAsync(clone, args, { env });
        expect(JSON.parse(result.stdout)).toMatchObject({
          installed: true,
          method: 'worktree-clone',
        });
        const executable = path.join(clone, 'node_modules', '.bin', 'expo');
        expect((await execAsync(executable, ['--version'], { cwd: clone })).stdout.trim()).toBe(
          manifest.dependencies.expo
        );
        const lock = fs.readFileSync(path.join(main, 'package-lock.json'), 'utf8');
        expect(fs.readFileSync(path.join(clone, 'package-lock.json'), 'utf8')).toBe(lock);
        const installedManifest = path.join('node_modules', 'expo', 'package.json');
        const original = fs.readFileSync(path.join(main, installedManifest), 'utf8');
        fs.appendFileSync(path.join(clone, installedManifest), '\n');
        expect(fs.readFileSync(path.join(main, installedManifest), 'utf8')).toBe(original);

        fs.symlinkSync(
          path.join(main, 'package.json'),
          path.join(main, 'node_modules', 'external-manifest')
        );
        const rejectedClone = await executeAgentCliAsync(externalLink, args, { env });
        expect(JSON.parse(rejectedClone.stdout)).toMatchObject({
          installed: true,
          method: 'package-manager',
        });
        expect(fs.existsSync(path.join(externalLink, 'node_modules', 'external-manifest'))).toBe(
          false
        );
        expect(
          fs.readdirSync(externalLink).filter((name) => name.startsWith('.node_modules-clone-'))
        ).toEqual([]);
        fs.unlinkSync(path.join(main, 'node_modules', 'external-manifest'));

        fs.writeFileSync(config, 'bin-links=false\n');
        const fallback = await executeAgentCliAsync(noBins, args, { env });
        expect(JSON.parse(fallback.stdout)).toMatchObject({
          installed: true,
          method: 'package-manager',
        });
        expect(fs.existsSync(path.join(noBins, 'node_modules', '.bin', 'expo'))).toBe(false);
        fs.writeFileSync(config, '');

        fs.rmSync(path.join(noBins, 'node_modules'), { recursive: true });
        const withFlag = await executeAgentCliAsync(noBins, [...args, '--', '--no-bin-links'], {
          env,
        });
        expect(JSON.parse(withFlag.stdout)).toMatchObject({ method: 'package-manager' });
        expect(fs.existsSync(path.join(noBins, 'node_modules', '.bin', 'expo'))).toBe(false);

        await execAsync('npm', ['shrinkwrap'], {
          cwd: shrinkwrap,
          env: { ...process.env, ...env },
        });
        execFileSync('git', ['restore', 'package-lock.json'], { cwd: shrinkwrap, stdio: 'pipe' });
        const shrinkwrapInstall = await executeAgentCliAsync(shrinkwrap, args, { env });
        expect(JSON.parse(shrinkwrapInstall.stdout)).toMatchObject({
          installed: true,
          method: 'package-manager',
        });

        const scripts = {
          dependencies: `node -e "require('node:fs').writeFileSync('dependencies-ready.txt', 'ready')"`,
        };
        fs.writeFileSync(path.join(main, 'package.json'), JSON.stringify({ ...manifest, scripts }));
        git('add', 'package.json');
        git(
          '-c',
          'user.name=Test',
          '-c',
          'user.email=test@example.com',
          'commit',
          '-m',
          'add hook'
        );
        git('worktree', 'add', '--detach', lifecycle);
        await executeAgentCliAsync(lifecycle, args, { env });
        expect(fs.readFileSync(path.join(lifecycle, 'dependencies-ready.txt'), 'utf8')).toBe(
          'ready'
        );
      } finally {
        fs.rmSync(fixture, { recursive: true, force: true });
      }
    },
    120_000
  );

  it.each(['different lockfile', 'stale install', 'missing source', 'missing binaries'])(
    'should select the bootstrap path with a %s in the main checkout',
    async (scenario) => {
      const { projectRoot, parentDir, env, calls } = await setupUninstalledProjectAsync();
      const worktree = path.join(parentDir, 'linked app');
      const lockfile = 'package-lock.json';
      const sourceModules = path.join(projectRoot, 'node_modules');
      const manifest = { name: 'app', version: '1.0.0', dependencies: { expo: '54.0.0' } };
      const entry = {
        version: '54.0.0',
        resolved: 'https://registry.npmjs.org/expo/-/expo-54.0.0.tgz',
        integrity: 'sha512-fixture',
        bin: { expo: 'cli.js' },
      };
      const git = (...args: string[]) =>
        execFileSync('git', args, { cwd: projectRoot, stdio: 'pipe' });

      try {
        fs.writeFileSync(path.join(projectRoot, 'package.json'), JSON.stringify(manifest));
        const lock = JSON.stringify({
          lockfileVersion: 3,
          packages: { '': manifest, 'node_modules/expo': entry },
        });
        fs.writeFileSync(path.join(projectRoot, lockfile), lock);
        git('init');
        git('add', 'package.json', lockfile);
        git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'fixture');
        git('worktree', 'add', '--detach', worktree);

        if (scenario !== 'missing source') {
          fs.mkdirSync(path.join(sourceModules, 'expo'));
          fs.writeFileSync(
            path.join(sourceModules, 'expo', 'package.json'),
            '{"version":"54.0.0"}'
          );
          if (process.platform === 'darwin') {
            const binDir = path.join(sourceModules, '.bin');
            fs.rmSync(binDir, { recursive: true });
            if (scenario !== 'missing binaries') {
              fs.mkdirSync(binDir);
              fs.writeFileSync(path.join(sourceModules, 'expo', 'cli.js'), '', { mode: 0o755 });
              fs.symlinkSync('../expo/cli.js', path.join(binDir, 'expo'));
            }
          }
          fs.writeFileSync(
            path.join(sourceModules, '.package-lock.json'),
            JSON.stringify({
              lockfileVersion: 3,
              packages: {
                'node_modules/expo':
                  scenario === 'stale install' ? { ...entry, version: '53.0.0' } : entry,
              },
            })
          );
        }
        if (scenario === 'different lockfile') {
          fs.appendFileSync(path.join(worktree, lockfile), '\n');
        }

        const result = await executeAgentCliAsync(
          worktree,
          ['install', '--json', '--no-agent-skills'],
          { env }
        );
        expect(JSON.parse(result.stdout)).toMatchObject({
          installed: true,
          method: 'package-manager',
        });
        expect(calls()).toEqual([{ args: ['install'], cwd: fs.realpathSync.native(worktree) }]);
        expect(fs.readFileSync(path.join(worktree, lockfile), 'utf8')).toBe('{}');
        expect(fs.readFileSync(path.join(projectRoot, lockfile), 'utf8')).toBe(lock);
      } finally {
        fs.rmSync(parentDir, { recursive: true, force: true });
      }
    }
  );

  // SIGHUP is a terminal that closes. Windows has none of them: a kill there runs no handler.
  it.skipIf(process.platform === 'win32').each([
    { signal: 'SIGINT', exitCode: 130 },
    { signal: 'SIGHUP', exitCode: 129 },
  ] as const)(
    'should stop the package manager and exit $exitCode on $signal',
    async ({ signal, exitCode }) => {
      const { projectRoot, env, calls } = await setupUninstalledProjectAsync({ lockfile: null });
      const child = spawnAgentCli(projectRoot, ['install'], {
        env: { ...env, STUB_PM_DELAY_MS: '3000' },
      });
      const output = collectOutput(child);
      const exited = waitForExitAsync(child, output);
      try {
        expect(await waitForAsync(() => calls().length > 0, 30_000)).toBe(true);
        child.kill(signal);
        const result = await exited;
        expect(result.exitCode, result.all).toBe(exitCode);
        // An install that still runs writes the lockfile when its delay ends.
        await new Promise((resolve) => setTimeout(resolve, 3500));
        expect(fs.existsSync(path.join(projectRoot, 'package-lock.json'))).toBe(false);
      } finally {
        await killAsync(child);
      }
    }
  );

  it.each([
    { ends: 'exits with 3', stub: { STUB_PM_EXIT_CODE: '3' }, exitCode: 3 },
    // Windows has no signals: a killed process exits with 1.
    {
      ends: 'is killed',
      stub: { STUB_PM_KILLED: '1' },
      exitCode: process.platform === 'win32' ? 1 : 137,
    },
  ])(`should exit with $exitCode when the package manager $ends`, async ({ stub, exitCode }) => {
    const { projectRoot, env } = await setupUninstalledProjectAsync();

    const result = await executeAgentCliAsync(projectRoot, ['install'], {
      env: { ...env, ...stub },
      reject: false,
    });

    expect(result.exitCode).toBe(exitCode);
  });

  // `script` runs a command in a terminal. Windows has no such command.
  it.skipIf(process.platform === 'win32')(
    'should let the package manager ask the person at the terminal',
    async () => {
      const { projectRoot, env, calls } = await setupUninstalledProjectAsync();
      const cli = [process.execPath, bin, 'install'];

      execFileSync(
        'script',
        process.platform === 'darwin'
          ? ['-q', '/dev/null', ...cli]
          : ['-qec', cli.map((arg) => `'${arg}'`).join(' '), '/dev/null'],
        {
          cwd: projectRoot,
          env: {
            ...process.env,
            ...stubExpoEnv(projectRoot),
            ...env,
            AGENT_CLI_NO_DOCS_SYNC: '1',
            EXPO_NO_TELEMETRY: '1',
          },
          stdio: 'ignore',
          timeout: 30_000,
        }
      );

      expect(calls()).toMatchObject([{ args: ['install'], canAsk: true }]);
    }
  );

  // A machine without the lockfile's package manager is an ordinary bootstrap failure, in both modes.
  it.each([[['--json']], [[]]])(
    `should name a package manager that is not installed, with %j`,
    async (flags) => {
      const { projectRoot, env } = await setupUninstalledProjectAsync({ lockfile: 'bun.lock' });
      const systemDirs =
        process.platform === 'win32'
          ? [path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')]
          : ['/usr/bin', '/bin'];

      const result = await executeAgentCliAsync(projectRoot, ['install', ...flags], {
        env: { ...env, ...pathEnvVars(isolatedPath([], { systemDirs })) },
        reject: false,
      });

      expect(result.exitCode).toBe(1);
      expect(result.all).toContain('"bun" is not installed on this machine');
      expect(result.all).not.toMatch(/^\s+at /m);
    }
  );

  // @ref llp/0021-honest-reports.rfc.md — a 0 exit that left expo unresolved is not an install.
  it(`should fail, naming the install that ran, when it exits 0 and expo still does not resolve`, async () => {
    const { projectRoot, env } = await setupUninstalledProjectAsync({ lockfile: null });

    const result = await executeAgentCliAsync(projectRoot, ['install', '--json'], {
      env: { ...env, STUB_PM_SKIP_EXPO: '1' },
      reject: false,
    });

    expect(result.exitCode).toBe(1);
    const { error } = JSON.parse(result.stdout);
    expect(error.code).toBe('DEPENDENCIES_NOT_INSTALLED');
    expect(error.message).toContain('"npm install" exited 0');
  });

  it(`should give the flags after -- to the package manager`, async () => {
    const { projectRoot, env, calls } = await setupUninstalledProjectAsync();

    await executeAgentCliAsync(projectRoot, ['install', '--json', '--', '--json', '--verbose'], {
      env,
    });

    expect(calls().map(({ args }) => args)).toEqual([['install', '--json', '--verbose']]);
  });

  // A package after `--` would go to the package.json of the workspace root.
  it.each([
    [['expo-sqlite']],
    [['--check']],
    [['--fix']],
    [['--npm', '--', '--verbose']],
    [['--', '--verbose', 'expo-sqlite']],
  ])(`should refuse %j, which needs expo install, and name the bare install`, async (args) => {
    const { projectRoot, env, calls } = await setupUninstalledProjectAsync();

    const result = await executeAgentCliAsync(projectRoot, ['install', '--json', ...args], {
      env,
      reject: false,
    });

    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout).error).toMatchObject({
      code: 'DEPENDENCIES_NOT_INSTALLED',
      suggestedCommand: INSTALL_DEPENDENCIES_COMMAND,
    });
    expect(calls()).toEqual([]);
  });
});
