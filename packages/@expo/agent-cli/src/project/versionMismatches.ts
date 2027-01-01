// @ref llp/0004-smart-start-and-project-state.rfc.md §Dependencies not installed
// The installed versions that package.json does not ask for. They stop no command.

import fs from 'fs';
import path from 'path';
import semver from 'semver';

import { canonicalizeExistingPath } from '../utils/dir';
import { INSTALL_DEPENDENCIES_COMMAND } from './expoApp';
import {
  listDependencyNames,
  readJsonFileSync,
  readPnpmWorkspaceMapSync,
  resolvePackageRootSync,
} from './nodeModules';
import type { ProjectPackageJson } from './nodeModules';
import type { VersionMismatch } from './types';

/**
 * The declared packages whose installed version is outside the range in package.json: a merge or a
 * checkout moved the range, and nobody ran an install. Left out are a value that is not a semver
 * range (`workspace:`, `catalog:`, a URL, a tag), a package that an override names, and a package
 * that is linked from a source folder, because an install does not bring the declared version of these.
 */
export function versionMismatchesSync(projectRoot: string): VersionMismatch[] {
  const overridden = overriddenNamesSync(projectRoot);
  if (!overridden) {
    return [];
  }
  const manifest = readJsonFileSync<ProjectPackageJson>(path.join(projectRoot, 'package.json'));
  return listDependencyNames(manifest).flatMap((name) => {
    const packageRoot = overridden.has(name) ? null : resolvePackageRootSync(projectRoot, name);
    if (
      !packageRoot ||
      !canonicalizeExistingPath(packageRoot).split(path.sep).includes('node_modules')
    ) {
      return [];
    }
    const ranges = [
      manifest?.dependencies?.[name],
      manifest?.devDependencies?.[name],
      manifest?.optionalDependencies?.[name],
    ].filter((range) => range != null);
    const installed = readJsonFileSync<{ version?: string }>(
      path.join(packageRoot, 'package.json')
    )?.version;
    return semver.valid(installed) && !ranges.some((range) => mayBeInstalledFrom(range, installed!))
      ? [{ name, range: ranges[0]!, installed: installed! }]
      : [];
  });
}

/**
 * The packages that an override of this project or of a workspace root above it names, or null when
 * one of these package.json files does not parse. Each package manager has its own forms for the key
 * (`dep@^1`, `app>dep`, `**\/dep`) and for the value, so only the names in the key are read: a name too
 * many hides a mismatch, and a name too few asks for an install that changes nothing.
 */
function overriddenNamesSync(projectRoot: string): Set<string> | null {
  const names = new Set<string>();
  const add = (overrides: object | undefined, parent = '') => {
    for (const [key, value] of Object.entries(overrides ?? {})) {
      if (value && typeof value === 'object') {
        add(value, key);
        continue;
      }
      // npm writes the override of a package that has children as `{ "dep": { ".": "1.0.0" } }`.
      const spec = key === '.' ? parent : key;
      spec.match(/(?:@[^/@>]+\/)?[^/@>]+/g)?.forEach((name) => names.add(name));
    }
  };
  for (let dir = projectRoot; ; dir = path.dirname(dir)) {
    const file = path.join(dir, 'package.json');
    const manifest = readJsonFileSync<Record<string, any>>(file);
    if (!manifest && fs.existsSync(file)) {
      return null;
    }
    add(manifest?.overrides);
    add(manifest?.resolutions);
    add(manifest?.pnpm?.overrides);
    add(readPnpmWorkspaceMapSync(dir, 'overrides'));
    if (path.dirname(dir) === dir) {
      return names;
    }
  }
}

/** Whether `range` allows `version`, or is no range to compare it with. */
function mayBeInstalledFrom(range: string, version: string): boolean {
  const parsed = semver.validRange(range, { loose: true });
  // `*` is every version for a package manager, and no prerelease for semver.
  return parsed == null || parsed === '*' || semver.satisfies(version, parsed, { loose: true });
}

/** What does not match and the fix, or null when `node_modules` is what package.json asks for. */
export function describeVersionMismatches([first, ...rest]: VersionMismatch[]): string | null {
  if (!first) return null;
  const others = rest.length
    ? ` (${rest.length} other package${rest.length === 1 ? ' differs' : 's differ'} too)`
    : '';
  return `package.json asks for ${first.name} ${first.range}, and node_modules has ${first.installed}${others}. Run "${INSTALL_DEPENDENCIES_COMMAND}" first to use the declared versions.`;
}
