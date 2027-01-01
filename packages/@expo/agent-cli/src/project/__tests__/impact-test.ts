import { vol } from 'memfs';

import { resetSettingsCache } from '../../settings/read';
import { EXPO_GO_MODULES_DUMP } from '../expoGoModules';
import { classifyInstallImpactAsync } from '../impact';

const projectRoot = '/project';
const DEV_CLIENT = { expo: '54.0.0', 'expo-dev-client': '~54.0.0' };

interface ProjectFixture {
  /** Project dependencies, defaults to `expo` only. */
  dependencies?: Record<string, string>;
  /** Bundled native modules of the installed `expo` package. */
  bundled?: Record<string, string>;
  /** The major of the installed `expo`. */
  sdkVersion?: string;
  /** The run target in `package.json`. */
  target?: 'expo-go' | 'dev-build';
  /** Checked-in native directories. */
  nativeDirs?: boolean;
  /** The project also has a native module that Expo Go does not have. */
  hasUnbundled?: boolean;
  /** Extra files, e.g. the installed packages to classify. */
  files?: Record<string, string>;
}

function writeProject({
  dependencies = { expo: '54.0.0' },
  bundled = {},
  sdkVersion = '54',
  target,
  nativeDirs = false,
  hasUnbundled = false,
  files = {},
}: ProjectFixture) {
  vol.fromJSON({
    [`${projectRoot}/package.json`]: JSON.stringify({
      name: 'app',
      dependencies: { ...dependencies, ...(hasUnbundled ? { 'react-native-mmkv': '*' } : null) },
      expo: { 'agent-cli': { target } },
    }),
    [`${projectRoot}/node_modules/expo/package.json`]: JSON.stringify({
      name: 'expo',
      version: `${sdkVersion}.0.0`,
    }),
    [`${projectRoot}/node_modules/expo/bundledNativeModules.json`]: JSON.stringify(bundled),
    ...(nativeDirs
      ? { [`${projectRoot}/ios/Podfile`]: '', [`${projectRoot}/android/build.gradle`]: '' }
      : null),
    ...(hasUnbundled
      ? {
          [`${projectRoot}/node_modules/react-native-mmkv/package.json`]: '{}',
          [`${projectRoot}/node_modules/react-native-mmkv/ios/Mmkv.mm`]: '',
        }
      : null),
    ...files,
  });
}

afterEach(() => {
  vol.reset();
  resetSettingsCache();
});

