// @ref llp/0004-smart-start-and-project-state.rfc.md §Dev-server lock — the one writer of a run's lock.

import * as Log from '../log';
import { PROGRAM_NAME } from '../programName';
import { lockAddressOrEmpty } from './address';
import { debugEvent, event } from './events';
import { isHeld, nextRunState, type HeldRunState, type RunEvent, type RunState } from './runState';
import { acquireDevServerLockAsync, reserveDevServerLockAsync } from './server';
import type {
  DevBuildStep,
  DevServerLockHandle,
  DevServerLockInfo,
  DevServerLockReservation,
} from './types';

type Published = Extract<RunEvent, { type: 'published' }>;
type Reserved = Extract<RunEvent, { type: 'reserved' }>;

const RESERVED: Reserved = { type: 'reserved' };

/**
 * What a `published` event came to. `in-use`: another live process holds this project's lock;
 * `holder` is its answer, or null when it answered nothing. `settled` is every other end.
 */
export type PublishOutcome =
  | { status: 'settled' }
  | { status: 'in-use'; holder: DevServerLockInfo | null };

const SETTLED: PublishOutcome = { status: 'settled' };

/**
 * A run's dev-server lock. Every change goes through {@link nextRunState}; this class does the
 * socket work the new state needs: take, answer, or release. Only a take is async, so
 * `published` has its own entry, {@link RunLock.publishAsync}.
 *
 * No method throws, and an illegal event changes nothing. A take that another process won is the
 * one failure a caller hears of ({@link PublishOutcome}).
 */
export class RunLock {
  readonly #projectRoot: string;
  readonly #localOpenPlatform: DevServerLockInfo['localOpenPlatform'];
  #step: DevBuildStep | undefined;
  #state: RunState = { phase: 'unlocked', easOpen: 'none' };
  /** The address of the `reserved` state. */
  #reservation: DevServerLockReservation | null = null;
  /** The lock of a held state. */
  #handle: DevServerLockHandle | null = null;

  constructor(
    projectRoot: string,
    localOpenPlatform: DevServerLockInfo['localOpenPlatform'] = null
  ) {
    this.#projectRoot = projectRoot;
    this.#localOpenPlatform = localOpenPlatform;
  }

  get state(): RunState {
    return this.#state;
  }

