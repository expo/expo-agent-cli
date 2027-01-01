// @ref llp/0026-dev-owns-the-open.rfc.md §A failed open — one text for the run that opened, for the
// `--detach` parent that waited, and for a reopen.

import type { DevServerLockInfo, FailedAppOpen } from '../devLock';
import { EXIT_OUTCOME_FAILED } from '../exitCodes';
import type { NativePlatform } from '../plan/types';
import { PROGRAM_PREFIX } from '../programName';
import { CommandError } from '../utils/errors';
import type { OpenAppOnEasReport } from './openAppEas';

export interface AppPlace {
  on: 'eas' | 'local';
  platform: NativePlatform;
}

/** The failed open as the lock says it: it names a session only when that session is up. */
export function failedOpenOf({ sessionUp, sessionId, reason }: OpenAppOnEasReport): FailedAppOpen {
  return {
    opened: false,
    sessionId: sessionUp ? sessionId : null,
    reason: reason ?? 'no reason was given',
  };
}

/**
 * What failed and what to run. `navigate` opens the app on a device that is there. With no EAS
 * session there is none, so `rerun`, the `dev` command, starts one.
 */
export function notOpenedText(
  { on, platform }: AppPlace,
  { sessionId, reason }: FailedAppOpen,
  rerun = `${PROGRAM_PREFIX} dev --${platform} --eas --detach`
): { state: string; how: string; command: string } {
  const noSession = on === 'eas' && sessionId == null;
  const where =
    on === 'local'
      ? `the ${platform} device`
      : noSession
        ? 'an EAS Simulator session'
        : `EAS Simulator session ${sessionId}`;
  const command = noSession
    ? rerun
    : `${PROGRAM_PREFIX} navigate /${on === 'eas' ? ' --eas' : ''} --${platform}`;
  return {
    state: `The app was not opened on ${where}: ${reason.replace(/[.\s]+$/, '')}.`,
    how: `fix that cause, then run "${command}", which ${noSession ? 'opens the app on a session, and starts one when none is up' : 'opens the app there'}.`,
    command,
  };
}

/** The end of a `--wait-ready` whose run could not open the app. */
export function appNotOpenedError(
  lock: DevServerLockInfo,
  place: AppPlace,
  open: FailedAppOpen,
  rerun: string
): CommandError {
  const { state, how, command } = notOpenedText(place, open, rerun);
  const stop = place.on === 'eas' ? 'dev:stop --eas' : 'dev:stop';
  const error = new CommandError(
    'DEV_APP_NOT_OPENED',
    [
      state,
      `Why: a dev run opens its app one time, and that open failed. The dev server still runs on ${lock.url} (pid ${lock.pid}).`,
      `How: ${how} "${PROGRAM_PREFIX} dev:logs" shows the open. "${PROGRAM_PREFIX} ${stop}" stops the run.`,
    ].join('\n')
  );
  error.exitCode = EXIT_OUTCOME_FAILED;
  error.suggestedCommand = command;
  error.data = {
    url: lock.url,
    pid: lock.pid,
    platform: place.platform,
    sessionId: open.sessionId,
    reason: open.reason,
  };
  return error;
}
