// @ref llp/0005-runtime-loop-tools.rfc.md §Stopping the app

import type { ChildProcess } from 'node:child_process';

import { killProcessTree } from '../utils/processGroup';
import { spawnCaptureAsync } from '../utils/spawnCapture';
import { windowsTaskkillCommand } from '../utils/windowsShim';
import { isProcessAlive } from './processLiveness';
import type { DevStopOptions } from './resolveStopOptions';

export const POLL_INTERVAL_MS = 150;

export interface SignalOutcome {
  /** The process is gone. */
  stopped: boolean;
  /** The signal sent, or null when it could not be delivered. */
  signal: NodeJS.Signals | null;
  reason: 'still-running' | null;
  detail: string | null;
  processStillRunning: boolean;
  portStillAnswering: boolean;
  waitedMs: number;
}

/** Signal `pid` and wait for it to go. */
export async function signalAndWaitAsync(
  pid: number,
  port: number,
  options: Pick<DevStopOptions, 'signal' | 'timeoutMs'>,
  startedAt: number
): Promise<SignalOutcome> {
  const sent = await signalProcessAsync(pid, options.signal);
  if (!sent.delivered && isProcessAlive(pid)) {
    // Nothing reached it (another user's process), so a wait would only wait.
    return {
      stopped: false,
      signal: null,
      reason: 'still-running',
      detail: `${options.signal} could not be sent to ${pid}${sent.error ? `: ${sent.error}` : ''}`,
      processStillRunning: true,
      portStillAnswering: !(await isPortFreeAsync(port)),
      waitedMs: Date.now() - startedAt,
    };
  }
  const outcome = await waitForProcessGoneAsync(pid, port, options.timeoutMs);
  return {
    stopped: outcome.processGone,
    signal: sent.delivered ? options.signal : null,
    reason: outcome.processGone ? null : 'still-running',
    detail: outcome.processGone
      ? null
      : `${options.signal} was sent to ${pid}, and that process was still running ${options.timeoutMs}ms later`,
    processStillRunning: !outcome.processGone,
    portStillAnswering: !outcome.portFree,
    waitedMs: Date.now() - startedAt,
  };
}

/**
 * Send a signal to a pid; a delivery failure is a result, not an exception.
 *
 * On Windows `process.kill` ends only the named process, and a batch shim's bundler child would
 * survive, so `taskkill /T` ends the tree. taskkill exits non-zero when a tree member ended on its
 * own first, so the pid decides: alive before the call and gone after it means delivered.
 */
export async function signalProcessAsync(
  pid: number,
  signal: NodeJS.Signals
): Promise<{ delivered: boolean; error?: string }> {
  if (process.platform === 'win32') {
    const wasAlive = isProcessAlive(pid);
    const result = await spawnCaptureAsync(
      windowsTaskkillCommand(),
      ['/PID', String(pid), '/T', '/F'],
      {
        timeoutMs: 5000,
      }
    );
    if (result.spawnError) return { delivered: false, error: result.spawnError.message };
    if (result.exitCode === 0) return { delivered: true };
    return {
      delivered: wasAlive && !isProcessAlive(pid),
      error: `taskkill exited with ${result.exitCode}: ${result.stderr.trim()}`,
    };
  }
  try {
    process.kill(pid, signal);
    return { delivered: true };
  } catch (error: unknown) {
    return { delivered: false, error: error instanceof Error ? error.message : String(error) };
  }
}

async function waitForProcessGoneAsync(
  pid: number,
  port: number,
  timeoutMs: number
): Promise<{ processGone: boolean; portFree: boolean }> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const processGone = !isProcessAlive(pid);
    if (processGone) {
      return { processGone, portFree: await isPortFreeAsync(port) };
    }
    if (Date.now() + POLL_INTERVAL_MS >= deadline) {
      return { processGone, portFree: await isPortFreeAsync(port) };
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
}

/** Whether nothing listens on the port: a refused connection, not a slow answer. */
export async function isPortFreeAsync(port: number): Promise<boolean> {
  try {
    await fetch(`http://127.0.0.1:${port}/status`, {
      signal: AbortSignal.timeout(400),
    });
    return false;
  } catch (error: unknown) {
    // A listener that does not answer in time is still a listener.
    return !(error instanceof Error && error.name === 'TimeoutError');
  }
}

/** Stop the spawned child while its process handle is live, then wait for its exit. */
export async function stopDetachedChildAsync(
  child: ChildProcess,
  gone: AbortSignal
): Promise<boolean> {
  if (gone.aborted || child.exitCode != null || child.signalCode != null) return true;
  return await new Promise<boolean>((resolve) => {
    const finished = () => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      gone.removeEventListener('abort', finished);
      resolve(false);
    }, 10000);
    gone.addEventListener('abort', finished, { once: true });
    if (process.platform === 'win32') {
      killProcessTree(child, 'SIGTERM');
    } else {
      child.kill('SIGTERM');
    }
  });
}
