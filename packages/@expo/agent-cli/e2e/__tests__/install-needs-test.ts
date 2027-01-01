// @ref llp/0011-impact-and-freshness.rfc.md §What an installed package needs
//
// The stub `expo` copies packages into node_modules. The autolinking is the real one, from the
// `expo` of apps/eas-example, because the report must name the modules that a build links.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { executeAgentCliAsync, installStubBinAsync, setupFixtureAsync } from '../utils';

const AUTOLINKING = require.resolve('expo/internal/unstable-autolinking-exports', {
  paths: [path.resolve(__dirname, '../../../../../apps/eas-example')],
});

interface StubPackage {
  /** The platforms of a native module. */
  native?: ('apple' | 'android')[];
  plugin?: boolean;
  manifest?: Record<string, unknown>;
}

const BOTH: StubPackage['native'] = ['apple', 'android'];

/** The packages that the stub can install. npm installs the peers of a package too. */
const REGISTRY: Record<string, StubPackage> = {
  'js-lib': {},
  'native-lib': { native: BOTH },
  'android-lib': { native: ['android'] },
  // As `jest-expo` and `@dev-plugins/react-query`: native files that no app links.
  'js-with-native-files': { native: [] },
  'native-above-lib': { native: BOTH, manifest: { dependencies: { 'native-lib': '1.0.0' } } },
  'js-with-native': { manifest: { dependencies: { 'native-lib': '1.0.0' } } },
  'js-also-with-native': { manifest: { dependencies: { 'native-lib': '1.0.0' } } },
  'js-built-with-native': { manifest: { devDependencies: { 'native-lib': '1.0.0' } } },
  'js-with-old-native': { manifest: { dependencies: { 'fake-native-module': '1.0.0' } } },
  'js-with-app-peer': {
    plugin: true,
    manifest: { peerDependencies: { 'fake-native-module': '*' } },
  },
  'js-with-lib-peer': { manifest: { peerDependencies: { 'native-lib': '*' } } },
  'js-with-js-peer': { manifest: { peerDependencies: { 'js-with-native': '*' } } },
  // The autolinking does not list it, although each app has it.
  'react-native': { native: [] },
  'native-with-peers': {
    native: BOTH,
    manifest: {
      peerDependencies: { 'peer-a': '>=1.0.0 <2.0.0', 'js-lib': '*', 'optional-peer': '*' },
      peerDependenciesMeta: { 'optional-peer': { optional: true } },
    },
  },
  'peer-a': { native: BOTH, manifest: { peerDependencies: { 'peer-b': '*' } } },
  'peer-b': { native: BOTH },
  'optional-peer': { native: BOTH },
  'automatic-plugin': {
    native: BOTH,
    plugin: true,
    manifest: { homepage: 'https://example.com/docs' },
  },
  'replaced-plugin': { native: BOTH, plugin: true },
  'unused-plugin': { plugin: true },
  'listed-plugin': { plugin: true },
};

/** The evaluated config: `UNVERSIONED` is a plugin of the Expo CLI in place of the package's own. */
const PLUGIN_HISTORY = {
  'automatic-plugin': { name: 'automatic-plugin', version: '1.0.0' },
  'replaced-plugin': { name: 'replaced-plugin', version: 'UNVERSIONED' },
};

const stubExpo = (registry: string) => `const fs = require('fs');
const path = require('path');
const [command, ...args] = process.argv.slice(2);
if (command === 'config') {
  if (fs.existsSync('config-has-error')) process.exit(1);
  fs.appendFileSync('config-runs.log', '.');
  console.log(${JSON.stringify(JSON.stringify({ slug: 'app', _internal: { pluginHistory: PLUGIN_HISTORY } }))});
  process.exit(0);
}
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const add = (name) => {
  const source = path.join(${JSON.stringify(registry)}, name);
  const target = path.join('node_modules', name);
  if (fs.existsSync(target) || !fs.existsSync(source)) return;
  fs.cpSync(source, target, { recursive: true });
  const { dependencies, peerDependencies, peerDependenciesMeta } = read(path.join(source, 'package.json'));
  Object.keys({ ...dependencies, ...peerDependencies }).filter((peer) => !peerDependenciesMeta?.[peer]).forEach(add);
};
const pkg = read('package.json');
const section = args.includes('--dev') ? 'devDependencies' : 'dependencies';
for (const spec of args.filter((arg) => !arg.startsWith('-'))) {
  const [name, range] = spec.split('@');
  add(name);
  const file = path.join('node_modules', name, 'package.json');
  const version = range?.match(/[\\d.]+/)[0] ?? read(file).version;
  fs.writeFileSync(file, JSON.stringify({ ...read(file), version }));
  (pkg[section] ??= {})[name] = version;
}
fs.writeFileSync('package.json', JSON.stringify(pkg, null, 2));
// npm writes this file when it completes an install.
fs.writeFileSync('node_modules/.package-lock.json', '{}');
`;

