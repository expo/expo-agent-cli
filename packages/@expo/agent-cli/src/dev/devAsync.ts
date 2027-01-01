// @ref llp/0004-smart-start-and-project-state.rfc.md §Plan contract
import {
  acquireDeviceAsync,
  acquireLine,
  deviceIdOf,
  devicesDisabled,
  hostBindsPlatform,
  inspectBindingAsync,
  localBackendOf,
  type AcquireResult,
  type DevicePlatform,
} from '../deviceBinding';
import { isExplicitChoiceRefusal } from '../deviceBinding/errors';
import { previewExplicitDeviceAsync } from '../deviceBinding/preview';
import { withRunLockAsync, type RunLock } from '../devLock';
import { readDevServerLockAsync } from '../devLock/client';
import type { DevServerLockInfo } from '../devLock/types';
import { buildStartPlanFollowUps, followUpsEnabled, reportFollowUps } from '../followups';
import { previewLocalBuildAsync } from '../localBuilds/plan';
import { Log } from '../log';
import { assertEasProjectConfiguredAsync } from '../needsHuman/easProject';
import { decideStartPlan, describeExpoGo } from '../plan/decide';
import { emitStartPlan } from '../plan/emit';
import { rerunDevCommand } from '../plan/rerun';
import { resolveStartPlanAsync } from '../plan/resolveAsync';
import { selectRunTarget } from '../plan/runTarget';
import type { PlanPlatform } from '../plan/types';
import { PROGRAM_NAME, PROGRAM_PREFIX } from '../programName';
import { probeProjectStateAsync } from '../project/probe';
import type { ProjectState, StartPlan } from '../project/types';
import { CONFIG_LOCATION, readAgentCliSettings } from '../settings/read';
import {
  EAS_REQUIREMENT,
  EAS_WHERE,
  LOCAL_WHERE,
  localRequirement,
  localTool,
} from '../toolchain/runsOn';
import { CommandError } from '../utils/errors';
import { currentTunnelUrlAsync } from './advertisedUrl';
import { explicitRequestOf, withoutDeviceArgs } from './deviceOption';
import {
  findUntrackedDevServerAsync,
  planDevServerPortAsync,
  portDemandedError,
  replaceUntrackedDevServerAsync,
  warnPortMove,
} from './devServerPort';
import { executeDevPlanAsync, type ExecutedDevPlan } from './executeDevPlanAsync';
import { isDevServerStep, withDevice, withForwardedExpoArgs } from './forwardedArgs';
import { recordLastDevRequest } from './lastRequest';
import { claimDetachedLog, detachedPidLine } from './logFile';
import { mayHaveOtherPlatformSession } from './openAppEas';
import { devPlanRequest } from './planRequest';
import { resolvePlannedPortAsync } from './portCollision';
import { easOpenRefusalAsync } from './reopenEas';
import { easOpenPlatform, localOpenPlatform, type DevOptions } from './resolveOptions';
import { writeRunErrorSync } from './runError';
import { PLANNED, resolveRunFollowUpsAsync } from './runFollowUps';
import {
  runningDevServerAsync,
  startRunLockAsync,
  type RunningDevServer,
} from './runningDevServer';
import { assertSessionAppAsync } from './sessionApp';
import type { OutcomeExitCode } from '../exitCodes';