  /**
   * The `reserved` event: hold the address before the run has a port to name. The lock answers
   * nothing until the first `published`.
   *
   * @ref llp/0004-smart-start-and-project-state.rfc.md §Dev-server lock — a run that plans.
   */
  async reserveAsync(): Promise<PublishOutcome> {
    if (!nextRunState(this.#state, RESERVED)) return SETTLED;
    const take = await settleTakeAsync(this.#projectRoot, null);
    if (take.status !== 'acquired') return take;
    // The run moved on while the take ran: it has no use for the address any more.
    if (nextRunState(this.#state, RESERVED)) {
      this.#reservation = take.lock;
      this.#commit(RESERVED);
    } else {
      take.lock.release();
    }
    return SETTLED;
  }

  /** The `published` event. Takes the lock first when the run holds no address. */
  async publishAsync(published: Published): Promise<PublishOutcome> {
    const next = nextRunState(this.#state, published);
    if (this.#reservation || this.#handle || !next || !isHeld(next)) {
      this.#commit(published);
      return SETTLED;
    }
    const info = this.#lockInfo(next);
    const take = await settleTakeAsync(this.#projectRoot, info);
    if (take.status !== 'acquired') return take;
    const handle = take.lock;
    reportAcquired(handle.address, info, published.source);
    // The run ended while the take ran: the lock has nothing left to answer for.
    if (this.#state.phase === 'released') {
      handle.release();
      return SETTLED;
    }
    // Again from the state now: an EAS open can start while the take runs. A state the publish
    // no longer holds the lock in keeps no socket.
    const now = nextRunState(this.#state, published);
    if (now && isHeld(now)) this.#handle = handle;
    else handle.release();
    this.#commit(published);
    return SETTLED;
  }

  /**
   * Record the pid found listening on `port` (`./runRecord`). Nothing when no lock is held, or
   * when the lock answers for another port by now.
   */
  noteServerPid(port: number, serverPid: number): void {
    this.#handle?.noteServerPid(port, serverPid);
  }

  /** Update build progress without changing the lock's phase or port. */
  setBuildStep(step: DevBuildStep): void {
    this.#step = step;
    if (this.#state.phase === 'building') {
      this.#handle?.update(this.#lockInfo(this.#state));
    }
  }

  #lockInfo(state: HeldRunState): DevServerLockInfo {
    return {
      url: `http://127.0.0.1:${state.port}`,
      port: state.port,
      portReported: state.source === 'reported',
      pid: process.pid,
      startedAt: new Date(state.since).toISOString(),
      projectRoot: this.#projectRoot,
      easPlatform: state.easPlatform,
      localOpenPlatform: this.#localOpenPlatform,
      easOpenFinished: state.easOpen === 'returned',
      expoGo: state.expoGo,
      phase: state.phase,
      ...(state.phase === 'building' && state.sharedBuildWaiting
        ? { sharedBuildWaiting: true }
        : {}),
      ...(state.phase === 'building' && this.#step ? { step: this.#step } : {}),
    };
  }

  /** Every event but a take. */
  apply(runEvent: Exclude<RunEvent, Published | Reserved>): void {
    this.#commit(runEvent);
  }

  #commit(runEvent: RunEvent): void {
    const from = this.#state;
    const next = nextRunState(from, runEvent);
    if (!next) {
      debugEvent('dev_lock_illegal_transition', { phase: from.phase, event: runEvent.type });
      return;
    }
    this.#state = next;
    if (runEvent.type === 'foreign-port' && next.phase === 'unlocked') {
      // The only port left to name is another project's dev server, and publishing it would
      // point every command of this project at that project.
      event('dev_lock_skipped', {
        address: lockAddressOrEmpty(this.#projectRoot),
        reason: 'foreign-port',
      });
    }
    if (isHeld(next)) {
      const info = this.#lockInfo(next);
      if (this.#reservation && runEvent.type === 'published') {
        // The reserved address answers from here, with no second take.
        this.#handle = this.#reservation.publish(info);
        this.#reservation = null;
        reportAcquired(this.#handle.address, info, runEvent.source);
      } else {
        this.#handle?.update(info);
      }
      return;
    }
    if (next.phase === 'reserved') return;
    this.#reservation?.release();
    this.#reservation = null;
    this.#handle?.release();
    this.#handle = null;
  }
}

/**
 * Run `run` with a lock of its own, and release that lock when `run` settles.
 *
 * @ref llp/0004-smart-start-and-project-state.rfc.md §Dev-server lock — the lock belongs to the
 * run, from its first step to its end.
 */
export async function withRunLockAsync<T>(
  projectRoot: string,
  run: (lock: RunLock) => Promise<T>,
  { localOpenPlatform = null }: Pick<Partial<DevServerLockInfo>, 'localOpenPlatform'> = {}
): Promise<T> {
  const lock = new RunLock(projectRoot, localOpenPlatform);
  try {
    return await run(lock);
  } finally {
    lock.apply({ type: 'run-ended' });
  }
}

function reportAcquired(
  address: string,
  info: DevServerLockInfo,
  source: Published['source']
): void {
  event('dev_lock_acquired', {
    address,
    url: info.url,
    port: info.port,
    portSource: source,
    pid: process.pid,
  });
}

/**
 * Take the lock's address, and report how the take went: with `info` to answer, or with none for a
 * run that plans.
 */
function settleTakeAsync(
  projectRoot: string,
  info: DevServerLockInfo
): Promise<{ status: 'acquired'; lock: DevServerLockHandle } | PublishOutcome>;
function settleTakeAsync(
  projectRoot: string,
  info: null
): Promise<{ status: 'acquired'; lock: DevServerLockReservation } | PublishOutcome>;
async function settleTakeAsync(
  projectRoot: string,
  info: DevServerLockInfo | null
): Promise<
  { status: 'acquired'; lock: DevServerLockHandle | DevServerLockReservation } | PublishOutcome
> {
  const address = lockAddressOrEmpty(projectRoot);
  try {
    const result = info
      ? await acquireDevServerLockAsync(info)
      : await reserveDevServerLockAsync(projectRoot);
    switch (result.status) {
      case 'acquired': {
        if (result.lock.replacedStale) {
          event('dev_lock_zombie_replaced', { address: result.lock.address });
        }
        return result;
      }

      case 'in-use':
        // No warning: `dev` stops with its own error, and `start` allows a second server.
        event('dev_lock_skipped', {
          address: result.address,
          reason: 'in-use',
          holderUrl: result.holder?.url ?? null,
          holderPid: result.holder?.pid ?? null,
        });
        return { status: 'in-use', holder: result.holder };

      case 'failed':
        event('dev_lock_skipped', {
          address: result.address,
          reason: 'error',
          error: debugEvent.error(result.error),
        });
        // A run that plans has no dev server to speak of; its take before a step warns.
        if (info) {
          Log.warn(
            `Could not publish the dev server port for this project (${result.error.message}). The dev server is unaffected; other ${PROGRAM_NAME} commands may have to scan for its port. Pass --dev-server-url to name it instead.`
          );
        }
        return SETTLED;
    }
  } catch (error: unknown) {
    // A take that threw names no holder, so the run goes on without a lock.
    debugEvent('dev_lock_skipped', {
      address,
      reason: 'error',
      error: debugEvent.error(error as Error),
    });
    return SETTLED;
  }
}
