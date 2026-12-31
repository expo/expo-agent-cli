// @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization — an explicit wait budget.
import * as Log from '../log';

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
