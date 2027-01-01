// @ref llp/0026-dev-owns-the-open.rfc.md
// @ref llp/0035-one-device-per-worktree.rfc.md §Preserved sessions
import type { AcquireResult } from '../deviceBinding';
import type { DevAppOpenResult, RunLock } from '../devLock';
import { readLastLoggedDevServerPort, readPortArg } from '../devLock/port';
import { EXIT_OUTCOME_FAILED } from '../exitCodes';
import { Log } from '../log';
import { event as planEvent } from '../plan/events';
import { rerunDevCommand } from '../plan/rerun';
import type { NativePlatform, PlanPlatform } from '../plan/types';
import { PROGRAM_PREFIX } from '../programName';
import type { PlanStep, StartPlan } from '../project/types';
import { runDevServerAsync, type DevServerRun } from '../start/startAsync';
import { CommandError } from '../utils/errors';
import { isInteractive } from '../utils/interactive';
import type { SubprocessOutput } from '../utils/subprocess';
import { portDemandedError, warnPortMove } from './devServerPort';
import { event as devEvent } from './events';
import { buildsBeforeServing, resolveBuildPlatform, withPortArg } from './forwardedArgs';
import { recordLastDevRequest } from './lastRequest';
import { prepareBuildLog } from './logFile';
import { easRunLifecycle, type SessionBuild } from './openAppEas';
import { notOpenedText } from './openOutcome';
import {
  defaultMetroPort,
  detectPortCollision,
  findFreePortAsync,
  type PortCollision,
} from './portCollision';
import {
  easOpenPlatform,
  localOpenPlatform,
  requestedOpenPlatform,
  type DevOptions,
} from './resolveOptions';
import { takeRunLockAsync } from './runningDevServer';
import type { RunSteps } from './runSteps';

type RunScope = { lock: RunLock; steps: RunSteps };

interface DevServerAttempt {
  args: string[];
  spawnedAt: number;
  result: DevServerRun;
}

/** A runner for one plan. Reuse it across serving attempts to keep one app-open attempt. */
export class DevServerStepRunner {
  /** The EAS device platform to publish on the run lock, when EAS opening is enabled. */
  readonly easPlatform: NativePlatform | null;
  private readonly openPlatform: NativePlatform | null;
  private openAttempted = false;

  constructor(
    private readonly projectRoot: string,
    private readonly plan: StartPlan,
    private readonly options: DevOptions,
    private readonly acquired: AcquireResult | null,
    private readonly output: SubprocessOutput
  ) {
    // @ref llp/0026-dev-owns-the-open.rfc.md §The stub tier and devices
    this.openPlatform =
      options.deviceBackend === 'eas' ? requestedOpenPlatform(options) : localOpenPlatform(options);
    this.easPlatform = this.openPlatform ? easOpenPlatform(options) : null;
  }

  /** Run one serving step and return the arguments used by its final attempt. */
  async runAsync(
    step: PlanStep,
    args: string[],
    easBuild: SessionBuild,
    scope: RunScope
  ): Promise<{ args: string[]; result: DevServerRun }> {
    const runAttempt = (stepArgs: string[]) =>
      this.runAttemptAsync(step, stepArgs, easBuild, scope);
    const first = await runAttempt(args);
    // @ref llp/0010-agent-conventions.rfc.md §Needs-human protocol
    // `expo run:*` can exit 0 after skipping its dev server.
    const collision = portCollisionIn(this.projectRoot, first);
    if (!collision) {
      return { args: first.args, result: first.result };
    }

    const { options } = this;
    if (options.port != null) {
      throw await portDemandedError(options.port, options);
    }
    const askedPort = readPortArg(args) ?? defaultMetroPort();
    scope.steps.assertNotInterrupted();
    // @ref llp/0035-one-device-per-worktree.rfc.md §Preserved sessions
    // Once opening starts, the run can release its lock when the open and server both end.
    const retry = this.openAttempted
      ? null
      : await retryOnFreePortAsync(collision, args, this.plan.devServerPort, runAttempt);
    const last = retry ?? first;
    if (portCollisionIn(this.projectRoot, last) != null) {
      planEvent('start_plan_step_exit', { id: step.id, code: last.result.exitCode });
      throw await portTakenAfterRetryError({
        step,
        args: last.args,
        askedPort,
        movedTo: retry ? readPortArg(retry.args) : null,
        exitCode: last.result.exitCode,
        callerArgv: options.callerArgv,
        platform: options.platform,
      });
    }
    return { args: last.args, result: last.result };
  }

