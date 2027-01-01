// @ref llp/0010-agent-conventions.rfc.md §The project says what is installed
import path from 'path';
import { satisfies, validRange } from 'semver';

import { isInstalledSync } from '../project/expoApp';
import {
  isPackageSpec,
  listDependencyNames,
  parsePackageName,
  readJsonFileSync,
  resolvePackageRootSync,
} from '../project/nodeModules';

/** A package that the command names, as the project has it. */
export interface NamedPackage {
  spec: string;
  /** package.json lists the package. */
  isListed: boolean;
  /** The version in node_modules. Null: the package does not resolve. */
  version: string | null;
}

/**
 * The state of each package that the command names. A file, a URL or a repository is not here.
 */
export function readNamedPackagesSync(projectRoot: string, specs: string[]): NamedPackage[] {
  const listed = listDependencyNames(readJsonFileSync(path.join(projectRoot, 'package.json')));
  return specs.filter(isPackageSpec).map((spec) => {
    const name = parsePackageName(spec);
    return {
      spec,
      isListed: listed.includes(name),
      version: isInstalledSync(projectRoot, name)
        ? readVersion(resolvePackageRootSync(projectRoot, name))
        : null,
    };
  });
}

function readVersion(root: string | null): string {
  const manifest = root && readJsonFileSync<{ version?: string }>(path.join(root, 'package.json'));
  return (manifest && manifest.version) || 'unknown';
}

/** Whether a version is in the range of a spec. A spec with a tag or no range accepts each version. */
export function isRequestedVersion({ spec, version }: NamedPackage): boolean {
  const range = spec.slice(parsePackageName(spec).length + 1);
  return (
    version != null &&
    (!validRange(range) || satisfies(version, range, { includePrerelease: true }))
  );
}
