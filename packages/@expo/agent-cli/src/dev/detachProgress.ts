// @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization — what a detached start says
// on stderr while it waits. It reads the run's lock, never the run's log.

import type { DevRunInfo } from '../devLock';
import { SHARED_BUILD_WAIT_LINE } from '../localBuilds/lock';
import * as Log from '../log';
import { formatStartPlan } from '../plan/format';

const HEARTBEAT_MS = 60_000;

export interface DetachProgress {
  /** Say what is new in the run's answer. */
  see(run: DevRunInfo): void;
  hasSaid(text: string): boolean;
  stop(): void;
}

export function startDetachProgress({
  startedAt,
  timeoutMs,
  print,
}: {
  startedAt: number;
  timeoutMs: number | null;
  print: boolean;
}): DetachProgress {
  if (!print) return { see: () => {}, hasSaid: () => false, stop: () => {} };
  let step: string | null = null;
  const said = new Set<string>();
  const sayOnce = (line: string) => {
    if (said.has(line)) return;
    said.add(line);
    Log.progress(line);
  };
  const heartbeat = setInterval(() => {
    const waitedS = Math.round((Date.now() - startedAt) / 1000);
    const limit = timeoutMs == null ? '' : ` (--timeout is ${Math.round(timeoutMs / 1000)} s)`;
    Log.progress(
      `Still waiting for the detached run after ${waitedS} s${limit}${step ? `: ${step}` : ''}.`
    );
  }, HEARTBEAT_MS).unref();
  return {
    see(run) {
      if (run.plan) sayOnce(formatStartPlan(run.plan));
      step = stepOf(run);
      if (run.phase === 'building' && run.sharedBuildWaiting) sayOnce(SHARED_BUILD_WAIT_LINE);
      else if (run.phase === 'building' ? run.step : isDeviceStep(run))
        sayOnce(`The detached run ${step}.`);
    },
    hasSaid: (text) => [...said].some((line) => line.includes(text)),
    stop: () => clearInterval(heartbeat),
  };
}

function isDeviceStep(run: DevRunInfo): boolean {
  return run.phase === 'planning' && run.planningStep === 'device';
}

function stepOf(run: DevRunInfo): string {
  switch (run.phase) {
    case 'planning':
      return isDeviceStep(run) ? 'gets its device ready' : 'reads the project';
    case 'building':
      if (run.sharedBuildWaiting) return 'waits for the build of another worktree';
      return run.step
        ? `runs step ${run.step.index} of ${run.step.total} (${run.step.name})`
        : 'builds';
    default:
      return `has its dev server on ${run.url}`;
  }
}

/**
 * Say at the deadline that the command continues: it started an EAS session that has no binding
 * yet, so `dev:stop --eas` cannot find it. The caller clears the timeout.
 */
export function reportPastDeadline(remainingMs: number) {
  return setTimeout(
    () =>
      Log.progress(
        'The --timeout budget ended. This command is starting an EAS session that "dev:stop --eas" cannot find yet, so it continues until "dev:stop --eas" can.'
      ),
    remainingMs
  );
}
