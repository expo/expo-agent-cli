// @ref llp/0001-agentic-cli-on-expo-cli.rfc.md §Constraints — the project's own compiler is
// driven as a subprocess. Nothing here imports `typescript`, for the same reason nothing imports
// `@expo/cli`: what must run is the version the project pinned, whatever that is.
//
// The split is: `tsc` decides, `@expo/agent-cli` reports. Nothing here re-implements a check.

import path from 'path';
import { stripVTControlCharacters } from 'util';

import {
  declaresExpoSync,
  dependenciesNotInstalledError,
  INSTALL_DEPENDENCIES_COMMAND,
  missingDependenciesSync,
} from '../project/expoApp';
import { PROGRAM_PREFIX } from '../programName';
import { fileExistsSync } from '../utils/dir';
import { CommandError } from '../utils/errors';
import {
  describeProjectBinSearch,
  lookupProjectBin,
  resolveProjectBin,
  type ProjectBinLookup,
} from '../utils/projectBin';
import { shellLine } from '../utils/shellLine';
import { spawnSubprocessAsync } from '../utils/subprocess';
import { assertRouteTypesWereRead, generateTypesAsync } from './generatedTypes';
import { assertNotInterrupted } from './interrupted';
import { parseTscOutput } from './parseTscOutput';
import type { TypeCheckReport } from './types';

/**
 * The arguments the compiler is run with. The check also adds `--listFiles`.
 *
 * `--noEmit` because this is a gate and not a build, and `--pretty false` because the pretty form
 * exists to be read by a person in a terminal: it wraps at the terminal width, colors itself, and
 * draws a code frame under every diagnostic. One line per diagnostic is what a parse wants, and it
 * is what a driving agent wants in its transcript too.
 */
export const TSC_ARGS = ['--noEmit', '--pretty', 'false'];

/** Config files a project type-checks against, in the order `tsc` itself looks for them. */
const TSCONFIG_NAMES = ['tsconfig.json'];

/** Where the compiler came from, so a reader can run the same command by hand. */
export interface TypeScriptCli {
  /** Executable to spawn. */
  command: string;
}

/**
 * The `tsc` this project would run, or null when it has none.
 *
 * The project's own copy, and only that — which in a workspace means an ancestor's `node_modules`
 * as well as this directory's, because that is where the package manager installed what this
 * package declared (`src/utils/projectBin.ts`). There is deliberately no `npx typescript` fallback the
 * way `doctor:check` falls back to `npx expo-doctor`: `expo-doctor` is a tool you run *at* a
 * project and its checks are its own, while a type check is a function of the project's compiler
 * version, its `tsconfig.json` and its `@types` — so a compiler fetched from the registry would
 * answer a question about a project that does not exist.
 */
export function resolveTypeScriptCli(projectRoot: string): TypeScriptCli | null {
  const command = resolveProjectBin(projectRoot, 'tsc');
  return command ? { command } : null;
}

/** The `tsconfig.json` the check would use, or null when the project has none. */
export function resolveTsConfigPath(projectRoot: string): string | null {
  for (const name of TSCONFIG_NAMES) {
    const configPath = path.join(projectRoot, name);
    if (fileExistsSync(configPath)) {
      return configPath;
    }
  }
  return null;
}

/**
 * Run the project's TypeScript compiler and report what it found.
 *
 * Never throws for a type error: an error the compiler found is the answer, not a failure of this
 * command.
 *
 * @throws {CommandError} for a check that has no answer, which says nothing about the code.
 */
export async function runTypeCheckAsync(projectRoot: string): Promise<TypeCheckReport> {
  if (resolveTsConfigPath(projectRoot) == null) {
    return {
      projectRoot,
      checked: false,
      reason: `this project has no tsconfig.json, so the compiler has no set of files to check${createTsConfigAdvice(projectRoot)}`,
      errorCount: 0,
      errors: [],
      durationMs: 0,
    };
  }

  const cli = resolveTypeScriptCli(projectRoot);
  if (!cli) {
    // @ref llp/0010-agent-conventions.rfc.md §The fourth: `typecheck` — one cause, one code.
    const missing = missingDependenciesSync(projectRoot);
    if (missing.length) {
      throw dependenciesNotInstalledError(missing, 'nothing was type-checked');
    }
    throw compilerMissingError(lookupProjectBin(projectRoot, 'tsc'));
  }

  let routeTypes: string[];
  try {
    routeTypes = await generateTypesAsync(cli.command, projectRoot);
  } catch (error) {
    throw error instanceof CommandError ? error : typesNotGeneratedError(cli, error as Error);
  }

  const startedAt = Date.now();
  // Captured, not inherited: this command owns its output, and under `--json` it owns stdout.
  const result = await spawnSubprocessAsync(cli.command, [...TSC_ARGS, '--listFiles'], {
    cwd: projectRoot,
    output: 'capture',
  });
  const durationMs = Date.now() - startedAt;

  assertNotInterrupted(result);
  if (result.spawnError) {
    throw notRunnableError(
      cli,
      `spawning it failed (${result.spawnError.code ?? result.spawnError.message})`
    );
  }

  const raw = stripVTControlCharacters(`${result.stdout}${result.stderr}`);
  const errors = parseTscOutput(raw);

  // A compiler that failed and said nothing a parse could read has not answered the question. That
  // is a tool failure and not a verdict, so it must not become exit 20: an agent would go looking
  // for a type error that was never reported.
  if (errors.length === 0 && result.exitCode !== 0) {
    throw unreadableError(cli, result.exitCode, raw);
  }
  // An error in tsconfig.json, which can have no file name, can be why the types were not read.
  if (!errors.some(({ file }) => file === null || file.endsWith('.json'))) {
    assertRouteTypesWereRead(projectRoot, routeTypes, raw);
  }

  return {
    projectRoot,
    checked: true,
    reason: null,
    errorCount: errors.length,
    errors,
    durationMs,
  };
}

