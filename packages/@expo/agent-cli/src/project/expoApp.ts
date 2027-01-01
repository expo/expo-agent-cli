// @ref llp/0004-smart-start-and-project-state.rfc.md §Not an Expo app
// The second wrong-directory failure, and the one `NO_PROJECT` cannot catch: there *is* a
// package.json here, it is just not an app. Everything in this file reads the disk synchronously,
// because it runs at the top of a command — before the probe, before the plan, before anything is
// spawned — and a command that must not act on this directory must not do work here first.
//
// @ref llp/0004-smart-start-and-project-state.rfc.md §Dependencies not installed
// The third: an app whose dependencies are not installed, which nothing can act on until they are.
import fs from 'fs';
import path from 'path';

import { PROGRAM_PREFIX } from '../programName';
import { CommandError } from '../utils/errors';
import { findUpProjectRootOrAssert } from '../utils/findUp';
import { listDependencyNames, readJsonFileSync, resolvePackageRootSync } from './nodeModules';
import type { ProjectPackageJson } from './nodeModules';
import type { AppState } from './types';

/** The command that creates an app, named on the `Try:` line and in the `How:` sentence. */
const NEW_APP_COMMAND = `${PROGRAM_PREFIX} new my-app`;

/**
 * Whether the package at this root declares `expo` as a dependency.
 *
 * Declared, not installed. A fresh clone has no `node_modules` and is still an Expo app.
 *
 * A `package.json` that does not parse answers `false`, which is not the same as "not an Expo app":
 * see {@link packageJsonErrorSync}.
 */
export function declaresExpoSync(projectRoot: string): boolean {
  const packageJson = readJsonFileSync<ProjectPackageJson>(path.join(projectRoot, 'package.json'));
  return packageJson?.dependencies?.expo != null || packageJson?.devDependencies?.expo != null;
}

