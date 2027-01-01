// @ref llp/0004-smart-start-and-project-state.rfc.md §Sub-features
// "Can this project run in Expo Go?" — answered from files only, with a reason per finding.
//
// Expo Go ships a fixed native runtime. A project can use it only when every native module it
// needs is already inside that runtime (the vendored autolink dump, falling back to
// `expo/bundledNativeModules.json` for an SDK this CLI has not recaptured), no config plugin
// changes the native projects, and no native project is checked in.
import fs from 'fs';
import path from 'path';

import { readAppConfigPlugins } from './appConfig';
import { dumpCoversSdk, isExpoGoConfigPlugin, isExpoGoNativeModule } from './expoGoModules';
import {
  describeNativeCode,
  hasNativeCode,
  inspectPackageAsync,
  listLocalModulePackagesAsync,
  readProjectNativeDirsAsync,
  type PackageNativeSignals,
} from './nativeCode';
import {
  loadBundledNativeModulesAsync,
  readJsonFileAsync,
  readSdkVersionAsync,
  resolvePackageRootAsync,
  type ProjectPackageJson,
} from './nodeModules';
import type { RunTarget } from '../settings/types';
import type { ExpoGoCompatibility, ExpoGoIncompatibility, ProjectState } from './types';

/** The dependency fields of a manifest that autolinking follows. */
interface DependencyManifest extends ProjectPackageJson {
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
}

/**
 * Check whether a project can run in Expo Go, and why not.
 *
 * Never throws: an unreadable project yields an `unknown-sdk` reason instead of an error, so the
 * probe of {@link import('./probe').probeProjectStateAsync} always returns a full state.
 */
export async function checkExpoGoCompatibilityAsync(
  projectRoot: string
): Promise<ExpoGoCompatibility> {
  const [sdkVersion, bundledNativeModules, appConfig, nativeDirs] = await Promise.all([
    readSdkVersionAsync(projectRoot),
    loadBundledNativeModulesAsync(projectRoot),
    readAppConfigPlugins(projectRoot),
    readProjectNativeDirsAsync(projectRoot),
  ]);

  const reasons: ExpoGoIncompatibility[] = [];

  if (sdkVersion == null || (!dumpCoversSdk(sdkVersion) && bundledNativeModules == null)) {
    reasons.push({
      kind: 'unknown-sdk',
      detail:
        sdkVersion == null
          ? `The project has no installed "expo" package, so the SDK version and its Expo Go runtime are unknown. Install the project dependencies and check again.`
          : `This CLI has no Expo Go module dump for SDK ${sdkVersion}, and the installed expo package ships no bundledNativeModules.json, so the modules of its Expo Go runtime are unknown.`,
    });
  }

  const bareDirs = [nativeDirs.ios && 'ios', nativeDirs.android && 'android'].filter(Boolean);
  if (bareDirs.length) {
    reasons.push({
      kind: 'custom-native-code',
      detail: `The project has checked-in native directories (${bareDirs.join(', ')}), which can contain native code that the Expo Go runtime does not have.`,
    });
  }

  const unbundled = await listUnbundledPackagesAsync(projectRoot, (name) =>
    isExpoGoNativeModule(name, { sdkVersion, bundledNativeModules })
  );
  for (const [name, signals] of unbundled) {
    reasons.push({
      kind: 'unbundled-native-module',
      packageName: name,
      detail: `${name} contains native code (${describeNativeCode(signals).join(', ')}) and is not bundled in the Expo Go runtime${sdkVersion ? ` of SDK ${sdkVersion}` : ''}.`,
    });
  }

  if (appConfig.unknownBecause != null) {
    reasons.push({
      kind: 'unknown-app-config',
      detail: `${appConfig.unknownBecause}, so its config plugins are unknown.`,
    });
  }
  for (const plugin of appConfig.plugins) {
    if (
      plugin.packageName &&
      isExpoGoConfigPlugin(plugin.packageName, { sdkVersion, bundledNativeModules })
    ) {
      continue;
    }
    reasons.push({
      kind: 'config-plugin',
      ...(plugin.packageName ? { packageName: plugin.packageName } : null),
      detail: plugin.packageName
        ? `The config plugin "${plugin.id}" comes from ${plugin.packageName}, which is not bundled in the Expo Go runtime, so its native changes are missing there.`
        : `The config plugin "${plugin.id}" is a file in the project, so its native changes only exist in a build you make yourself.`,
    });
  }

  return { compatible: reasons.length === 0, reasons };
}

/**
 * The native packages of the project that Expo Go does not have, in the order of their names.
 *
 * @ref llp/0004-smart-start-and-project-state.rfc.md §Sub-features
 *
 * Follows the dependencies that autolinking follows, and goes below JavaScript packages only. A
 * native package answers for the packages below it: Expo Go links them with it, or the package
 * itself is the reason. A package that the project reaches by another way still gets its own check.
 *
 * Includes the local modules, which no manifest names. Autolinking does not follow their
 * dependencies.
 */
