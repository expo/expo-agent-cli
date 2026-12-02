// @ref llp/0004-smart-start-and-project-state.rfc.md §A busy port
// One dev server per project. A foreground `dev` whose plan serves stops on this project's live
// lock: a second server could not hold it, so `status` and `dev:stop` could not see it.

import {
  lockAddressFor,
  probeDevServerLockAsync,
  publishPlannedPortAsync,
  readDevServerLockAsync,
  type DevServerLockInfo,
  type RunLock,
} from '../devLock';
import { isHeld } from '../devLock/runState';
import { EXIT_OUTCOME_FAILED } from '../exitCodes';
import { Log } from '../log';
import { readRebuildNeedAsync } from '../plan/rebuildNeed';
import { rerunDevCommand } from '../plan/rerun';
import { resolveStartPlanAsync } from '../plan/resolveAsync';
import type { NativePlatform, RebuildNeed } from '../plan/types';
import { probeProjectStateAsync } from '../project/probe';
import type { RunningDevServerPhase } from '../project/types';
import { PROGRAM_PREFIX } from '../programName';
import { probeBundlerAsync } from '../runtime/bundlerStatus';
import { defaultSmokePlatformAsync, smokeCommand } from '../smoke/suggest';
import { env } from '../utils/env';
import { CommandError } from '../utils/errors';
import { withSubprocessDeadlineAsync } from '../utils/subprocessDeadline';
import { devPlanRequest } from './planRequest';
import type { DevOptions } from './resolveOptions';
import { RUN_PHASE, runningRow } from './runPhase';

/** This project's live dev-server lock, and what its run does. `rebuild` is `none` unless it serves. */
export type RunningDevServer = {
  lock: DevServerLockInfo;
  phase: RunningDevServerPhase;
  rebuild: RebuildNeed;
};

/** The fingerprint, the plan and the device read together: a stalled one must not hold the refusal. */
const REBUILD_READ_TIMEOUT_MS = 20_000;

/**
 * The lock's phase picks the word; a `serving` lock also needs one `/status` probe of its URL.
 * `starting` covers a Metro that is not up, and another project's Metro on the lock's port while
 * this project's busy-port retry moves off it: there is nothing to open against yet.
 */
export async function runningDevServerAsync(
  projectRoot: string,
  lock: DevServerLockInfo,
  /** Not asked of a server with an EAS session: its stop would end a billed session. */
  readRebuildNeed: () => Promise<RebuildNeed> = async () => 'none',
  /** How long the probe waits for `/status`; the probe's own default when omitted. */
  probeTimeoutMs?: number
): Promise<RunningDevServer> {
  if (lock.phase !== 'serving') return { lock, phase: lock.phase, rebuild: 'none' };
  const probe = await probeBundlerAsync(lock.url, { projectRoot, timeoutMs: probeTimeoutMs });
  if (!probe.answering || probe.projectRootMatched === false) {
    return { lock, phase: 'starting', rebuild: 'none' };
  }
  return {
    lock,
    phase: 'serving',
    rebuild: lock.easPlatform == null ? await settleRebuildNeedAsync(readRebuildNeed) : 'none',
  };
}

/** A read that fails, or outlasts its deadline, leaves the refusal as it was. */
async function settleRebuildNeedAsync(read: () => Promise<RebuildNeed>): Promise<RebuildNeed> {
  try {
    return await withSubprocessDeadlineAsync(REBUILD_READ_TIMEOUT_MS, 'timed out', read);
  } catch {
    return 'none';
  }
}

/**
 * The stop for a run, with its smoke platform resolved: a `--web` caller gets the project's default.
 * Beside a server that serves it reads the plan, and still binds no device and records no request.
 */
export async function devServerRunningStopAsync(
  projectRoot: string,
  lock: DevServerLockInfo,
  options: DevOptions,
  { probeTimeoutMs }: { probeTimeoutMs?: number } = {}
): Promise<CommandError> {
  const eas = options.deviceBackend === 'eas';
  const running = await runningDevServerAsync(
    projectRoot,
    lock,
    async () => {
      if (eas || options.platform === 'web') return 'none';
      const state = await probeProjectStateAsync(projectRoot, {
        fingerprintCache: options.fingerprintCache,
      });
      const { plan } = await resolveStartPlanAsync(
        projectRoot,
        state,
        devPlanRequest(projectRoot, options)
      );
      return readRebuildNeedAsync(projectRoot, options.platform, plan, options);
    },
    probeTimeoutMs
  );
  const smokePlatform =
    options.platform === 'web' ? await defaultSmokePlatformAsync(projectRoot) : options.platform;
  return devServerRunningError(running, smokePlatform, {
    eas,
    devCommand: rerunDevCommand(options.platform, options.callerArgv),
  });
}

/** One sentence for the plan's `Why` list, when the run stops instead of starting a second server. */
export function devServerRunningReason({ lock, phase, rebuild }: RunningDevServer): string {
  const row = RUN_PHASE[phase];
  return `${row.state(lock)}; the run stops instead of starting a second ${row.second}.${
    rebuild === 'none' ? '' : ' The plan must build, and no build runs beside that dev server.'
  }`;
}

/**
 * The stop for a foreground `dev` that would serve while this project's dev server runs. An outcome
 * (llp/0010 §Exit codes). It never suggests the command that just failed, which would stop again.
 */
