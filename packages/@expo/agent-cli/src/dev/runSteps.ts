// @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization

import os from 'node:os';

import type { DevServerLockInfo, RunLock } from '../devLock';
import { isDevServerStep } from './forwardedArgs';
import type { StartPlan } from '../project/types';
import { CommandError } from '../utils/errors';
import type { DevOptions } from './resolveOptions';
import { takeRunLockAsync } from './runningDevServer';

/** A signal waits for a running step to end, so a run marks its steps. */
export interface RunSteps {
  /**
   * Run one step, with its EAS exit work. A signal while it runs reaches its child, which ends it.
   * `work` passes `signal` to the spawn: a signal that comes before the child exists aborts it, so
   * the child never starts and the step rejects with `DEV_INTERRUPTED`.
   */
  stepAsync<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T>;
  readonly interrupted: boolean;
  assertNotInterrupted(): void;
}

/**
 * Run `run` under the run's lock, and stop it between steps on SIGINT or SIGTERM. The lock ends
 * with the run. When a step runs before the dev-server step, the run takes the lock first, with
 * phase `building`. Otherwise the dev-server step takes it. A run that loses the take stops there,
 * with `DEV_SERVER_RUNNING`. A plan that serves nothing lets go of the address it reserved.
 *
 * @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization
 */
export async function withRunAsync<T>(
  projectRoot: string,
  plan: StartPlan,
  options: DevOptions,
  easPlatform: DevServerLockInfo['easPlatform'],
  lock: RunLock,
  run: (lock: RunLock, steps: RunSteps) => Promise<T>
): Promise<T> {
  try {
    const port = plan.devServerPort?.port;
    const serving = plan.steps.findIndex(isDevServerStep);
    if (serving < 0) lock.unreserve();
    if (port != null && serving > 0) {
      const planned = { port, easPlatform, phase: 'building' } as const;
      await takeRunLockAsync(lock, projectRoot, planned, options);
    }
    return await withSignalsAsync((steps) => run(lock, steps));
  } finally {
    lock.apply({ type: 'run-ended' });
  }
}

async function withSignalsAsync<T>(run: (steps: RunSteps) => Promise<T>): Promise<T> {
  let signal: NodeJS.Signals | null = null;
  let running = 0;
  const abort = new AbortController();
  const onSignal = (received: NodeJS.Signals) => {
    signal ??= received;
    abort.abort(interruptedError(signal));
    // A running step ends first, and the run stops after it. Between steps nothing runs to wait
    // for: end now, as Node does without a listener.
    if (running === 0) process.exit(128 + os.constants.signals[received]);
  };
  const steps: RunSteps = {
    async stepAsync(work) {
      running++;
      try {
        return await work(abort.signal);
      } finally {
        running--;
      }
    },
    get interrupted() {
      return signal != null;
    },
    assertNotInterrupted() {
      if (signal) throw interruptedError(signal);
    },
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  try {
    return await run(steps);
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
}

function interruptedError(signal: NodeJS.Signals): CommandError {
  const error = new CommandError(
    'DEV_INTERRUPTED',
    `The dev run stopped on ${signal}. The step it reached ended, and no later step ran. An EAS build that was already submitted keeps running on EAS; "eas build:cancel" ends it.`
  );
  error.exitCode = 128 + os.constants.signals[signal];
  return error;
}
