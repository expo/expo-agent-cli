// @ref llp/0010-agent-conventions.rfc.md §A failed install leaves package.json as it was
// `@expo/package-manager` writes the new ranges to package.json and then runs `npm install`. It does
// so only for npm, and it does not undo the ranges when npm fails. Delete this file when the
// package manager of the oldest supported SDK does.

import fs from 'fs';
import path from 'path';
import { isDeepStrictEqual } from 'util';

import {
  parsePackageName,
  readJsonFileSync,
  type ProjectPackageJson,
} from '../project/nodeModules';
import { toPosixPath } from '../utils/filePath';
import type { ManagerRun } from './managerFiles';

/** An entry of package.json that npm did not install. */
export interface UninstalledEntry {
  section: 'dependencies' | 'devDependencies';
  name: string;
  range: string;
}

/** package.json before npm runs. */
export interface ManifestState {
  text: string;
  manifest: ProjectPackageJson | null;
}

export function readManifestStateSync(projectRoot: string): ManifestState {
  const file = path.join(projectRoot, 'package.json');
  return { text: fs.readFileSync(file, 'utf8'), manifest: readJsonFileSync(file) };
}

/**
 * Put back each entry of package.json that a run changed and npm did not install.
 *
 * One `expo install` can run npm more than one time: for `expo`, then for the other packages. So the
 * entries that npm installed stay, also when a later run fails.
 *
 * @param packages the specs that the command names. Another install can change package.json at the
 * same time, so only `--fix` and `--check` undo an entry that the command does not name.
 *
 * @returns the entries that were in package.json after the run and are not there now.
 */
export function undoUninstalledEntriesSync(
  projectRoot: string,
  before: ManifestState,
  { isCompleted, npmLockfile }: ManagerRun,
  { packages, expoArgs, exitCode }: { packages: string[]; expoArgs: string[]; exitCode: number }
): UninstalledEntry[] {
  // The exit code alone is not sufficient: the Expo CLI exits 0 when a signal stops it.
  if (isCompleted && exitCode === 0) {
    return [];
  }
  const file = path.join(projectRoot, 'package.json');
  const manifest = readJsonFileSync<ProjectPackageJson>(file);
  const previous = before.manifest;
  // npm can complete an install and write no lockfile. Then nothing shows what it installed.
  const installed = isCompleted
    ? npmLockfile && readLockedManifest(npmLockfile, projectRoot)
    : previous;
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

/** npm's copy of the package.json that it installed. */
function readLockedManifest(lockfile: string, projectRoot: string): ProjectPackageJson | undefined {
  const lock = readJsonFileSync<{ packages?: Record<string, ProjectPackageJson> }>(lockfile);
  return lock?.packages?.[toPosixPath(path.relative(path.dirname(lockfile), projectRoot))];
}
