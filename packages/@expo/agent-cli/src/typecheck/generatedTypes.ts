// @ref llp/0010-agent-conventions.rfc.md §The fourth: `typecheck`
// The declarations that the Expo CLI generates for typed routes: `expo-env.d.ts` and
// `.expo/types/router.d.ts`. Git ignores both, so a fresh worktree has neither, and a route added
// while no dev server runs is not in them.

import fs from 'fs';
import path from 'path';

import type { IntrospectedConfig } from '../config/effective';
import { parseIntrospectedConfig } from '../config/introspectAsync';
import { PROGRAM_PREFIX } from '../programName';
import {
  declaresExpoSync,
  dependenciesNotInstalledError,
  missingDependenciesSync,
} from '../project/expoApp';
import { ensureDotExpoProjectDirectoryInitialized } from '../utils/dotExpo';
import { CommandError } from '../utils/errors';
import { spawnExpoAsync } from '../utils/expoCli';
import { spawnSubprocessAsync, type SubprocessResult } from '../utils/subprocess';
import { outputTail } from '../utils/text';
import { assertNotInterrupted } from './interrupted';

const ROUTE_TYPES = '.expo/types/router.d.ts';
const EXPO_ENV = 'expo-env.d.ts';

/**
 * Bring the declarations that the compiler reads up to date, with no write to another file.
 *
 * @param tsc the project's compiler.
 * @returns the file with the route types of each app that has typed routes on.
 * @throws {CommandError} when the project needs another command first.
 * @throws {Error} with the reason, when the declarations could not be generated.
 */
export async function generateTypesAsync(tsc: string, projectRoot: string): Promise<string[]> {
  const named = await findFoldersWithTypesEntryAsync(tsc, projectRoot);
  const routeTypes: string[] = [];
  for (const appRoot of [...new Set([projectRoot, ...named])].filter(declaresExpoSync)) {
    if (await generateAppTypesAsync(appRoot, named.includes(appRoot))) {
      routeTypes.push(path.join(appRoot, ROUTE_TYPES));
    }
  }
  return routeTypes;
}

/**
 * Stop when the compiler did not read the route types: a link to a route that does not exist then
 * passes, and correct route parameters fail. Only the compiler knows, because `tsconfig.json` can
 * also exclude the types.
 *
 * @param output what the compiler printed with `--listFiles`.
 */
export function assertRouteTypesWereRead(
  projectRoot: string,
  routeTypes: string[],
  output: string
): void {
  // Real paths: the compiler can print the project folder as the shell names it, with its links.
  const read = output
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.endsWith(ROUTE_TYPES))
    .map((line) => fs.realpathSync.native(path.resolve(projectRoot, line)));
  if (!routeTypes.every((file) => read.includes(fs.realpathSync.native(file)))) {
    throw typesNotIncludedError();
  }
}

/**
 * The folders whose `.expo` types have an entry in `tsconfig.json`: the project itself, or the apps
 * that the `tsconfig.json` of a workspace root covers. The compiler reads the file, because an entry
 * can be inherited.
 */
async function findFoldersWithTypesEntryAsync(tsc: string, projectRoot: string): Promise<string[]> {
  const result = await spawnSubprocessAsync(tsc, ['--showConfig'], {
    cwd: projectRoot,
    output: 'capture',
  });
  assertNotInterrupted(result);
  let config: { include?: string[]; files?: string[] } = {};
  try {
    config = JSON.parse(result.stdout);
  } catch {
    // The check that follows reports what is wrong with the file.
  }
  return [...(config.include ?? []), ...(config.files ?? [])].flatMap((entry) => {
    const match = /^([^*]*\/)?(?:\*.*\/)?\.expo(?:\/|$)/.exec(entry);
    return match ? path.resolve(projectRoot, match[1] ?? '') : [];
  });
}

/** @returns whether the app has route types now. */
async function generateAppTypesAsync(projectRoot: string, hasEntry: boolean): Promise<boolean> {
  // With no `expo` to run, the package runner would download one of another version.
  const missing = missingDependenciesSync(projectRoot);
  if (missing.includes('expo')) {
    throw dependenciesNotInstalledError(missing, 'nothing was type-checked');
  }

  const configRun = await captureExpoAsync(projectRoot, ['config', '--json']);
  const config = parseIntrospectedConfig(configRun.stdout);
  if (configRun.exitCode !== 0 || !config) {
    if (!hasEntry) {
      return false;
    }
    // A config plugin whose package is missing is the usual cause.
    if (missing.length) {
      throw dependenciesNotInstalledError(missing, 'nothing was type-checked');
    }
    throw new Error(failureOf(configRun));
  }

  if (!config.experiments?.typedRoutes) {
    // The compiler would read the types of the routes that the app had before.
    fs.rmSync(path.join(projectRoot, ROUTE_TYPES), { force: true });
    return false;
  }
  await generateInScratchProjectAsync(projectRoot, config);
  return true;
}

