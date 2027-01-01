// @ref llp/0004-smart-start-and-project-state.rfc.md
// Reading the project's dependency tree from disk. Everything here inspects files only: no
// package of the project is ever loaded, so probing a project cannot run project code.
import fs from 'fs';
import path from 'path';
import { minVersion } from 'semver';

import { fileExistsAsync } from '../utils/dir';

/** The fields of a project `package.json` the probe reads. */
export interface ProjectPackageJson {
  name?: string;
  main?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}

/** SDK package version catalog shipped by `expo`; not a complete Expo Go runtime inventory. */
const BUNDLED_NATIVE_MODULES_FILE = 'bundledNativeModules.json';

/** Strip the version range from a package spec, e.g. `@expo/ui@~1.2.0` -> `@expo/ui`. */
export function parsePackageName(spec: string): string {
  const versionIndex = spec.indexOf('@', 1);
  return versionIndex > 0 ? spec.slice(0, versionIndex) : spec;
}

/** Whether a spec shows the name of its package. A file, a URL or a repository does not. */
export function isPackageSpec(spec: string): boolean {
  const name = parsePackageName(spec);
  // `lib.tgz` is a file, and `git@github.com:owner/lib` is a repository.
  const isOther = name === spec ? /\.t(ar\.)?gz$/ : /^[\w-]+@[\w-]+(\.[\w-]+)+:/;
  return /^(@[\w.~-]+\/)?[\w~-][\w.~-]*$/.test(name) && !isOther.test(spec);
}

/**
 * The npm package a module path belongs to, e.g. `expo-build-properties/app.plugin.js` ->
 * `expo-build-properties`.
 *
 * @returns the package name, or `null` for a path into the project itself.
 */
export function parsePackageNameFromModulePath(modulePath: string): string | null {
  if (modulePath.startsWith('.') || path.isAbsolute(modulePath)) {
    return null;
  }
  const segments = modulePath.split('/');
  const name = modulePath.startsWith('@') ? segments.slice(0, 2).join('/') : segments[0];
  return name || null;
}

/** Parse a JSON file, or return `null` when it is missing or malformed. */
export async function readJsonFileAsync<T>(filePath: string): Promise<T | null> {
  try {
    return JSON.parse(await fs.promises.readFile(filePath, 'utf8')) as T;
  } catch {
    return null;
  }
}

/**
 * Find the directory of a package installed for a project.
 *
 * The lookup walks the `node_modules` directories from the project upwards, the way Node
 * resolves a package, but without `require.resolve`: a package that ships no importable entry
 * point (or whose `exports` hides `package.json`) must still be found, and no project code may
 * be executed.
 *
 * The walk stops at the filesystem root, which is the stop rule the whole package shares —
 * `resolveProjectBin` (`src/utils/projectBin.ts`) states why a workspace root is not a thing a
 * filesystem marks, and `detectPackageManager` stops there for the same reason.
 *
 * @returns the package directory, or `null` when the package is not installed.
 */
export async function resolvePackageRootAsync(
  projectRoot: string,
  packageName: string
): Promise<string | null> {
  for (let dir = projectRoot; ; dir = path.dirname(dir)) {
    const packageRoot = path.join(dir, 'node_modules', ...packageName.split('/'));
    if (await fileExistsAsync(path.join(packageRoot, 'package.json'))) {
      return packageRoot;
    }
    if (path.dirname(dir) === dir) {
      return null;
    }
  }
}

/**
 * {@link resolvePackageRootAsync}, for the callers that cannot await.
 *
 * The same walk and the same rules; the spelling differs because the fingerprint cache resolves a
 * version on the path that decides whether to spawn at all, beside a `resolveFingerprintCli` that
 * is synchronous for the same reason. One `statSync` per ancestor, which is what the async twin
 * costs too.
 */
export function resolvePackageRootSync(projectRoot: string, packageName: string): string | null {
  for (let dir = projectRoot; ; dir = path.dirname(dir)) {
    const packageRoot = path.join(dir, 'node_modules', ...packageName.split('/'));
    if (fs.statSync(path.join(packageRoot, 'package.json'), { throwIfNoEntry: false })?.isFile()) {
      return packageRoot;
    }
    if (path.dirname(dir) === dir) {
      return null;
    }
  }
}

