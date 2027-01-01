// @ref llp/0004-smart-start-and-project-state.rfc.md
// Detecting native code from files on disk, for the Expo Go check, and for the post-install impact
// classifier when the SDK does not export its autolinking. Autolinking gives a more precise answer,
// but it runs project code; these signals only need the files of the package.
import fs from 'fs';
import path from 'path';

import { directoryExistsAsync, fileExistsAsync } from '../utils/dir';
import { spawnCaptureAsync } from '../utils/spawnCapture';
import { readJsonFileAsync } from './nodeModules';

/** What a package's own files say about the native surface it adds. */
export interface PackageNativeSignals {
  /** An `ios/` directory. */
  ios: boolean;
  /** An `android/` directory. */
  android: boolean;
  /** An `expo-module.config.json` for a native platform, so autolinking links an Expo module. */
  expoModuleConfig: boolean;
  /** A `*.podspec`, how a React Native library ships iOS code without an `ios/` directory. */
  podspec: boolean;
  /** An `app.plugin.js`, the entry point convention for a config plugin. */
  appPlugin: boolean;
}

const EMPTY_SIGNALS: PackageNativeSignals = {
  ios: false,
  android: false,
  expoModuleConfig: false,
  podspec: false,
  appPlugin: false,
};

/** Read the native-code signals of an installed package from its top-level entries. */
export async function inspectPackageAsync(packageRoot: string): Promise<PackageNativeSignals> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(packageRoot, { withFileTypes: true });
  } catch {
    return { ...EMPTY_SIGNALS };
  }

  const signals = { ...EMPTY_SIGNALS };
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (entry.name === 'ios') signals.ios = true;
      if (entry.name === 'android') signals.android = true;
    } else {
      if (entry.name === 'expo-module.config.json') {
        signals.expoModuleConfig = await namesNativePlatformAsync(
          path.join(packageRoot, entry.name)
        );
      }
      if (entry.name === 'app.plugin.js') signals.appPlugin = true;
      if (entry.name.endsWith('.podspec')) signals.podspec = true;
    }
  }
  return signals;
}

/** A config that names no platform at all is taken as native. */
async function namesNativePlatformAsync(configPath: string): Promise<boolean> {
  const config = await readJsonFileAsync<{ platforms?: string[] }>(configPath);
  return config?.platforms?.some((name) => name !== 'web' && name !== 'devtools') ?? true;
}

/** Whether the package adds native code that a prebuilt runtime cannot contain. */
export function hasNativeCode(signals: PackageNativeSignals): boolean {
  return signals.ios || signals.android || signals.expoModuleConfig || signals.podspec;
}

/** One phrase per native-code signal, for the `reasons` of a report. */
export function describeNativeCode(signals: PackageNativeSignals): string[] {
  const reasons: string[] = [];
  if (signals.ios) reasons.push('ships an ios/ directory');
  if (signals.android) reasons.push('ships an android/ directory');
  if (signals.expoModuleConfig) reasons.push('ships an expo-module.config.json');
  if (signals.podspec) reasons.push('ships a podspec');
  return reasons;
}

/** Autolinking's default local-modules directory (`expo.autolinking.nativeModulesDir`). */
export const LOCAL_MODULES_DIR = 'modules';

/**
 * Native projects **checked into the repository**, i.e. bare rather than CNG.
 *
 * Directory existence is not enough: `expo prebuild` writes `ios/` and `android/` that the
 * template `.gitignore` ignores. Those dirs are regenerable and do not mean the app has native
 * code Expo Go lacks. Fingerprint's project workflow uses the same rule — present and not
 * gitignored is `generic`, gitignored or missing is `managed` — without importing it
 * (llp/0001 process boundary).
 *
 * `.gitignore` is read first for the template patterns (`/ios`, `/android`). When those
 * match, `git check-ignore` decides whether the dir is tracked anyway (`git add -f`).
 * A tracked file is not ignored even if `.gitignore` names it.
 */
export async function readProjectNativeDirsAsync(
  projectRoot: string
): Promise<{ ios: boolean; android: boolean }> {
  const [ios, android] = await Promise.all([
    isCheckedInNativeDirAsync(projectRoot, 'ios'),
    isCheckedInNativeDirAsync(projectRoot, 'android'),
  ]);
  return { ios, android };
}

