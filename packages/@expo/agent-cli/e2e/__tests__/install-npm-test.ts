// @ref llp/0010-agent-conventions.rfc.md §A failed install leaves package.json as it was
//
// The stub `expo` adds packages with the real `@expo/package-manager`, because the fault is in the
// order of its steps: with npm it writes package.json, and then it runs `npm install`.
import fs from 'node:fs';
import path from 'node:path';

import {
  executeAgentCliAsync,
  installStubBinAsync,
  pathEnvVars,
  setupFixtureAsync,
} from '../utils';

/** The ranges that the stub Expo SDK wants. */
const SDK = { 'gone-lib': '9.0.0' };

const LOCKFILES = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock'];

/**
 * `expo install <package...>`: `expo` first and in its own npm run, as the Expo CLI does. With
 * `--fix`, the packages of {@link SDK} come after `expo`, and a named package that package.json does
 * not list is not installed. STUB_CONFIG_CODE is the exit code of the step after the install, which
 * adds the config plugins.
 */
const STUB_EXPO = `const { createForProject } = require(${JSON.stringify(require.resolve('@expo/package-manager'))});
const SDK = ${JSON.stringify(SDK)};
const args = process.argv.slice(3);
const { dependencies } = JSON.parse(require('fs').readFileSync('package.json', 'utf8'));
const isExpo = (spec) => spec.startsWith('expo@');
let specs = args.filter((arg) => !arg.startsWith('-'));
if (args.includes('--fix')) {
  specs = specs.filter(isExpo);
  specs.push(...Object.keys(SDK).filter((name) => dependencies[name]).map((name) => name + '@' + SDK[name]));
}
const manager = createForProject(process.cwd(), { npm: args.includes('--npm') });
(async () => {
  for (const batch of [specs.filter(isExpo), specs.filter((spec) => !isExpo(spec))]) {
    if (batch.length) {
      await (args.includes('--dev') ? manager.addDevAsync(batch) : manager.addAsync(batch));
    }
  }
  process.exit(Number(process.env.STUB_CONFIG_CODE || 0));
})().catch(() => process.exit(process.env.STUB_INTERRUPTED ? 0 : 1));
`;

/**
 * A package manager whose registry has only the versions 1.x, and no tag `next`. A good install
 * writes node_modules and the lockfiles, and then runs the root `postinstall`, which
 * STUB_POSTINSTALL_CODE can fail.
 */
const STUB_MANAGER = `const fs = require('fs');
const path = require('path');
const [command, ...specs] = process.argv.slice(2);
// bun has no file in node_modules, and its last step is package.json.
const LAST = { pnpm: 'node_modules/.modules.yaml', yarnpkg: 'node_modules/.yarn-integrity' }[path.parse(process.argv[1]).name];
if (LAST === 'node_modules/.yarn-integrity') fs.rmSync(LAST, { force: true });
if (process.env.STUB_OFFLINE) process.exit(1);
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\\n');
const pkg = read('package.json');
if (command === 'add') {
  for (const spec of specs) pkg.dependencies[spec.slice(0, spec.lastIndexOf('@'))] = spec.slice(spec.lastIndexOf('@') + 1);
}
const { dependencies, devDependencies } = pkg;
const ranges = Object.entries({ ...dependencies, ...devDependencies });
if (ranges.some(([, range]) => /^(9\\.|next)/.test(range))) {
  console.error('npm error code ETARGET');
  process.exit(1);
}
for (const [name, version] of ranges) {
  fs.mkdirSync(path.join('node_modules', name), { recursive: true });
  write(path.join('node_modules', name, 'package.json'), { name, version });
}
if (command === 'add') {
  write('package.json', pkg);
  if (LAST) write(LAST, {});
} else {
  const root = process.env.STUB_LOCK_ROOT || process.cwd();
  const entry = path.relative(root, process.cwd()).split(path.sep).join('/');
  fs.mkdirSync(path.join(root, 'node_modules'), { recursive: true });
  write(path.join(root, 'node_modules', '.package-lock.json'), {});
  if (process.env.npm_config_package_lock !== 'false') {
    write(path.join(root, 'package-lock.json'), { packages: { [entry]: { dependencies, devDependencies } } });
  }
}
process.exit(Number(process.env.STUB_POSTINSTALL_CODE || 0));
`;

