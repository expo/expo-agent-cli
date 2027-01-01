import { vol } from 'memfs';

import { checkExpoGoCompatibilityAsync, decidesAgainstExpoGo } from '../expoGo';
import { EXPO_GO_MODULES_DUMP } from '../expoGoModules';

const projectRoot = '/project';

/** Files of a stub `expo` package installed in the project. */
function expoPackage(
  bundledNativeModules: Record<string, string> | null,
  version: string | null = '54.0.0'
): Record<string, string> {
  const files: Record<string, string> = {};
  if (version) {
    files[`${projectRoot}/node_modules/expo/package.json`] = JSON.stringify({
      name: 'expo',
      version,
    });
  }
  if (bundledNativeModules) {
    files[`${projectRoot}/node_modules/expo/bundledNativeModules.json`] =
      JSON.stringify(bundledNativeModules);
  }
  return files;
}

/** Files of the project `package.json`. */
function projectPackage(
  dependencies: Record<string, string>,
  devDependencies: Record<string, string> = {}
): Record<string, string> {
  return {
    [`${projectRoot}/package.json`]: JSON.stringify({
      name: 'app',
      dependencies,
      devDependencies,
    }),
  };
}

/** Files of an installed package that ships native code, below `parent` when it is nested. */
function nativePackage(
  name: string,
  dependencies: Record<string, string> = {},
  parent = projectRoot
): Record<string, string> {
  const root = `${parent}/node_modules/${name}`;
  return {
    [`${root}/package.json`]: JSON.stringify({ name, dependencies }),
    [`${root}/expo-module.config.json`]: '{}',
  };
}

afterEach(() => {
  vol.reset();
});

