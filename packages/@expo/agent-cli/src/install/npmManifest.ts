// @ref llp/0010-agent-conventions.rfc.md §A failed install leaves package.json as it was
// `@expo/package-manager` writes the new ranges to package.json and then runs `npm install`. It does
// so only for npm, and it does not undo the ranges when npm fails. Delete this file when the
// package manager of the oldest supported SDK does.

import { createForProject, NPM_LOCK_FILE } from '@expo/package-manager';
import fs from 'fs';
import path from 'path';
import { isDeepStrictEqual } from 'util';

import {
  parsePackageName,
  readJsonFileSync,
  type ProjectPackageJson,
} from '../project/nodeModules';
import { toPosixPath } from '../utils/filePath';

/** npm writes this file in `node_modules` when it completes an install. */
const INSTALLED_LOCK_FILE = '.package-lock.json';

/** An entry of package.json that npm did not install. */
export interface UninstalledEntry {
  section: 'dependencies' | 'devDependencies';
  name: string;
  range: string;
}

/** A project before npm runs in it. */
export interface NpmState {
  text: string;
  manifest: ProjectPackageJson | null;
  writeTimes: Map<string, number | undefined>;
}

/** The project before `expo install`, or null when npm does not do the install. */
export function readNpmStateSync(projectRoot: string, expoArgs: string[]): NpmState | null {
  if (!usesNpm(projectRoot, expoArgs)) {
    return null;
  }
  const file = path.join(projectRoot, 'package.json');
  return {
    text: fs.readFileSync(file, 'utf8'),
    manifest: readJsonFileSync(file),
    writeTimes: readWriteTimes(projectRoot),
  };
}

/** @param expoArgs the arguments of `expo install`, where a flag can select another manager. */
export function usesNpm(projectRoot: string, expoArgs: string[]): boolean {
  const manager = createForProject(projectRoot, {
    npm: expoArgs.includes('--npm'),
    yarn: expoArgs.includes('--yarn'),
    pnpm: expoArgs.includes('--pnpm'),
    bun: expoArgs.includes('--bun'),
  });
  return manager.name === 'npm';
}

/**
 * Put back each entry of package.json that a run changed and npm did not install.
 *
 * One `expo install` can run npm more than one time: for `expo`, then for the other packages. So the
 * entries that npm installed stay, also when a later run fails.
 *
 * @param packages the specs that the command names. Another install can change package.json at the
 * same time, so only `--fix` and `--check` undo an entry that the command does not name.
 * @returns the entries that were in package.json and are not there now.
 */
export function undoUninstalledEntriesSync(
  projectRoot: string,
  before: NpmState,
  { packages, expoArgs, exitCode }: { packages: string[]; expoArgs: string[]; exitCode: number }
): UninstalledEntry[] {
  const written = [...readWriteTimes(projectRoot)]
    .filter(([file, time]) => time !== before.writeTimes.get(file))
    .map(([file]) => file);
  const isCompleted = written.some((file) => path.basename(file) === INSTALLED_LOCK_FILE);
  // The exit code alone is not sufficient: the Expo CLI exits 0 when a signal stops it.
  if (isCompleted && exitCode === 0) {
    return [];
  }
  const file = path.join(projectRoot, 'package.json');
  const manifest = readJsonFileSync<ProjectPackageJson>(file);
  const previous = before.manifest;
  // npm can complete an install and write no lockfile. Then nothing shows what it installed.
  const lockfile = written.find((file) => path.basename(file) === NPM_LOCK_FILE);
  const installed = isCompleted ? lockfile && readLockedManifest(lockfile, projectRoot) : previous;
  if (!manifest || !previous || !installed) {
    return [];
  }

  const names = packages.map(parsePackageName);
  const isFix = expoArgs.includes('--fix') || expoArgs.includes('--check');
  const undone = (['dependencies', 'devDependencies'] as const).flatMap((section) =>
    Object.entries(manifest[section] ?? {})
      .filter(
        ([name, range]) =>
          range !== installed[section]?.[name] &&
          // The entry of a file or a URL has no name in the command.
          (names.includes(name) ||
            packages.includes(range) ||
            (isFix && previous[section]?.[name] != null))
      )
      .map(([name, range]) => ({ section, name, range }))
  );
  for (const { section, name } of undone) {
    const ranges = manifest[section]!;
    const range = installed[section]?.[name];
    if (range != null) {
      ranges[name] = range;
    } else {
      delete ranges[name];
    }
    if (!previous[section] && !Object.keys(ranges).length) {
      delete manifest[section];
    }
  }
  if (undone.length) {
    // The old text keeps the format of the project.
    const isSame = isDeepStrictEqual(manifest, previous);
    fs.writeFileSync(file, isSame ? before.text : `${JSON.stringify(manifest, null, 2)}\n`);
  }
  return undone;
}

/** When npm last wrote its files. It selects the project or a folder above it. */
function readWriteTimes(projectRoot: string): Map<string, number | undefined> {
  const times = new Map<string, number | undefined>();
  for (let dir = projectRoot; ; dir = path.dirname(dir)) {
    for (const name of [NPM_LOCK_FILE, path.join('node_modules', INSTALLED_LOCK_FILE)]) {
      const file = path.join(dir, name);
      times.set(file, fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs);
    }
    if (path.dirname(dir) === dir) {
      return times;
    }
  }
}

/** npm's copy of the package.json that it installed. */
function readLockedManifest(lockfile: string, projectRoot: string): ProjectPackageJson | undefined {
  const lock = readJsonFileSync<{ packages?: Record<string, ProjectPackageJson> }>(lockfile);
  return lock?.packages?.[toPosixPath(path.relative(path.dirname(lockfile), projectRoot))];
}
