// @ref llp/0011-impact-and-freshness.rfc.md §What an installed package needs
import fs from 'fs';
import path from 'path';

import { requireAutolinking } from '../utils/autolinking';
import { readJsonFileAsync, resolvePackageRootAsync } from './nodeModules';

/** The fields of an installed package that say what it needs. */
export interface PackageManifest {
  version?: string;
  homepage?: unknown;
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
}

/** The peers that a package cannot work without. */
export function requiredPeersOf(manifest: PackageManifest | null): string[] {
  return Object.keys(manifest?.peerDependencies ?? {}).filter(
    (name) => !manifest?.peerDependenciesMeta?.[name]?.optional
  );
}

/**
 * The given packages and all packages below them: what autolinking follows. A peer that package.json
 * lists belongs to the project, and not to the package that requires it.
 *
 * @param listed the packages that package.json lists.
 */
export async function readPackageTreeAsync(
  projectRoot: string,
  packageNames: string[],
  listed: string[]
): Promise<Set<string>> {
  const names = new Set<string>();
  const visited = new Set<string>();
  const visitAsync = async (folder: string, name: string): Promise<void> => {
    const link = await resolvePackageRootAsync(folder, name);
    if (!link) return;
    names.add(name);
    // pnpm links a package next to its own dependencies, so the walk goes on from the target.
    const target = await fs.promises.realpath(link);
    if (visited.has(target)) return;
    visited.add(target);
    const manifest = await readJsonFileAsync<PackageManifest>(path.join(target, 'package.json'));
    const below = [
      ...Object.keys(manifest?.dependencies ?? {}),
      ...requiredPeersOf(manifest).filter((peer) => !listed.includes(peer)),
    ];
    await Promise.all(below.map((child) => visitAsync(target, child)));
  };
  await Promise.all(packageNames.map((name) => visitAsync(projectRoot, name)));
  return names;
}

export const NATIVE_PLATFORMS = ['ios', 'android'] as const;

/** The native modules that the app links, by name, with the platforms that link each one. */
export type LinkedModules = Map<string, (typeof NATIVE_PLATFORMS)[number][]>;

/**
 * Read the native modules from the autolinking of the project. It does not list `react-native`.
 *
 * @returns null when the SDK does not export the autolinking, as before SDK 54.
 */
export async function readLinkedModulesAsync(projectRoot: string): Promise<LinkedModules | null> {
  try {
    const autolinking = requireAutolinking(projectRoot);
    const linker = autolinking.makeCachedDependenciesLinker({ projectRoot });
    const linked: LinkedModules = new Map();
    for (const platform of NATIVE_PLATFORMS) {
      const found = await autolinking.scanDependencyResolutionsForPlatform!(linker, platform);
      for (const name of Object.keys(found).filter((name) => found[name])) {
        linked.set(name, [...(linked.get(name) ?? []), platform]);
      }
    }
    return linked;
  } catch {
    return null;
  }
}