/** How to create the `tsconfig.json` of an Expo app, or nothing for another package. */
function createTsConfigAdvice(projectRoot: string): string {
  // The command writes to the current folder, which is the wrong one at a workspace root.
  if (!declaresExpoSync(projectRoot)) {
    return '';
  }
  // The Expo CLI creates no file while `expo` is not installed.
  const installFirst = missingDependenciesSync(projectRoot).length
    ? `run "${INSTALL_DEPENDENCIES_COMMAND}", then `
    : '';
  return `. To type-check it, ${installFirst}create one with "${PROGRAM_PREFIX} customize tsconfig.json"`;
}

/**
 * The error for a TypeScript project with no compiler to check it with.
 *
 * A **tool** failure and so exit 1, not "nothing to check" and exit 0: the project has a
 * `tsconfig.json`, the question was asked, and no answer was produced.
 *
 * The **How** used to open with "install the project's dependencies", which is a guess about why
 * nothing was found rather than a fact — and the wrong guess in a workspace, where the dependencies
 * are installed and hoisted to a `node_modules` this used to never look in (F113, wave 28). What
 * the search covered is a fact, so it is what the message carries now.
 *
 * @param lookup the search that came back empty, which is what says where it looked.
 */
function compilerMissingError(lookup: ProjectBinLookup): CommandError {
  const error = new CommandError(
    'TYPECHECK_CLI_MISSING',
    [
      `This project is a TypeScript project with no TypeScript compiler installed, so nothing was type-checked.`,
      `Why: it has a tsconfig.json, but ${describeProjectBinSearch('tsc', lookup)} — so no copy of it is installed for this project, in its own node_modules or in a workspace's. Nothing here falls back to a compiler from the registry, because a type check is a function of the version this project pinned, its tsconfig.json and its @types — one fetched from elsewhere would answer a question about a project that does not exist.`,
      `How: add TypeScript to this project with "${PROGRAM_PREFIX} install typescript --dev". If it is already in package.json, then its dependencies have not been installed since — run your package manager's install, at the workspace root when this is a workspace package.`,
    ].join('\n')
  );
  error.suggestedCommand = `${PROGRAM_PREFIX} install typescript --dev`;
  return error;
}

/** The error for route types that could not be generated. */
function typesNotGeneratedError(cli: TypeScriptCli, cause: Error): CommandError {
  const checkWithoutThem = shellLine([cli.command, ...TSC_ARGS]);
  const error = new CommandError(
    'TYPECHECK_TYPES_NOT_GENERATED',
    [
      `The types of this project's routes could not be generated, so nothing was type-checked.`,
      `Why: without current types the compiler can miss a wrong link or report a correct one. The generation stopped with:\n${cause.message}`,
      `How: fix that error, then run this command again. Until then, this checks the code with the route types that are on disk: ${checkWithoutThem}`,
    ].join('\n')
  );
  error.suggestedCommand = checkWithoutThem;
  return error;
}

/** The error for a compiler that is on disk and could not be started. */
function notRunnableError(cli: TypeScriptCli, why: string): CommandError {
  const error = new CommandError(
    'TYPECHECK_CLI_NOT_RUNNABLE',
    [
      `Could not run this project's TypeScript compiler (${cli.command}), so nothing was type-checked.`,
      `Why: ${why}. The file is there, so this is about the machine rather than about the project — a broken install, or a shim that cannot be executed.`,
      `How: reinstall the project's dependencies, then run this command again.`,
    ].join('\n')
  );
  error.suggestedCommand = `${PROGRAM_PREFIX} typecheck`;
  return error;
}

/** How much of an unreadable compiler failure is quoted back. */
const OUTPUT_EXCERPT_LINES = 20;

/** The error for a compiler that failed without reporting a diagnostic. */
function unreadableError(
  cli: TypeScriptCli,
  exitCode: number | null,
  output: string
): CommandError {
  const wholeAnswer = shellLine([cli.command, ...TSC_ARGS]);
  const excerpt = output.trim().split('\n').slice(0, OUTPUT_EXCERPT_LINES).join('\n');
  const error = new CommandError(
    'TYPECHECK_FAILED',
    [
      `The TypeScript compiler exited ${exitCode} without reporting a diagnostic, so this project's types are unknown.`,
      `Why: every failure this command can report is read back out of what the compiler printed, and nothing it printed is a diagnostic. A tsconfig.json the compiler cannot read, or an option it does not have, both end here.`,
      `How: run this in the project to see the whole answer: ${wholeAnswer}${
        excerpt ? `\n\nWhat the compiler printed:\n${excerpt}` : ''
      }`,
    ].join('\n')
  );
  error.suggestedCommand = wholeAnswer;
  return error;
}