  private async runAttemptAsync(
    step: PlanStep,
    args: string[],
    easBuild: SessionBuild,
    { lock, steps }: RunScope
  ): Promise<DevServerAttempt> {
    const { projectRoot, plan, options, acquired, output } = this;
    // `expo run:*` installs and launches the app itself.
    const openPlatform = step.argv[1] === 'start' ? this.openPlatform : null;
    const phase = buildsBeforeServing(step.argv[1]) ? ('building' as const) : ('serving' as const);
    const port = readPortArg(args);
    if (port != null) {
      const planned = { port, phase, easPlatform: openPlatform ? this.easPlatform : null };
      await takeRunLockAsync(lock, projectRoot, planned, options);
    }
    const spawnedAt = Date.now();
    // Session cleanup stays inside the active step so interruption waits for it.
    const result = await steps.stepAsync(async (signal) => {
      let attemptActive = true;
      const stillWanted = () => attemptActive && !steps.interrupted;
      const easPlatform = openPlatform ? this.easPlatform : null;
      const eas = easPlatform
        ? easRunLifecycle(projectRoot, {
            platform: easPlatform,
            expoGo: plan.target === 'expo-go',
            fingerprintCache: options.fingerprintCache,
            keepSession: options.detachedChild,
            onOpened: () => recordLastDevRequest(projectRoot, options, { easOpened: true }),
          })
        : null;
      return await runDevServerAsync(projectRoot, args, {
        agentSkills: options.agentSkills,
        output,
        // @ref llp/0012-build-explain.rfc.md §What ships
        logFile: prepareBuildLog(projectRoot, resolveBuildPlatform(step), output),
        signal,
        lock,
        phase,
        // @ref llp/0035-one-device-per-worktree.rfc.md §Preserved sessions
        easPlatform: eas?.platform ?? null,
        onDevServer: openPlatform
          ? ({ url }) => {
              if (this.openAttempted) return;
              this.openAttempted = true;
              if (eas) {
                lock.apply({ type: 'eas-open-started' });
                eas.open({ devServerUrl: url, stillWanted, ...easBuild });
                void eas.finished.then((open) => {
                  lock.setOpenResult(openPlatform, open);
                  lock.apply({ type: 'eas-open-returned' });
                });
              } else {
                void openAppForRunAsync(
                  projectRoot,
                  plan,
                  openPlatform,
                  url,
                  stillWanted,
                  acquired
                ).then((open) => lock.setOpenResult(openPlatform, open));
              }
            }
          : undefined,
      }).finally(async () => {
        attemptActive = false;
        await eas?.finishAsync();
      });
    });
    return { args, spawnedAt, result };
  }
}

/**
 * The collision a dev-server step's output reports on the step's own port, or null. A `run:*`
 * step's output carries Gradle and Xcode output too, where an `EADDRINUSE` is another listener. A
 * collision that names no port (`Use port N instead?` alone) still counts. `start.log` holds the
 * port for `@expo/cli` 57 and older.
 */
function portCollisionIn(
  projectRoot: string,
  { args, result, spawnedAt }: DevServerAttempt
): PortCollision | null {
  if (
    result.port?.source === 'reported' ||
    readLastLoggedDevServerPort(projectRoot, { since: spawnedAt }) != null
  ) {
    return null;
  }
  const collision = detectPortCollision(`${result.stderr}\n${result.stdout}`);
  const stepPort = readPortArg(args) ?? defaultMetroPort();
  if (collision?.requestedPort != null && collision.requestedPort !== stepPort) {
    return null;
  }
  return collision;
}

async function retryOnFreePortAsync(
  collision: PortCollision,
  args: string[],
  planned: StartPlan['devServerPort'],
  runAttempt: (stepArgs: string[]) => Promise<DevServerAttempt>
): Promise<DevServerAttempt | null> {
  const asked = planned?.port ?? collision.requestedPort ?? defaultMetroPort();
  const free = await findFreePortAsync(collision.offeredPort ?? asked + 1);
  const busy = planned?.port ?? collision.requestedPort;

  devEvent('start_plan_port_retry', {
    busyPort: busy,
    offeredPort: collision.offeredPort,
    port: free,
  });

  if (free == null) {
    return null;
  }

  warnPortMove(
    { busy, to: free, when: 'retry' },
    planned?.movedFrom ?? planned?.port ?? collision.requestedPort
  );
  return await runAttempt(withPortArg(args, free));
}

