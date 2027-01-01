// @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization
// One file per project, replaced by each run: one detached dev server per project. A name with the
// port could not be found by `dev:logs` before the port was known.

import fs from 'fs';
import path from 'path';
import { stripVTControlCharacters } from 'util';

import { EXIT_NEEDS_HUMAN } from '../exitCodes';
import * as Log from '../log';
import type { NativePlatform } from '../plan/types';
import { PROGRAM_PREFIX } from '../programName';
import { CommandError } from '../utils/errors';
import type { SubprocessOutput } from '../utils/subprocess';

const DEV_LOGS_DIR = path.join('.expo', 'dev', 'logs');

const DETACHED_LOG_NAME = 'dev-detached.log';

export function detachedLogPath(projectRoot: string): string {
  return path.join(projectRoot, DEV_LOGS_DIR, DETACHED_LOG_NAME);
}

// @ref llp/0012-build-explain.rfc.md §What ships
export function buildLogPath(projectRoot: string, platform: NativePlatform): string {
  return path.join(projectRoot, DEV_LOGS_DIR, `build-${platform}.log`);
}

/** For a build whose log `inspect:build-log --last` cannot read, so an older log does not stand in. */
export function removeBuildLog(projectRoot: string, platform: NativePlatform): void {
  const logFile = buildLogPath(projectRoot, platform);
  try {
    fs.rmSync(logFile, { force: true });
  } catch {
    const name = platform === 'ios' ? 'iOS' : 'Android';
    Log.warn(`Could not remove the previous ${name} build log at ${logFile}. It may be stale.`);
  }
}

/** The log file for a local build step, or none when its output goes to a terminal. */
export function prepareBuildLog(
  projectRoot: string,
  platform: NativePlatform | null,
  output: SubprocessOutput
): string | undefined {
  if (!platform) return undefined;
  if (output === 'inherit') {
    removeBuildLog(projectRoot, platform);
    return undefined;
  }
  return buildLogPath(projectRoot, platform);
}

/** Before a wait, which can last a whole native build. @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization */
export function printDetachedLogPath(projectRoot: string): void {
  Log.progress(`Log: ${detachedLogPath(projectRoot)} (read it with "${PROGRAM_PREFIX} dev:logs")`);
}

/** Names a `--detach` child's own log to that child. */
const OWN_LOG_ENV = '__EXPO_AGENT_CLI_DETACHED_LOG';

/**
 * The files of one run: an own log, or the link a claim makes from it (`dev-detached.<pid>.log`, with
 * `.link` or not), and the error a run ended with (`dev-error.<pid>.json`).
 */
const RUN_FILE_NAME = /^(dev-detached\.\d+\.log(\.link)?|dev-error\.\d+\.json)$/;

/** A run file this old has no reader: no `--detach` parent waits for its child for a day. */
const LEFTOVER_FILE_AGE_MS = 24 * 60 * 60 * 1000;

/** The error that the run with `pid` ended with. Written and read by `./runError`. */
export function runErrorPath(projectRoot: string, pid: number): string {
  return path.join(projectRoot, DEV_LOGS_DIR, `dev-error.${pid}.json`);
}

/**
 * Line 1 of a detached child's log, printed by `devAsync` before anything else.
 *
 * @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization
 * Only line 1 is read, so output written after it cannot fake it.
 */
export function detachedPidLine(pid: number): string {
  return `Detached dev run, pid ${pid}.`;
}

const PID_LINE = /^Detached dev run, pid (\d+)\.$/;

/** The pid line 1 of the child's log names, or null. */
export function parseDetachedChildPid(lines: readonly string[]): number | null {
  const match = PID_LINE.exec(lines[0]?.trim() ?? '');
  return match ? Number(match[1]) : null;
}

/** The project's log when the run with `pid` writes to it, or null, as for a run in a terminal. */
export function runLogFileSync(projectRoot: string, pid: number | null): string | null {
  const log = readDetachedLogSync(projectRoot, Number.MAX_SAFE_INTEGER);
  return log && pid != null && parseDetachedChildPid(log.lines) === pid ? log.logFile : null;
}

/**
 * Open a `--detach` child's own log, beside the project's log. The child writes this one file for
 * its whole life, so two starts in one instant never write one file, and the parent that spawned
 * the child reads `logFile` and no other log. The child's run makes it the project's log too
 * ({@link claimDetachedLog}). The caller closes `fd` once the child owns it, spawns the child with
 * `env`, and calls {@link releaseOwnLogSync} at its end.
 */