/** @returns 0 after a successful foreground run or plan, or the detached parent's result. */
export async function devAsync(projectRoot: string, options: DevOptions): Promise<OutcomeExitCode> {
  // @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization — line 1 of the detached log.
  if (options.detachedChild) {
    Log.progress(detachedPidLine(process.pid));
  }
  if (options.device !== undefined && boundPlatform(options) == null) {
    throw deviceNotBindableError(options);
  }
  // @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization — before the probe, which the
  // child does.
  if (options.detach) {
    if (options.mode !== 'plan') await assertEasDeviceBackendAsync(projectRoot, options);
    const { devDetachAsync } = require('./detachAsync') as typeof import('./detachAsync');
    return (await devDetachAsync(projectRoot, options)).code;
  }
  // The one scope of the run's lock: it ends when the run stops while it plans, and when its plan ran.
  const run = await withRunLockAsync(
    projectRoot,
    (runLock) =>
      planOrRunAsync(projectRoot, options, runLock).catch((error: unknown) => {
        // No command waits for a run that no parent started and that never held the lock.
        if (options.detachedChild || runLock.state.phase !== 'unlocked') {
          writeRunErrorSync(projectRoot, error);
        }
        throw error;
      }),
    {
      localOpenPlatform: localOpenPlatform(options),
      easPlatform: easOpenPlatform(options),
      namedPort: options.port,
    }
  );
  if (run && options.json) {
    await reportRunResultAsync(projectRoot, run, options);
  }
  return 0;
}

async function assertEasDeviceBackendAsync(projectRoot: string, options: DevOptions) {
  if (options.deviceBackend === 'eas') await assertEasProjectConfiguredAsync(projectRoot);
}

/**
 * Take the project's lock: a run that comes second stops before the device. A plan reads the lock
 * instead, goes on, and stops in its port block.
 *
 * @ref llp/0004-smart-start-and-project-state.rfc.md §A busy port
 */
async function becomeProjectRunAsync(
  projectRoot: string,
  options: DevOptions,
  runLock: RunLock
): Promise<void> {
  await startRunLockAsync(runLock, projectRoot, options);
  // From here this run is the project's dev run, so its output is the project's log.
  claimDetachedLog(projectRoot);
  await assertEasDeviceBackendAsync(projectRoot, options);
}

