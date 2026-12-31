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

/** Say at the deadline that an open on EAS outlasts it. The caller clears the timeout. */
export function reportOpenPastDeadline(remainingMs: number) {
  return setTimeout(
    () =>
      Log.progress(
        'The --timeout budget ended while this command opens the app on EAS. It finishes the open first, because a session start that is cut off can leave a session that bills and that "dev:stop --eas" does not find.'
      ),
    remainingMs
  );
}
