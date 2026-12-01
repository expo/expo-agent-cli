// @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization
// One file per project, truncated on each run: one detached dev server per project. A name with the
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

/** Truncates the old log. The caller closes `fd` once the child owns it. */
export function openDetachedLogSync(projectRoot: string): { logFile: string; fd: number } {
  const logFile = detachedLogPath(projectRoot);
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  return { logFile, fd: fs.openSync(logFile, 'w') };
}

export interface DetachedLogRead {
  logFile: string;
  /** ANSI stripped, oldest first. */
  lines: string[];
  totalLines: number;
  truncated: boolean;
}

/** Null when the project has no log. Strips escape codes: Metro's colours and cursor moves. */
export function readDetachedLogSync(projectRoot: string, tail: number): DetachedLogRead | null {
  const logFile = detachedLogPath(projectRoot);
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
