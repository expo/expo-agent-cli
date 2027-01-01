// @ref llp/0004-smart-start-and-project-state.rfc.md §Sub-features
// The native modules compiled into Expo Go, captured from apps/expo-go autolinking and
// shipped in this CLI. Lookups are Set.has. A project whose SDK major is not in the dump
// falls back to that SDK's bundledNativeModules.json so a new Expo release does not wait
// on an agent-cli update.
// Not `expoGoModules.json`: ncc merges a .ts and .json that share a basename into one
// namespace, and the named exports of this file disappear.
import dump from './expoGoNativeModules.json';

export interface ExpoGoSdkDump {
  captured: string;
  source: string;
  modules: string[];
}

export interface ExpoGoModulesDump {
  defaultSdk: string;
  alsoCompatible: string[];
  bySdk: Record<string, ExpoGoSdkDump>;
}

const DUMP = dump as ExpoGoModulesDump;

/**
 * Packages Go implements without autolinking them. Templates depend on the `expo-*` ones, and
 * `react-native-get-random-values` calls `expo-crypto` when the app has it.
 */
const ALSO_COMPATIBLE = new Set(DUMP.alsoCompatible);

/**
 * The Expo Go runtime itself. It ships native files (podspecs, ios/, android/) and is not an
 * autolinked third-party module, so it never appears in the dump.
 */
const RUNTIME_PACKAGES = new Set(['expo', 'react-native']);

/**
 * Internal runtime modules omitted from bundledNativeModules.json. Both are in the SDK 57
 * dump and the SDK 58 runtime: expo depends on @expo/log-box, and expo-modules-core links
 * expo-modules-jsi. Only supplement the fallback; captured SDK dumps stay authoritative.
 */
const INTERNAL_RUNTIME_MODULES = new Set(['@expo/log-box', 'expo-modules-jsi']);
const INTERNAL_RUNTIME_MODULES_MIN_SDK = 57;

/**
 * Packages that the catalog lists and Expo Go leaves out, with the first SDK whose Expo Go has them.
 * From the dependencies and the `exclude` lists of `apps/expo-go`. Only packages whose JavaScript
 * throws on import without the native module. Captured SDK dumps stay authoritative.
 */
const CATALOG_ONLY_BEFORE_SDK = new Map([
  ['@expo/ui', 56],
  ['expo-app-metrics', Infinity],
  ['expo-brownfield', Infinity],
  ['expo-maps', 58],
  ['expo-observe', Infinity],
  ['expo-widgets', Infinity],
  ['react-native-bootsplash', Infinity],
]);

/**
 * `expo-dev-client` and the packages below it that an app can name in its config plugins. They are
 * not needed in Expo Go: their JavaScript looks up an optional native module, and `expo start --go`
 * runs a project that depends on them.
 */
const DEV_CLIENT_PACKAGES = new Set(['expo-dev-client', 'expo-dev-launcher', 'expo-dev-menu']);

/**
 * Packages whose native-looking files are tooling, not something the app links.
 * `expo-modules-autolinking` ships `android/` for its Gradle plugin, and `jest-expo` has a preset in
 * `ios/` and `android/`.
 */
const TOOLING_PACKAGES = new Set([
  'expo-modules-autolinking',
  '@react-native/gradle-plugin',
  'jest-expo',
]);

/** One Set per SDK major, built once. `modules` ∪ `alsoCompatible`. */
const MODULES_BY_SDK = new Map<string, Set<string>>();
for (const [sdk, entry] of Object.entries(DUMP.bySdk)) {
  MODULES_BY_SDK.set(sdk, new Set([...entry.modules, ...DUMP.alsoCompatible]));
}

/** The leading integer of an SDK version string, or null when there is none. */
export function sdkMajor(sdkVersion: string | null | undefined): string | null {
  if (!sdkVersion) {
    return null;
  }
  const match = /^(\d+)/.exec(sdkVersion);
  return match?.[1] ?? null;
}

/** What the installed `expo` of a project says about its Expo Go. */
interface ProjectExpoSdk {
  sdkVersion: string | null;
  /** The catalog in `expo/bundledNativeModules.json`. */
  bundledNativeModules: Record<string, string> | null;
}

/** Whether this CLI has a captured autolink dump for the project's SDK major. */
export function dumpCoversSdk(sdkVersion: string | null | undefined): boolean {
  const major = sdkMajor(sdkVersion);
  return major != null && MODULES_BY_SDK.has(major);
}

/**
 * Whether a package's native code is in Expo Go for this project, or is not needed there.
 *
 * Prefer the captured dump (O(1) Set). When this CLI has no dump for the SDK — a new release
 * we have not recaptured yet — fall back to the installed `expo` package's
 * `bundledNativeModules.json`. That version catalog is over-inclusive and omits some internal
 * runtime modules, so supplement it with the known internals on SDKs that include them.
 *
 * `alsoCompatible` applies on both paths: those packages are missing from Go's autolink
 * output on purpose and still run there. Runtime and tooling packages are never a reason:
 * `react-native` is the engine, and `expo-modules-autolinking` is a Gradle plugin.
 */
export function isExpoGoNativeModule(packageName: string, options: ProjectExpoSdk): boolean {
  if (
    RUNTIME_PACKAGES.has(packageName) ||
    DEV_CLIENT_PACKAGES.has(packageName) ||
    ALSO_COMPATIBLE.has(packageName) ||
    TOOLING_PACKAGES.has(packageName)
  ) {
    return true;
  }
  const dumped = sdkMajor(options.sdkVersion);
  const dumpSet = dumped ? MODULES_BY_SDK.get(dumped) : undefined;
  if (dumpSet) {
    return dumpSet.has(packageName);
  }
  if (
    dumped != null &&
    Number(dumped) >= INTERNAL_RUNTIME_MODULES_MIN_SDK &&
    INTERNAL_RUNTIME_MODULES.has(packageName)
  ) {
    return true;
  }
  return (
    options.bundledNativeModules?.[packageName] != null &&
    Number(dumped) >= (CATALOG_ONLY_BEFORE_SDK.get(packageName) ?? 0)
  );
}

/**
 * Whether a config plugin of this package does no harm in Expo Go. Optimistic: the catalog also has
 * plugins that only change the native projects, such as `expo-build-properties`.
 */
export function isExpoGoConfigPlugin(packageName: string, options: ProjectExpoSdk): boolean {
  return (
    options.bundledNativeModules?.[packageName] != null ||
    isExpoGoNativeModule(packageName, options)
  );
}

export const EXPO_GO_MODULES_DUMP: ExpoGoModulesDump = DUMP;