/** @returns the run of the plan, or null for `--plan`. */
async function planOrRunAsync(
  projectRoot: string,
  options: DevOptions,
  runLock: RunLock
): Promise<ExecutedDevPlan | null> {
  const refused = await easRefusalAsync(projectRoot, options);
  if (refused) {
    if (options.mode === 'run') throw refused.refusal;
    await emitRefusedPlanAsync(projectRoot, options, refused);
    return null;
  }

  if (options.mode === 'run') await becomeProjectRunAsync(projectRoot, options, runLock);
  // The lock of another run: a run that got here holds the project's lock.
  const lock = options.mode === 'plan' ? await readDevServerLockAsync(projectRoot) : null;
  // Judged before the probe, stopped after the refusals: a run that refuses leaves it serving.
  const orphan = await findUntrackedDevServerAsync(projectRoot, lock, options);

  const state = await probeProjectStateAsync(projectRoot, {
    fingerprintCache: options.fingerprintCache,
  });
  // @ref llp/0035-one-device-per-worktree.rfc.md §How `dev` uses it — the resolver binds the device
  // for a draft that builds nothing, before its presence probe.
  const acquireDevice = deviceCallbackFor(
    projectRoot,
    options,
    lock,
    runLock,
    orphan.claim.claimedPort
  );
  // @ref llp/0015-backend-selection-and-config.rfc.md §The selection
  const {
    plan: forwardedPlan,
    acquired: boundEarly,
    dropped,
  } = await resolveDevPlanAsync(projectRoot, state, options, acquireDevice);

  const draft =
    options.mode === 'plan' && boundPlatform(options)
      ? await previewLocalBuildAsync(forwardedPlan, state, options)
      : forwardedPlan;
  let plan = await planDevServerPortAsync(projectRoot, lock, draft, options, orphan.claim);
  warnDroppedExpoArgs(plan, dropped);

  // A draft that builds is bound here, not in the resolver: after the port check above and the
  // refusals below, so a run that refuses creates no simulator, and `--plan` only inspects.
  const bindsHere = forwardedPlan.buildLocation != null;
  const stopped = plan.devServerPort?.state === 'running';
  let acquired = boundEarly;
  const implicitEas =
    plan.buildLocation?.runsOn === 'eas' && plan.buildLocation.selection?.implicit === true;

  // @ref llp/0009-smart-followups.rfc.md §Examples per command
  if (options.mode === 'plan') {
    // A plan that stops binds nothing, so it says nothing about a device.
    if (!implicitEas && !stopped) {
      if (bindsHere) {
        acquired = await acquireDevice(plan);
      }
      plan = await withPlannedDevice(projectRoot, plan, acquired, options);
    }
    emitPlanOnly(plan, state, options);
    return null;
  }

  // @ref llp/0015-backend-selection-and-config.rfc.md §The selection — named, not taken.
  if (implicitEas) {
    throw implicitEasRouteError(plan, options.platform);
  }

  await assertSessionAppAsync(projectRoot, options, {
    expoGo: plan.target === 'expo-go',
    lock: null,
  });

  if (options.deviceBackend !== 'eas' && plan.buildLocation?.runsOn === 'eas') {
    await assertEasProjectConfiguredAsync(projectRoot);
  }

  plan = await replaceUntrackedDevServerAsync(projectRoot, plan, orphan, options);
  if (bindsHere) {
    acquired = await acquireDevice(plan);
  }
  if (acquired) {
    plan = withDevice(plan, deviceIdOf(acquired.device));
  }

  if (plan.devServerPort?.movedFrom != null) {
    warnPortMove(
      { busy: plan.devServerPort.movedFrom, to: plan.devServerPort.port, when: 'plan' },
      plan.devServerPort.movedFrom
    );
  }

  // After the last refusal: `status` and `smoke` suggest the record as the command to run again.
  recordLastDevRequest(projectRoot, options);

  // The shared-build lookup can change the plan while this run waits for its fingerprint.
  return await executeDevPlanAsync(
    projectRoot,
    plan,
    state,
    options,
    acquired,
    runLock,
    async (actual) => {
      runLock.setPlan(actual);
      emitStartPlan(actual, {
        mode: 'smart',
        print: options.json ? 'none' : 'text',
        followups: [],
      });
      warnUnbuildable(actual);
      if (!options.json) {
        reportFollowUps(
          'dev',
          await resolveRunFollowUpsAsync(projectRoot, actual, options, PLANNED),
          {}
        );
      }
    }
  );
}

interface EasRefusal {
  refusal: CommandError;
  /** This project's dev server, when one runs. */
  running: RunningDevServer | null;
}

/**
 * Whether a session on another platform stops this run, asked before the lock, a build or a port.
 * Null leaves the run and its plan as they are, also beside a run that builds, starts, or opens its
 * own session for this platform. The parent of a detached child asked before the spawn.
 */
// @ref llp/0035-one-device-per-worktree.rfc.md §One session per worktree at the open
async function easRefusalAsync(
  projectRoot: string,
  options: DevOptions
): Promise<EasRefusal | null> {
  const platform = options.detachedChild ? null : easOpenPlatform(options);
  if (!platform || !mayHaveOtherPlatformSession(projectRoot, platform)) return null;
  const lock = await readDevServerLockAsync(projectRoot);
  if (lock?.easPlatform === platform && !lock.easOpenFinished) return null;
  const running = lock && (await runningDevServerAsync(projectRoot, lock));
  if (running && running.phase !== 'serving') return null;
  const refusal = await easOpenRefusalAsync(
    projectRoot,
    platform,
    lock && { lock, tunnelUrl: await currentTunnelUrlAsync(projectRoot) }
  );
  return refusal && { refusal, running };
}

