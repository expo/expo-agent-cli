// @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization
import { readDevRunAsync, type DevRunInfo, type DevServerLockInfo } from '../devLock';
import { PORT_WATCH_TIMEOUT_MS, servesAnotherProjectAsync } from '../devLock/port';
import { sharedBuildTimeoutError } from '../localBuilds/lock';
import * as Log from '../log';
import { PROGRAM_PREFIX } from '../programName';
import { env } from '../utils/env';
import { NATIVE_BUILD_TIMEOUT_MS } from '../utils/nativeBuild';
import { stillStartingError, type WatchedRun } from './detachHealth';
import type { DevOptions } from './resolveOptions';

const LOCK_POLL_INTERVAL_MS = 200;

/**
 * Whether a local `dev --wait-ready` follows this lock: only a build that opens its app on this
 * run's platform, so the app wait has an app, and on the port this run named, if it named one.
 * A follower takes the owner's device.
 *
 * @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization
 */
export function followsBuild(options: DevOptions, lock: DevServerLockInfo): boolean {
  return (
    lock.phase === 'building' &&
    lock.localOpenPlatform === options.platform &&
    (options.port == null || options.port === lock.port)
  );
}

/** How the wait for the dev server of a run ended. `readyBy` is the deadline of the waits after it. */
type StartupWait = { readyBy: number } & (
  | { kind: 'building' | 'serving'; lock: DevServerLockInfo }
  /** The followed run is not on the lock any more, or not on the port that the caller named. */
  | { kind: 'not-followed'; lock: DevServerLockInfo }
  /** The run ended, or it lost its dev server. `last` is its last answer. */
  | { kind: 'no-server'; last: DevRunInfo | null }
);

/**
 * Wait until the run names a dev server that serves, or, without `--wait-ready`, until it says that
 * it builds. The lock says what the run does, so only a run that says nothing has a short deadline.
 *
 * - The plan and the build have a budget each, from the first such answer. Each such answer moves
 *   `readyBy`, so a long start leaves the dev server its full wait. With `--timeout`, `readyBy` is
 *   the one deadline.
 * - An own child that never answered has no deadline: it takes the lock or it exits. Before that
 *   `dev:stop` cannot find it, so this command must not leave it.
 * - A serving lock counts with a port report, or after the port watch gave up.
 *
 * @param follows for a run that this command did not start: the port that the caller named, or null.
 * @throws {CommandError} exit 22 when the run still plans or builds at the deadline.
 */
export async function waitForDetachedStartupAsync(
  projectRoot: string,
  options: DevOptions,
  {
    run,
    startedAt,
    readyBy,
    follows = null,
    see,
  }: {
    run: WatchedRun;
    startedAt: number;
    readyBy: number;
    follows?: { port: number | null } | null;
    see: (run: DevRunInfo) => void;
  }
): Promise<StartupWait> {
  const budgetMs = {
    planning: NATIVE_BUILD_TIMEOUT_MS,
    building: env.AGENT_CLI_DETACH_BUILD_TIMEOUT_MS,
  };
  const startBy: { planning?: number; building?: number } = {};
  let last: DevRunInfo | null = null;
  for (;;) {
    const answer = await readDevRunAsync(projectRoot);
    const current = answer?.pid === run.pid ? answer : null;
    if (follows && answer && answer.phase !== 'planning') {
      const moved = follows.port != null && answer.port !== follows.port;
      if (!current || moved) return { kind: 'not-followed', lock: answer, readyBy };
    }
    if (current) {
      last = current;
      see(current);
    }
    const starting =
      current?.phase === 'planning' || current?.phase === 'building' ? current.phase : null;
    if (starting && options.timeoutMs == null) {
      startBy[starting] ??= Date.now() + budgetMs[starting];
      readyBy = Date.now() + options.detachTimeoutMs;
    }
    // Check the exit after the read: a run that ended in the same instant still answered.
    if (run.hasExited() || current?.phase === 'finishing') {
      return { kind: 'no-server', last, readyBy };
    }
    if (current?.phase === 'building' && !options.waitReady) {
      // An own child announces its plan right after it says that it builds, or waits for a peer.
      if (follows || current.plan || current.sharedBuildWaiting) {
        await warnPortTakenAsync(projectRoot, current.port);
        return { kind: 'building', lock: current, readyBy };
      }
    }
    if (current?.phase === 'serving') {
      const servingForMs = Date.now() - Date.parse(current.startedAt);
      if (current.portReported || servingForMs >= PORT_WATCH_TIMEOUT_MS) {
        return { kind: 'serving', lock: current, readyBy };
      }
    }
    const neverAnswered = last == null && follows == null;
    const deadline = neverAnswered ? Infinity : ((starting && startBy[starting]) ?? readyBy);
    if (Date.now() + LOCK_POLL_INTERVAL_MS >= deadline) {
      if (current?.phase === 'building') await warnPortTakenAsync(projectRoot, current.port);
      if (current?.phase === 'serving') return { kind: 'serving', lock: current, readyBy };
      if (current?.phase === 'building' && !options.waitReady) {
        return { kind: 'building', lock: current, readyBy };
      }
      if (current?.phase === 'building' && current.sharedBuildWaiting) {
        throw sharedBuildTimeoutError();
      }
      if (current?.phase === 'planning' || current?.phase === 'building') {
        const rerunFollows =
          options.deviceBackend === 'eas' ||
          (current.phase === 'building' && followsBuild(options, current));
        throw stillStartingError(current, options, Date.now() - startedAt, rerunFollows);
      }
      return { kind: 'no-server', last, readyBy };
    }
    await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_INTERVAL_MS));
  }
}

/** A run that builds has no server on its port yet, and the report and the errors name that port. */
async function warnPortTakenAsync(projectRoot: string, port: number): Promise<void> {
  if (!(await servesAnotherProjectAsync(projectRoot, port))) return;
  Log.warn(
    `The dev server of another project answers on port ${port} now. So when the build ends, this run can take another port, or stop if its command named that port. "${PROGRAM_PREFIX} status" names the port it serves on.`
  );
}
