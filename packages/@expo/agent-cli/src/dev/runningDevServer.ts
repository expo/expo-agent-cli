// @ref llp/0004-smart-start-and-project-state.rfc.md §A busy port
// One dev server per project. A foreground `dev` whose plan serves stops on this project's live
// lock: a second server could not hold it, so `status` and `dev:stop` could not see it.

import {
  publishPlannedPortAsync,
  servedTarget,
  waitForLockHolderAsync,
  type DevServerLockInfo,
  type PublishOutcome,
  type RunLock,
} from '../devLock';
import { isHeld } from '../devLock/runState';
import { EXIT_OUTCOME_FAILED } from '../exitCodes';
import { dependsOnDevClientSync } from '../followups/projectFiles';
import { Log } from '../log';
import { previewLocalBuildAsync } from '../localBuilds/plan';
import { devicesDisabled, hostBindsPlatform } from '../deviceBinding';
import { resolveLaunchTargetAsync } from '../plan/launchTarget';
import { isUnchosenEasRoute, readRebuildNeedAsync } from '../plan/rebuildNeed';
import { rerunDevCommand } from '../plan/rerun';
import { resolveStartPlanAsync } from '../plan/resolveAsync';
import type { PlanPlatform, RebuildNeed } from '../plan/types';
import { probeReadyProjectAsync } from '../project/probe';
import type { RunningDevServerPhase, StartPlan } from '../project/types';
import { PROGRAM_PREFIX } from '../programName';
import { probeBundlerAsync } from '../runtime/bundlerStatus';
import { smokeCommand } from '../smoke/suggest';
import { CommandError } from '../utils/errors';
import { withSubprocessDeadlineAsync } from '../utils/subprocessDeadline';
import { WAITS_BESIDE_PLANNING_RUN } from './childVerdict';
import { isDevServerStep } from './forwardedArgs';
import { devPlanRequest, inspectOwnDeviceAsync } from './planRequest';
import type { DevOptions } from './resolveOptions';
import { RUN_PHASE, runningRow } from './runPhase';

/** This project's live dev-server lock, and what its run does. `rebuild` is `none` unless it serves. */
export type RunningDevServer = {
  lock: DevServerLockInfo;
  phase: RunningDevServerPhase;
  rebuild: RebuildNeed;
  /** Why the read of `rebuild` failed. `rebuild` is then `none`, and proves nothing. */
  unread?: string;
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
  {
    readRebuildNeed = async () => 'none',
    readSessionNeed = async () => (lock.easPlatform == null ? null : 'none'),
    probeTimeoutMs,
  }: {
    readRebuildNeed?: () => Promise<RebuildNeed>;
    /**
     * Asked first. Null leaves the answer to `readRebuildNeed`. The default leaves a server with an
     * EAS session alone: its stop would end a billed session.
     */
    readSessionNeed?: () => Promise<RebuildNeed | null>;
    /** How long the probe waits for `/status`; the probe's own default when omitted. */
    probeTimeoutMs?: number;
  } = {}
): Promise<RunningDevServer> {
  if (lock.phase !== 'serving') return { lock, phase: lock.phase, rebuild: 'none' };
  const probe = await probeBundlerAsync(lock.url, { projectRoot, timeoutMs: probeTimeoutMs });
  if (!probe.answering || probe.projectRootMatched === false) {
    return { lock, phase: 'starting', rebuild: 'none' };
  }
  return {
    lock,
    phase: 'serving',
    ...(await settleRebuildNeedAsync(
      async () => (await readSessionNeed()) ?? (await readRebuildNeed())
    )),
  };
}

/** A read that fails, or outlasts its deadline, leaves the refusal as it was. */
async function settleRebuildNeedAsync(
  read: () => Promise<RebuildNeed>
): Promise<Pick<RunningDevServer, 'rebuild' | 'unread'>> {
  const late = `the check did not finish within ${REBUILD_READ_TIMEOUT_MS / 1000} s`;
  try {
    return { rebuild: await withSubprocessDeadlineAsync(REBUILD_READ_TIMEOUT_MS, late, read) };
  } catch (error) {
    return { rebuild: 'none', unread: error instanceof Error ? error.message : String(error) };
  }
}

