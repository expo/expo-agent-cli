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
const SDK = { 'gone-lib': '9.0.0', 'new-lib': '~1.0.2' };

/**
 * `expo install <package...>`: `expo` first and in its own npm run, as the Expo CLI does. With
 * `--fix`, the packages of {@link SDK} come after `expo`. `--check --json` reports them.
 */
const STUB_EXPO = `const { createForProject } = require(${JSON.stringify(require.resolve('@expo/package-manager'))});
const SDK = ${JSON.stringify(SDK)};
const args = process.argv.slice(3);
const { dependencies } = JSON.parse(require('fs').readFileSync('package.json', 'utf8'));
const own = args.slice(0, args.includes('--') ? args.indexOf('--') : undefined);
const specs = own.filter((arg) => !arg.startsWith('-')).map((spec) => (SDK[spec] ? spec + '@' + SDK[spec] : spec));
if (args.includes('--check') && !specs.some((spec) => spec.startsWith('expo@'))) {
  const outdated = Object.keys(SDK).filter((name) => dependencies[name] && dependencies[name] !== SDK[name]);
  console.log(JSON.stringify({
    dependencies: outdated.map((packageName) => ({
      packageName, packageType: 'dependencies', expectedVersionOrRange: SDK[packageName], actualVersion: dependencies[packageName],
    })),
  }));
  process.exit(outdated.length ? 1 : 0);
}
if (args.includes('--fix')) {
  specs.push(...Object.keys(SDK).filter((name) => dependencies[name]).map((name) => name + '@' + SDK[name]));
}
const manager = createForProject(process.cwd(), { npm: args.includes('--npm') });
const isExpo = (spec) => spec.startsWith('expo@');
(async () => {
  for (const batch of [specs.filter(isExpo), specs.filter((spec) => !isExpo(spec))]) {
    if (batch.length) {
      await (args.includes('--dev') ? manager.addDevAsync(batch) : manager.addAsync(batch));
    }
  }
})().catch(() => process.exit(process.env.STUB_INTERRUPTED ? 0 : 1));
`;

/**
 * A package manager whose registry has only the versions 1.x. With STUB_MIN_RELEASE_AGE it refuses
 * ~1.0.2 and accepts 1.0.1. A good install writes node_modules and the lockfiles, and then runs the
 * root \`postinstall\`, which STUB_POSTINSTALL_CODE can fail.
 */
const STUB_MANAGER = `const fs = require('fs');
const path = require('path');
const [command, ...specs] = process.argv.slice(2);
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\\n');
const age = process.env.STUB_MIN_RELEASE_AGE;
const isRefused = (range) => range.startsWith('9.') || (age && range === '~1.0.2');

if (command === 'config') {
  // npm refuses this command in the folder of a workspace.
  if (process.env.STUB_LOCK_ROOT && process.env.STUB_LOCK_ROOT !== process.cwd()) process.exit(1);
  console.log('min-release-age=' + (age || null) + '\\nbefore=null');
  process.exit();
}
if (command === 'pack') {
  const range = specs.find((spec) => !spec.startsWith('-')).split('@')[1];
  const isNewest = specs.includes('--min-release-age=0') && !range.startsWith('9.');
  const code = !isNewest && isRefused(range) ? 'ETARGET' : specs.includes('./no-such-folder') && 'ENOENT';
  console.log(JSON.stringify(code ? { error: { code } } : [{ version: '1.0.1' }]));
  process.exit(code ? 1 : 0);
}

const pkg = read('package.json');
if (command === 'add') {
  for (const spec of specs) pkg.dependencies[spec.slice(0, spec.lastIndexOf('@'))] = spec.slice(spec.lastIndexOf('@') + 1);
}
const { dependencies, devDependencies } = pkg;
const ranges = Object.entries({ ...dependencies, ...devDependencies });
if (ranges.some(([, range]) => isRefused(range))) {
  console.error('npm error code ETARGET');
  process.exit(1);
}
for (const [name, version] of ranges) {
  fs.mkdirSync(path.join('node_modules', name), { recursive: true });
  write(path.join('node_modules', name, 'package.json'), { name, version });
}
if (command === 'add') {
  write('package.json', pkg);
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

/** `expo-doctor --verbose` with one check, which asks the Expo CLI. */
const STUB_DOCTOR = `const { status } = require('child_process').spawnSync(
  process.execPath, [require('path').join(__dirname, 'expo.js'), 'install', '--check']);
