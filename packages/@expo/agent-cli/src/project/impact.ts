// @ref llp/0011-impact-and-freshness.rfc.md §What an installed package needs
// What an installed package needs from the app, consumed right after `expo install`.
import fs from 'fs';
import path from 'path';
import { validRange } from 'semver';

import { introspectConfigAsync } from '../config/introspectAsync';
import { readAgentCliSettings } from '../settings/read';
import { readAppConfigPlugins } from './appConfig';
import { checkExpoGoCompatibilityAsync, runsInExpoGo } from './expoGo';
import { isExpoGoConfigPlugin, isExpoGoNativeModule } from './expoGoModules';
import {
  NATIVE_PLATFORMS,
  readLinkedModulesAsync,
  readPackageTreeAsync,
  requiredPeersOf,
  type PackageManifest,
} from './linkedModules';
import { hasNativeCode, inspectPackageAsync, readProjectNativeDirsAsync } from './nativeCode';
import {
  isPackageSpec,
  listAllDependencyNames,
  listDependencyNames,
  loadBundledNativeModulesAsync,
  parsePackageName,
  readJsonFileAsync,
  readProjectPackageJsonAsync,
  readSdkVersionAsync,
  resolvePackageRootAsync,
} from './nodeModules';
import type { ConfigPluginState, InstallImpact, InstallImpactReport } from './types';

/**
 * Say what each installed package needs from the app. A spec that does not show the name of its
 * package, such as a file, has no report.
 *
 * @param packageNames package specs as passed to `expo install`, version ranges included.
 */
export async function classifyInstallImpactAsync(
  projectRoot: string,
  packageNames: string[]
): Promise<InstallImpactReport[]> {
  if (!packageNames.length) {
    return [];
  }

  const names = packageNames.filter(isPackageSpec).map(parsePackageName);
  const [sdkVersion, bundledNativeModules, appConfig, nativeDirs, packageJson, expoGo, linked] =
    await Promise.all([
      readSdkVersionAsync(projectRoot),
      loadBundledNativeModulesAsync(projectRoot),
      readAppConfigPlugins(projectRoot),
      readProjectNativeDirsAsync(projectRoot),
      readProjectPackageJsonAsync(projectRoot),
      checkExpoGoCompatibilityAsync(projectRoot),
      readLinkedModulesAsync(projectRoot),
    ]);

  // A build of these platforms makes the native project, so it applies the config plugins.
  const pluginPlatforms = NATIVE_PLATFORMS.filter((platform) => !nativeDirs[platform]);
  // A project that builds its own runtime needs a new build for a new native module, even when Expo
  // Go would have it.
  const targetsExpoGo = runsInExpoGo(readAgentCliSettings(projectRoot).settings.target, {
    expoGo,
    usesDevClient: listDependencyNames(packageJson).includes('expo-dev-client'),
  });

  // The files of a package do not show if the app links it: `jest-expo` has an `ios/` folder.
  const isLinkedAsync = async (name: string, root: string): Promise<boolean> =>
    linked && name !== 'react-native'
      ? linked.has(name)
      : hasNativeCode(await inspectPackageAsync(root));

  const listed = listAllDependencyNames(packageJson);
  // A native package answers for the modules below it, also when the command names the package.
  const others = listed.filter((name) => linked?.has(name) || !names.includes(name));
  const broughtByOthers = await readPackageTreeAsync(projectRoot, others, listed);
  // One evaluation of the config answers for all packages.
  let pluginHistory: ReturnType<typeof readPluginHistoryAsync> | undefined;
  const reports: InstallImpactReport[] = [];
  for (const packageName of names) {
    const packageLink = await resolvePackageRootAsync(projectRoot, packageName);
    if (!packageLink) {
      continue;
    }
    // pnpm links a package next to its own dependencies, so a lookup below it starts at the target.
    const packageRoot = await fs.promises.realpath(packageLink);
    const manifest = await readJsonFileAsync<PackageManifest>(
      path.join(packageRoot, 'package.json')
    );
    const version = manifest?.version ?? '';
    let nativeModules = (await isLinkedAsync(packageName, packageRoot)) ? [packageName] : [];
    // Expo Go has each module of a project that fits it, or runs without it.
    if (!nativeModules.length && !targetsExpoGo && linked) {
      nativeModules = [...(await readPackageTreeAsync(projectRoot, [packageName], listed))]
        .filter((name) => linked.has(name) && !broughtByOthers.has(name))
        .sort();
    }

    const isDeclared = appConfig.plugins.some((plugin) => plugin.packageName === packageName);
    let configPlugin: ConfigPluginState | null = null;
    if (isDeclared || (await inspectPackageAsync(packageRoot)).appPlugin) {
      if (!pluginPlatforms.length) {
        configPlugin = 'bare-project';
      } else if (isDeclared) {
        configPlugin = 'declared';
      } else {
        const history = await (pluginHistory ??= readPluginHistoryAsync(projectRoot));
        const isApplied = history?.[packageName]?.version === version;
        configPlugin = !history ? 'unknown' : isApplied ? 'automatic' : 'not-applied';
      }
    }

    const impact: InstallImpact = nativeModules.length
      ? 'native-module'
      : configPlugin
        ? 'config-plugin'
        : 'js-only';
    const isInExpoGo = impact === 'config-plugin' ? isExpoGoConfigPlugin : isExpoGoNativeModule;
    const isInBuild =
      nativeModules.length > 0 ||
      (configPlugin != null && configPlugin !== 'not-applied' && configPlugin !== 'bare-project');
    // All modules and plugins of a project that fits Expo Go work in Expo Go.
    const needsBuild = isInBuild && !targetsExpoGo;
    const buildPlatforms = nativeModules.length
      ? nativeModules.flatMap((name) => linked?.get(name) ?? NATIVE_PLATFORMS)
      : pluginPlatforms;

    reports.push({
      packageName,
      impact,
      expoGoBundled: isInExpoGo(packageName, { sdkVersion, bundledNativeModules }),
      action: needsBuild ? 'native-build' : packageName === 'expo' ? 'restart' : 'reload',
      platforms: NATIVE_PLATFORMS.filter(
        (platform) => needsBuild && buildPlatforms.includes(platform)
      ),
      nativeModules,
      configPlugin,
      isDev: packageJson?.devDependencies?.[packageName] != null,
      missingPeers: await listMissingPeersAsync(packageRoot, {
        listed,
        isLinkedAsync,
        bundled: bundledNativeModules,
      }),
      homepage:
        typeof manifest?.homepage === 'string' && /^https?:/.test(manifest.homepage)
          ? manifest.homepage
          : null,
    });
  }

  return reports;
}

