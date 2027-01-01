// @ref llp/0004-smart-start-and-project-state.rfc.md §Dev-server lock — the one writer of a run's lock.

import { removeOlderLogSync } from '../dev/logFile';
import * as Log from '../log';
import { PROGRAM_NAME } from '../programName';
import type { StartPlan } from '../project/types';
import { rootDeleted } from '../utils/dir';
import { lockAddressOrEmpty } from './address';
import { debugEvent, event } from './events';
import { namesServer, nextRunState, type RunEvent, type RunState } from './runState';
import { acquireDevServerLockAsync } from './server';
import type {
  DevAppOpenResult,
  DevBuildStep,
  DevPlanningStep,
  DevRunApp,
  DevRunInfo,
  DevServerLockHandle,
} from './types';

type Published = Extract<RunEvent, { type: 'published' }>;
type PlanStarted = Extract<RunEvent, { type: 'plan-started' }>;
type HoldingState = Exclude<RunState, { phase: 'unlocked' | 'released' }>;

/**
 * What a take came to. `in-use`: another live process holds this project's lock; `holder` is its
 * answer, or null when it answered nothing. `failed`: the address could not be taken at all.
 * `settled` is every other end.
 */
export type PublishOutcome =
  | { status: 'settled' }
  | { status: 'in-use'; holder: DevRunInfo | null }
  | { status: 'failed'; error: Error };

const SETTLED: PublishOutcome = { status: 'settled' };

/** What a run knows about itself before it holds its lock. */
interface RunIntent {
  localOpenPlatform?: DevRunInfo['localOpenPlatform'];
  easPlatform?: DevRunInfo['easPlatform'];
  /** The port the caller named with `--port`. */
  namedPort?: number | null;
}

/**
 * A run's dev-server lock. Every change of phase or port goes through {@link nextRunState}; this
 * class does the socket work the new state needs: take, answer, or release. The other facts of the
 * answer have a setter each. Only a take is async, so it has its own entries,
 * {@link RunLock.startPlanAsync} and {@link RunLock.publishAsync}.
 *
 * No method throws, and an illegal event changes nothing.
 */
export class RunLock {
  readonly #projectRoot: string;
  readonly #intent: RunIntent;
  #step: DevBuildStep | undefined;
  #planningStep: DevPlanningStep = 'project';
  #plan: StartPlan | undefined;
  #app: DevRunApp | null = null;
  #state: RunState = { phase: 'unlocked', easOpen: 'none' };
  #handle: DevServerLockHandle | null = null;

  constructor(projectRoot: string, intent: RunIntent = {}) {
    this.#projectRoot = projectRoot;
    this.#intent = intent;
  }

  get state(): RunState {
    return this.#state;
  }

  /**
   * Take the lock before the run has a port to name. It answers `planning` until the first
   * `published`.
   *
   * @ref llp/0004-smart-start-and-project-state.rfc.md §Dev-server lock — a run that plans.
   */
  startPlanAsync(): Promise<PublishOutcome> {
    return this.#takeAsync({ type: 'plan-started', since: Date.now() });
  }

  /** The `published` event. Takes the lock first when the run holds none. */
  async publishAsync(published: Published): Promise<PublishOutcome> {
    const outcome = await this.#takeAsync(published);
    if (outcome.status === 'failed') {
      Log.warn(
        `Could not publish the dev server port for this project (${outcome.error.message}). The dev server is unaffected; other ${PROGRAM_NAME} commands may have to scan for its port. Pass --dev-server-url to name it instead.`
      );
    }
    return outcome;
  }

