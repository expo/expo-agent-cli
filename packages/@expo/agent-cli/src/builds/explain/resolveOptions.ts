// @ref llp/0012-build-explain.rfc.md §What ships
// Argument resolution for `@expo/agent-cli inspect:build-log`. A positional argument
// names a local file when one exists, otherwise it names an EAS build.

import path from 'node:path';

import { buildLogPath } from '../../dev/logFile';
import type { NativePlatform } from '../../plan/types';
import { PROGRAM_PREFIX } from '../../programName';
import { parseArgsOrThrow } from '../../utils/args';
import { fileExistsSync } from '../../utils/dir';
import { CommandError } from '../../utils/errors';
import { DEFAULT_CONTEXT_AFTER, DEFAULT_CONTEXT_BEFORE } from './extract';

export type ExplainSourceOption =
  | { kind: 'file'; path: string }
  | { kind: 'stdin' }
  | { kind: 'eas'; buildId: string }
  | { kind: 'last'; platform: NativePlatform; path: string };

export interface ExplainOptions {
  source: ExplainSourceOption;
  /** The `--ios` / `--android` hint, which narrows the rule table. Null when the caller passed none. */
  platform: NativePlatform | null;
  contextBefore: number;
  contextAfter: number;
  /** Report every match, not only the one the failing phase produced. */
  all: boolean;
  json: boolean;
  followups: boolean;
}

const EXPLAIN_ARGS = {
  '--file': String,
  '--stdin': Boolean,
  '--last': Boolean,
  '--ios': Boolean,
  '--android': Boolean,
  '--context': String,
  '--all': Boolean,
  '--json': Boolean,
  '--no-followups': Boolean,
  '-f': '--file',
  '--platform': String,
  '-p': '--platform',
};

export interface ResolveExplainContext {
  /** Whether stdin is a terminal. Injected so tests can cover both stdin modes. */
  stdinIsTTY: boolean;
  /** Where relative log paths are resolved from. */
  cwd: string;
  /** The project whose build log `--last` reads. Asked only then: other sources need no project. */
  projectRoot: () => string;
}

/**
 * Resolve the arguments of `@expo/agent-cli inspect:build-log`.
 *
 * @throws {CommandError} `BAD_ARGS` for two input sources, multiple positional arguments, `--last` with no
 *   platform, both platform flags, the retired `--platform`, an unusable `--context`, or no input
 *   source at all on a terminal.
 */
export function resolveExplainOptions(
  argv: string[],
  { stdinIsTTY, cwd, projectRoot }: ResolveExplainContext
): ExplainOptions {
  const args = parseArgsOrThrow(EXPLAIN_ARGS, argv, 'inspect:build-log');
  const positional = resolvePositionalSource(args._.map(String), cwd);
  const file = args['--file'];
  const stdin = !!args['--stdin'];
  const last = !!args['--last'];
  const named = [
    file ? `--file ${file}` : null,
    stdin ? '--stdin' : null,
    positional?.kind === 'eas' ? `the build id ${positional.buildId}` : positional?.path,
    last ? '--last' : null,
  ].filter((name): name is string => name != null);
  if (named.length > 1) {
    const sources = named.join(' and ');
    throw new CommandError(
      'BAD_ARGS',
      [
        `${sources[0]!.toUpperCase()}${sources.slice(1)} were passed, and a report is about one log.`,
        `Why: reading two sources would mean either concatenating logs from different builds or silently ignoring one of them, and both produce a report that is about no single run.`,
        `How: pass one of "--file <path>" for a saved log, "--stdin" for what is piped in, an EAS build id, or "--ios --last" / "--android --last" for the last local build dev ran.`,
      ].join('\n')
    );
  }

  const platform = resolvePlatform({
    ios: !!args['--ios'],
    android: !!args['--android'],
    retired: args['--platform'],
  });
  // An explicit source wins over the stdin that a pipe implies.
  const source =
    positional ??
    (last
      ? resolveLastSource(platform, projectRoot)
      : resolveSource({ file, stdin, stdinIsTTY, cwd }));
  const context = resolveContext(args['--context']);

  return {
    source,
    platform,
    contextBefore: context?.before ?? DEFAULT_CONTEXT_BEFORE,
    contextAfter: context?.after ?? DEFAULT_CONTEXT_AFTER,
    all: !!args['--all'],
    json: !!args['--json'],
    followups: !args['--no-followups'],
  };
}

function resolvePositionalSource(
  positional: string[],
  cwd: string
): Extract<ExplainSourceOption, { kind: 'file' | 'eas' }> | null {
  if (positional.length > 1) {
    throw new CommandError(
      'BAD_ARGS',
      `${positional.length} arguments were passed, and inspect:build-log reads one log path or EAS build id. Run "${PROGRAM_PREFIX} inspect:build-log ${positional[0]}".`
    );
  }
  const input = positional[0];
  if (input === undefined) return null;

  const logPath = path.resolve(cwd, input);
  try {
    if (fileExistsSync(logPath)) {
      return { kind: 'file', path: logPath };
    }
  } catch {
    // If the path cannot be statted, keep the EAS build ID fallback.
  }
  const buildId = input.trim();
  return buildId ? { kind: 'eas', buildId } : null;
}