export function devServerRunningError(
  running: RunningDevServer,
  smokePlatform: NativePlatform,
  {
    eas = false,
    devCommand = `${PROGRAM_PREFIX} dev --${smokePlatform} --detach --wait-ready`,
  }: { eas?: boolean; devCommand?: string } = {}
): CommandError {
  const { lock, phase, rebuild } = running;
  const { port, pid } = lock;
  // A run whose device is on EAS reads the running server on the session.
  const smoke = `${smokeCommand(smokePlatform)}${eas ? ' --eas' : ''}`;
  const navigate = `${PROGRAM_PREFIX} navigate /${eas ? ' --eas' : ''}`;
  const row = runningRow(running, devCommand);
  const error = new CommandError(
    'DEV_SERVER_RUNNING',
    [
      `${row.state(lock)}, so nothing was started.`,
      `Why: ${row.why(lock)}`,
      `How: ${row.how({ smoke, navigate })}`,
    ].join('\n')
  );
  error.suggestedCommand = row.command ?? smoke;
  error.exitCode = EXIT_OUTCOME_FAILED;
  error.data = { port, pid, phase, rebuild };
  return error;
}

/**
 * Take the run's lock before a step that serves, or throw the stop of a run that lost it.
 *
 * @ref llp/0004-smart-start-and-project-state.rfc.md §A busy port
 */
export async function takeRunLockAsync(
  lock: RunLock,
  projectRoot: string,
  planned: Parameters<typeof publishPlannedPortAsync>[2],
  options: DevOptions
): Promise<void> {
  if (isHeld(lock.state)) return;
  const outcome = await publishPlannedPortAsync(lock, projectRoot, planned);
  if (outcome.status !== 'in-use') return;
  const holder = outcome.holder ?? (await readDevServerLockAsync(projectRoot));
  if (!holder) throw lockHeldError();
  throw await devServerRunningStopAsync(projectRoot, holder, options);
}

/** How often a run that waits asks the holder of the lock's address again. */
const HOLDER_POLL_MS = 250;

/**
 * Hold the lock's address from the start of a run, so only the run that holds it records its
 * request and binds a device. Another run that plans holds the address and answers nothing: this
 * run waits for it. That run names its dev server, and this run stops on it; or that run ends, and
 * this run takes the address.
 *
 * @ref llp/0004-smart-start-and-project-state.rfc.md §Dev-server lock — a run that plans.
 */
export async function reserveRunLockAsync(
  lock: RunLock,
  projectRoot: string,
  options: DevOptions
): Promise<void> {
  // Half of what a `--detach` parent gives its child, so the parent still relays this run's stop.
  const waitMs = env.AGENT_CLI_DETACH_TIMEOUT_MS / 2;
  const deadline = Date.now() + waitMs;
  for (let waits = false; ; waits = true) {
    const outcome = await lock.reserveAsync();
    if (outcome.status !== 'in-use') return;
    if (outcome.holder) throw await devServerRunningStopAsync(projectRoot, outcome.holder, options);
    if (!waits) {
      Log.progress(
        'Another dev run of this project is starting. This run waits until that run names its dev server or ends.'
      );
    }
    const holder = await holderAnswerAsync(projectRoot, deadline);
    if (holder === 'silent') throw lockHeldError(waitMs);
    // The holder spawned its dev server a moment ago, so this stop does not wait for `/status`: a
    // `--detach` parent gives its child 2 s to report the stop.
    if (holder) {
      throw await devServerRunningStopAsync(projectRoot, holder, options, {
        probeTimeoutMs: HOLDER_POLL_MS,
      });
    }
  }
}

/** What the holder of the address answers: its run, null once it let go, or `silent` at the deadline. */
async function holderAnswerAsync(
  projectRoot: string,
  deadline: number
): Promise<DevServerLockInfo | 'silent' | null> {
  const { address } = lockAddressFor(projectRoot);
  for (;;) {
    const probe = await probeDevServerLockAsync(address);
    if (probe.info || !probe.connected) return probe.info;
    if (Date.now() >= deadline) return 'silent';
    await new Promise((resolve) => setTimeout(resolve, HOLDER_POLL_MS));
  }
}

/**
 * The stop on a lock whose holder answered nothing about its run. After a wait of `silentForMs` the
 * holder is most likely a run that plans, which `status` and `dev:stop` do not see yet.
 */
function lockHeldError(silentForMs?: number): CommandError {
  const status = `${PROGRAM_PREFIX} status`;
  const error = new CommandError(
    'DEV_LOCK_HELD',
    silentForMs == null
      ? [
          `Another process holds this project's dev-server lock, so nothing was started.`,
          `Why: one project has one dev run. The holder did not say which run it is, so this run cannot name it, and a second run could not hold the lock.`,
          `How: run "${status}" to see the dev run, then run this command again, or stop it with "${PROGRAM_PREFIX} dev:stop".`,
        ].join('\n')
      : [
          `Another process holds this project's dev-server lock and named no dev server for ${Math.round(silentForMs / 1000)} s, so nothing was started.`,
          `Why: one project has one dev run. A dev run holds the lock and says nothing while it plans, and a device boot can keep it there for minutes. Until it names its dev server, "${status}" does not show it and "${PROGRAM_PREFIX} dev:stop" does not stop it.`,
          `How: run "${status}" until it shows the dev run, then run this command again. To end a run that still plans, end its process.`,
        ].join('\n')
  );
  error.suggestedCommand = status;
  error.exitCode = EXIT_OUTCOME_FAILED;
  return error;
}