/** The `--plan` of a run that {@link easRefusalAsync} stops: no steps, and the way out. */
async function emitRefusedPlanAsync(
  projectRoot: string,
  options: DevOptions,
  { refusal, running }: EasRefusal
): Promise<void> {
  const state = await probeProjectStateAsync(projectRoot, {
    fingerprintCache: options.fingerprintCache,
  });
  const { settings } = readAgentCliSettings(projectRoot);
  const runTarget = selectRunTarget({ requested: options.runTarget, configured: settings.target });
  const plan: StartPlan = {
    target: decideStartPlan(state, { platform: options.platform, runTarget }).target,
    rule: 'eas-open-refused',
    steps: [],
    buildLocation: null,
    ...(running && {
      devServerPort: {
        port: running.lock.port,
        movedFrom: null,
        state: 'running',
        phase: running.phase,
        rebuild: running.rebuild,
      },
    }),
    reasons: [
      ...`Will refuse — ${refusal.message}`.split('\n'),
      ...(runTarget ? [runTarget.why] : []),
      describeExpoGo(state),
    ],
  };
  const followups =
    followUpsEnabled(options.followups) && refusal.suggestedCommand
      ? [
          {
            id: 'eas-open-refused',
            command: refusal.suggestedCommand,
            why:
              refusal.code === 'CLOUD_SIMULATOR_PLATFORM_MISMATCH'
                ? 'Ends the EAS Simulator session and any dev server of this project. Then this worktree can start a session on the other platform.'
                : 'Stops the dev server, which has no tunnel.',
          },
        ]
      : [];
  emitPlanOnly(plan, state, options, followups);
}

async function resolveDevPlanAsync(
  projectRoot: string,
  state: ProjectState,
  options: DevOptions,
  acquireDevice: (draft: StartPlan) => Promise<AcquireResult | null>
) {
  const { plan: resolvedPlan, acquired: boundEarly } = await resolveStartPlanAsync(
    projectRoot,
    state,
    { acquireDevice, ...devPlanRequest(projectRoot, options) }
  );
  // @ref llp/0015-backend-selection-and-config.rfc.md §The device backend
  const resolved =
    options.deviceBackendSource === 'config' && options.open
      ? {
          ...resolvedPlan,
          reasons: [
            ...resolvedPlan.reasons,
            `The app runs on an EAS Simulator session because ${CONFIG_LOCATION} sets deviceBackend to "eas". A session bills until it stops: "${PROGRAM_PREFIX} dev:stop --eas" ends it, and --local runs on this machine instead.`,
          ],
        }
      : resolvedPlan;

  // @ref llp/0015-backend-selection-and-config.rfc.md §The plan approved is the plan run
  const { plan: forwardedPlan, dropped } = withForwardedExpoArgs(resolved, options.expoArgs);

  return { plan: forwardedPlan, acquired: boundEarly, dropped };
}

/** In `--json` mode, print the one object for a finished run. */
async function reportRunResultAsync(
  projectRoot: string,
  run: ExecutedDevPlan,
  options: DevOptions
): Promise<void> {
  const ran = run.plan;
  // A run whose last step started no dev server (a forwarded `--no-bundler`) has nothing that
  // reported a port, so its follow-ups read the plan, as they do before a run.
  const followups = await resolveRunFollowUpsAsync(
    projectRoot,
    ran,
    options,
    run.devServer ? { phase: 'ran', devServer: run.devServer } : PLANNED
  );
  reportFollowUps('dev', followups, { json: true });
  Log.log(JSON.stringify({ ...ran, followups }, null, 2));
}

/** Print the `--plan` result with its follow-ups. */
function emitPlanOnly(
  plan: StartPlan,
  state: ProjectState,
  options: DevOptions,
  followups = followUpsEnabled(options.followups)
    ? // The typed flag, not the resolved platform: the command that runs this plan asks for the same.
      buildStartPlanFollowUps(plan, state, options.platform, options.callerArgv, {
        eas: options.deviceBackend === 'eas',
      })
    : []
): void {
  emitStartPlan(plan, { mode: 'plan', json: options.json, followups });
  reportFollowUps('dev', followups, { json: options.json });
}