async function setupProjectAsync({
  lockfile = 'package-lock.json',
  workspace,
}: { lockfile?: string | null; workspace?: string } = {}) {
  const projectRoot = await setupFixtureAsync('go-app');
  const parent = path.dirname(projectRoot);
  const root = workspace ? parent : projectRoot;
  const manifest = path.join(projectRoot, 'package.json');
  if (workspace) {
    fs.writeFileSync(
      path.join(parent, 'package.json'),
      JSON.stringify({ workspaces: [workspace] })
    );
  }
  const pkg = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  // The package manager writes two spaces, so the tabs show that the old text came back.
  fs.writeFileSync(manifest, JSON.stringify(pkg, null, '\t'));
  if (lockfile) {
    fs.writeFileSync(
      path.join(root, lockfile),
      JSON.stringify({
        packages: { [path.relative(root, projectRoot)]: { dependencies: pkg.dependencies } },
      })
    );
  }

  const binDir = path.join(parent, 'stubs');
  fs.mkdirSync(binDir);
  const installBin = async (dir: string, name: string, source: string) => {
    fs.writeFileSync(path.join(binDir, `${name}.js`), source);
    await installStubBinAsync(dir, name, path.join(binDir, `${name}.js`));
  };
  await installBin(path.join(projectRoot, 'node_modules', '.bin'), 'expo', STUB_EXPO);
  for (const name of ['npm', 'pnpm', 'yarnpkg', 'bun', 'nub']) {
    await installBin(binDir, name, STUB_MANAGER);
  }

  return {
    readManifest: () => fs.readFileSync(manifest, 'utf8'),
    readRanges: () => JSON.parse(fs.readFileSync(manifest, 'utf8')).dependencies,
    installAsync: (args: string[], env: Record<string, string> = {}) =>
      executeAgentCliAsync(projectRoot, ['install', '--no-agent-skills', ...args], {
        reject: false,
        env: {
          ...pathEnvVars(`${binDir}${path.delimiter}${process.env.PATH}`),
          ...(workspace && { STUB_LOCK_ROOT: fs.realpathSync.native(parent) }),
          ...env,
        },
      }),
  };
}

describe('@expo/agent-cli install that fails in npm', () => {
  it.each<[string, Parameters<typeof setupProjectAsync>[0], string[], Record<string, string>?]>([
    ['an npm project', {}, ['new-lib@9.0.0']],
    ['an npm project, for a dev dependency', {}, ['new-lib@9.0.0', '--dev']],
    ['an npm workspace', { workspace: 'go-app' }, ['new-lib@9.0.0']],
    [
      'a pnpm project that installs with --npm',
      { lockfile: 'pnpm-lock.yaml' },
      ['new-lib@9.0.0', '--npm'],
    ],
    // The Expo CLI exits 0 when a signal stops it.
    ['an interrupted install', {}, ['new-lib@9.0.0'], { STUB_INTERRUPTED: '1' }],
    // The Expo CLI installs this version before it checks.
    ['a check of a named version of expo', {}, ['expo@9.0.0', '--check']],
  ])('leaves package.json as it was in %s', async (_, project, [spec, ...flags], env) => {
    const { readManifest, installAsync } = await setupProjectAsync(project);
    const before = readManifest();

    const failed = await installAsync([spec!, '--json', ...flags], env);

    expect(readManifest()).toBe(before);
    expect(failed.exitCode).toBe(1);
    expect(JSON.parse(failed.stdout)).toMatchObject({ installed: false, exitCode: 1, impact: [] });
    expect(failed.stderr).toContain(`npm did not install ${spec}`);
    // The next command works, and needs no edit by hand.
    expect(await installAsync(['new-lib@1.0.0', ...flags])).toMatchObject({ exitCode: 0 });
  });

  it('keeps the version that npm installed before the failure', async () => {
    const { readRanges, installAsync } = await setupProjectAsync();
    const before = readRanges();

    const { exitCode } = await installAsync(['expo@1.0.0', 'new-lib@9.0.0', 'expo-camera@9.0.0']);

    expect(exitCode).toBe(1);
    expect(readRanges()).toEqual({ ...before, expo: '1.0.0' });
  });

  // `--fix` changes packages that the command does not name.
  it('undoes the failed part of an upgrade with --fix', async () => {
    const { readRanges, installAsync } = await setupProjectAsync();
    await installAsync(['gone-lib@1.0.0']);
    const before = readRanges();

    const { exitCode } = await installAsync(['expo@1.0.0', '--fix']);

    expect(exitCode).toBe(1);
    expect(readRanges()).toEqual({ ...before, expo: '1.0.0' });
  });

  // With package-lock=false, npm writes no lockfile, so the old one does not show what it installed.
  it.each([
    ['package-lock.json', 'true'],
    ['package-lock.json', 'false'],
    ['pnpm-lock.yaml', 'true'],
    [null, 'false'],
  ])(
    'keeps a package that is installed when a later step fails, with %s and package-lock=%s',
    async (lockfile, npm_config_package_lock) => {
      const { readRanges, installAsync } = await setupProjectAsync({ lockfile });

      const result = await installAsync(['new-lib@1.0.0'], {
        STUB_POSTINSTALL_CODE: '3',
        npm_config_package_lock,
      });

      expect(result.exitCode).toBe(1);
      expect(readRanges()).toHaveProperty('new-lib', '1.0.0');
    }
  );

  // npm accepts the slash, and the Expo package manager does not find this workspace.
  it('keeps a good install in a workspace that only npm finds', async () => {
    const { readRanges, installAsync } = await setupProjectAsync({ workspace: 'go-app/' });

    const { stdout } = await installAsync(['new-lib@1.0.0', '--json']);

    expect(JSON.parse(stdout)).toMatchObject({ installed: true });
    expect(readRanges()).toHaveProperty('new-lib', '1.0.0');
  });
});