/** What the local run of `plan` needs before it can use the dev server of `lock`. */
export async function readServerNeedAsync(
  projectRoot: string,
  lock: DevServerLockInfo,
  plan: StartPlan,
  options: DevOptions
): Promise<RebuildNeed> {
  const { platform, deviceBackend } = options;
  const need = await readRebuildNeedAsync(projectRoot, platform, plan, options);
  if (need !== 'none' || platform === 'web' || deviceBackend === 'eas') return need;
  // `dev` refuses this plan, so a restart would only stop the server.
  if (isUnchosenEasRoute(plan)) return 'none';
  const served =
    servedTarget(lock, dependsOnDevClientSync(projectRoot)) ??
    (await resolveLaunchTargetAsync(projectRoot, platform, 'off')).installWithKind;
  const isOther = served != null && (served === 'expo-go') !== (plan.target === 'expo-go');
  return isOther ? 'other-app' : 'none';
}

/**
 * The stop for a run. Beside a server that serves it reads the plan, and still binds no device and records no request.
 */
export async function devServerRunningStopAsync(
  projectRoot: string,
  lock: DevServerLockInfo,
  options: DevOptions,
  { probeTimeoutMs }: { probeTimeoutMs?: number } = {}
): Promise<CommandError> {
  const eas = options.deviceBackend === 'eas';
  const running = await runningDevServerAsync(projectRoot, lock, {
    probeTimeoutMs,
    readRebuildNeed: async () => {
      const { platform } = options;
      if (eas || platform === 'web') return 'none';
      const bindsDevice = !devicesDisabled() && hostBindsPlatform(platform);
      const state = await probeReadyProjectAsync(projectRoot, {
        fingerprintCache: options.fingerprintCache,
      });
      const { plan } = await resolveStartPlanAsync(projectRoot, state, {
        ...devPlanRequest(projectRoot, options),
        acquireDevice: async () =>
          bindsDevice ? await inspectOwnDeviceAsync(projectRoot, platform, options) : null,
      });
      const localPlan = bindsDevice ? await previewLocalBuildAsync(plan, state, options) : plan;
      return readServerNeedAsync(projectRoot, lock, localPlan, options);
    },
  });
  return devServerRunningError(running, options.platform, {
    eas,
    devCommand: rerunDevCommand(options.platform, options.callerArgv),
  });
}

/** One sentence for the plan's `Why` list, when the run stops instead of starting a second server. */
export function devServerRunningReason(
  { lock, phase, rebuild, unread }: RunningDevServer,
  { eas = false } = {}
): string {
  const row = RUN_PHASE[phase];
  const unknown = unread
    ? ` Nothing says if the app on ${eas ? 'an EAS Simulator session' : 'the device'} matches this project: ${unread.replace(/\.$/, '')}.`
    : '';
  return `${row.state(lock)}; the run stops instead of starting a second ${row.second}.${
    rebuild === 'none'
      ? unknown
      : rebuild === 'stored'
        ? ' The dev server must stop before dev installs the stored development build.'
        : rebuild === 'missing'
          ? ' The dev server must stop before dev installs the development build.'
          : rebuild === 'other-app'
            ? ' That dev server opens the other app: Expo Go or a development build.'
            : eas && rebuild === 'proven'
              ? ' The app on the EAS Simulator session does not match this project, and a session keeps its app.'
              : ' The plan must build, and no build runs beside that dev server.'
  }`;
}

/**
 * The stop for a foreground `dev` that would serve while this project's dev server runs. An outcome
 * (llp/0010 §Exit codes). It never suggests the command that just failed, which would stop again.
 */
export function devServerRunningError(
  running: RunningDevServer,
  smokePlatform: PlanPlatform,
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
  const row = runningRow(running, devCommand, { eas });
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
 * Take the run's lock before a step that serves, or throw the stop of a run that lost it. Nothing
 * is taken while the run holds its lock.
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
  await takeOrStopAsync(projectRoot, options, () =>
    publishPlannedPortAsync(lock, projectRoot, planned)
  );
}