// @ref llp/0010-agent-conventions.rfc.md §Exit codes
async function portTakenAfterRetryError(stop: {
  step: PlanStep;
  args: string[];
  askedPort: number;
  movedTo: number | null;
  exitCode: number;
  callerArgv: string[];
  platform: PlanPlatform;
}): Promise<CommandError> {
  const { askedPort, movedTo } = stop;
  const { findPortListenerAsync } = require('./portListener') as typeof import('./portListener');
  const { isExpoDevServerAsync, looksLikeDevServerProcess } =
    require('./stopAsync') as typeof import('./stopAsync');
  const taken = movedTo ?? askedPort;
  const [listener, free, answersAsDevServer] = await Promise.all([
    findPortListenerAsync(taken),
    findFreePortAsync(taken + 1),
    isExpoDevServerAsync(taken),
  ]);
  const holder = listener
    ? `pid ${listener.pid}${listener.command ? ` (${listener.command})` : ''}`
    : 'a process this machine would not name';
  const invocation = `npx ${stop.step.argv[0]} ${stop.args.join(' ')}`;
  const why =
    movedTo != null
      ? `Why: the step asked for port ${askedPort}, which was taken, and the one retry moved it to port ${movedTo}, which ${holder} bound before the dev server did.`
      : `Why: ${holder} holds port ${askedPort}, and no free port was found to retry on.`;
  const onFreePort =
    free == null ? null : rerunDevCommand(stop.platform, withPortArg(stop.callerArgv, free));
  const forceStop =
    answersAsDevServer && listener != null && looksLikeDevServerProcess(listener)
      ? `${PROGRAM_PREFIX} dev:stop --port ${taken} --force`
      : null;
  const how = onFreePort
    ? `How: start on a free port with "${onFreePort}".`
    : forceStop
      ? `How: stop the dev server on port ${taken} with "${forceStop}", which stops it only when it answers as an Expo dev server, then run this command again.`
      : `How: stop ${holder} on port ${taken} yourself, then run this command again.`;
  const error = new CommandError(
    'PORT_TAKEN_AFTER_RETRY',
    [
      `No dev server was started: "${invocation}" stopped on a busy port and exited ${stop.exitCode}.`,
      why,
      how,
    ].join('\n')
  );
  const suggested = onFreePort ?? forceStop;
  if (suggested) {
    error.suggestedCommand = suggested;
  }
  error.exitCode = EXIT_OUTCOME_FAILED;
  return error;
}

/** Never throws: `dev`'s server outlives a failed open. */
async function openAppForRunAsync(
  projectRoot: string,
  plan: StartPlan,
  platform: NativePlatform,
  devServerUrl: string,
  stillWanted: () => boolean,
  acquired: AcquireResult | null
): Promise<DevAppOpenResult> {
  const { openAppOnDeviceAsync } = require('./openApp') as typeof import('./openApp');
  let reason: string;
  try {
    const report = await openAppOnDeviceAsync(projectRoot, {
      platform,
      expoGo: plan.target === 'expo-go',
      devServerUrl,
      stillWanted,
      interactive: isInteractive(),
      device: acquired?.device ?? null,
      justBooted: acquired?.justBooted ?? false,
    });
    if (report.opened) {
      Log.progress(
        `Opened the app on the ${platform === 'ios' ? 'iOS simulator' : 'Android device'}${
          report.booted ? ' it booted' : ''
        }.`
      );
      return { opened: true, sessionId: null };
    }
    reason = report.reason ?? 'no reason was given';
  } catch (error: unknown) {
    reason = error instanceof Error ? error.message.split('\n', 1)[0]! : String(error);
  }
  const failed = { opened: false as const, sessionId: null, reason };
  if (stillWanted()) {
    const { state, how } = notOpenedText({ on: 'local', platform }, failed);
    Log.warn(`${state} The dev server is up. How: ${how}`);
  }
  return failed;
}