/**
 * The project's local modules, which autolinking links ahead of `node_modules`: the packages in the
 * directory that `nativeModulesDir` names, or in `./modules` when that directory does not exist. The
 * directory itself is the module when it is a package. `create-expo-module --local` writes no
 * `package.json`, so the directory name is the module name.
 */
export async function listLocalModulePackagesAsync(
  projectRoot: string
): Promise<{ name: string; root: string }[]> {
  const project = await readJsonFileAsync<{
    expo?: { autolinking?: { nativeModulesDir?: string } };
  }>(path.join(projectRoot, 'package.json'));
  const named = project?.expo?.autolinking?.nativeModulesDir;
  const modulesRoot =
    named && (await directoryExistsAsync(path.resolve(projectRoot, named)))
      ? path.resolve(projectRoot, named)
      : path.join(projectRoot, LOCAL_MODULES_DIR);
  const ownName = await readPackageNameAsync(modulesRoot);
  if (ownName) {
    return [{ name: ownName, root: modulesRoot }];
  }
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(modulesRoot, { withFileTypes: true });
  } catch {
    return [];
  }

  const packages: { name: string; root: string }[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    const root = path.join(modulesRoot, entry.name);
    const name =
      (await readPackageNameAsync(root)) ??
      ((await fileExistsAsync(path.join(root, 'expo-module.config.json')))
        ? entry.name.toLowerCase()
        : null);
    if (name) {
      packages.push({ name, root });
    }
  }
  return packages;
}

async function readPackageNameAsync(root: string): Promise<string | null> {
  const manifest = await readJsonFileAsync<{ name?: string }>(path.join(root, 'package.json'));
  return manifest?.name || null;
}

/**
 * Whether a `.gitignore` body ignores a native directory at the project root.
 *
 * Only the patterns Expo's template writes (`/ios`, `/android`, and the unanchored forms).
 * Nested or negated rules belong to `git check-ignore`.
 */
export function gitignoreIgnoresNativeDir(contents: string, dirName: 'ios' | 'android'): boolean {
  const matches = new Set([dirName, `${dirName}/`, `/${dirName}`, `/${dirName}/`]);
  for (const raw of contents.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('!')) {
      continue;
    }
    if (matches.has(line)) {
      return true;
    }
  }
  return false;
}

async function isCheckedInNativeDirAsync(
  projectRoot: string,
  dirName: 'ios' | 'android'
): Promise<boolean> {
  if (!(await directoryExistsAsync(path.join(projectRoot, dirName)))) {
    return false;
  }

  let gitignored = false;
  try {
    const gitignore = await fs.promises.readFile(path.join(projectRoot, '.gitignore'), 'utf8');
    gitignored = gitignoreIgnoresNativeDir(gitignore, dirName);
  } catch {
    // No .gitignore, or unreadable.
  }

  if (!gitignored) {
    return true;
  }

  // The template gitignore would hide this. Ask git whether the dir is tracked anyway
  // (`git add -f`), but only when this project is inside a work tree. Spawning git from
  // a temp directory with no `.git` is a hang on some Windows runners.
  if (!(await hasGitDirAsync(projectRoot))) {
    return false;
  }
  return (await gitCheckIgnoreAsync(projectRoot, dirName)) === 'tracked';
}

async function hasGitDirAsync(start: string): Promise<boolean> {
  for (let dir = start; ; dir = path.dirname(dir)) {
    try {
      await fs.promises.access(path.join(dir, '.git'));
      return true;
    } catch {
      // Keep walking.
    }
    if (path.dirname(dir) === dir) {
      return false;
    }
  }
}

/**
 * `git check-ignore -q <dir>` from the project root.
 *
 * Exit 0 is ignored (untracked prebuild output). Exit 1 is not ignored, including a file
 * that is tracked despite matching `.gitignore`. Anything else — no git, not a repo — is
 * unknown, and a gitignored directory is treated as CNG.
 */
async function gitCheckIgnoreAsync(
  projectRoot: string,
  dirName: 'ios' | 'android'
): Promise<'ignored' | 'tracked' | 'unknown'> {
  try {
    const result = await spawnCaptureAsync('git', ['check-ignore', '-q', dirName], {
      cwd: projectRoot,
      timeoutMs: 3_000,
    });
    if (result.spawnError || result.exitCode == null) {
      return 'unknown';
    }
    if (result.exitCode === 0) {
      return 'ignored';
    }
    if (result.exitCode === 1) {
      return 'tracked';
    }
    return 'unknown';
  } catch {
    return 'unknown';
  }
}
