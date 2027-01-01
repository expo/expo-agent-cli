// @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization
import os from 'node:os';

import { CommandError } from './errors';

/**
 * The signals that ask a command to stop: two keys of the terminal, `kill`, and a terminal that
 * closed. A child in a process group of its own gets none of them from the terminal, so the process
 * that waits for it listens to all of them.
 */
const STOP_SIGNALS: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT'];

/** @returns the end of the listener. While it listens, a stop signal does not end this process. */
export function onStopSignal(listener: (signal: NodeJS.Signals) => void): () => void {
  for (const signal of STOP_SIGNALS) process.on(signal, listener);
  return () => {
    for (const signal of STOP_SIGNALS) process.off(signal, listener);
  };
}

export function isStopSignal(signal: NodeJS.Signals | null | undefined): boolean {
  return signal != null && STOP_SIGNALS.includes(signal);
}

/** The exit code that a shell gives a process which a signal ended. */
export function signalExitCode(signal: NodeJS.Signals): number {
  return 128 + os.constants.signals[signal];
}

/** The error of a command that a signal stopped during one of its steps. */
export function interruptedError(signal: NodeJS.Signals): CommandError {
  const error = new CommandError(
    'INTERRUPTED',
    `This command stopped on ${signal}. The step it reached ended, and no later step ran.\nHow: run the command again.`
  );
  error.exitCode = signalExitCode(signal);
  return error;
}