/** Warn that the last step is not `expo start`, so the forwarded options were not passed on. */
function warnDroppedExpoArgs(plan: StartPlan, dropped: string[]): void {
  const last = plan.steps.at(-1);
  if (dropped.length && last) {
    const directCommand =
      last.argv[0] === 'expo'
        ? `${PROGRAM_PREFIX} ${last.argv.slice(1).join(' ')}`
        : `npx ${last.argv.join(' ')}`;
    Log.warn(
      `The plan ends with "${last.argv.join(' ')}" instead of "expo start", so these options were not passed on: ${dropped.join(' ')}. Run "${PROGRAM_PREFIX} start ${dropped.join(' ')}" once the app is installed, or pass them to "${directCommand}" yourself.`
    );
  }
}

/**
 * The callback the resolver runs for a native draft, and `devAsync` runs for a draft that builds.
 *
 * @ref llp/0035-one-device-per-worktree.rfc.md §How `dev` uses it
 * A run refuses a taken named `--port` before it acquires, so it creates no device and then stops
 * on the port. `--plan` inspects the own binding and acquires nothing.
 */
function deviceCallbackFor(
  projectRoot: string,
  options: DevOptions,
  lock: DevServerLockInfo | null,
  runLock: RunLock,
  claimedPort: number | null // a killed run's dev server's port, busy until this run replaces it
): (draft: StartPlan) => Promise<AcquireResult | null> {
  return async (draft) => {
    if (lock) {
      return null;
    }
    const platform = boundPlatform(options);
    if (platform == null) {
      return null;
    }
    if (options.mode === 'plan') {
      return options.device === undefined
        ? await inspectOwnDeviceAsync(projectRoot, platform)
        : null;
    }
    if (options.port != null && options.port !== claimedPort && draft.steps.some(isDevServerStep)) {
      const planned = await resolvePlannedPortAsync(options.port);
      if (!planned.bindable) {
        throw await portDemandedError(options.port, options);
      }
    }
    runLock.setPlanningStep('device');
    const acquired = await acquireDeviceAsync(projectRoot, platform, {
      explicit: explicitRequestOf(options.device, options.callerArgv),
    });
    runLock.setDevice(platform, acquired.action);
    runLock.setPlanningStep('project');
    Log.progress(acquireLine(acquired));
    return acquired;
  };
}

/**
 * The platform this run binds a local device for, or null: `--web`, `--eas`, devices off, or a host
 * that cannot run the platform's device.
 */
function boundPlatform(options: DevOptions): DevicePlatform | null {
  const platform = options.platform;
  return (platform === 'ios' || platform === 'android') &&
    options.deviceBackend !== 'eas' &&
    !devicesDisabled() &&
    hostBindsPlatform(platform)
    ? platform
    : null;
}

/** `--device` on a run that binds no local device, which would drop the device it names. */
function deviceNotBindableError(options: DevOptions): CommandError {
  const why =
    options.platform === 'web'
      ? '--web serves the app to a browser, which needs no device'
      : devicesDisabled()
        ? 'AGENT_CLI_NO_DEVICE=1 turns every device off'
        : options.platform === 'ios'
          ? 'only macOS runs an iOS simulator'
          : 'this machine has no Android SDK';
  const command = rerunDevCommand(options.platform, withoutDeviceArgs(options.callerArgv));
  const error = new CommandError(
    'BAD_ARGS',
    `--device names a local device to bind, and ${why}, so nothing would use it.\nHow: remove --device, then run "${command}".`
  );
  error.suggestedCommand = command;
  return error;
}

/** `--plan`'s read of the own binding: the device as `reused` when it is up or down, else null. */
async function inspectOwnDeviceAsync(
  projectRoot: string,
  platform: DevicePlatform
): Promise<AcquireResult | null> {
  const inspection = await inspectBindingAsync(projectRoot, platform, localBackendOf(platform));
  return inspection.binding && (inspection.state === 'up' || inspection.state === 'not-up')
    ? { device: inspection.binding.device, justBooted: false, action: 'reused' }
    : null;
}