function resolveLastSource(
  platform: NativePlatform | null,
  projectRoot: () => string
): ExplainSourceOption {
  if (!platform) {
    const error = new CommandError(
      'BAD_ARGS',
      `--last needs the platform whose last build to read: --ios or --android. dev keeps one build log per platform.`
    );
    error.suggestedCommand = `${PROGRAM_PREFIX} inspect:build-log --ios --last`;
    throw error;
  }
  return { kind: 'last', platform, path: buildLogPath(projectRoot(), platform) };
}

/**
 * Which of the local sources this run reads.
 *
 * With neither flag, a run whose stdin is *not* a terminal is being piped to, so `--stdin` is
 * implied — `eas build:view … | @expo/agent-cli inspect:build-log` is the shape the command is for. A run on
 * a terminal with neither flag has nothing to read and is told so, rather than blocking forever
 * on a stdin nobody is going to write to.
 */
function resolveSource({
  file,
  stdin,
  stdinIsTTY,
  cwd,
}: {
  file?: string;
  stdin: boolean;
  stdinIsTTY: boolean;
  cwd: string;
}): ExplainSourceOption {
  if (file) {
    return { kind: 'file', path: path.resolve(cwd, file) };
  }
  if (stdin || !stdinIsTTY) {
    return { kind: 'stdin' };
  }
  const error = new CommandError(
    'BAD_ARGS',
    [
      `No log to explain: no --file, --stdin, --last or build id was passed, and stdin is a terminal.`,
      `Why: this command reads a build log and reports what failed in it. On a terminal there is nothing being piped in, so waiting on stdin would hang instead of answering.`,
      `How: run "${PROGRAM_PREFIX} inspect:build-log --ios --last" for the last iOS build dev ran here, "${PROGRAM_PREFIX} inspect:build-log --file <path>", pass an EAS build id ("${PROGRAM_PREFIX} inspect:build-log <build-id>"), or pipe a log in: "cat build.log | ${PROGRAM_PREFIX} inspect:build-log".`,
    ].join('\n')
  );
  error.suggestedCommand = `${PROGRAM_PREFIX} inspect:build-log --help`;
  throw error;
}

/** The platform hint, or null. */
function resolvePlatform({
  ios,
  android,
  retired,
}: {
  ios: boolean;
  android: boolean;
  retired?: string;
}): NativePlatform | null {
  if (retired != null) {
    const value = retired.toLowerCase();
    const replacement =
      value === 'ios' || value === 'android' ? `--${value}` : '--ios or --android';
    const error = new CommandError(
      'BAD_ARGS',
      `--platform is not an option of inspect:build-log any more. Why: the platform is --ios or --android, as on dev and smoke. How: pass ${replacement}, or leave the platform out and let the log decide.`
    );
    error.suggestedCommand = `${PROGRAM_PREFIX} inspect:build-log --help`;
    throw error;
  }
  if (ios && android) {
    const error = new CommandError(
      'BAD_ARGS',
      [
        `Both --ios and --android were passed, and a build log is about one platform.`,
        `Why: the platform narrows which failures the report looks for, so two platforms would narrow it to nothing.`,
        `How: pass only the platform the build ran on, --ios or --android.`,
      ].join('\n')
    );
    error.suggestedCommand = `${PROGRAM_PREFIX} inspect:build-log --help`;
    throw error;
  }
  return ios ? 'ios' : android ? 'android' : null;
}

/**
 * How many lines of context to report, from `--context <n>` or `--context <before>:<after>`.
 *
 * One number sets both. The default is asymmetric (8 before, 20 after) because a compiler puts
 * its detail under its diagnostic, and the two-part form is how a caller keeps that asymmetry
 * while changing the size.
 */
function resolveContext(value?: string): { before: number; after: number } | null {
  if (value == null) {
    return null;
  }
  const parts = value.split(':');
  if (parts.length > 2) {
    throw badContext(value);
  }
  const numbers = parts.map((part) => {
    if (!/^\d+$/.test(part.trim())) {
      throw badContext(value);
    }
    return Number(part.trim());
  });
  const before = numbers[0]!;
  return { before, after: numbers[1] ?? before };
}

function badContext(value: string): CommandError {
  return new CommandError(
    'BAD_ARGS',
    [
      `--context ${value} is not a line count.`,
      `Why: the value says how many lines around the match to report, so it has to be a whole number of lines, or two of them separated by a colon.`,
      `How: pass "--context 12" for twelve lines each side, or "--context 8:20" for eight before and twenty after.`,
    ].join('\n')
  );
}