  async #takeAsync(taking: Published | PlanStarted): Promise<PublishOutcome> {
    const next = nextRunState(this.#state, taking);
    if (this.#handle || !next || !holdsLock(next)) {
      this.#commit(taking);
      return SETTLED;
    }
    const take = await settleTakeAsync(this.#lockInfo(next));
    if (take.status !== 'acquired') return take;
    // From the state now: the run can end, or start its EAS open, while the take runs. A state that
    // holds no lock any more keeps no socket.
    const now = nextRunState(this.#state, taking);
    if (now && holdsLock(now)) this.#handle = take.lock;
    else take.lock.release();
    this.#commit(taking);
    return SETTLED;
  }

  /**
   * Record the pid found listening on `port` (`./runRecord`). Nothing when no lock is held, or
   * when the lock answers for another port by now.
   */
  noteServerPid(port: number, serverPid: number): void {
    this.#handle?.noteServerPid(port, serverPid);
  }

  setPlanningStep(step: DevPlanningStep): void {
    this.#planningStep = step;
    this.#answer();
  }

  setPlan(plan: StartPlan): void {
    this.#plan = plan;
    this.#answer();
  }

  setBuildStep(step: DevBuildStep): void {
    this.#step = step;
    this.#answer();
  }

  setDevice(platform: DevRunApp['platform'], device: DevRunApp['device']): void {
    this.#setApp(platform, { device });
  }

  setOpenResult(platform: DevRunApp['platform'], open: DevAppOpenResult): void {
    this.#setApp(platform, { open });
  }

  #setApp(platform: DevRunApp['platform'], change: Partial<DevRunApp>): void {
    this.#app = { device: null, open: null, ...this.#app, platform, ...change };
    this.#answer();
  }

  /** Answer with what the run knows now. */
  #answer(): void {
    if (holdsLock(this.#state)) this.#handle?.update(this.#lockInfo(this.#state));
  }

  #lockInfo(state: HoldingState): DevRunInfo {
    const run = {
      pid: process.pid,
      startedAt: new Date(state.since).toISOString(),
      projectRoot: this.#projectRoot,
      easPlatform: this.#intent.easPlatform ?? null,
      localOpenPlatform: this.#intent.localOpenPlatform ?? null,
      easOpenFinished: state.easOpen === 'returned',
      app: this.#app,
      ...(this.#plan ? { plan: this.#plan } : {}),
    };
    if (state.phase === 'planning') {
      return {
        ...run,
        phase: 'planning',
        port: null,
        url: null,
        namedPort: this.#intent.namedPort ?? null,
        planningStep: this.#planningStep,
      };
    }
    return {
      ...run,
      url: `http://127.0.0.1:${state.port}`,
      port: state.port,
      portReported: state.source === 'reported',
      phase: state.phase,
      ...(state.phase === 'building' && state.sharedBuildWaiting
        ? { sharedBuildWaiting: true as const }
        : {}),
      ...(state.phase === 'building' && this.#step ? { step: this.#step } : {}),
    };
  }

  /** Every event but a take. */
  apply(runEvent: Exclude<RunEvent, Published | PlanStarted>): void {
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
    if (runEvent.type === 'foreign-port' && next.phase !== 'released') {
      // The only port left to name is another project's dev server, and publishing it would
      // point every command of this project at that project.
      event('dev_lock_skipped', {
        address: lockAddressOrEmpty(this.#projectRoot),
        reason: 'foreign-port',
      });
    }
    if (holdsLock(next)) {
      this.#answer();
      if (!namesServer(from) && runEvent.type === 'published') {
        removeOlderLogSync(this.#projectRoot);
        this.#reportServer(runEvent);
      }
      return;
    }
    this.#handle?.release();
    this.#handle = null;
  }

  /** The lock names a dev server from now on. */
  #reportServer({ port, source }: Published): void {
    if (!this.#handle) return;
    event('dev_lock_acquired', {
      address: this.#handle.address,
      url: `http://127.0.0.1:${port}`,
      port,
      portSource: source,
      pid: process.pid,
    });
  }
}

function holdsLock(state: RunState): state is HoldingState {
  return state.phase !== 'unlocked' && state.phase !== 'released';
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
  intent: RunIntent = {}
): Promise<T> {
  const lock = new RunLock(projectRoot, intent);
  const watch = stopWhenRootIsDeleted(projectRoot);
  try {
    return await run(lock);
  } finally {
    clearInterval(watch);
    lock.apply({ type: 'run-ended' });
  }
}

const ROOT_CHECK_INTERVAL_MS = 5_000;

/**
 * The lock's socket goes with the project, so no command can find or stop this run any more. The
 * signal ends it as `dev:stop` does, with its dev server.
 *
 * @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization
 */
function stopWhenRootIsDeleted(projectRoot: string): NodeJS.Timeout {
  const watch = setInterval(() => {
    if (!rootDeleted(projectRoot)) return;
    clearInterval(watch);
    Log.error(`The project ${projectRoot} no longer exists, so its dev server stops.`);
    process.kill(process.pid, 'SIGTERM');
  }, ROOT_CHECK_INTERVAL_MS);
  watch.unref();
  return watch;
}

/** Take the lock's address to answer with `info`, and report how the take went. */
async function settleTakeAsync(
  info: DevRunInfo
): Promise<{ status: 'acquired'; lock: DevServerLockHandle } | PublishOutcome> {
  try {
    const result = await acquireDevServerLockAsync(info);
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
        return { status: 'failed', error: result.error };
    }
  } catch (error: unknown) {
    // A take that threw names no holder, so the run goes on without a lock.
    debugEvent('dev_lock_skipped', {
      address: lockAddressOrEmpty(info.projectRoot),
      reason: 'error',
      error: debugEvent.error(error as Error),
    });
    return SETTLED;
  }
}