describe(classifyInstallImpactAsync, () => {
  it(`should classify a package without native code as js-only`, async () => {
    writeProject({
      files: {
        [`${projectRoot}/node_modules/zod/package.json`]: '{"name":"zod"}',
        [`${projectRoot}/node_modules/zod/index.js`]: '',
      },
    });

    await expect(classifyInstallImpactAsync(projectRoot, ['zod'])).resolves.toEqual([
      {
        packageName: 'zod',
        impact: 'js-only',
        expoGoBundled: false,
        action: 'reload',
        reasons: [expect.any(String)],
      },
    ]);
  });

  it(`should classify a native module in a CNG project as prebuild-and-build`, async () => {
    writeProject({
      files: {
        [`${projectRoot}/node_modules/react-native-fancy/package.json`]: '{}',
        [`${projectRoot}/node_modules/react-native-fancy/ios/Fancy.m`]: '',
      },
    });

    const [report] = await classifyInstallImpactAsync(projectRoot, ['react-native-fancy']);

    expect(report).toMatchObject({
      packageName: 'react-native-fancy',
      impact: 'native-module',
      expoGoBundled: false,
      action: 'prebuild-and-build',
    });
  });

  it(`should classify a native module in a bare project as native-sync`, async () => {
    writeProject({
      nativeDirs: true,
      files: {
        [`${projectRoot}/node_modules/react-native-fancy/package.json`]: '{}',
        [`${projectRoot}/node_modules/react-native-fancy/android/build.gradle`]: '',
      },
    });

    const [report] = await classifyInstallImpactAsync(projectRoot, ['react-native-fancy']);

    expect(report).toMatchObject({ impact: 'native-module', action: 'native-sync' });
  });

  it(`should classify a native module by its expo-module.config.json`, async () => {
    writeProject({
      files: {
        [`${projectRoot}/node_modules/my-module/package.json`]: '{}',
        [`${projectRoot}/node_modules/my-module/expo-module.config.json`]: '{}',
      },
    });

    const [report] = await classifyInstallImpactAsync(projectRoot, ['my-module']);

    expect(report).toMatchObject({ impact: 'native-module' });
    expect(report?.reasons.join(' ')).toContain('expo-module.config.json');
  });

  it(`should classify a native module by its podspec`, async () => {
    writeProject({
      files: {
        [`${projectRoot}/node_modules/rn-legacy/package.json`]: '{}',
        [`${projectRoot}/node_modules/rn-legacy/RNLegacy.podspec`]: '',
      },
    });

    const [report] = await classifyInstallImpactAsync(projectRoot, ['rn-legacy']);

    expect(report).toMatchObject({ impact: 'native-module' });
    expect(report?.reasons.join(' ')).toContain('podspec');
  });

  it(`should classify a package shipping app.plugin.js as a config plugin`, async () => {
    writeProject({
      files: {
        [`${projectRoot}/node_modules/plugin-only/package.json`]: '{}',
        [`${projectRoot}/node_modules/plugin-only/app.plugin.js`]: '',
      },
    });

    const [report] = await classifyInstallImpactAsync(projectRoot, ['plugin-only']);

    expect(report).toMatchObject({ impact: 'config-plugin', action: 'prebuild-and-build' });
  });

  it(`should classify a package listed in the app config plugins as a config plugin`, async () => {
    writeProject({
      files: {
        [`${projectRoot}/app.json`]: JSON.stringify({ expo: { plugins: ['listed-plugin'] } }),
        [`${projectRoot}/node_modules/listed-plugin/package.json`]: '{}',
        [`${projectRoot}/node_modules/listed-plugin/index.js`]: '',
      },
    });

    const [report] = await classifyInstallImpactAsync(projectRoot, ['listed-plugin']);

    expect(report).toMatchObject({ impact: 'config-plugin' });
  });

  it(`should prefer native-module for a package that is both, keeping both reasons`, async () => {
    writeProject({
      files: {
        [`${projectRoot}/node_modules/both/package.json`]: '{}',
        [`${projectRoot}/node_modules/both/ios/Both.swift`]: '',
        [`${projectRoot}/node_modules/both/app.plugin.js`]: '',
      },
    });

    const [report] = await classifyInstallImpactAsync(projectRoot, ['both']);

    expect(report?.impact).toBe('native-module');
    expect(report?.reasons.join(' ')).toContain('ios');
    expect(report?.reasons.join(' ')).toContain('app.plugin.js');
  });

  // @ref llp/0015-backend-selection-and-config.rfc.md §The run target
  it.each([
    ['a project without expo-dev-client', {}, 'reload'],
    ['a project with expo-dev-client', { dependencies: DEV_CLIENT }, 'prebuild-and-build'],
    [
      'a project with expo-dev-client and the target expo-go',
      { dependencies: DEV_CLIENT, target: 'expo-go' },
      'reload',
    ],
    ['a project with the target dev-build', { target: 'dev-build' }, 'prebuild-and-build'],
    ['a bare project', { nativeDirs: true }, 'native-sync'],
    ['a bare project with the target expo-go', { nativeDirs: true, target: 'expo-go' }, 'reload'],
    [
      'a project that Expo Go is ruled out for, with the target expo-go',
      { dependencies: DEV_CLIENT, target: 'expo-go', hasUnbundled: true },
      'prebuild-and-build',
    ],
    [
      'a bare project that Expo Go is ruled out for, with the target expo-go',
      { nativeDirs: true, target: 'expo-go', hasUnbundled: true },
      'native-sync',
    ],
  ] as const)(`should tell what a bundled module needs in %s`, async (_name, project, action) => {
    writeProject({
      ...project,
      bundled: { 'expo-camera': '~54.0.0' },
      files: {
        [`${projectRoot}/node_modules/expo-camera/package.json`]: '{}',
        [`${projectRoot}/node_modules/expo-camera/ios/Camera.swift`]: '',
      },
    });

    const [report] = await classifyInstallImpactAsync(projectRoot, ['expo-camera']);

    expect(report).toMatchObject({ impact: 'native-module', expoGoBundled: true, action });
  });

  // @ref llp/0004-smart-start-and-project-state.rfc.md §Sub-features
  it(`should only need a reload for a config plugin that the catalog lists`, async () => {
    writeProject({
      sdkVersion: EXPO_GO_MODULES_DUMP.defaultSdk,
      bundled: { 'expo-build-properties': '*' },
      files: {
        [`${projectRoot}/node_modules/expo-build-properties/package.json`]: '{}',
        [`${projectRoot}/node_modules/expo-build-properties/app.plugin.js`]: '',
      },
    });

    const [report] = await classifyInstallImpactAsync(projectRoot, ['expo-build-properties']);

    expect(report).toMatchObject({
      impact: 'config-plugin',
      expoGoBundled: true,
      action: 'reload',
    });
  });

  it(`should require a build for a catalog package that Expo Go leaves out`, async () => {
    writeProject({
      bundled: { 'expo-observe': '~54.0.0' },
      target: 'expo-go',
      files: {
        [`${projectRoot}/node_modules/expo-observe/package.json`]: '{}',
        [`${projectRoot}/node_modules/expo-observe/expo-module.config.json`]: '{}',
      },
    });

    const [report] = await classifyInstallImpactAsync(projectRoot, ['expo-observe']);

    expect(report).toMatchObject({ expoGoBundled: false, action: 'prebuild-and-build' });
  });

  it(`should strip the version range from a package spec`, async () => {
    writeProject({
      bundled: { '@shopify/react-native-skia': '~54.0.0' },
      files: {
        [`${projectRoot}/node_modules/@shopify/react-native-skia/package.json`]: '{}',
        [`${projectRoot}/node_modules/@shopify/react-native-skia/ios/UI.swift`]: '',
      },
    });

    const [report] = await classifyInstallImpactAsync(projectRoot, [
      '@shopify/react-native-skia@~54.0.0',
    ]);

    expect(report).toMatchObject({
      packageName: '@shopify/react-native-skia',
      impact: 'native-module',
      expoGoBundled: true,
    });
  });

  it(`should classify a package that is not installed as js-only`, async () => {
    writeProject({});

    const [report] = await classifyInstallImpactAsync(projectRoot, ['ghost']);

    expect(report).toMatchObject({ packageName: 'ghost', impact: 'js-only', action: 'reload' });
    expect(report?.reasons.join(' ')).toContain('node_modules');
  });

  it(`should classify every requested package, in order`, async () => {
    writeProject({
      files: {
        [`${projectRoot}/node_modules/a/package.json`]: '{}',
        [`${projectRoot}/node_modules/a/index.js`]: '',
        [`${projectRoot}/node_modules/b/package.json`]: '{}',
        [`${projectRoot}/node_modules/b/ios/B.swift`]: '',
      },
    });

    const reports = await classifyInstallImpactAsync(projectRoot, ['a', 'b']);

    expect(reports.map((report) => report.packageName)).toEqual(['a', 'b']);
    expect(reports.map((report) => report.impact)).toEqual(['js-only', 'native-module']);
  });

  it(`should return an empty report list for no packages`, async () => {
    writeProject({});

    await expect(classifyInstallImpactAsync(projectRoot, [])).resolves.toEqual([]);
  });

  it(`should still classify when expo is not installed`, async () => {
    vol.fromJSON({
      [`${projectRoot}/package.json`]: '{"name":"app"}',
      [`${projectRoot}/node_modules/react-native-fancy/package.json`]: '{}',
      [`${projectRoot}/node_modules/react-native-fancy/ios/Fancy.m`]: '',
    });

    const [report] = await classifyInstallImpactAsync(projectRoot, ['react-native-fancy']);

    expect(report).toMatchObject({
      impact: 'native-module',
      expoGoBundled: false,
      action: 'prebuild-and-build',
    });
  });
});