/** The `--plan` view: the steps pinned to the bound device, or the reason none is pinned yet. */
async function withPlannedDevice(
  projectRoot: string,
  plan: StartPlan,
  acquired: AcquireResult | null,
  options: DevOptions
): Promise<StartPlan> {
  const selectedPlatform = boundPlatform(options);
  const explicit = explicitRequestOf(options.device, options.callerArgv);
  if (selectedPlatform && explicit) {
    try {
      const { device, summary } = await previewExplicitDeviceAsync(
        projectRoot,
        selectedPlatform,
        explicit
      );
      return {
        ...withDevice(plan, deviceIdOf(device)),
        explicitDevice: { refuses: false, summary },
      };
    } catch (error) {
      if (!isExplicitChoiceRefusal(error)) throw error;
      return {
        ...plan,
        explicitDevice: {
          refuses: true,
          summary: error.message.split('\n')[0]!,
          how: error.suggestedCommand ?? null,
        },
      };
    }
  }
  if (acquired) {
    return withDevice(plan, deviceIdOf(acquired.device));
  }
  const platform = boundPlatform(options);
  return platform
    ? {
        ...plan,
        reasons: [
          ...plan.reasons,
          `The run will reuse or ${platform === 'ios' ? 'create a simulator' : 'start an emulator instance'} for this worktree, and pin the build steps to it.`,
        ],
      }
    : plan;
}

/**
 * The stop for a plan whose EAS route nobody chose.
 *
 * @ref llp/0015-backend-selection-and-config.rfc.md §The selection
 */
function implicitEasRouteError(plan: StartPlan, platform: PlanPlatform): CommandError {
  const location = plan.buildLocation!;
  const error = new CommandError(
    'EAS_ROUTE_NOT_CHOSEN',
    [
      `This machine cannot build for ${platform}, and nothing asked for the build to run on EAS — so nothing ran.`,
      `Why: ${location.selection?.because ?? `this machine has no ${localTool(location.platform)}.`} A build on EAS and an EAS Simulator session use EAS credits, and this CLI spends them only when asked: with --eas on the command line, or "buildBackend": "eas" under expo.agent-cli in package.json.`,
      `How: run "${PROGRAM_PREFIX} dev --${platform} --eas" to build on EAS and run the app on an EAS Simulator session, or install ${localRequirement(location.platform)} and run "${PROGRAM_PREFIX} dev --${platform} --local" to build here. "${PROGRAM_PREFIX} dev --${platform} --plan" shows the steps either way.`,
    ].join('\n')
  );
  error.suggestedCommand = `${PROGRAM_PREFIX} dev --${platform} --eas`;
  return error;
}

/**
 * Warn, once, when the plan builds here and this machine cannot. It names who asked for the local
 * build, so the reader knows which line to change.
 *
 * @ref llp/0015-backend-selection-and-config.rfc.md §The selection
 * Only for `missing`: `unknown` has established nothing, and a warning on every run is noise.
 */
function warnUnbuildable(plan: StartPlan): void {
  const location = plan.buildLocation;
  if (location?.runsOn !== 'local' || location.status !== 'missing') {
    return;
  }
  const tool = localTool(location.platform);
  const asked =
    location.selection?.source === 'flag'
      ? ' --local asked for this build to run here.'
      : location.selection?.source === 'config'
        ? ` The ${PROGRAM_NAME} config asks for this build to run here.`
        : '';
  Log.warn(
    `This plan builds ${LOCAL_WHERE} and this machine does not have ${tool}: ${location.detail}${asked} The build step will fail once it reaches the compiler. To build for ${location.platform} without ${tool}, run "${location.alternativeCommand}", which builds ${EAS_WHERE} and needs ${EAS_REQUIREMENT}.`
  );
}