/** Why the `package.json` of this root was not read, or null when it parses. */
export function packageJsonErrorSync(projectRoot: string): string | null {
  try {
    JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8'));
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/**
 * Stop a command that acts on the app when this directory holds no app to act on.
 *
 * What / Why / How, per the repo's error style, because all three are things the caller does not
 * know: *what* is wrong is a fact about a file they did not look at, *why* is almost always a
 * command run one directory too high, and *how* has three answers depending on which of those they
 * meant. The `Try:` line names the safe one — creating an app changes nothing that is already here,
 * where adding Expo to this package is exactly the mutation this guard exists to prevent.
 *
 * Exit code: the default `EXIT_ERROR` band, the same as `NO_PROJECT`. The tool did not work,
 * the call was aimed at the wrong directory, and running it again unchanged does the same thing.
 */
export function assertExpoAppSync(projectRoot: string): void {
  if (declaresExpoSync(projectRoot)) {
    return;
  }
  const unreadable = packageJsonErrorSync(projectRoot);
  if (unreadable) {
    throw new CommandError(
      'PACKAGE_JSON_UNREADABLE',
      [
        `The package.json of this project was not read, so nothing ran.`,
        `Why: ${path.join(projectRoot, 'package.json')}: ${unreadable}`,
        `How: correct that file, for example the markers of a merge conflict, and run this command again.`,
      ].join('\n')
    );
  }
  const error = new CommandError(
    'NOT_EXPO_APP',
    [
      `This directory is not an Expo app, so this command has nothing to act on.`,
      `Why: ${path.join(projectRoot, 'package.json')} declares no "expo" dependency, which is what makes a package an Expo app. The likeliest cause is a command run one directory too high — a repository or workspace root above the app.`,
      `How: change to the app's own directory and run this again; create an app here with "${NEW_APP_COMMAND}"; or, if you really mean to add Expo to this package, run "${PROGRAM_PREFIX} install expo" first.`,
    ].join('\n')
  );
  error.suggestedCommand = NEW_APP_COMMAND;
  throw error;
}

/**
 * The project root of an Expo app, or a stop naming which of the two things is missing.
 *
 * The one line a command that acts on the app runs instead of `findUpProjectRootOrAssert`: the
 * walk answers "is there a project here", and this answers "is that project this CLI's subject".
 */
export function findUpExpoAppRootOrAssert(cwd: string): string {
  const projectRoot = findUpProjectRootOrAssert(cwd);
  assertExpoAppSync(projectRoot);
  return projectRoot;
}

/** The bare install: the lockfile's dependencies, for an app whose dependencies are missing. */
export const INSTALL_DEPENDENCIES_COMMAND = `${PROGRAM_PREFIX} install`;

/**
 * The packages that the package.json of an Expo app declares, as dependency or dev dependency, and
 * that do not resolve from the project root or a directory above it, where a workspace hoists them.
 * All of them in a fresh clone or a new git worktree. Some of them after a merge or a checkout that
 * added a package: a config plugin of that package then fails inside the build. Empty for a
 * directory that is not an Expo app.
 */
export function missingDependenciesSync(projectRoot: string): string[] {
  if (!declaresExpoSync(projectRoot)) {
    return [];
  }
  return listDependencyNames(
    readJsonFileSync<ProjectPackageJson>(path.join(projectRoot, 'package.json'))
  ).filter((name) => !isInstalledSync(projectRoot, name));
}

/**
 * A package with its package.json, or a symlink to a folder: a `link:` dependency may point to a
 * folder with no package.json, and pnpm, yarn and bun install it as that symlink.
 */
export function isInstalledSync(projectRoot: string, name: string): boolean {
  if (resolvePackageRootSync(projectRoot, name) != null) {
    return true;
  }
  for (let dir = projectRoot; ; dir = path.dirname(dir)) {
    const entry = path.join(dir, 'node_modules', ...name.split('/'));
    if (
      fs.lstatSync(entry, { throwIfNoEntry: false })?.isSymbolicLink() &&
      fs.statSync(entry, { throwIfNoEntry: false })?.isDirectory()
    ) {
      return true;
    }
    if (path.dirname(dir) === dir) {
      return false;
    }
  }
}

/**
 * Whether there is an app here to act on, read the way the stops above read it, so the probe that
 * describes a directory and the stop that refuses it cannot disagree.
 */
export function readAppStateSync(projectRoot: string): AppState {
  if (!declaresExpoSync(projectRoot)) {
    return packageJsonErrorSync(projectRoot) ? 'package-json-unreadable' : 'not-expo-app';
  }
  return missingDependenciesSync(projectRoot).length ? 'dependencies-not-installed' : 'ready';
}

/**
 * The stop of a command that cannot run until the dependencies are installed.
 *
 * @param missing the packages that do not resolve, from {@link missingDependenciesSync}.
 * @param outcome what did not happen, e.g. "nothing was installed".
 */
export function dependenciesNotInstalledError(missing: string[], outcome: string): CommandError {
  const error = new CommandError(
    'DEPENDENCIES_NOT_INSTALLED',
    [
      `This project's dependencies are not installed, so ${outcome}.`,
      `Why: package.json declares ${describeMissing(missing)}, which no node_modules of this project or a directory above it holds. Every Expo tool reads the SDK, the config plugins and the project's packages from node_modules.`,
      `How: run "${INSTALL_DEPENDENCIES_COMMAND}" with no arguments. It installs the lockfile. Then run this command again.`,
    ].join('\n')
  );
  error.suggestedCommand = INSTALL_DEPENDENCIES_COMMAND;
  return error;
}

/** "expo", or "expo-sqlite and 2 other packages". */
export function describeMissing([first, ...rest]: string[]): string {
  if (!rest.length) return first ?? 'packages';
  return `${first} and ${rest.length} other package${rest.length === 1 ? '' : 's'}`;
}

/**
 * Stop a command that acts on the app while its dependencies are not installed.
 *
 * @ref llp/0004-smart-start-and-project-state.rfc.md §Dependencies not installed
 */
export function assertDependenciesInstalledSync(projectRoot: string): void {
  const missing = missingDependenciesSync(projectRoot);
  if (missing.length) {
    throw dependenciesNotInstalledError(missing, 'nothing ran');
  }
}
