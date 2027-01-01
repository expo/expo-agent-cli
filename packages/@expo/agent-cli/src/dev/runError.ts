// @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization — the error of a run.
// A dead process answers nothing on the lock, so a run that ends with an error leaves it in a file
// of its own, and a command that waited for the run ends with the same error.

import fs from 'fs';

import { EXIT_ERROR } from '../exitCodes';
import { makeDotExpoDirectorySync } from '../utils/dotExpo';
import { CommandError, isNeedsHumanError, NeedsHumanError, type NeedsHuman } from '../utils/errors';
import { removeLeftoverRunFilesSync, runErrorPath } from './logFile';
import { DEV_INTERRUPTED } from './runSteps';

/** The file's shape: the `--json` error envelope, the exit code, and when the run ended. */
interface RunErrorFile {
  version: 1;
  endedAt: number;
  exitCode: number;
  code: string;
  message: string;
  suggestedCommand: string | null;
  needsHuman: NeedsHuman | null;
  data: Record<string, unknown> | null;
}

/**
 * Leave this run's error for the command that waits for the run. Call it before the process ends:
 * a reader that saw the end reads the file at once. Best effort, and nothing for a crash, whose
 * report is in the log.
 */
export function writeRunErrorSync(projectRoot: string, error: unknown): void {
  if (!(error instanceof CommandError)) return;
  const file: RunErrorFile = {
    version: 1,
    endedAt: Date.now(),
    // `128 + n` says that the exiting process got the signal, and the command that waits did not.
    exitCode: error.code === DEV_INTERRUPTED ? EXIT_ERROR : (error.exitCode ?? EXIT_ERROR),
    code: error.code,
    message: error.message,
    suggestedCommand: error.suggestedCommand ?? null,
    needsHuman: isNeedsHumanError(error) ? error.needsHuman : null,
    data: error.data ?? null,
  };
  try {
    const target = runErrorPath(projectRoot, process.pid);
    makeDotExpoDirectorySync(projectRoot, 'dev', 'logs');
    removeLeftoverRunFilesSync(projectRoot);
    fs.writeFileSync(target, JSON.stringify(file) + '\n');
  } catch {
    // The command that waits then reports the end of the run with its log.
  }
}

/**
 * The error that the run with `pid` ended with, as that run raised it, or null. `since` is a time at
 * which the run already existed: a file from before it belongs to an older process with that pid.
 */
export function readRunErrorSync(
  projectRoot: string,
  { pid, since }: { pid: number; since: number }
): CommandError | null {
  let file: RunErrorFile;
  try {
    file = JSON.parse(fs.readFileSync(runErrorPath(projectRoot, pid), 'utf8'));
  } catch {
    return null;
  }
  if (file?.version !== 1 || !(file.endedAt >= since)) return null;
  const error = file.needsHuman
    ? new NeedsHumanError(file.code, file.message, file.needsHuman)
    : new CommandError(file.code, file.message);
  error.exitCode = file.exitCode;
  if (file.suggestedCommand) error.suggestedCommand = file.suggestedCommand;
  if (file.data) error.data = file.data;
  return error;
}

export function removeRunErrorSync(projectRoot: string, pid: number): void {
  fs.rmSync(runErrorPath(projectRoot, pid), { force: true });
}