async function listUnbundledPackagesAsync(
  projectRoot: string,
  isInExpoGo: (packageName: string) => boolean
): Promise<[name: string, signals: PackageNativeSignals][]> {
  const unbundled = new Map<string, PackageNativeSignals>();
  const visited = new Set<string>();

  const visitAsync = async (name: string, link: string | null): Promise<void> => {
    if (!link || isInExpoGo(name)) return;
    // pnpm links a package next to its own dependencies, so the walk goes on from the target.
    const root = await fs.promises.realpath(link);
    if (visited.has(root)) return;
    visited.add(root);
    const signals = await inspectPackageAsync(root);
    if (hasNativeCode(signals)) unbundled.set(name, signals);
    else await visitDependenciesAsync(root);
  };
  const visitDependenciesAsync = async (root: string): Promise<void> => {
    const manifest = await readJsonFileAsync<DependencyManifest>(path.join(root, 'package.json'));
    const names = [
      ...Object.keys(manifest?.dependencies ?? {}),
      ...Object.keys((root === projectRoot && manifest?.devDependencies) || {}),
      ...Object.keys(manifest?.peerDependencies ?? {}).filter(
        (name) => !manifest?.peerDependenciesMeta?.[name]?.optional
      ),
    ];
    await Promise.all(
      names.map(async (name) => visitAsync(name, await resolvePackageRootAsync(root, name)))
    );
  };

  await visitDependenciesAsync(projectRoot);
  for (const { name, root } of await listLocalModulePackagesAsync(projectRoot)) {
    const signals = await inspectPackageAsync(root);
    if (hasNativeCode(signals) && !isInExpoGo(name)) unbundled.set(name, signals);
  }
  return [...unbundled].sort(([a], [b]) => (a < b ? -1 : 1));
}

/**
 * The reason kinds that **rule Expo Go out**, as opposed to merely counting against it.
 *
 * @ref llp/0005-runtime-loop-tools.rfc.md §Expo Go is only a target for a project that fits in it
 *
 * Two of the five kinds, and which two is the whole content of this list.
 *
 * `unbundled-native-module` is native code that is not in the runtime, so the app cannot run there.
 * `config-plugin` changes the native projects, and Expo Go is not built from those projects — the
 * check is already deliberately optimistic here, accepting a plugin whose module *is* bundled, so
 * what reaches this point is a plugin whose changes really are absent.
 *
 * The three that are left out are not weaker versions of the same thing; they are different
 * statements. `unknown-sdk` is this check saying it could not read the project — the ordinary state
 * of a fresh clone with no `node_modules`. `unknown-app-config` says the same of a dynamic config
 * that threw. And `custom-native-code` is a checked-in native directory,
 * which its own `detail` calls out as something that *can* contain native code the runtime lacks: a
 * bare project with no unbundled module still runs in Expo Go, which is exactly the uncertainty
 * {@link import('../navigate/target').ExpoGoDecision.certain} exists to carry. Treating any of them
 * as decisive would refuse working projects.
 */
const RULES_OUT_EXPO_GO = new Set<ExpoGoIncompatibility['kind']>([
  'unbundled-native-module',
  'config-plugin',
]);

/**
 * Whether the project can run in Expo Go, as a three-valued answer for a caller that must *act*.
 *
 * @ref llp/0005-runtime-loop-tools.rfc.md §Expo Go is only a target for a project that fits in it
 *
 * {@link ExpoGoCompatibility.compatible} is two-valued and cannot be used for this, because it is
 * `false` for all five reason kinds and only two of them rule Expo Go out
 * (@ref ./expoGo §RULES_OUT_EXPO_GO). A caller that read it directly would refuse a fresh clone and
 * would claim certainty about a bare project, and the unit suites that run against a virtual
 * filesystem caught both [observed, 2026-09-03].
 *
 * `true` means the check read the project and found nothing against it. `null` means "decide from
 * something else": either the project could not be read, or what was found is a reason that counts
 * against Expo Go without settling it.
 */
export function decidesAgainstExpoGo(compatibility: ExpoGoCompatibility): boolean | null {
  if (compatibility.reasons.some((reason) => RULES_OUT_EXPO_GO.has(reason.kind))) {
    return false;
  }
  return compatibility.reasons.length === 0 ? true : null;
}

/**
 * Whether a run uses Expo Go. An asked-for Expo Go loses only to a reason that rules it out. With no
 * target, the project has to be a clean fit that does not depend on `expo-dev-client`.
 *
 * @ref llp/0015-backend-selection-and-config.rfc.md §The run target
 */
export function runsInExpoGo(
  target: RunTarget | null,
  { expoGo, usesDevClient }: Pick<ProjectState, 'expoGo' | 'usesDevClient'>
): boolean {
  return target
    ? target === 'expo-go' && decidesAgainstExpoGo(expoGo) !== false
    : expoGo.compatible && !usesDevClient;
}