/** Parse a JSON file synchronously, or return `null` when it is missing or malformed. */
export function readJsonFileSync<T>(filePath: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
  } catch {
    return null;
  }
}

/** A map of `pnpm-workspace.yaml`, such as `overrides`: one `key: value` line per entry. */
export function readPnpmWorkspaceMapSync(root: string, key: string): Record<string, string> {
  const file = path.join(root, 'pnpm-workspace.yaml');
  if (!fs.existsSync(file)) {
    return {};
  }
  const entries: Record<string, string> = {};
  let inside = false;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (/^\S/.test(line)) {
      inside = line.replace(/\s+#.*/, '').trimEnd() === `${key}:`;
      continue;
    }
    const entry = inside && /^\s+(['"]?)(.+?)\1:\s*(['"]?)(.+?)\3\s*$/.exec(line);
    if (entry) {
      entries[entry[2]!] = entry[4]!;
    }
  }
  return entries;
}

export async function readProjectPackageJsonAsync(
  projectRoot: string
): Promise<ProjectPackageJson | null> {
  return await readJsonFileAsync<ProjectPackageJson>(path.join(projectRoot, 'package.json'));
}

/** Every package the project declares, as dependency or dev dependency. */
export function listDependencyNames(packageJson: ProjectPackageJson | null): string[] {
  return [
    ...new Set([
      ...Object.keys(packageJson?.dependencies ?? {}),
      ...Object.keys(packageJson?.devDependencies ?? {}),
    ]),
  ].sort();
}

const DEPENDENCY_SECTIONS = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
] as const;

/** Every package that package.json names, also as an optional or a peer dependency. */
export function listAllDependencyNames(
  packageJson:
    | {
        [section in (typeof DEPENDENCY_SECTIONS)[number]]?: Record<string, string>;
      }
    | null
): string[] {
  return DEPENDENCY_SECTIONS.flatMap((section) => Object.keys(packageJson?.[section] ?? {}));
}

/**
 * Whether a package is both declared by the project and present in `node_modules`. A declared
 * but uninstalled package says nothing about how the app runs today, which is what the probe
 * reports.
 */
export async function isInstalledDependencyAsync(
  projectRoot: string,
  dependencyNames: string[],
  packageName: string
): Promise<boolean> {
  if (!dependencyNames.includes(packageName)) {
    return false;
  }
  return (await resolvePackageRootAsync(projectRoot, packageName)) != null;
}

/** The version of the `expo` package installed in the project, i.e. its SDK version. */
export async function readSdkVersionAsync(projectRoot: string): Promise<string | null> {
  const expoRoot = await resolvePackageRootAsync(projectRoot, 'expo');
  if (!expoRoot) {
    return null;
  }
  const packageJson = await readJsonFileAsync<{ version?: string }>(
    path.join(expoRoot, 'package.json')
  );
  return packageJson?.version ?? null;
}

/**
 * The installed Expo version, else the minimum version allowed by its declaration. The fallback
 * supports projects created with `--no-install`; runtime probes use installed-only readSdkVersionAsync.
 */
export async function projectSdkVersionAsync(projectRoot: string): Promise<string | null> {
  try {
    const installed = await readSdkVersionAsync(projectRoot);
    if (installed) {
      return installed;
    }
    const packageJson = await readProjectPackageJsonAsync(projectRoot);
    const range = packageJson?.dependencies?.expo ?? packageJson?.devDependencies?.expo;
    if (typeof range !== 'string' || !range.trim()) {
      return null;
    }
    return minVersion(range)?.version ?? null;
  } catch {
    // Tags and non-semver package specs have no version we can infer without installing them.
    return null;
  }
}

/**
 * The project's SDK package version catalog. It includes packages that need a development
 * build and omits some internal runtime modules; Expo Go membership is decided in expoGoModules.
 * Read from the installed `expo` package so the version ranges match the project's SDK.
 *
 * @returns the map, or `null` when the `expo` package is not installed or ships no map.
 */
export async function loadBundledNativeModulesAsync(
  projectRoot: string
): Promise<Record<string, string> | null> {
  const expoRoot = await resolvePackageRootAsync(projectRoot, 'expo');
  if (!expoRoot) {
    return null;
  }
  return await readJsonFileAsync<Record<string, string>>(
    path.join(expoRoot, BUNDLED_NATIVE_MODULES_FILE)
  );
}