export function openDetachedLogSync(projectRoot: string): {
  logFile: string;
  fd: number;
  env: Record<string, string>;
} {
  const projectLog = detachedLogPath(projectRoot);
  const logFile = projectLog.replace(/\.log$/, `.${process.pid}.log`);
  try {
    fs.mkdirSync(path.dirname(projectLog), { recursive: true });
    removeLeftoverRunFilesSync(projectRoot);
    return { logFile, fd: fs.openSync(logFile, 'w'), env: { [OWN_LOG_ENV]: logFile } };
  } catch (error) {
    throw logsUnwritableError(path.dirname(projectLog), error);
  }
}

function logsUnwritableError(directory: string, cause: unknown): CommandError {
  const { code, message } = cause as NodeJS.ErrnoException;
  const error = new CommandError(
    'DEV_LOGS_UNWRITABLE',
    [
      `The directory ${directory} cannot be written (${code ?? message}), so no dev run started.`,
      'Why: a detached dev run writes its log there, and its log is its only output.',
      'How: let this command write to that directory, then run it again.',
    ].join('\n')
  );
  error.exitCode = EXIT_NEEDS_HUMAN;
  error.data = { reason: 'unwritable' };
  return error;
}

/**
 * An own log stays when its parent was killed, or when a failure report names it. A run error stays
 * when no command waited for the run.
 */
export function removeLeftoverRunFilesSync(projectRoot: string): void {
  const dir = path.join(projectRoot, DEV_LOGS_DIR);
  for (const name of fs.readdirSync(dir)) {
    if (!RUN_FILE_NAME.test(name)) continue;
    const file = path.join(dir, name);
    try {
      if (Date.now() - fs.statSync(file).mtimeMs > LEFTOVER_FILE_AGE_MS) fs.rmSync(file);
    } catch {
      // Another start removed it.
    }
  }
}

/**
 * In a `--detach` child: make the project's log a second name of this run's own log. A run calls it
 * once it holds the lock's address, so a run that waits for another run, or stops on it, never
 * touches that run's log. The own log keeps its path, so the parent reads one file before and after.
 *
 * @param env the child's environment, as its parent spawned it.
 * @ref llp/0004-smart-start-and-project-state.rfc.md §Dev-server lock — a run that plans.
 */
export function claimDetachedLog(projectRoot: string, env: NodeJS.ProcessEnv = process.env): void {
  const ownLog = env[OWN_LOG_ENV];
  if (!ownLog) return;
  delete env[OWN_LOG_ENV];
  // A link beside the own log, moved over the project's log: a reader finds the old log or this one.
  const link = `${ownLog}.link`;
  try {
    fs.rmSync(link, { force: true });
    fs.linkSync(ownLog, link);
    fs.renameSync(link, detachedLogPath(projectRoot));
  } catch {
    // The run goes on, and its parent reads the own log.
    try {
      fs.rmSync(link, { force: true });
    } catch {
      // A leftover link is removed with the leftover own logs.
    }
  }
}

/**
 * For a run that names its dev server: an earlier run's log goes, so the project's log is the log
 * of the run that holds the lock. A run in a terminal has none.
 */
export function removeOlderLogSync(projectRoot: string): void {
  if (runLogFileSync(projectRoot, process.pid) != null) return;
  try {
    fs.rmSync(detachedLogPath(projectRoot), { force: true });
  } catch {
    // The run goes on.
  }
}

/**
 * At the end of a parent whose child named its run: remove the own log's name. It stays when the
 * project's log is another file, which is a claim that failed: the own log is then the one name of
 * the child's log.
 */
export function releaseOwnLogSync(projectRoot: string, ownLog: string): void {
  try {
    const own = fs.statSync(ownLog, { bigint: true });
    const project = fs.statSync(detachedLogPath(projectRoot), { bigint: true });
    if (own.ino === project.ino && own.dev === project.dev) fs.rmSync(ownLog);
  } catch {
    // No own log, or no project log: nothing to remove.
  }
}

interface DetachedLogRead {
  logFile: string;
  /** ANSI stripped, oldest first. */
  lines: string[];
  totalLines: number;
  truncated: boolean;
}

/** Null when the project has no log. Strips escape codes: Metro's colours and cursor moves. */
export function readDetachedLogSync(projectRoot: string, tail: number): DetachedLogRead | null {
  return readLogFileSync(detachedLogPath(projectRoot), tail);
}

/** {@link readDetachedLogSync} for one file: a child's own log, for the parent that spawned it. */
export function readLogFileSync(logFile: string, tail: number): DetachedLogRead | null {
  let raw: string;
  try {
    raw = fs.readFileSync(logFile, 'utf8');
  } catch {
    return null;
  }

  const all = stripVTControlCharacters(raw)
    .split('\n')
    .filter((line, index, lines) => index < lines.length - 1 || line.length > 0);

  return {
    logFile,
    lines: tail >= all.length ? all : all.slice(all.length - tail),
    totalLines: all.length,
    truncated: tail < all.length,
  };
}
