// @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization — an explicit wait budget.
import type { DevServerLockInfo } from '../devLock';
import { EXIT_OUTCOME_TIMEOUT } from '../exitCodes';
import * as Log from '../log';
import type { BundlerReadyResult } from '../runtime/waitReady';
import type { CommandError } from '../utils/errors';
import { notReadyError } from './detachHealth';
import { detachEas } from './detachReport';
import { detachedLogPath } from './logFile';
import type { DevOptions } from './resolveOptions';

/** Say on stderr each minute that a `--timeout` run still waits. The caller clears the interval. */
export function reportWaitEachMinute(startedAt: number, timeoutMs: number) {
  return setInterval(() => {
    const waitedS = Math.round((Date.now() - startedAt) / 1000);
    Log.progress(
      `Still waiting for the detached run after ${waitedS} s (--timeout is ${Math.round(timeoutMs / 1000)} s).`
    );
  }, 60_000).unref();
}

/**
 * Say at the deadline that the command continues: it started a run or an EAS session that has no
 * lock or binding yet, so `dev:stop` cannot find it. The caller clears the timeout.
 */
export function reportPastDeadline(remainingMs: number) {
  return setTimeout(
    () =>
      Log.progress(
        'The --timeout budget ended. This command started a run or an EAS session that "dev:stop" cannot find yet, so it continues until "dev:stop" can.'
      ),
    remainingMs
  );
}

/** The error of a dev server that is not ready. A spent `--timeout` exits as a timeout. */
export function notReadyInTimeError(
  projectRoot: string,
  options: DevOptions,
  lock: DevServerLockInfo,
  result: BundlerReadyResult
): CommandError {
  const eas = detachEas(projectRoot, options);
  const logFile = detachedLogPath(projectRoot);
  const error = notReadyError(lock, logFile, result, options.platform, eas);
  if (options.timeoutMs != null && result.timedOut) error.exitCode = EXIT_OUTCOME_TIMEOUT;
  return error;
}
