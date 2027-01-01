// @ref llp/0010-agent-conventions.rfc.md §The project says what is installed
// What the package manager did in an install. The exit code of `expo install` does not show it.
import { createForProject, NPM_LOCK_FILE } from '@expo/package-manager';
import fs from 'fs';
import path from 'path';

/**
 * The files that each package manager writes at the end of an install, and never in one that fails.
 * It writes them also when nothing changed, except Yarn 2 and later. A manager that is not here, such
 * as nub, does not show that it completed.
 */
const LAST_FILES: Record<string, string[]> = {
  npm: ['node_modules/.package-lock.json'],
  pnpm: ['node_modules/.modules.yaml'],
  yarn: ['node_modules/.yarn-integrity', 'node_modules/.yarn-state.yml'],
  bun: ['package.json'],
};

/** The package manager that an install uses, and when it last wrote its files. */
export interface ManagerFiles {
  manager: string;
  writeTimes: Map<string, number | undefined>;
}

/** What the package manager did since {@link readManagerFilesSync}. */
export interface ManagerRun {
  /** It completed at least one install. */
  isCompleted: boolean;
  /** The package-lock.json that npm wrote. */
  npmLockfile: string | undefined;
}

/** @param expoArgs the arguments of `expo install`, where a flag can select another manager. */
export function readManagerFilesSync(projectRoot: string, expoArgs: string[]): ManagerFiles {
  const manager = createForProject(projectRoot, {
    npm: expoArgs.includes('--npm'),
    yarn: expoArgs.includes('--yarn'),
    pnpm: expoArgs.includes('--pnpm'),
    bun: expoArgs.includes('--bun'),
  }).name;
  return { manager, writeTimes: readWriteTimes(projectRoot, manager) };
}

export function readManagerRunSync(projectRoot: string, before: ManagerFiles): ManagerRun {
  const written = [...readWriteTimes(projectRoot, before.manager)]
    // Yarn 1 deletes its file at the start of an install.
    .filter(([file, time]) => time != null && time !== before.writeTimes.get(file))
    .map(([file]) => file);
  const npmLockfile = written.find((file) => path.basename(file) === NPM_LOCK_FILE);
  return { isCompleted: written.some((file) => file !== npmLockfile), npmLockfile };
}

/** The files are in the project or in a folder above it. */
function readWriteTimes(projectRoot: string, manager: string): Map<string, number | undefined> {
  const times = new Map<string, number | undefined>();
  const names = [...(LAST_FILES[manager] ?? []), ...(manager === 'npm' ? [NPM_LOCK_FILE] : [])];
  for (let dir = projectRoot; ; dir = path.dirname(dir)) {
    for (const name of names) {
      const file = path.join(dir, name);
      times.set(file, fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs);
    }
    if (path.dirname(dir) === dir) {
      return times;
    }
  }
}
