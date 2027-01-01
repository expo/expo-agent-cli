// @ref llp/0004-smart-start-and-project-state.rfc.md §Dev-server lock
// Where a run's lock points: resolve a step's port, publish it on the run's lock, follow Metro's report.

import { lockAddressOrEmpty } from './address';
import { debugEvent } from './events';
import {
  hasGoFlag,
  readPortArg,
  resolveDevServerPortAsync,
  servesAnotherProjectAsync,
  type ResolveDevServerPortOptions,
  type ResolvedDevServerPort,
} from './port';
import type { PublishOutcome, RunLock } from './runLock';
import { isHeld } from './runState';
import type { DevServerLockInfo } from './types';

export type PublishDevServerPortOptions = ResolveDevServerPortOptions & {
  /** The run's lock. The step publishes on it and leaves the release to the run. */
  lock: RunLock;
  /** {@link DevServerLockInfo.easPlatform}; null when omitted. */
  easPlatform?: DevServerLockInfo['easPlatform'];
  /** What the lock answers at the spawn: `building` for a step that compiles before it serves. */
  phase: 'building' | 'serving';
  /** The pid listening on a port, for the run record (`./runRecord`); no record without it. */
  findListenerPid?: (port: number) => Promise<number | null>;
};

/**
 * Publish where this project's dev server listens on the run's lock, and follow Metro's report.
 *
 * When the arguments name a port, the lock is published at the spawn with `source: 'arg'`: `dev`
 * passes `--port` on every step that serves, and the Expo CLI either binds that port or exits. A
 * `serving` step never publishes a named port that another project's dev server already answers on;
 * the lock then waits for Metro's report, as with no port. A `building` step does publish it: the
 * lock claims no server there until this project's Metro answers. The watch goes on for as long as
 * the dev server runs, so `onResolved` is told again with `source: 'reported'` when Metro reports,
 * and the lock then answers with the reported port and `portReported: true`. With no port in the
 * arguments, the lock waits for the report, or for the watch to give up.
 *
 * Never rejects. A run that must hold the lock takes it before the step
 * ({@link publishPlannedPortAsync}).
 */
export async function publishDevServerPortAsync(
  projectRoot: string,
  args: string[],
  options: PublishDevServerPortOptions
): Promise<void> {
  // `onResolved` is told after the publish settles, so a caller that waits for the lock's answer
  // starts once the lock holds the port.
  const publishAsync = async (resolved: ResolvedDevServerPort | null) => {
    if (resolved == null) return options.lock.apply({ type: 'foreign-port' });
    await publishResolvedAsync(resolved);
    if (resolved.source === 'reported') void noteServerPidAsync(resolved.port, options);
    options.onResolved?.(resolved);
  };
  const publishResolvedAsync = async (resolved: ResolvedDevServerPort) => {
    if (!options.isRunning()) {
      // The dev server exited before it said where it listens, so there is nothing to point at.
      if (!isHeld(options.lock.state)) {
        debugEvent('dev_lock_skipped', {
          address: lockAddressOrEmpty(projectRoot),
          reason: 'dev-server-exited',
        });
      }
      return;
    }
    await options.lock.publishAsync({
      type: 'published',
      phase: options.phase,
      port: resolved.port,
      source: resolved.source,
      since: options.since,
      easPlatform: options.easPlatform ?? null,
      expoGo: hasGoFlag(args),
    });
  };

  const named = readPortArg(args);
  const servesAnotherProject =
    options.servesAnotherProject ?? ((port) => servesAnotherProjectAsync(projectRoot, port));
  if (named == null || (options.phase === 'serving' && (await servesAnotherProject(named)))) {
    return await publishAsync(
      await resolveDevServerPortAsync(projectRoot, args, { ...options, onResolved: undefined })
    );
  }

  await publishAsync({ port: named, source: 'arg' });
  // The lock already answers, so nothing waits on this watch: it follows the dev server for as long
  // as it runs, and Metro's report after a long `expo run:*` build still counts.
  const watched = await resolveDevServerPortAsync(projectRoot, args, {
    ...options,
    onResolved: undefined,
    timeoutMs: Infinity,
  });
  if (watched?.source === 'reported') {
    options.lock.apply({ type: 'port-reported', port: watched.port });
    void noteServerPidAsync(watched.port, options);
    options.onResolved?.(watched);
  }
}

/**
 * Note in the run record which process listens on the port the dev server reported. A few tries:
 * the report can arrive a moment before the listen is visible to `lsof`.
 *
 * @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization
 */
async function noteServerPidAsync(
  port: number,
  { lock, findListenerPid, isRunning }: PublishDevServerPortOptions
): Promise<void> {
  if (!findListenerPid) return;
  for (let tries = 0; tries < 10 && isRunning(); tries++) {
    const pid = await findListenerPid(port);
    if (pid != null) {
      // Not after the dev server exited: the port may hold another process by then.
      if (isRunning()) lock.noteServerPid(port, pid);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
}

/**
 * Take the run's lock on the port a step will serve on, before that step. A step that serves at
 * once takes nothing when another project's dev server answers on that port.
 */
export async function publishPlannedPortAsync(
  lock: RunLock,
  projectRoot: string,
  planned: Pick<DevServerLockInfo, 'port' | 'easPlatform'> & { phase: 'building' | 'serving' }
): Promise<PublishOutcome> {
  if (planned.phase === 'serving' && (await servesAnotherProjectAsync(projectRoot, planned.port))) {
    return { status: 'settled' };
  }
  return await lock.publishAsync({
    type: 'published',
    source: 'arg',
    since: Date.now(),
    // Nothing serves yet. The step publishes the app with the port.
    expoGo: false,
    ...planned,
  });
}