describe('@expo/agent-cli install reports what the project has', () => {
  it.each(['package-lock.json', 'pnpm-lock.yaml'])(
    'says that --fix did not install a package, and names the command that does, with %s',
    async (lockfile) => {
      const { readRanges, installAsync } = await setupProjectAsync({ lockfile });

      const failed = await installAsync(['--fix', 'new-lib@1.0.0', '--json']);

      expect(failed.exitCode).toBe(1);
      expect(JSON.parse(failed.stdout)).toMatchObject({
        installed: false,
        exitCode: 1,
        impact: [],
      });
      const [, command] = failed.stderr.match(/Run "[^"]* install ([^"]*)"/)!;
      const fixed = await installAsync([...command!.split(' '), '--json']);
      expect(JSON.parse(fixed.stdout)).toMatchObject({ installed: true, exitCode: 0 });
      expect(readRanges()).toHaveProperty('new-lib', '1.0.0');
    }
  );

  // The Expo CLI cannot write a dynamic config, and then it exits 1 after a complete install.
  it.each([...LOCKFILES.map((lockfile) => [lockfile, 'new-lib']), ['package-lock.json', 'expo']])(
    'reports a package that is installed each time a step after the install fails, with %s and %s',
    async (lockfile, name) => {
      const { installAsync } = await setupProjectAsync({ lockfile });

      for (const run of ['first', 'second']) {
        const result = await installAsync([`${name}@1.0.0`, '--json'], { STUB_CONFIG_CODE: '1' });

        expect(result.exitCode).toBe(1);
        expect({ run, ...JSON.parse(result.stdout) }).toMatchObject({
          run,
          installed: true,
          exitCode: 1,
          impact: [{ packageName: name }],
        });
      }
    }
  );

  it.each(LOCKFILES)('does not report an install that fails, with %s', async (lockfile) => {
    const { installAsync } = await setupProjectAsync({ lockfile });
    await installAsync(['new-lib@1.0.0']);

    const failed = await installAsync(['new-lib@1.0.0', '--json'], { STUB_OFFLINE: '1' });

    expect(failed.exitCode).toBe(1);
    expect(JSON.parse(failed.stdout)).toMatchObject({ installed: false, impact: [] });
  });

  // The Expo CLI installs `expo` first, so the package manager completes one of two installs.
  it.each([[['expo@1.0.0', 'new-lib@next']], [['expo@1.0.0', '--fix']]])(
    'does not report the old version of a package as installed after %j',
    async (args) => {
      const { installAsync } = await setupProjectAsync({ lockfile: 'pnpm-lock.yaml' });
      await installAsync(['new-lib@1.0.0', 'gone-lib@1.0.0']);

      const { exitCode, stdout } = await installAsync([...args, '--json']);

      expect(exitCode).toBe(1);
      expect(JSON.parse(stdout)).toMatchObject({ installed: false, impact: [] });
    }
  );

  // nub.lock selects a manager that shows nothing about a completed install.
  it('runs the install with a package manager that it does not know', async () => {
    const { installAsync } = await setupProjectAsync({ lockfile: 'nub.lock' });

    const { stdout } = await installAsync(['new-lib@1.0.0', '--json']);

    expect(JSON.parse(stdout)).toMatchObject({ installed: true, exitCode: 0 });
  });
});