/**
 * The plugins that a build applies, also those that the app config does not list. The Expo CLI
 * applies some of them, and only the history of the evaluated config names them: the list of
 * candidates in the Expo CLI also has packages whose plugin does not run. The history has the version
 * of a package only when its own plugin ran.
 *
 * @returns null when the app config cannot be evaluated.
 */
async function readPluginHistoryAsync(projectRoot: string) {
  try {
    return (await introspectConfigAsync(projectRoot)).config._internal?.pluginHistory ?? {};
  } catch {
    return null;
  }
}

/**
 * The required peers that package.json does not list, and that the app links or does not have, with
 * the required peers of each of them. `expo install` does not add them, and Expo Doctor fails on
 * them.
 *
 * @returns specs for `expo install`. It selects the version of a package of the SDK, so only another
 * package has the range that the peer needs.
 */
async function listMissingPeersAsync(
  packageRoot: string,
  {
    listed,
    isLinkedAsync,
    bundled,
  }: {
    listed: string[];
    isLinkedAsync: (name: string, root: string) => Promise<boolean>;
    bundled: Record<string, string> | null;
  }
): Promise<string[]> {
  const missing = new Map<string, string>();
  const visitAsync = async (root: string): Promise<void> => {
    const manifest = await readJsonFileAsync<PackageManifest>(path.join(root, 'package.json'));
    for (const name of requiredPeersOf(manifest)) {
      if (manifest?.dependencies?.[name] || listed.includes(name) || missing.has(name)) {
        continue;
      }
      const link = await resolvePackageRootAsync(root, name);
      if (!link || (await isLinkedAsync(name, link))) {
        const range = manifest!.peerDependencies![name]!;
        // `workspace:*` is not a range, and `*` accepts each version.
        const isLimited = !['*', null].includes(validRange(range));
        missing.set(name, isLimited && !bundled?.[name] ? `${name}@${range}` : name);
        if (link) await visitAsync(await fs.promises.realpath(link));
      }
    }
  };
  await visitAsync(packageRoot);
  return [...missing.values()];
}
