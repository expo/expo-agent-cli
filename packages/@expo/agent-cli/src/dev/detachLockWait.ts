// @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization
import { readDevServerLockAsync, type DevServerLockInfo } from '../devLock';
import { PORT_WATCH_TIMEOUT_MS } from '../devLock/port';
import { env } from '../utils/env';
import { isProcessAlive } from './processLiveness';
import type { DevOptions } from './resolveOptions';
import { stillBuildingOnLockError } from './detachHealth';

/** How often the lock is asked while the parent waits for it. */
const LOCK_POLL_INTERVAL_MS = 200;

/** A lock answer, and the instant the waits after it count their budget from. */
interface LockWait {
  lock: DevServerLockInfo | null;
  budgetFrom: number;
}

/**
 * A serving lock is confirmed by a port report or the port-watch deadline. Without
 * --wait-ready, a building lock can be reported immediately. Read before checking exit:
 * an exited child may still have a lock answer. Only exit recovers the last building lock;
 * a deadline uses the current answer, even when it is null.
 *
 * While the lock says `building`, the deadline is the build budget. After it, the detach budget
 * counts again from the last `building` read, so a long build leaves the dev server its full wait.
 */
async function waitForLockAsync(
  projectRoot: string,
  {
    timeoutMs,
    buildTimeoutMs,
    hasExited,
    acceptBuilding = false,
  }: {
    timeoutMs: number;
    buildTimeoutMs: number;
    hasExited: () => boolean;
    acceptBuilding?: boolean;
  }
): Promise<LockWait> {
  const start = Date.now();
  let budgetFrom = start;
  // A run that ends in its build lets go of its lock; its last `building` answer says it built.
  let building: DevServerLockInfo | null = null;
  for (;;) {
    const lock = await readDevServerLockAsync(projectRoot);
    if (lock?.phase === 'building') {
      building = lock;
      budgetFrom = Date.now();
    }
    // A `building` lock has no dev server yet. It ends the wait only for a caller that reports it.
    if (lock?.phase === 'building' && acceptBuilding) return { lock, budgetFrom };
    if (lock && lock.phase !== 'building') {
      const spawnedAt = Date.parse(lock.startedAt);
      if (lock.portReported || Date.now() - spawnedAt >= PORT_WATCH_TIMEOUT_MS) {
        return { lock, budgetFrom };
      }
    }
    // Checked after the read, not before: a child that started the dev server and exited in the
    // same instant still published a lock, and that lock is the answer.
    if (hasExited()) {
      return { lock: lock ?? building, budgetFrom };
    }
    const deadline =
      lock?.phase === 'building'
        ? start + Math.max(timeoutMs, buildTimeoutMs)
        : budgetFrom + timeoutMs;
    if (Date.now() + LOCK_POLL_INTERVAL_MS >= deadline) {
      return { lock, budgetFrom };
    }
    await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_INTERVAL_MS));
  }
}

/**
 * What a wait for this project's lock came to, for a run that may still build. `budgetFrom` is
 * the instant the dev-server and app waits after it count `detachTimeoutMs` from.
 */
type DetachedStartup =
  | { kind: 'building'; lock: DevServerLockInfo; budgetFrom: number }
  | { kind: 'serving'; lock: DevServerLockInfo; budgetFrom: number }
  | { kind: 'finishing'; lock: DevServerLockInfo; budgetFrom: number }
  | { kind: 'build-ended'; lock: DevServerLockInfo; budgetFrom: number }
  | { kind: 'unobserved' };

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
  startedAt: number,
  hasExited: () => boolean
): Promise<DetachedStartup> {
  const { lock, budgetFrom } = await waitForLockAsync(projectRoot, {
    timeoutMs: options.detachTimeoutMs,
    buildTimeoutMs: env.AGENT_CLI_DETACH_BUILD_TIMEOUT_MS,
    hasExited,
    acceptBuilding: !options.waitReady,
  });
  if (!lock) return { kind: 'unobserved' };
  if (lock.phase !== 'building') return { kind: lock.phase, lock, budgetFrom };
  if (hasExited() || !isProcessAlive(lock.pid)) return { kind: 'build-ended', lock, budgetFrom };
  if (options.waitReady) throw stillBuildingOnLockError(lock, options, Date.now() - startedAt);
  return { kind: 'building', lock, budgetFrom };
}
