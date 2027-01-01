// @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization
import { readDevServerLockAsync, type DevServerLockInfo } from '../devLock';
import { PORT_WATCH_TIMEOUT_MS, servesAnotherProjectAsync } from '../devLock/port';
import { sharedBuildTimeoutError } from '../localBuilds/lock';
import * as Log from '../log';
import { PROGRAM_PREFIX } from '../programName';
import { env } from '../utils/env';
import { isProcessAlive } from './processLiveness';
import type { DevOptions } from './resolveOptions';
import { stillBuildingOnLockError } from './detachHealth';

const LOCK_POLL_INTERVAL_MS = 200;

/**
 * A serving lock is confirmed by a port report or the port-watch deadline. Only exit recovers the
 * last building lock; a deadline uses the current answer, even when it is null.
 *
 * While the lock says `building`, the deadline is the build budget. Each `building` read moves
 * `readyBy` to `timeoutMs` from that read, so a long build leaves the dev server its full wait. With no
 * build budget, a build moves nothing: `readyBy` ends the whole wait.
 *
 * With no lock, a new run has until `nameBy` to name itself: before that, `dev:stop` cannot find it.
 *
 * With `follows`, a lock of another pid, or on another port than a named one, ends the wait at
 * once: the followed run is not the one the caller asked for any more.
 */
async function waitForLockAsync(
  projectRoot: string,
  {
    readyBy: initialReadyBy,
    nameBy,
    timeoutMs,
    buildTimeoutMs,
    hasExited,
    acceptBuilding,
    follows,
    onSharedBuildWait,
  }: {
    readyBy: number;
    nameBy: number;
    timeoutMs: number;
    buildTimeoutMs: number | null;
    hasExited: () => boolean;
    acceptBuilding: boolean;
    follows: Follows | null;
    onSharedBuildWait?: () => void;
  }
): Promise<{ lock: DevServerLockInfo | null; readyBy: number }> {
  let buildBy: number | null = null;
  let readyBy = initialReadyBy;
  // A run that ends in its build lets go of its lock; its last answer, `building`, says it built.
  let building: DevServerLockInfo | null = null;
  for (;;) {
    const lock = await readDevServerLockAsync(projectRoot);
    if (lock && follows && !isFollowed(lock, follows)) return { lock, readyBy };
    if (lock?.phase === 'building') {
      building = lock;
      if (lock.sharedBuildWaiting) onSharedBuildWait?.();
      if (buildTimeoutMs != null) {
        buildBy ??= Date.now() + buildTimeoutMs;
        readyBy = Date.now() + timeoutMs;
      }
    } else if (lock) {
      building = null;
    }
    if (lock?.phase === 'building' && acceptBuilding) return { lock, readyBy };
    if (lock && lock.phase !== 'building') {
      const spawnedAt = Date.parse(lock.startedAt);
      if (lock.portReported || Date.now() - spawnedAt >= PORT_WATCH_TIMEOUT_MS) {
        return { lock, readyBy };
      }
    }
    // Check exit after the read: a child that exited in the same instant still published a lock.
    if (hasExited()) {
      return { lock: lock ?? building, readyBy };
    }
    const lockBy = lock?.phase === 'building' && buildBy != null ? buildBy : readyBy;
    const deadline = lock == null ? Math.max(readyBy, nameBy) : lockBy;
    if (Date.now() + LOCK_POLL_INTERVAL_MS >= deadline) {
      return { lock, readyBy };
    }
    await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_INTERVAL_MS));
  }
}

/** The run a follower waits on: its pid, and the port the follower named, if it named one. */
export interface Follows {
  pid: number;
  port: number | null;
}

function isFollowed(lock: DevServerLockInfo, { pid, port }: Follows): boolean {
  return lock.pid === pid && (port == null || lock.port === port);
}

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

/**
 * Wait for this project's lock, past a run that builds. `readyBy` is the deadline of the
 * dev-server and app waits after it.
 *
 * @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization
 */
export async function waitForDetachedStartupAsync(
  projectRoot: string,
  options: DevOptions,
  {
    startedAt,
    readyBy,
    nameBy = readyBy,
    hasExited,
    follows = null,
    onSharedBuildWait,
  }: {
    startedAt: number;
    readyBy: number;
    /** Only for a run that this process started; a followed run has its name. */
    nameBy?: number;
    hasExited: () => boolean;
    follows?: Follows | null;
    onSharedBuildWait?: () => void;
  }
): Promise<
  { readyBy: number } & (
    | {
        kind: 'building' | 'serving' | 'finishing' | 'build-ended' | 'not-followed';
        lock: DevServerLockInfo;
      }
    | { kind: 'unobserved' }
  )
> {
  const wait = await waitForLockAsync(projectRoot, {
    readyBy,
    nameBy,
    timeoutMs: options.detachTimeoutMs,
    buildTimeoutMs: options.timeoutMs == null ? env.AGENT_CLI_DETACH_BUILD_TIMEOUT_MS : null,
    hasExited,
    acceptBuilding: !options.waitReady,
    follows,
    onSharedBuildWait,
  });
  const { lock } = wait;
  if (!lock) return { kind: 'unobserved', readyBy: wait.readyBy };
  if (follows && !isFollowed(lock, follows)) {
    return { kind: 'not-followed', lock, readyBy: wait.readyBy };
  }
  if (lock.phase !== 'building') return { kind: lock.phase, lock, readyBy: wait.readyBy };
  if (hasExited() || !isProcessAlive(lock.pid)) {
    return { kind: 'build-ended', lock, readyBy: wait.readyBy };
  }
  // The report and the error below name this port, and a `building` lock claims no server there.
  if (await servesAnotherProjectAsync(projectRoot, lock.port)) {
    Log.warn(
      `The dev server of another project answers on port ${lock.port} now. So when the build ends, this run can take another port, or stop if its command named that port. "${PROGRAM_PREFIX} status" names the port it serves on.`
    );
  }
  if (options.waitReady) {
    const rerunFollows = options.deviceBackend === 'eas' || followsBuild(options, lock);
    throw lock.sharedBuildWaiting
      ? sharedBuildTimeoutError()
      : stillBuildingOnLockError(lock, options, Date.now() - startedAt, rerunFollows);
  }
  return { kind: 'building', lock, readyBy: wait.readyBy };
}