/**
 * What the run's lock does before the first step of `plan`. A plan that serves nothing names no dev
 * server, so the run lets go of the address. A plan with a step before its dev-server step takes
 * the lock now, with phase `building`. Otherwise the dev-server step takes it.
 *
 * @ref llp/0004-smart-start-and-project-state.rfc.md §Dev-server lock — a run that plans.
 */
export async function takeRunLockForPlanAsync(
  lock: RunLock,
  projectRoot: string,
  plan: StartPlan,
  easPlatform: DevServerLockInfo['easPlatform'],
  options: DevOptions
): Promise<void> {
  const port = plan.devServerPort?.port;
  const serving = plan.steps.findIndex(isDevServerStep);
  if (serving < 0) return lock.apply({ type: 'unreserved' });
  if (port != null && serving > 0) {
    await takeRunLockAsync(lock, projectRoot, { port, easPlatform, phase: 'building' }, options);
  }
}

/**
 * Hold the lock's address from the start of a run, so only the run that holds it records its
 * request and binds a device.
 *
 * @ref llp/0004-smart-start-and-project-state.rfc.md §Dev-server lock — a run that plans.
 */
export async function reserveRunLockAsync(
  lock: RunLock,
  projectRoot: string,
  options: DevOptions
): Promise<void> {
  await takeOrStopAsync(projectRoot, options, () => lock.reserveAsync());
}

/** How often a run that waits asks the holder of the lock's address again. */
const HOLDER_POLL_MS = 250;

/**
 * How long the stop on a holder that just named its run waits for that run's `/status`. The holder
 * spawned its dev server a moment ago, and a `--detach` parent gives its child 2 s to report the stop.
 */
const JUST_NAMED_STATUS_TIMEOUT_MS = 250;

/**
 * The one rule of each take of a run. A holder that names its run stops this run on it. A holder
 * that names none is a run that plans: this run waits. That run names its dev server, and this run
 * stops on it; or that run ends, and this run takes the address.
 *
 * @ref llp/0004-smart-start-and-project-state.rfc.md §Dev-server lock — a run that plans.
 */
async function takeOrStopAsync(
  projectRoot: string,
  options: DevOptions,
  takeAsync: () => Promise<PublishOutcome>
): Promise<void> {
  // Half of what a `--detach` parent gives its child, so the parent still relays this run's stop.
  const waitMs = options.detachTimeoutMs / 2;
  const deadline = Date.now() + waitMs;
  for (let waits = false; ; waits = true) {
    const outcome = await takeAsync();
    if (outcome.status !== 'in-use') return;
    if (outcome.holder) throw await devServerRunningStopAsync(projectRoot, outcome.holder, options);
    if (!waits) Log.progress(WAITS_BESIDE_PLANNING_RUN);
    const holder = await waitForLockHolderAsync(projectRoot, {
      deadline,
      intervalMs: HOLDER_POLL_MS,
    });
    if (holder.status === 'named') {
      throw await devServerRunningStopAsync(projectRoot, holder.info, options, {
        probeTimeoutMs: JUST_NAMED_STATUS_TIMEOUT_MS,
      });
    }
    if (holder.status !== 'gone') throw silentHolderError(waitMs);
  }
}

const STATUS_COMMAND = `${PROGRAM_PREFIX} status`;

/**
 * The stop on a holder that answered nothing for the whole wait. It is most likely a run that
 * plans, which `status` and `dev:stop` do not see yet.
 */
function silentHolderError(silentForMs: number): CommandError {
  const error = new CommandError(
    'DEV_LOCK_HELD',
    [
      `Another process holds this project's dev-server lock and named no dev server for ${Math.round(silentForMs / 1000)} s, so nothing was started.`,
      `Why: one project has one dev run. A dev run holds the lock and says nothing while it plans, and a device boot can keep it there for minutes. Until it names its dev server, "${STATUS_COMMAND}" does not show it and "${PROGRAM_PREFIX} dev:stop" does not stop it.`,
      `How: run "${STATUS_COMMAND}". It shows the dev run once that run serves. When it shows none, that run still plans or ended with no dev server: run this command again. To end a run that still plans, end its process.`,
    ].join('\n')
  );
  error.suggestedCommand = STATUS_COMMAND;
  error.exitCode = EXIT_OUTCOME_FAILED;
  return error;
}