describe(checkExpoGoCompatibilityAsync, () => {
  it(`should be compatible for a project with only bundled dependencies`, async () => {
    vol.fromJSON({
      ...projectPackage({ expo: '54.0.0', 'expo-camera': '~54.0.0' }),
      ...expoPackage({ 'expo-camera': '~54.0.0' }),
      [`${projectRoot}/node_modules/expo-camera/package.json`]: '{"name":"expo-camera"}',
      [`${projectRoot}/node_modules/expo-camera/ios/Camera.swift`]: '',
      [`${projectRoot}/app.json`]: JSON.stringify({ expo: { name: 'app' } }),
    });

    await expect(checkExpoGoCompatibilityAsync(projectRoot)).resolves.toEqual({
      compatible: true,
      reasons: [],
    });
  });

  it(`should be compatible for a project with a JS-only unbundled dependency`, async () => {
    vol.fromJSON({
      ...projectPackage({ expo: '54.0.0', lodash: '^4.0.0' }),
      ...expoPackage({}),
      [`${projectRoot}/node_modules/lodash/package.json`]: '{"name":"lodash"}',
      [`${projectRoot}/node_modules/lodash/index.js`]: '',
    });

    await expect(checkExpoGoCompatibilityAsync(projectRoot)).resolves.toEqual({
      compatible: true,
      reasons: [],
    });
  });

  it(`should report an unbundled native module with an ios directory`, async () => {
    vol.fromJSON({
      ...projectPackage({ expo: '54.0.0', 'react-native-fancy': '1.0.0' }),
      ...expoPackage({}),
      [`${projectRoot}/node_modules/react-native-fancy/package.json`]: '{"name":"x"}',
      [`${projectRoot}/node_modules/react-native-fancy/ios/Fancy.m`]: '',
    });

    const result = await checkExpoGoCompatibilityAsync(projectRoot);

    expect(result.compatible).toBe(false);
    expect(result.reasons).toEqual([
      expect.objectContaining({
        kind: 'unbundled-native-module',
        packageName: 'react-native-fancy',
      }),
    ]);
  });

  it(`should report an unbundled native module declared by expo-module.config.json`, async () => {
    vol.fromJSON({
      ...projectPackage({ expo: '54.0.0', 'my-expo-module': '1.0.0' }),
      ...expoPackage({}),
      [`${projectRoot}/node_modules/my-expo-module/package.json`]: '{"name":"my-expo-module"}',
      [`${projectRoot}/node_modules/my-expo-module/expo-module.config.json`]: '{}',
    });

    const result = await checkExpoGoCompatibilityAsync(projectRoot);

    expect(result.reasons).toEqual([
      expect.objectContaining({ kind: 'unbundled-native-module', packageName: 'my-expo-module' }),
    ]);
  });

  it(`should report an unbundled native module declared by a podspec`, async () => {
    vol.fromJSON({
      ...projectPackage({ expo: '54.0.0', 'rn-legacy': '1.0.0' }),
      ...expoPackage({}),
      [`${projectRoot}/node_modules/rn-legacy/package.json`]: '{"name":"rn-legacy"}',
      [`${projectRoot}/node_modules/rn-legacy/RNLegacy.podspec`]: '',
    });

    const result = await checkExpoGoCompatibilityAsync(projectRoot);

    expect(result.reasons).toEqual([
      expect.objectContaining({ kind: 'unbundled-native-module', packageName: 'rn-legacy' }),
    ]);
  });

  it(`should check dev dependencies too`, async () => {
    vol.fromJSON({
      ...projectPackage({ expo: '54.0.0' }, { 'rn-dev-native': '1.0.0' }),
      ...expoPackage({}),
      [`${projectRoot}/node_modules/rn-dev-native/package.json`]: '{"name":"rn-dev-native"}',
      [`${projectRoot}/node_modules/rn-dev-native/android/build.gradle`]: '',
    });

    const result = await checkExpoGoCompatibilityAsync(projectRoot);

    expect(result.reasons).toEqual([
      expect.objectContaining({ kind: 'unbundled-native-module', packageName: 'rn-dev-native' }),
    ]);
  });

  it(`should ignore a dependency that is not installed`, async () => {
    vol.fromJSON({
      ...projectPackage({ expo: '54.0.0', 'never-installed': '1.0.0' }),
      ...expoPackage({}),
    });

    await expect(checkExpoGoCompatibilityAsync(projectRoot)).resolves.toEqual({
      compatible: true,
      reasons: [],
    });
  });

  it(`should never report the expo package itself as unbundled`, async () => {
    vol.fromJSON({
      ...projectPackage({ expo: '54.0.0' }),
      ...expoPackage({}),
      // The `expo` package ships native code, but it is the Expo Go runtime itself.
      [`${projectRoot}/node_modules/expo/ios/Expo.swift`]: '',
      [`${projectRoot}/node_modules/expo/expo-module.config.json`]: '{}',
    });

    await expect(checkExpoGoCompatibilityAsync(projectRoot)).resolves.toEqual({
      compatible: true,
      reasons: [],
    });
  });

  it(`should never report react-native as unbundled, even though it ships a podspec`, async () => {
    const sdk = `${EXPO_GO_MODULES_DUMP.defaultSdk}.0.0`;
    vol.fromJSON({
      ...projectPackage({ expo: sdk, 'react-native': '0.81.0' }),
      ...expoPackage(null, sdk),
      [`${projectRoot}/node_modules/react-native/package.json`]: '{"name":"react-native"}',
      [`${projectRoot}/node_modules/react-native/React.podspec`]: '',
    });

    await expect(checkExpoGoCompatibilityAsync(projectRoot)).resolves.toEqual({
      compatible: true,
      reasons: [],
    });
  });

  it(`should never report expo-modules-autolinking as unbundled, even though it ships android/`, async () => {
    const sdk = `${EXPO_GO_MODULES_DUMP.defaultSdk}.0.0`;
    vol.fromJSON({
      ...projectPackage({ expo: sdk, 'expo-modules-autolinking': '3.0.0' }),
      ...expoPackage(null, sdk),
      [`${projectRoot}/node_modules/expo-modules-autolinking/package.json`]:
        '{"name":"expo-modules-autolinking"}',
      [`${projectRoot}/node_modules/expo-modules-autolinking/android/build.gradle`]: '',
    });

    await expect(checkExpoGoCompatibilityAsync(projectRoot)).resolves.toEqual({
      compatible: true,
      reasons: [],
    });
  });

  it(`should accept expo-status-bar even though Go does not autolink it`, async () => {
    const sdk = `${EXPO_GO_MODULES_DUMP.defaultSdk}.0.0`;
    vol.fromJSON({
      ...projectPackage({ expo: sdk, 'expo-status-bar': '~57.0.0' }),
      ...expoPackage(null, sdk),
      [`${projectRoot}/node_modules/expo-status-bar/package.json`]: '{"name":"expo-status-bar"}',
      [`${projectRoot}/node_modules/expo-status-bar/android/build.gradle`]: '',
      [`${projectRoot}/node_modules/expo-status-bar/expo-module.config.json`]: '{}',
    });

    await expect(checkExpoGoCompatibilityAsync(projectRoot)).resolves.toEqual({
      compatible: true,
      reasons: [],
    });
  });

  it(`should report a config plugin of an unbundled package`, async () => {
    vol.fromJSON({
      ...projectPackage({ expo: '54.0.0' }),
      ...expoPackage({}),
      [`${projectRoot}/app.json`]: JSON.stringify({
        expo: { plugins: ['react-native-fancy'] },
      }),
    });

    const result = await checkExpoGoCompatibilityAsync(projectRoot);

    expect(result.compatible).toBe(false);
    expect(result.reasons).toEqual([
      expect.objectContaining({ kind: 'config-plugin', packageName: 'react-native-fancy' }),
    ]);
  });

  it(`should accept a config plugin of a bundled module, including its options and subpath`, async () => {
    vol.fromJSON({
      ...projectPackage({ expo: '54.0.0' }),
      ...expoPackage({ 'expo-camera': '~54.0.0', 'expo-build-properties': '~54.0.0' }),
      [`${projectRoot}/app.json`]: JSON.stringify({
        expo: {
          plugins: [
            'expo-camera',
            ['expo-build-properties/app.plugin.js', { ios: { useFrameworks: 'static' } }],
          ],
        },
      }),
    });

    await expect(checkExpoGoCompatibilityAsync(projectRoot)).resolves.toEqual({
      compatible: true,
      reasons: [],
    });
  });

  it(`should report a local config plugin path`, async () => {
    vol.fromJSON({
      ...projectPackage({ expo: '54.0.0' }),
      ...expoPackage({}),
      [`${projectRoot}/app.json`]: JSON.stringify({
        expo: { plugins: ['./plugins/withCustomThing'] },
      }),
    });

    const result = await checkExpoGoCompatibilityAsync(projectRoot);

    expect(result.reasons).toEqual([
      expect.objectContaining({ kind: 'config-plugin', detail: expect.any(String) }),
    ]);
    expect(result.reasons[0]?.packageName).toBeUndefined();
  });

  it(`should read plugins from an app.json without an expo key`, async () => {
    vol.fromJSON({
      ...projectPackage({ expo: '54.0.0' }),
      ...expoPackage({}),
      [`${projectRoot}/app.json`]: JSON.stringify({ plugins: ['react-native-fancy'] }),
    });

    const result = await checkExpoGoCompatibilityAsync(projectRoot);

    expect(result.reasons).toEqual([
      expect.objectContaining({ kind: 'config-plugin', packageName: 'react-native-fancy' }),
    ]);
  });

  it(`should report custom native code for checked-in native directories`, async () => {
    vol.fromJSON({
      ...projectPackage({ expo: '54.0.0' }),
      ...expoPackage({}),
      [`${projectRoot}/ios/Podfile`]: '',
      [`${projectRoot}/android/build.gradle`]: '',
    });

    const result = await checkExpoGoCompatibilityAsync(projectRoot);

    expect(result.compatible).toBe(false);
    expect(result.reasons).toEqual([expect.objectContaining({ kind: 'custom-native-code' })]);
  });

  it(`should not report custom native code for gitignored prebuild output`, async () => {
    vol.fromJSON({
      ...projectPackage({ expo: '54.0.0' }),
      ...expoPackage({}),
      [`${projectRoot}/.gitignore`]: '/ios\n/android\n',
      [`${projectRoot}/ios/Podfile`]: '',
      [`${projectRoot}/android/build.gradle`]: '',
    });

    await expect(checkExpoGoCompatibilityAsync(projectRoot)).resolves.toEqual({
      compatible: true,
      reasons: [],
    });
  });

  it.each<[string, string | null, Record<string, string>]>([
    [
      'modules/ with a package.json',
      null,
      {
        [`${projectRoot}/modules/local/package.json`]: '{"name":"local-native"}',
        [`${projectRoot}/modules/local/ios/Module.swift`]: '',
      },
    ],
    [
      'modules/ with no package.json, as create-expo-module --local writes it',
      null,
      {
        [`${projectRoot}/modules/Local-Native/expo-module.config.json`]: '{}',
        [`${projectRoot}/modules/feature/index.ts`]: '',
      },
    ],
    [
      'the directory that nativeModulesDir names',
      '../shared',
      { '/shared/local-native/expo-module.config.json': '{}' },
    ],
    [
      'modules/ when nativeModulesDir names a missing directory, as autolinking does',
      './missing',
      { [`${projectRoot}/modules/local-native/expo-module.config.json`]: '{}' },
    ],
    [
      'the package that nativeModulesDir names, as in the example app of a module',
      '../library',
      {
        '/library/package.json': '{"name":"local-native"}',
        '/library/expo-module.config.json': '{}',
        '/library/example/package.json': '{"name":"example"}',
        '/library/example/ios/Podfile': '',
      },
    ],
  ])(`should report a local module in %s`, async (_name, nativeModulesDir, files) => {
    vol.fromJSON({
      ...expoPackage({}),
      [`${projectRoot}/package.json`]: JSON.stringify({
        dependencies: { expo: '54.0.0' },
        ...(nativeModulesDir ? { expo: { autolinking: { nativeModulesDir } } } : {}),
      }),
      ...files,
    });

    const result = await checkExpoGoCompatibilityAsync(projectRoot);

    expect(result.reasons).toEqual([
      expect.objectContaining({ kind: 'unbundled-native-module', packageName: 'local-native' }),
    ]);
  });

  it(`should not report a local module for the web only`, async () => {
    vol.fromJSON({
      ...projectPackage({ expo: '54.0.0' }),
      ...expoPackage({}),
      [`${projectRoot}/modules/web-share/expo-module.config.json`]: '{"platforms":["web"]}',
    });

    await expect(checkExpoGoCompatibilityAsync(projectRoot)).resolves.toEqual({
      compatible: true,
      reasons: [],
    });
  });

  it(`should report an unknown SDK when expo is not installed`, async () => {
    vol.fromJSON(projectPackage({ expo: '54.0.0' }));

    const result = await checkExpoGoCompatibilityAsync(projectRoot);

    expect(result.compatible).toBe(false);
    expect(result.reasons).toEqual([expect.objectContaining({ kind: 'unknown-sdk' })]);
  });

  it(`should report an unknown SDK when the dump misses this SDK and bundledNativeModules.json is missing`, async () => {
    vol.fromJSON({
      ...projectPackage({ expo: '54.0.0' }),
      ...expoPackage(null),
    });

    const result = await checkExpoGoCompatibilityAsync(projectRoot);

    expect(result.reasons).toEqual([expect.objectContaining({ kind: 'unknown-sdk' })]);
  });

  it(`should not need bundledNativeModules.json when the dump covers this SDK`, async () => {
    const sdk = `${EXPO_GO_MODULES_DUMP.defaultSdk}.0.0`;
    vol.fromJSON({
      ...projectPackage({ expo: sdk, 'expo-camera': '~57.0.0' }),
      ...expoPackage(null, sdk),
      [`${projectRoot}/node_modules/expo-camera/package.json`]: '{"name":"expo-camera"}',
      [`${projectRoot}/node_modules/expo-camera/ios/Camera.swift`]: '',
    });

    await expect(checkExpoGoCompatibilityAsync(projectRoot)).resolves.toEqual({
      compatible: true,
      reasons: [],
    });
  });

  it(`should accept expo-splash-screen even though Go does not autolink it`, async () => {
    const sdk = `${EXPO_GO_MODULES_DUMP.defaultSdk}.0.0`;
    vol.fromJSON({
      ...projectPackage({ expo: sdk, 'expo-splash-screen': '~57.0.0' }),
      ...expoPackage(null, sdk),
      [`${projectRoot}/node_modules/expo-splash-screen/package.json`]:
        '{"name":"expo-splash-screen"}',
      [`${projectRoot}/node_modules/expo-splash-screen/ios/Splash.swift`]: '',
    });

    await expect(checkExpoGoCompatibilityAsync(projectRoot)).resolves.toEqual({
      compatible: true,
      reasons: [],
    });
  });

  const DUMP_SDK = `${EXPO_GO_MODULES_DUMP.defaultSdk}.0.0`;
  const CATALOG = {
    'expo-dev-client': '*',
    'expo-manifests': '*',
    'expo-observe': '*',
    'expo-updates': '*',
  };
  /** The trees of `expo-dev-client` and `expo-updates` in SDK 58, which the catalog does not list. */
  const DEV_CLIENT_TREE = {
    ...nativePackage('expo-dev-client', { 'expo-dev-launcher': '*', 'expo-manifests': '*' }),
    ...nativePackage('expo-dev-launcher', { 'expo-dev-menu': '*' }),
    ...nativePackage('expo-dev-menu', { 'expo-dev-menu-interface': '*' }),
    ...nativePackage('expo-dev-menu-interface'),
    ...nativePackage('expo-manifests', { 'expo-json-utils': '*' }),
    ...nativePackage('expo-json-utils'),
  };
  const UPDATES_TREE = {
    ...nativePackage('expo-updates', { 'expo-structured-headers': '*' }),
    ...nativePackage('expo-structured-headers'),
  };
  const JS_SDK = (parent = projectRoot) => ({
    [`${parent}/node_modules/js-sdk/package.json`]: JSON.stringify({
      name: 'js-sdk',
      dependencies: { 'react-native-mmkv': '*' },
    }),
  });

  // A native package answers for the packages below it: Expo Go links them with it, or the project
  // cannot run there because of the package itself.
  it.each<[string, { sdk: string; declares: string[]; files: Record<string, string> }, string[]]>([
    [
      'accepts the packages below expo-dev-client and expo-updates',
      {
        sdk: '58.0.0',
        declares: ['expo-dev-client', 'expo-updates'],
        files: { ...DEV_CLIENT_TREE, ...UPDATES_TREE },
      },
      [],
    ],
    [
      'accepts expo-dev-client on an SDK with a dump, which does not list it',
      { sdk: DUMP_SDK, declares: ['expo-dev-client'], files: DEV_CLIENT_TREE },
      [],
    ],
    [
      'accepts the packages below expo',
      {
        sdk: '55.0.0',
        declares: [],
        files: {
          ...nativePackage('@expo/dom-webview'),
          [`${projectRoot}/node_modules/expo/package.json`]: JSON.stringify({
            name: 'expo',
            version: '55.0.0',
            dependencies: { '@expo/dom-webview': '*' },
          }),
        },
      },
      [],
    ],
    [
      'accepts expo-dev-launcher that the project also declares, and its config plugin',
      {
        sdk: '58.0.0',
        declares: ['expo-dev-client', 'expo-dev-launcher'],
        files: {
          ...DEV_CLIENT_TREE,
          [`${projectRoot}/app.json`]: JSON.stringify({
            expo: { plugins: [['expo-dev-launcher', { launchMode: 'most-recent' }]] },
          }),
        },
      },
      [],
    ],
    [
      'accepts the config plugin of expo-dev-menu',
      {
        sdk: '58.0.0',
        declares: ['expo-dev-client'],
        files: {
          ...DEV_CLIENT_TREE,
          [`${projectRoot}/app.json`]: JSON.stringify({ expo: { plugins: ['expo-dev-menu'] } }),
        },
      },
      [],
    ],
    [
      'accepts jest-expo, which autolinking skips, on an SDK with a dump',
      {
        sdk: DUMP_SDK,
        declares: ['jest-expo'],
        files: {
          [`${projectRoot}/node_modules/jest-expo/package.json`]: '{"name":"jest-expo"}',
          [`${projectRoot}/node_modules/jest-expo/ios/jest-preset.js`]: '',
        },
      },
      [],
    ],
    [
      'accepts react-native-get-random-values, which calls expo-crypto in Expo Go',
      {
        sdk: DUMP_SDK,
        declares: ['react-native-get-random-values'],
        files: nativePackage('react-native-get-random-values'),
      },
      [],
    ],
    [
      'accepts a JavaScript package in ./modules, whose dependencies autolinking does not follow',
      {
        sdk: '58.0.0',
        declares: [],
        files: {
          [`${projectRoot}/modules/shared/package.json`]: JSON.stringify({
            name: 'shared',
            dependencies: { 'react-native-mmkv': '*' },
          }),
          ...nativePackage('react-native-mmkv'),
        },
      },
      [],
    ],
    [
      'accepts the development dependencies of a package',
      {
        sdk: '58.0.0',
        declares: ['js-sdk'],
        files: {
          [`${projectRoot}/node_modules/js-sdk/package.json`]: JSON.stringify({
            name: 'js-sdk',
            devDependencies: { 'react-native-mmkv': '*' },
          }),
          ...nativePackage('react-native-mmkv'),
        },
      },
      [],
    ],
    [
      'reports a package that the project also declares',
      {
        sdk: '58.0.0',
        declares: ['expo-observe', 'react-native-mmkv'],
        files: {
          ...nativePackage('expo-observe', { 'react-native-mmkv': '*' }),
          ...nativePackage('react-native-mmkv'),
        },
      },
      ['expo-observe', 'react-native-mmkv'],
    ],
    [
      'reports a package below a JavaScript package',
      {
        sdk: '58.0.0',
        declares: ['js-sdk'],
        files: { ...JS_SDK(), ...nativePackage('react-native-mmkv') },
      },
      ['react-native-mmkv'],
    ],
    [
      'reports a package that only a nested second version of a JavaScript package has',
      {
        sdk: '58.0.0',
        declares: ['feature', 'js-sdk'],
        files: {
          [`${projectRoot}/node_modules/js-sdk/package.json`]: '{"name":"js-sdk"}',
          [`${projectRoot}/node_modules/feature/package.json`]: JSON.stringify({
            name: 'feature',
            dependencies: { 'js-sdk': '*' },
          }),
          ...JS_SDK(`${projectRoot}/node_modules/feature`),
          ...nativePackage('react-native-mmkv', {}, `${projectRoot}/node_modules/feature`),
        },
      },
      ['react-native-mmkv'],
    ],
    [
      'reports a catalog package that Expo Go leaves out, and not the packages below it',
      {
        sdk: '58.0.0',
        declares: ['expo-observe'],
        files: {
          ...nativePackage('expo-observe', { 'expo-updates-interface': '*' }),
          ...nativePackage('expo-updates-interface'),
        },
      },
      ['expo-observe'],
    ],
  ])(`%s`, async (_name, { sdk, declares, files }, reported) => {
    vol.fromJSON({
      ...projectPackage(Object.fromEntries(['expo', ...declares].map((name) => [name, '*']))),
      ...expoPackage(CATALOG, sdk),
      ...files,
    });

    const result = await checkExpoGoCompatibilityAsync(projectRoot);

    expect(result.reasons.map(({ kind, packageName }) => [kind, packageName])).toEqual(
      reported.map((name) => ['unbundled-native-module', name])
    );
  });

  it(`should follow the required peer dependencies of a package, and not the optional ones`, async () => {
    vol.fromJSON({
      ...projectPackage({ expo: '58.0.0', 'js-sdk': '1.0.0' }),
      ...expoPackage(CATALOG, '58.0.0'),
      [`${projectRoot}/node_modules/js-sdk/package.json`]: JSON.stringify({
        name: 'js-sdk',
        peerDependencies: { 'react-native-required': '*', 'react-native-optional': '*' },
        peerDependenciesMeta: { 'react-native-optional': { optional: true } },
      }),
      ...nativePackage('react-native-required'),
      ...nativePackage('react-native-optional'),
    });

    const result = await checkExpoGoCompatibilityAsync(projectRoot);

    expect(result.reasons.map((reason) => reason.packageName)).toEqual(['react-native-required']);
  });

  it(`should find a dependency next to the real directory of a linked package, as pnpm puts it`, async () => {
    const store = `${projectRoot}/node_modules/.pnpm/js-sdk@1.0.0`;
    vol.fromJSON({
      ...projectPackage({ expo: '58.0.0', 'js-sdk': '1.0.0' }),
      ...expoPackage(CATALOG, '58.0.0'),
      ...JS_SDK(store),
      ...nativePackage('react-native-mmkv', {}, store),
    });
    vol.symlinkSync(`${store}/node_modules/js-sdk`, `${projectRoot}/node_modules/js-sdk`);

    const result = await checkExpoGoCompatibilityAsync(projectRoot);

    expect(result.reasons.map((reason) => reason.packageName)).toEqual(['react-native-mmkv']);
  });

  it(`should report every reason it finds`, async () => {
    vol.fromJSON({
      ...projectPackage({ expo: '54.0.0', 'react-native-fancy': '1.0.0' }),
      ...expoPackage({}),
      [`${projectRoot}/node_modules/react-native-fancy/package.json`]: '{}',
      [`${projectRoot}/node_modules/react-native-fancy/android/build.gradle`]: '',
      [`${projectRoot}/app.json`]: JSON.stringify({ expo: { plugins: ['./plugins/withThing'] } }),
      [`${projectRoot}/ios/Podfile`]: '',
    });

    const result = await checkExpoGoCompatibilityAsync(projectRoot);

    expect(result.reasons.map((reason) => reason.kind)).toEqual([
      'custom-native-code',
      'unbundled-native-module',
      'config-plugin',
    ]);
  });

  it(`should not throw when the project has no package.json`, async () => {
    vol.fromJSON({ [`${projectRoot}/index.js`]: '' });

    await expect(checkExpoGoCompatibilityAsync(projectRoot)).resolves.toEqual({
      compatible: false,
      reasons: [expect.objectContaining({ kind: 'unknown-sdk' })],
    });
  });
});