async function setupProjectAsync(fixture: string) {
  const projectRoot = await setupFixtureAsync(fixture);
  const registry = path.join(path.dirname(projectRoot), 'registry');
  for (const [name, { native, plugin, manifest }] of Object.entries(REGISTRY)) {
    const root = path.join(registry, name);
    const files = {
      'package.json': JSON.stringify({ name, version: '1.0.0', ...manifest }),
      'index.js': '',
      ...(native && { 'expo-module.config.json': JSON.stringify({ platforms: native }) }),
      ...(native && { [`ios/${name}.podspec`]: '', 'android/build.gradle': '' }),
      ...(plugin && { 'app.plugin.js': 'module.exports = (config) => config;' }),
    };
    for (const [file, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), text as string);
    }
  }
  const stub = path.join(registry, 'expo.js');
  fs.writeFileSync(stub, stubExpo(registry));
  await installStubBinAsync(path.join(projectRoot, 'node_modules', '.bin'), 'expo', stub);
  fs.writeFileSync(
    path.join(projectRoot, 'node_modules/expo/internal/unstable-autolinking-exports.js'),
    `module.exports = require(${JSON.stringify(AUTOLINKING)});`
  );
  const configPath = path.join(projectRoot, 'app.json');
  const { expo } = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  fs.writeFileSync(
    configPath,
    JSON.stringify({ expo: { ...expo, plugins: [...(expo.plugins ?? []), 'listed-plugin'] } })
  );

  const runAsync = (...args: string[]) =>
    executeAgentCliAsync(projectRoot, ['install', '--no-agent-skills', ...args]);
  return {
    projectRoot,
    runAsync,
    reportAsync: async (...args: string[]) =>
      JSON.parse((await runAsync(...args, '--json')).stdout) as {
        impact: Record<string, unknown>[];
        followups: { id: string; command: string }[];
      },
  };
}

/** The arguments after `install`, as a shell gives them to the command. */
function argsOf(command: string): string[] {
  const args = command.split(' install ')[1]!;
  return execFileSync('sh', ['-c', `printf '%s\\n' ${args}`], { encoding: 'utf8' })
    .trim()
    .split('\n');
}

