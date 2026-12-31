// @ref llp/0010-agent-conventions.rfc.md §A failed install leaves package.json as it was
// `expo install` adds packages with `@expo/package-manager`. For npm only, that library writes the
// new ranges to package.json and then runs `npm install`, so a failed run leaves ranges that npm
// did not install, and each later command stops on them.

import { createForProject, NPM_LOCK_FILE, resolveWorkspaceRoot } from '@expo/package-manager';
import fs from 'fs';
import path from 'path';
import semver from 'semver';
import { isDeepStrictEqual } from 'util';

import {
  parsePackageName,
  readJsonFileSync,
  resolvePackageRootSync,
  type ProjectPackageJson,
} from '../project/nodeModules';

type Section = 'dependencies' | 'devDependencies';

/** An entry of package.json that npm did not install. */
export interface UninstalledEntry {
  section: Section;
  name: string;
  range: string;
}

/** What a project declares, and what npm installed for it. */
export interface NpmState {
  text: string;
  manifest: ProjectPackageJson | null;
  /** The ranges of this project in the lockfile. npm copies them from package.json. */
  installed: ProjectPackageJson | null;
  /** When npm wrote the lockfile. */
  lockedAt: number | null;
  /** When npm completed an install. npm then writes this file, also when it writes no lockfile. */
  completedAt: number | null;
}

/**
 * Whether npm does the install.
 *
 * @param expoArgs the arguments of `expo install`, where a flag can select another manager.
 */
function usesNpm(projectRoot: string, expoArgs: string[]): boolean {
  const manager = createForProject(projectRoot, {
    npm: expoArgs.includes('--npm'),
    yarn: expoArgs.includes('--yarn'),
    pnpm: expoArgs.includes('--pnpm'),
    bun: expoArgs.includes('--bun'),
  });
  return manager.name === 'npm';
}

/** The project before `expo install`, or null when npm does not do the install. */
export function readNpmStateSync(projectRoot: string, expoArgs: string[]): NpmState | null {
  return usesNpm(projectRoot, expoArgs) ? readStateSync(projectRoot) : null;
}

/**
 * Put back each entry of package.json that a run changed and npm did not install.
 *
 * One `expo install` can run npm more than one time: for `expo`, then for the other packages. So the
 * entries that npm installed stay, also when a later step fails.
 *
 * Another install can change package.json at the same time, so only the entries that this run can
 * change go back.
 *
 * @param before the project before the run.
 * @param packages the specs that the run installs.
 * @param fixes the run can also change each package that the project declared before it.
 * @returns the entries that were in package.json and are not there now.
 */
export function restoreNpmManifestSync(
  projectRoot: string,
  before: NpmState,
  { packages, fixes, exitCode }: { packages: string[]; fixes: boolean; exitCode: number }
): UninstalledEntry[] {
  const after = readStateSync(projectRoot);
  const { manifest } = after;
  const previous = before.manifest;
  if (!manifest || !previous) {
    return [];
  }
  const names = packages.map(parsePackageName);
  const lockfileChanged = (section: Section, name: string) =>
    before.installed?.[section]?.[name] !== after.installed?.[section]?.[name];
  // The lockfile cannot show each install that npm completed: npm can write no lockfile, and after a
  // good run it can have the package in another section. A signal also gives exit 0.
  const nodeModulesDecide =
    after.completedAt !== before.completedAt &&
    (exitCode === 0 || after.lockedAt === before.lockedAt);
  const undone = listUninstalledEntries(manifest, after.installed).filter(
    ({ section, name, range }) =>
      (previous[section]?.[name] !== range || lockfileChanged(section, name)) &&
      // The entry of a file or a URL has no name in the command.
      (names.includes(name) ||
        packages.includes(range) ||
        (fixes && previous[section]?.[name] != null)) &&
      !(nodeModulesDecide && isInstalled(projectRoot, name, range))
  );
  if (!undone.length) {
    return [];
  }

  for (const { section, name } of undone) {
    const ranges = manifest[section]!;
    // `expo install expo@<version> --fix` can install one version and then fail on a newer one.
    const range = (lockfileChanged(section, name) ? after.installed : previous)?.[section]?.[name];
    if (range != null) {
      ranges[name] = range;
    } else {
      delete ranges[name];
    }
    if (!previous[section] && !Object.keys(ranges).length) {
      delete manifest[section];
    }
  }
  fs.writeFileSync(
    manifestPath(projectRoot),
    // The old text keeps the format of the project.
    isDeepStrictEqual(manifest, previous) ? before.text : `${JSON.stringify(manifest, null, 2)}\n`
  );
  return undone;
}

function listUninstalledEntries(
  manifest: ProjectPackageJson,
  installed: ProjectPackageJson | null
): UninstalledEntry[] {
  return (['dependencies', 'devDependencies'] as const).flatMap((section) =>
    Object.entries(manifest[section] ?? {})
      .filter(([name, range]) => installed?.[section]?.[name] !== range)
      .map(([name, range]) => ({ section, name, range }))
  );
}

/** Whether node_modules has the package, in a version that the range accepts if it is a semver range. */
function isInstalled(projectRoot: string, name: string, range: string): boolean {
  const version = readInstalledVersion(projectRoot, name);
  return (
    version != null &&
    (!semver.validRange(range) || semver.satisfies(version, range, { includePrerelease: true }))
  );
}

/** The version of a package in the node_modules that this project uses. */
function readInstalledVersion(projectRoot: string, name: string): string | null {
  const root = resolvePackageRootSync(projectRoot, name);
  const manifest = root && readJsonFileSync<{ version?: string }>(path.join(root, 'package.json'));
  return (manifest && manifest.version) || null;
}

function readStateSync(projectRoot: string): NpmState {
  const root = resolveWorkspaceRoot(projectRoot) ?? projectRoot;
  const lockfile = path.join(root, NPM_LOCK_FILE);
  const lock = readJsonFileSync<{ packages?: Record<string, ProjectPackageJson> }>(lockfile);
  return {
    installed: lock?.packages?.[path.relative(root, projectRoot).split(path.sep).join('/')] ?? null,
    lockedAt: modifiedAt(lockfile),
    completedAt: modifiedAt(path.join(root, 'node_modules', '.package-lock.json')),
    text: fs.readFileSync(manifestPath(projectRoot), 'utf8'),
    // Read last: another install can write package.json, and a restore must not undo that.
    manifest: readJsonFileSync<ProjectPackageJson>(manifestPath(projectRoot)),
  };
}

function modifiedAt(file: string): number | null {
  return fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? null;
}

function manifestPath(projectRoot: string): string {
  return path.join(projectRoot, 'package.json');
}
