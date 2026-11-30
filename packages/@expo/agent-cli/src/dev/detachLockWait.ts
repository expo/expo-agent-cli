// @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization
import { readDevServerLockAsync, type DevServerLockInfo } from '../devLock';
import { PORT_WATCH_TIMEOUT_MS } from '../devLock/port';
import { env } from '../utils/env';
import { isProcessAlive } from './processLiveness';
import type { DevOptions } from './resolveOptions';
import { stillBuildingOnLockError } from './detachHealth';

/** How often the lock is asked while the parent waits for it. */
const LOCK_POLL_INTERVAL_MS = 200;

/** A lock answer, and the deadline of the waits after it. */
interface LockWait {
  lock: DevServerLockInfo | null;
  readyBy: number;
}

/**
 * A serving lock is confirmed by a port report or the port-watch deadline. Without
 * --wait-ready, a building lock can be reported immediately. Read before checking exit:
 * an exited child may still have a lock answer. Only exit recovers the last building lock;
 * a deadline uses the current answer, even when it is null.
 *
 * While the lock says `building`, the deadline is the build budget, counted from the first
 * `building` read. Each `building` read moves `readyBy` to `timeoutMs` from that read, so a long
 * build leaves the dev server its full wait.
 *
 * With `follows`, a lock of another pid, or on another port than a named one, ends the wait at
 * once: the run this caller followed is not the one it asked for any more.
 */
async function waitForLockAsync(
  projectRoot: string,
  {
    readyBy: initialReadyBy,
    timeoutMs,
    buildTimeoutMs,
    hasExited,
    acceptBuilding,
    follows,
  }: {
    readyBy: number;
    timeoutMs: number;
    buildTimeoutMs: number;
    hasExited: () => boolean;
    acceptBuilding: boolean;
    follows: Follows | null;
  }
): Promise<LockWait> {
  let buildBy: number | null = null;
  let readyBy = initialReadyBy;
  // A run that ends in its build lets go of its lock; its last `building` answer says it built.
  let building: DevServerLockInfo | null = null;
  for (;;) {
    const lock = await readDevServerLockAsync(projectRoot);
    if (lock && follows && !isFollowed(lock, follows)) return { lock, readyBy };
    if (lock?.phase === 'building') {
      building = lock;
      buildBy ??= Date.now() + buildTimeoutMs;
      readyBy = Date.now() + timeoutMs;
    }
    // A `building` lock has no dev server yet. It ends the wait only for a caller that reports it.
    if (lock?.phase === 'building' && acceptBuilding) return { lock, readyBy };
    if (lock && lock.phase !== 'building') {
      const spawnedAt = Date.parse(lock.startedAt);
      if (lock.portReported || Date.now() - spawnedAt >= PORT_WATCH_TIMEOUT_MS) {
        return { lock, readyBy };
      }
    }
    // Checked after the read, not before: a child that started the dev server and exited in the
    // same instant still published a lock, and that lock is the answer.
    if (hasExited()) {
      return { lock: lock ?? building, readyBy };
    }
    const deadline = lock?.phase === 'building' && buildBy != null ? buildBy : readyBy;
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
 * What a wait for this project's lock came to, for a run that may still build. `readyBy` is the
 * deadline of the dev-server and app waits after it.
 */
type DetachedStartup = { readyBy: number } & (
  | {
      kind: 'building' | 'serving' | 'finishing' | 'build-ended' | 'not-followed';
      lock: DevServerLockInfo;
    }
  | { kind: 'unobserved' }
);

/**
 * Wait for this project's lock, past a run that builds.
 *
 * @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization — without --wait-ready a run
 * that builds is reported at once (`building`). With it the wait goes on for the build budget, and
 * a run still building at that deadline is exit 22. A build that ended differs from a run with no
 * observed lock.
 */
export async function waitForDetachedStartupAsync(
  projectRoot: string,
  options: DevOptions,
  {
    startedAt,
    readyBy,
    hasExited,
    follows = null,
  }: { startedAt: number; readyBy: number; hasExited: () => boolean; follows?: Follows | null }
): Promise<DetachedStartup> {
  const wait = await waitForLockAsync(projectRoot, {
    readyBy,
    timeoutMs: options.detachTimeoutMs,
    buildTimeoutMs: env.AGENT_CLI_DETACH_BUILD_TIMEOUT_MS,
    hasExited,
    acceptBuilding: !options.waitReady,
    follows,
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
  if (options.waitReady) {
    const rerunFollows = options.deviceBackend === 'eas' || followsBuild(options, lock);
    throw stillBuildingOnLockError(lock, options, Date.now() - startedAt, rerunFollows);
  }
  return { kind: 'building', lock, readyBy: wait.readyBy };
}
