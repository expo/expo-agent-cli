// @ref llp/0010-agent-conventions.rfc.md §A failed install leaves package.json as it was
// `@expo/package-manager` writes the new ranges to package.json and then runs `npm install`. It does
// so only for npm, and it does not undo the ranges when npm fails. Delete this file when the
// package manager of the oldest supported SDK does.

import { createForProject, NPM_LOCK_FILE, resolveWorkspaceRoot } from '@expo/package-manager';
import fs from 'fs';
import path from 'path';
import { isDeepStrictEqual } from 'util';

import {
  parsePackageName,
  readJsonFileSync,
  type ProjectPackageJson,
} from '../project/nodeModules';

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
  completedAt: number | undefined;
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
    completedAt: readCompletedAt(projectRoot),
  };
}

/** @param expoArgs the arguments of `expo install`, where a flag can select another manager. */
function usesNpm(projectRoot: string, expoArgs: string[]): boolean {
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
 * @param packages the specs that the command names. Another install can add its own packages to
 * package.json at the same time, and these stay.
 * @returns the entries that were in package.json and are not there now.
 */
export function undoUninstalledEntriesSync(
  projectRoot: string,
  before: NpmState,
  { packages, exitCode }: { packages: string[]; exitCode: number }
): UninstalledEntry[] {
  const completed = readCompletedAt(projectRoot) !== before.completedAt;
  // The exit code alone is not sufficient: the Expo CLI exits 0 when a signal stops it.
  if (completed && exitCode === 0) {
    return [];
  }
  const file = path.join(projectRoot, 'package.json');
  const manifest = readJsonFileSync<ProjectPackageJson>(file);
  const previous = before.manifest;
  const installed = completed ? readLockedManifest(projectRoot) : previous;
  if (!manifest || !previous || !installed) {
    return [];
  }

  const names = packages.map(parsePackageName);
  const undone = (['dependencies', 'devDependencies'] as const).flatMap((section) =>
    Object.entries(manifest[section] ?? {})
      .filter(
        ([name, range]) =>
          range !== installed[section]?.[name] &&
          // The entry of a file or a URL has no name in the command.
          (names.includes(name) || packages.includes(range) || previous[section]?.[name] != null)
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

/** When npm completed an install. npm writes this file then, also when it writes no lockfile. */
function readCompletedAt(projectRoot: string): number | undefined {
  const root = resolveWorkspaceRoot(projectRoot) ?? projectRoot;
  const file = path.join(root, 'node_modules', '.package-lock.json');
  return fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs;
}

/** The package.json of the last install that npm completed. npm keeps a copy in the lockfile. */
function readLockedManifest(projectRoot: string): ProjectPackageJson | undefined {
  const root = resolveWorkspaceRoot(projectRoot) ?? projectRoot;
  const lock = readJsonFileSync<{ packages?: Record<string, ProjectPackageJson> }>(
    path.join(root, NPM_LOCK_FILE)
  );
  return lock?.packages?.[path.relative(root, projectRoot).split(path.sep).join('/')];
}