// @ref llp/0005-runtime-loop-tools.rfc.md §Expo Go is only a target for a project that fits in it
//
// `compatible` is `false` for all four reason kinds, and only two of them rule Expo Go out. The
// commands that pick a deep-link shape need the three-valued answer, because the other two kinds
// mean "decide from something else": `unknown-sdk` is a fresh clone with no `node_modules`, and a
// checked-in native directory is a project that may still run in Expo Go perfectly well.
describe(decidesAgainstExpoGo, () => {
  it(`rules Expo Go out for a native module its runtime does not have`, () => {
    expect(
      decidesAgainstExpoGo({
        compatible: false,
        reasons: [
          { kind: 'unbundled-native-module', packageName: 'react-native-mmkv', detail: '' },
        ],
      })
    ).toBe(false);
  });

  it(`rules Expo Go out for a config plugin that changes the native projects`, () => {
    expect(
      decidesAgainstExpoGo({
        compatible: false,
        reasons: [{ kind: 'config-plugin', detail: '' }],
      })
    ).toBe(false);
  });

  it(`answers yes for a project with nothing against it`, () => {
    expect(decidesAgainstExpoGo({ compatible: true, reasons: [] })).toBe(true);
  });

  // The two that must not become a refusal. A project this check could not read is the ordinary
  // state of a fresh clone, and a bare project with no unbundled module still runs in Expo Go —
  // both have to reach the caller as "unknown" so its own precedence decides.
  it.each([
    ['the project could not be read', 'unknown-sdk' as const],
    ['a native directory is checked in', 'custom-native-code' as const],
  ])(`answers unknown when %s`, (_name, kind) => {
    expect(decidesAgainstExpoGo({ compatible: false, reasons: [{ kind, detail: '' }] })).toBeNull();
  });

  // A decisive reason wins over an inconclusive one, whatever order they arrive in.
  it(`rules Expo Go out when a decisive reason sits beside an inconclusive one`, () => {
    expect(
      decidesAgainstExpoGo({
        compatible: false,
        reasons: [
          { kind: 'custom-native-code', detail: '' },
          { kind: 'unbundled-native-module', packageName: 'react-native-fancy', detail: '' },
        ],
      })
    ).toBe(false);
  });
});