describe('@expo/agent-cli install says what the app needs', () => {
  it.each([
    ['dev-client-app', 'js-lib', { impact: 'js-only', action: 'reload', nativeModules: [] }],
    [
      'dev-client-app',
      'native-lib',
      { action: 'native-build', platforms: ['ios', 'android'], nativeModules: ['native-lib'] },
    ],
    ['dev-client-app', 'android-lib', { action: 'native-build', platforms: ['android'] }],
    ['dev-client-app', 'js-with-native-files', { impact: 'js-only', action: 'reload' }],
    ['go-app', 'js-with-native-files', { impact: 'js-only', action: 'reload' }],
    ['dev-client-app', 'react-native', { action: 'native-build' }],
    ['go-app', 'expo', { action: 'restart' }],
    // The app needs a build because of a package that the command does not name.
    [
      'dev-client-app',
      'js-with-native',
      { impact: 'native-module', action: 'native-build', nativeModules: ['native-lib'] },
    ],
    ['go-app', 'js-with-native', { action: 'native-build', nativeModules: ['native-lib'] }],
    // The app that runs has this module.
    ['dev-client-app', 'js-with-old-native', { impact: 'js-only', action: 'reload' }],
    ['dev-client-app', 'automatic-plugin', { configPlugin: 'automatic', action: 'native-build' }],
    ['dev-client-app', 'replaced-plugin', { configPlugin: 'not-applied', action: 'native-build' }],
    ['dev-client-app', 'unused-plugin', { configPlugin: 'not-applied', action: 'reload' }],
    ['dev-client-app', 'listed-plugin', { configPlugin: 'declared', action: 'native-build' }],
    ['bare-app', 'automatic-plugin', { configPlugin: 'bare-project', action: 'native-build' }],
    ['bare-app', 'listed-plugin', { configPlugin: 'bare-project', action: 'reload' }],
  ])('in %s, for %s', async (fixture, name, expected) => {
    const { reportAsync } = await setupProjectAsync(fixture);

    const first = await reportAsync(name);

    expect(first.impact).toEqual([expect.objectContaining({ packageName: name, ...expected })]);
    expect(first.followups[0]!.id).toBe(expected.action === 'reload' ? 'reload-app' : 'dev');
  });

  it('asks for a build of the platform that has no native directory', async () => {
    const { projectRoot, reportAsync } = await setupProjectAsync('bare-app');
    fs.rmSync(path.join(projectRoot, 'android'), { recursive: true });

    const { impact } = await reportAsync('listed-plugin');

    expect(impact[0]).toMatchObject({ configPlugin: 'declared', platforms: ['android'] });
  });

  it('says that the state of a plugin is unknown when the app config has an error', async () => {
    const { projectRoot, reportAsync } = await setupProjectAsync('dev-client-app');
    fs.writeFileSync(path.join(projectRoot, 'config-has-error'), '');

    const { impact } = await reportAsync('unused-plugin');

    expect(impact[0]).toMatchObject({ configPlugin: 'unknown', action: 'native-build' });
  });

  it('reports each package for itself, and not its development dependencies', async () => {
    const { reportAsync } = await setupProjectAsync('dev-client-app');

    const { impact } = await reportAsync('js-with-native', 'js-built-with-native');

    expect(impact.map(({ action }) => action)).toEqual(['native-build', 'reload']);
  });

  // The app can still be without the modules, because nobody made a build after the first install.
  it.each(['js-with-native', 'js-with-app-peer'])(
    'says the same for %s after a second install and after another version',
    async (name) => {
      const { reportAsync } = await setupProjectAsync('dev-client-app');
      const { impact } = await reportAsync(name);

      expect((await reportAsync(name)).impact).toEqual(impact);
      expect((await reportAsync(`${name}@2.0.0`)).impact).toEqual(impact);
    }
  );

  it('names a module that two packages of the command bring for both', async () => {
    const { reportAsync } = await setupProjectAsync('dev-client-app');

    const { impact } = await reportAsync('js-with-native', 'js-also-with-native');

    expect(impact.map(({ nativeModules }) => nativeModules)).toEqual([
      ['native-lib'],
      ['native-lib'],
    ]);
  });

  it.each([
    ['js-with-lib-peer', 'native-lib'],
    ['js-with-native', 'native-lib'],
    ['js-with-lib-peer', 'native-above-lib'],
    ['js-with-js-peer', 'js-with-native'],
  ])(
    'does not name a module for %s when %s of the same command brings it',
    async (name, nativeName) => {
      const { reportAsync } = await setupProjectAsync('dev-client-app');

      const { impact } = await reportAsync(name, nativeName);

      expect(impact.map(({ action }) => action)).toEqual(['reload', 'native-build']);
    }
  );

  it('adds the peers of a development dependency as development dependencies', async () => {
    const { projectRoot, reportAsync } = await setupProjectAsync('dev-client-app');

    const { followups } = await reportAsync('native-with-peers', '--dev');
    await reportAsync(...argsOf(followups[0]!.command));

    const pkg = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8'));
    expect(Object.keys(pkg.devDependencies)).toEqual(
      expect.arrayContaining(['native-with-peers', 'peer-a', 'peer-b'])
    );
  });

  it('names the required peers that are not in package.json, and the command that adds them', async () => {
    const { reportAsync } = await setupProjectAsync('dev-client-app');

    const { impact, followups } = await reportAsync('native-with-peers');

    expect(impact[0]!.missingPeers).toEqual(['peer-a@>=1.0.0 <2.0.0', 'peer-b']);
    expect(followups.map(({ id }) => id)).toEqual(['install-peers', 'dev', 'typecheck']);
    await reportAsync(...argsOf(followups[0]!.command));
    expect((await reportAsync('native-with-peers')).impact[0]!.missingPeers).toEqual([]);
  });

  // A library in a monorepo lists the packages of the app as its own peers.
  it('does not name a peer that the project lists as its own peer', async () => {
    const { projectRoot, reportAsync } = await setupProjectAsync('dev-client-app');
    const file = path.join(projectRoot, 'package.json');
    const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...pkg, peerDependencies: { 'peer-a': '*' } }));

    expect((await reportAsync('native-with-peers')).impact[0]!.missingPeers).toEqual([]);
  });

  it('says how to set the options of a plugin, and names no build step of its own', async () => {
    const { projectRoot, runAsync } = await setupProjectAsync('dev-client-app');

    const { stdout } = await runAsync('automatic-plugin', 'js-with-native', 'unused-plugin');

    expect(stdout).toMatch(
      /applies its config plugin with the default options.*example\.com\/docs/
    );
    expect(stdout).toContain('the app needs a build that has native-lib');
    expect(stdout).toContain('No build applies its config plugin');
    expect(stdout).not.toMatch(/prebuild|pod install|gradle/i);
    // One evaluation of the app config answers for all packages.
    expect(fs.readFileSync(path.join(projectRoot, 'config-runs.log'), 'utf8')).toBe('.');
  });
});
