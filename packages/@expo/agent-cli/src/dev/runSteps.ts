// @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization

import os from 'node:os';

import type { RunLock } from '../devLock';
import { rerunDevCommand } from '../plan/rerun';
import type { StartPlan } from '../project/types';
import { CommandError } from '../utils/errors';
import type { DevOptions } from './resolveOptions';
import { takeRunLockForPlanAsync } from './runningDevServer';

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
 * Run the steps of `plan`, and stop them between steps on SIGINT or SIGTERM. The run's lock first
 * says what the plan needs of it ({@link takeRunLockForPlanAsync}). The lock ends with its own
 * scope, in `devAsync`.
 *
 * @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization
 */
export async function withRunAsync<T>(
  projectRoot: string,
  plan: StartPlan,
  options: DevOptions,
  lock: RunLock,
  run: (steps: RunSteps) => Promise<T>
): Promise<T> {
  await takeRunLockForPlanAsync(lock, projectRoot, plan, options);
  const rerun = rerunDevCommand(options.platform, options.callerArgv, { preserveRunMode: true });
  return await withSignalsAsync(run, rerun);
}

async function withSignalsAsync<T>(
  run: (steps: RunSteps) => Promise<T>,
  rerun: string
): Promise<T> {
  let signal: NodeJS.Signals | null = null;
  let running = 0;
  const abort = new AbortController();
  const onSignal = (received: NodeJS.Signals) => {
    signal ??= received;
    abort.abort(interruptedError(signal, rerun));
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
      if (signal) throw interruptedError(signal, rerun);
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

/** The code of a run that a signal ended during a step. */
export const DEV_INTERRUPTED = 'DEV_INTERRUPTED';

function interruptedError(signal: NodeJS.Signals, rerun: string): CommandError {
  const error = new CommandError(
    DEV_INTERRUPTED,
    [
      `The dev run stopped on ${signal}. The step it reached ended, and no later step ran. An EAS build that was already submitted keeps running on EAS; "eas build:cancel" ends it.`,
      `How: run "${rerun}" to start again.`,
    ].join('\n')
  );
  error.suggestedCommand = rerun;
  error.exitCode = 128 + os.constants.signals[signal];
  return error;
}
