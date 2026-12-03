// @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization
// One file per project, replaced by each run: one detached dev server per project. A name with the
// port could not be found by `dev:logs` before the port was known.

import fs from 'fs';
import path from 'path';
import { stripVTControlCharacters } from 'util';

import * as Log from '../log';
import { PROGRAM_PREFIX } from '../programName';

const DEV_LOGS_DIR = path.join('.expo', 'dev', 'logs');

const DETACHED_LOG_NAME = 'dev-detached.log';

export function detachedLogPath(projectRoot: string): string {
  return path.join(projectRoot, DEV_LOGS_DIR, DETACHED_LOG_NAME);
}

/** Before a wait, which can last a whole native build. @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization */
export function printDetachedLogPath(projectRoot: string): void {
  Log.progress(`Log: ${detachedLogPath(projectRoot)} (read it with "${PROGRAM_PREFIX} dev:logs")`);
}

/** Names a `--detach` child's own log to that child. */
const OWN_LOG_ENV = '__EXPO_AGENT_CLI_DETACHED_LOG';

/**
 * Open a log of the child's own, beside the project's log. Two starts in one instant then never
 * write one file. The child's run makes it the project's log ({@link claimDetachedLog}). The caller
 * closes `fd` once the child owns it, and spawns the child with `env`.
 */
export function openDetachedLogSync(projectRoot: string): {
  ownLog: string;
  fd: number;
  env: Record<string, string>;
} {
  const projectLog = detachedLogPath(projectRoot);
  fs.mkdirSync(path.dirname(projectLog), { recursive: true });
  const ownLog = projectLog.replace(/\.log$/, `.${process.pid}.log`);
  return { ownLog, fd: fs.openSync(ownLog, 'w'), env: { [OWN_LOG_ENV]: ownLog } };
}

/**
 * In a `--detach` child: make this run's own log the project's log. A run calls it once it holds
 * the lock's address, so a run that waits for another run, or stops on it, never writes that run's
 * log.
 *
 * @ref llp/0004-smart-start-and-project-state.rfc.md §Dev-server lock — a run that plans.
 */
export function claimDetachedLog(projectRoot: string): void {
  const ownLog = process.env[OWN_LOG_ENV];
  if (!ownLog) return;
  delete process.env[OWN_LOG_ENV];
  try {
    fs.renameSync(ownLog, detachedLogPath(projectRoot));
  } catch {
    // The run goes on, and its output stays in the log of its own.
  }
}

/** Where a child's output is now: its own log until its run claimed the project's log. */
export function childLogPath(projectRoot: string, ownLog: string): string {
  return fs.existsSync(ownLog) ? ownLog : detachedLogPath(projectRoot);
}

export interface DetachedLogRead {
  logFile: string;
  /** ANSI stripped, oldest first. */
  lines: string[];
  totalLines: number;
  truncated: boolean;
}

/**
 * Null when the project has no log. Strips escape codes: Metro's colours and cursor moves.
 *
 * @param logFile a child's own log, for the parent that spawned it; the project's log when omitted.
 */
export function readDetachedLogSync(
  projectRoot: string,
  tail: number,
  logFile = detachedLogPath(projectRoot)
): DetachedLogRead | null {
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