const name = 'Check that packages match versions required by installed Expo SDK';
console.log('Running 1 checks on your project...');
console.log((status ? '✖ ' : '✔ ') + name);
console.log('\\n' + (status ? '0/1 checks passed. 1 checks failed. Possible issues detected:\\n\\n✖ ' + name : '1/1 checks passed. No issues detected!'));
process.exit(status);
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
  await installBin(path.join(projectRoot, 'node_modules', '.bin'), 'expo-doctor', STUB_DOCTOR);
  await installBin(binDir, 'npm', STUB_MANAGER);
  await installBin(binDir, 'pnpm', STUB_MANAGER);

  const runAsync = (args: string[], env: Record<string, string> = {}) =>
    executeAgentCliAsync(projectRoot, args, {
      reject: false,
      env: {
        ...pathEnvVars(`${binDir}${path.delimiter}${process.env.PATH}`),
        ...(workspace && { STUB_LOCK_ROOT: fs.realpathSync.native(parent) }),
        ...env,
      },
    });

  return {
    readManifest: () => fs.readFileSync(manifest, 'utf8'),
    readRanges: () => JSON.parse(fs.readFileSync(manifest, 'utf8')).dependencies,
    runAsync,
    installAsync: (args: string[], env?: Record<string, string>) =>
      runAsync(['install', '--no-agent-skills', ...args], env),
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
    expect(JSON.parse(failed.stdout)).toMatchObject({ installed: false, impact: [] });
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

describe("npm's min-release-age", () => {
  const AGE = { STUB_MIN_RELEASE_AGE: '7' };
  const NOTE =
    "npm's min-release-age setting refuses versions that are less than 7 days old: new-lib@~1.0.2. npm accepts these versions now: new-lib@1.0.1.";

  it.each<[string[], string?]>([
    [['install', 'new-lib']],
    [['install', 'new-lib'], 'go-app'],
    [['install', '--check']],
    [['install', '--fix']],
    [['doctor']],
  ])(
    '%j names the setting and the version that npm accepts, in workspace %s',
    async (command, workspace) => {
      const { runAsync, installAsync } = await setupProjectAsync({ workspace });
      await installAsync(['new-lib@1.0.0']);

      const result = await runAsync([...command, '--json'], AGE);

      expect(result.exitCode).toBe(command[0] === 'doctor' ? 20 : 1);
      expect(result.all).toContain(NOTE);
      // Without the setting, the same command does not name it.
      expect((await runAsync([...command, '--json'])).all).not.toContain('min-release-age');
    }
  );

  it('names the version in the command, and not the other packages that are out of date', async () => {
    const { installAsync } = await setupProjectAsync();
    await installAsync(['new-lib@1.0.0']);

    const { stderr } = await installAsync(['expo@~1.0.2', '--fix'], AGE);

    expect(stderr).toContain(NOTE.replaceAll('new-lib', 'expo'));
  });

  // The setting of npm does not apply to another package manager.
  it.each([
    ['a version that does not exist', 'package-lock.json', ['new-lib@9.0.0']],
    ['a pnpm project', 'pnpm-lock.yaml', ['--check']],
  ])('is not blamed for %s', async (_, lockfile, args) => {
    const { installAsync } = await setupProjectAsync({ lockfile });
    await installAsync(['new-lib@1.0.0']);

    const { exitCode, stderr } = await installAsync(args, AGE);

    expect(exitCode).toBe(1);
    expect(stderr).not.toContain('min-release-age');
  });
});
