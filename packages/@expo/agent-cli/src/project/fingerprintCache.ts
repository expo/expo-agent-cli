// @ref llp/0023-fingerprint-caching.rfc.md §The decision — no fingerprint outlives its process.

import fs from 'fs';
import path from 'path';

import { readJsonFileSync, resolvePackageRootSync } from './nodeModules';

/**
 * The version of the `@expo/fingerprint` the project resolves.
 *
 * Read off the package rather than by running it: the CLI has no `--version` [observed — its
 * `package.json` `bin` is one entry with no version command].
 *
 * **Two lookups, because one directory is not where every install puts it** [F111, wave 27]:
 *
 *  1. **A hoisted workspace** puts the package in an ancestor's `node_modules`.
 *     {@link resolvePackageRootAsync} is that walk.
 *  2. **pnpm's isolated store** puts it in no ancestor at all: it is a transitive dependency of
 *     `expo`, reachable only beside `expo` in the virtual store [observed — 2026-08-28, wave 27: a
 *     pnpm workspace app resolved it at `node_modules/.pnpm/@expo+fingerprint@0.20.10…`]. So the
 *     second rung asks the same walk again, starting from `expo`'s own directory.
 *
 * Both rungs are file lookups rather than `require.resolve`, for the reason
 * {@link resolvePackageRootAsync} states: no project code may be executed to answer this.
 */
export function resolveFingerprintCliVersion(projectRoot: string): string | null {
  const direct = readPackageVersion(projectRoot, FINGERPRINT_PACKAGE_NAME);
  if (direct) {
    return direct;
  }
  const expoRoot = resolvePackageRootSync(projectRoot, 'expo');
  // Through the link rather than to it: under pnpm the project's `node_modules/expo` is a *symlink*
  // into the virtual store, and the walk has to continue from where the package really is or it
  // climbs back through the project and finds nothing.
  return expoRoot ? readPackageVersion(realPathOrSelf(expoRoot), FINGERPRINT_PACKAGE_NAME) : null;
}

/** A directory's real location, or the path itself when it cannot be resolved. */
function realPathOrSelf(directory: string): string {
  try {
    return fs.realpathSync(directory);
  } catch {
    return directory;
  }
}

/** The package whose version decides whether two hashes are comparable. */
const FINGERPRINT_PACKAGE_NAME = '@expo/fingerprint';

/** The `version` of one installed package, resolved from a directory, or null. */
function readPackageVersion(from: string, packageName: string): string | null {
  const packageRoot = resolvePackageRootSync(from, packageName);
  if (!packageRoot) {
    return null;
  }
  const manifest = readJsonFileSync<{ version?: unknown }>(path.join(packageRoot, 'package.json'));
  return typeof manifest?.version === 'string' && manifest.version ? manifest.version : null;
}

/** Delete the fingerprint record that an older version of this CLI left in `.expo/`. */
export function clearFingerprintCache(projectRoot: string): void {
  try {
    fs.rmSync(path.join(projectRoot, '.expo', 'agent-cli-fingerprint.json'), { force: true });
  } catch {
    // Nothing reads the record, so a file that stays is harmless.
  }
}