/**
 * `expo customize tsconfig.json` is the documented way to generate the types without a dev server
 * [docs.expo.dev/router/reference/typed-routes, §Type generation]. It also edits `tsconfig.json`
 * and `.gitignore`, so it runs in a scratch project.
 */
async function generateInScratchProjectAsync(
  projectRoot: string,
  config: IntrospectedConfig
): Promise<void> {
  const scratchRoot = fs.mkdtempSync(
    path.join(ensureDotExpoProjectDirectoryInitialized(projectRoot), 'typecheck-')
  );
  try {
    fillScratchProject(scratchRoot, projectRoot, config);
    const generated = await captureExpoAsync(scratchRoot, ['customize', 'tsconfig.json']);
    // The file and not the exit code: the Expo CLI can exit with 0 after an error.
    if (!fs.existsSync(path.join(scratchRoot, ROUTE_TYPES))) {
      throw new Error(failureOf(generated));
    }
    fs.mkdirSync(path.join(projectRoot, path.dirname(ROUTE_TYPES)), { recursive: true });
    fs.renameSync(path.join(scratchRoot, ROUTE_TYPES), path.join(projectRoot, ROUTE_TYPES));
    // Its content is always the same, and a project can have its own copy in git.
    if (!fs.existsSync(path.join(projectRoot, EXPO_ENV))) {
      fs.renameSync(path.join(scratchRoot, EXPO_ENV), path.join(projectRoot, EXPO_ENV));
    }
  } finally {
    // The links first: on Windows, Electron's Node deletes the files behind a junction
    // [github.com/electron/electron/issues/56501].
    for (const entry of fs.readdirSync(scratchRoot, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) {
        fs.unlinkSync(path.join(scratchRoot, entry.name));
      }
    }
    fs.rmSync(scratchRoot, { recursive: true, force: true });
  }
}

/**
 * Make a folder in `.expo` the same project for the type generation: the evaluated app config, and
 * links to the folders, because the Expo CLI reads the names of the route files. It finds the
 * installed packages in the folders above.
 */
function fillScratchProject(
  scratchRoot: string,
  projectRoot: string,
  config: IntrospectedConfig
): void {
  const router = { ...config.extra?.router };
  if (router.root) {
    // An absolute root is not in the scratch project.
    router.root = path.relative(projectRoot, path.resolve(projectRoot, router.root));
  }
  const files = {
    'package.json': {},
    'tsconfig.json': {},
    // No plugins: the config has their result, and they can read files that are not linked.
    'app.json': { expo: { experiments: config.experiments, extra: { router } } },
  };
  for (const [name, contents] of Object.entries(files)) {
    fs.writeFileSync(path.join(scratchRoot, name), JSON.stringify(contents));
  }
  for (const name of fs.readdirSync(projectRoot)) {
    const target = path.join(projectRoot, name);
    if (
      !name.startsWith('.') &&
      name !== 'node_modules' &&
      fs.statSync(target, { throwIfNoEntry: false })?.isDirectory()
    ) {
      // Windows needs no extra permission for a junction. Other platforms ignore the type.
      fs.symlinkSync(target, path.join(scratchRoot, name), 'junction');
    }
  }
}

async function captureExpoAsync(cwd: string, args: string[]): Promise<SubprocessResult> {
  const { result } = await spawnExpoAsync(cwd, args, {
    // An app config can read `CI`, and the types must be the ones that a dev server writes.
    ci: false,
    // Without this, `customize` also installs a missing `typescript` or `@types/react`.
    env: { EXPO_NO_TYPESCRIPT_SETUP: '1' },
  });
  assertNotInterrupted(result);
  return result;
}

/** The error for route types that the compiler does not read. */
function typesNotIncludedError(): CommandError {
  const addEntry = `${PROGRAM_PREFIX} customize tsconfig.json`;
  const error = new CommandError(
    'TYPECHECK_TYPES_NOT_INCLUDED',
    [
      `The compiler did not read the types of this project's routes, so this check has no answer.`,
      `Why: the app config turns typed routes on, but tsconfig.json does not include ".expo/types", or excludes it. Without these types the compiler can miss a wrong link or report correct code.`,
      `How: run "${addEntry}", which adds the types to "include". If "exclude" has ".expo", remove that. Then run this command again.`,
    ].join('\n')
  );
  error.suggestedCommand = addEntry;
  return error;
}

function failureOf({ spawnError, stdout, stderr, exitCode }: SubprocessResult): string {
  return spawnError?.message ?? (outputTail(`${stdout}${stderr}`) || `it exited with ${exitCode}`);
}
