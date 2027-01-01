// @ref llp/0004-smart-start-and-project-state.rfc.md §Plan contract
import { deviceIdOf, type AcquireResult, type BoundDevice } from '../deviceBinding';
import { withLeaseExtendedAsync } from '../deviceBinding/renew';
import type { RunLock } from '../devLock';
import { readInstalledCopyAsync } from '../installedApp/installedCopy';
import { sharedBuildKey, resolveLocalBuildPlan } from '../localBuilds/plan';
import {
  confirmSharedBuildFingerprintAsync,
  openSharedBuildAsync,
  pruneSharedBuilds,
  saveSharedBuildAsync,
} from '../localBuilds/run';
import type { LocalBuildKey } from '../localBuilds/store';
import { Log } from '../log';
import { classifySubprocessFailure } from '../needsHuman/detect';
import { easAnswered, findSignInBlockerAsync } from '../needsHuman/easBlocker';
import { needsHumanErrorFrom } from '../needsHuman/error';
import { lastNonEmptyLine } from '../needsHuman/promptShape';
import { event as planEvent } from '../plan/events';
import { recordLastBuildFingerprint } from '../plan/lastBuild';
import { foregroundDevCommand, rerunDevCommand } from '../plan/rerun';
import type { NativePlatform, PlanPlatform } from '../plan/types';
import { PROGRAM_NAME, PROGRAM_PREFIX } from '../programName';
import {
  clearFingerprintMemo,
  generateFingerprintAsync,
  type FingerprintResult,
} from '../project/fingerprint';
import { clearFingerprintCache } from '../project/fingerprintCache';
import type { PlanStep, ProjectState, StartPlan } from '../project/types';
import { type DevServerRun } from '../start/startAsync';
import { dropEasNoneEntry } from '../status/easBuilds';
import { EAS_SIMULATOR_PROFILE } from '../toolchain/runsOn';
import { easCommandPrefix } from '../utils/easCli';
import { wrapUntrustedAppOutput } from '../runtime/untrusted';
import { readConfiguredAppId } from '../runtime/appId';
import { stopAppOnDeviceAsync } from '../runtime/appProcess';
import { ensureSimulatorProfileSync } from '../utils/easJson';
import { EXIT_ERROR } from '../exitCodes';
import { CommandError } from '../utils/errors';
import { runExpoAsync, spawnExpoAsync } from '../utils/expoCli';
import { isInteractive } from '../utils/interactive';
import { spawnSubprocessAsync, type SubprocessOutput } from '../utils/subprocess';
import { outputTail } from '../utils/text';
import {
  looksLikeWrapperCrash,
  wrapperCrashDetail,
  type WrapperCrashTool,
} from '../utils/wrapperCrash';
import { event as devEvent } from './events';
import { isDevServerStep, resolveBuildPlatform } from './forwardedArgs';
import { watchInstallAsync } from './installEvidence';
import { prepareBuildLog, removeBuildLog } from './logFile';
import type { SessionBuild } from './openAppEas';
import type { DevOptions } from './resolveOptions';
import { DevServerStepRunner } from './runDevServerStep';
import { withRunAsync, type RunSteps } from './runSteps';

export interface ExecutedDevPlan {
  /** The final plan, including the serving step's actual arguments and port when known. */
  plan: StartPlan;
  /** The serving step's result, or null when no serving step ran. */
  devServer: DevServerRun | null;
}

interface ServingStep {
  index: number;
  args: string[];
  result: DevServerRun;
}

interface StepFailure {
  step: PlanStep;
  args: string[];
  devServerStep: boolean;
  exitCode: number;
  /** The Expo CLI ended with exit 0, as it does on a signal, and installed no app. */
  stoppedBeforeInstall: boolean;
  buildRecorded: boolean;
  stdout: string;
  stderr: string;
  logFileWritten?: true;
  binPath: string | null;
}

function warnStoredInstallFailure({ stderr, stdout, exitCode }: StepFailure): void {
  const detail = outputTail(stderr, 1) || outputTail(stdout, 1);
  Log.warn(
    `The stored development build could not be installed (exit ${exitCode}). Building locally.${detail ? '\n' + wrapUntrustedAppOutput(detail.slice(-500)) : ''}`
  );
}

type StepResult = {
  exitCode: number;
  stdout: string;
  stderr: string;
  logFileWritten?: true;
  binPath?: string | null;
};

/**
 * Execute the announced plan's argv. The caller's scope ends the run's lock, and ordinary failures
 * are reported after it closes.
 *
 * @ref llp/0004-smart-start-and-project-state.rfc.md §Dev-server lock
 */
export async function executeDevPlanAsync(
  projectRoot: string,
  plan: StartPlan,
  state: ProjectState,
  options: DevOptions,
  acquired: AcquireResult | null,
  lock: RunLock,
  announce: (plan: StartPlan) => Promise<void>
): Promise<ExecutedDevPlan> {
  // The Expo CLI's interactive Metro menu needs inherited terminal stdio.
  const output: SubprocessOutput = options.json ? 'capture' : isInteractive() ? 'inherit' : 'tee';
  let ran = plan;
  const server = new DevServerStepRunner(projectRoot, plan, options, acquired, output);
  const outcome = await withRunAsync(projectRoot, plan, options, lock, async (steps) => {
    const device = acquired?.device;
    const key = device && device.backend !== 'cloud' ? sharedBuildKey(state, plan, options) : null;
    const shared = key
      ? await steps.stepAsync((signal) =>
          withLeaseExtendedAsync(projectRoot, () =>
            openSharedBuildAsync(key, signal, (waiting) =>
              lock.apply({
                type: 'shared-build-wait',
                waiting,
              })
            )
          )
        )
      : null;
    let released = false;
    const release = () => {
      if (!shared || released) return;
      released = true;
      shared.release();
      pruneSharedBuilds();
    };
    try {
      if (key && device && device.backend !== 'cloud') {
        ran = resolveLocalBuildPlan(plan, device.platform, shared?.artifact ?? null, device);
        const artifact = shared?.artifact;
        if (artifact) {
          await steps.stepAsync(() =>
            confirmSharedBuildFingerprintAsync(projectRoot, state.fingerprint.hash)
          );
          steps.assertNotInterrupted();
          await announce(ran);
          const cached = await runPlanStepsAsync(projectRoot, ran, state, options, output, server, {
            lock,
            steps,
            acquired,
            releaseStoredBuild: release,
          });
          if (cached.status !== 'failed' || cached.failure.step.id !== 'install-stored-build') {
            return cached;
          }
          warnStoredInstallFailure(cached.failure);
          ran = resolveLocalBuildPlan(plan, device.platform, null, device);
        }
      }
      await announce(ran);
      const storeBuild = shared && key ? { key, release } : undefined;
      return await runPlanStepsAsync(projectRoot, ran, state, options, output, server, {
        lock,
        steps,
        acquired,
        storeBuild,
      });
    } finally {
      release();
    }
  });
  if (outcome.status === 'failed') {
    const { failure } = outcome;
    if (failure.stoppedBeforeInstall) throw stoppedBeforeInstallError(failure, options);
    throw planStepFailedError(failure, output, failure.exitCode, options);
  }
  return {
    plan: planAsRun(ran, outcome.serving),
    devServer: outcome.serving?.result ?? null,
  };
}

interface PlanScope {
  lock: RunLock;
  steps: RunSteps;
  acquired: AcquireResult | null;
  storeBuild?: { key: LocalBuildKey; release(): void };
  releaseStoredBuild?: () => void;
}

async function runPlanStepsAsync(
  projectRoot: string,
  plan: StartPlan,
  state: ProjectState,
  options: DevOptions,
  output: SubprocessOutput,
  server: DevServerStepRunner,
  scope: PlanScope
): Promise<
  { status: 'completed'; serving: ServingStep | null } | { status: 'failed'; failure: StepFailure }
> {
  // @ref llp/0027-everything-on-eas.rfc.md §The open is a session
  let easBuild: SessionBuild = { buildId: plan.easBuild?.id ?? null };
  let serving: ServingStep | null = null;
  for (const [index, step] of plan.steps.entries()) {
    assertRunnableStep(step);
    let args = step.argv.slice(1);
    const progress = { index: index + 1, total: plan.steps.length };
    planEvent('start_plan_step', {
      id: step.id,
      argv: [step.argv[0]!, ...args],
      ...progress,
    });
    scope.lock.setBuildStep({
      name: step.id === 'run' ? `run:${options.platform}` : step.id,
      ...progress,
    });
    prepareEasBuildStep(projectRoot, step, options);
    const compiled = await compiledFingerprintAsync(projectRoot, step, options);
    const devServerStep = isDevServerStep(step);
    const platform = resolveBuildPlatform(step);
    let ended: { result: StepResult; installed: boolean };
    if (devServerStep) {
      ended = await runRecordedAsync(projectRoot, step, compiled, output, scope, async () => {
        const attempt = await server.runAsync(step, args, easBuild, scope);
        serving = { index, ...attempt };
        args = attempt.args;
        return attempt.result;
      });
    } else {
      ended = await scope.steps.stepAsync((signal) =>
        withLeaseExtendedAsync(projectRoot, async () => {
          const store = platform ? scope.storeBuild : null;
          const outcome = await runRecordedAsync(projectRoot, step, compiled, output, scope, () =>
            runStepAsync(projectRoot, step, args, output, signal)
          );
          if (store && platform && outcome.installed && !signal.aborted) {
            await saveSharedBuildAsync(
              projectRoot,
              { platform, hash: compiled?.hash ?? null, heldKey: store.key },
              `${outcome.result.stdout}\n${outcome.result.stderr}`
            );
          }
          store?.release();
          return outcome;
        })
      );
    }
    // A signal is the normal end of a dev server. It ends no other step well, and no build.
    if (!devServerStep || (platform && !ended.installed)) scope.steps.assertNotInterrupted();
    planEvent('start_plan_step_exit', { id: step.id, code: ended.result.exitCode });
    const failure = await settleStepFailureAsync(
      projectRoot,
      step,
      { args, devServerStep, installed: ended.installed, ...ended.result },
      compiled,
      options,
      output
    );
    if (failure) return { status: 'failed', failure };
    if (step.id === 'install-stored-build') {
      const device = scope.acquired?.device;
      if (device) await recordBuildAsync(projectRoot, device.platform, state.fingerprint, device);
      scope.releaseStoredBuild?.();
    }
    await stopLaunchedAppAsync(projectRoot, step, scope.acquired);
    if (step.id === 'eas-build') {
      dropEasNoneEntry(projectRoot, resolveEasBuildPlatform(step));
      if (options.deviceBackend === 'eas') {
        easBuild = {
          buildId: await findBuiltEasIdAsync(projectRoot, step),
          buildFingerprint: compiled?.hash ?? null,
        };
      }
    }
    // @ref llp/0023-fingerprint-caching.rfc.md §What invalidates an answer
    clearFingerprintMemo(projectRoot);
    clearFingerprintCache(projectRoot);
  }
  return { status: 'completed', serving };
}

/** Run one step. When it is a native build, record the build as soon as the app is on the device. */
async function runRecordedAsync(
  projectRoot: string,
  step: PlanStep,
  compiled: FingerprintResult | null,
  output: SubprocessOutput,
  { lock, steps, acquired }: PlanScope,
  run: () => Promise<StepResult>
): Promise<{ result: StepResult; installed: boolean }> {
  const platform = resolveBuildPlatform(step);
  if (!platform) return { result: await run(), installed: false };
  return await watchInstallAsync(
    { platform, device: acquired?.device ?? null },
    {
      captured: output !== 'inherit',
      stoppedInBuild: () => steps.interrupted && lock.state.phase !== 'serving',
      onInstalled: () => recordBuildAsync(projectRoot, platform, compiled, acquired?.device),
    },
    run
  );
}

// @ref llp/0027-everything-on-eas.rfc.md §The build is a simulator build
function prepareEasBuildStep(projectRoot: string, step: PlanStep, options: DevOptions): void {
  if (step.id !== 'eas-build') return;
  const platform = resolveEasBuildPlatform(step);
  dropEasNoneEntry(projectRoot, platform);
  removeBuildLog(projectRoot, platform);
  if (options.deviceBackend === 'eas' && ensureSimulatorProfileSync(projectRoot)) {
    devEvent('eas_json_profile_added', { profile: EAS_SIMULATOR_PROFILE });
    Log.progress(`Added the "${EAS_SIMULATOR_PROFILE}" build profile to eas.json.`);
  }
}

/**
 * The project that a build step compiles, or null for a step that makes no build to record.
 *
 * Read directly before the step. The files that the run wrote are in it: prebuild writes the app id
 * to the app config, and the EAS route adds a profile to `eas.json`. An edit during the build, which
 * takes minutes, is not in it: the app can be without that edit.
 */
async function compiledFingerprintAsync(
  projectRoot: string,
  step: PlanStep,
  options: DevOptions
): Promise<FingerprintResult | null> {
  const forSession = step.id === 'eas-build' && options.deviceBackend === 'eas';
  if (!forSession && resolveBuildPlatform(step) == null) return null;
  clearFingerprintMemo(projectRoot);
  return await generateFingerprintAsync(projectRoot, {
    platform: forSession ? resolveEasBuildPlatform(step) : undefined,
    cache: options.fingerprintCache,
  });
}

/** The failure that ends the plan at this step, or null for a step that did its work. */
async function settleStepFailureAsync(
  projectRoot: string,
  step: PlanStep,
  {
    installed,
    ...run
  }: StepResult & { args: string[]; devServerStep: boolean; installed: boolean },
  compiled: FingerprintResult | null,
  options: DevOptions,
  output: SubprocessOutput
): Promise<StepFailure | null> {
  const stoppedBeforeInstall =
    run.exitCode === 0 && resolveBuildPlatform(step) != null && !installed;
  if (run.exitCode === 0 && !stoppedBeforeInstall) return null;
  // An install that ran without a bundler: the dev server step opens the app itself.
  if (installed && !run.devServerStep) {
    Log.warn(
      `The ${step.argv[1]} install put the app on the device, then exited with ${run.exitCode} — most likely the launch, which the dev server's own open replaces. Continuing.`
    );
    return null;
  }
  const failure: StepFailure = {
    ...run,
    step,
    exitCode: run.exitCode || EXIT_ERROR,
    stoppedBeforeInstall,
    buildRecorded: installed && compiled?.hash != null,
    binPath: run.binPath ?? null,
  };
  if (step.id === 'install-stored-build') return failure;
  // An inherited step has no captured output, and a person saw what EAS asked.
  if (step.argv[0] === 'eas' && output !== 'inherit') {
    await assertSignInHeldAsync(projectRoot, failure, isUnseen(output, options));
  }
  assertNotNeedsHuman(failure, options.platform);
  return failure;
}

async function findBuiltEasIdAsync(projectRoot: string, step: PlanStep): Promise<string | null> {
  const { findLatestSimulatorBuildIdAsync } =
    require('./openAppEas') as typeof import('./openAppEas');
  const buildId = await findLatestSimulatorBuildIdAsync(projectRoot, resolveEasBuildPlatform(step));
  if (buildId) {
    devEvent('eas_build_named', { buildId });
  } else {
    Log.warn(
      `The build finished, and "eas build:list" did not name it — so no EAS Simulator session will be started with it. Once "${easCommandPrefix()} build:list --build-profile ${EAS_SIMULATOR_PROFILE} --status finished" shows it, run this command again: the plan will find the build and skip straight to the session.`
    );
  }
  return buildId;
}

function planAsRun(plan: StartPlan, serving: ServingStep | null): StartPlan {
  if (!serving || !plan.devServerPort) {
    return plan;
  }
  const planned = plan.devServerPort;
  const reported = serving.result.port;
  const port =
    reported && (reported.source === 'reported' || reported.source === 'arg')
      ? reported.port
      : planned.port;
  return {
    ...plan,
    steps: plan.steps.map((step, index) =>
      index === serving.index ? { ...step, argv: [step.argv[0]!, ...serving.args] } : step
    ),
    devServerPort:
      port === planned.port
        ? planned
        : {
            port,
            movedFrom: planned.movedFrom ?? planned.port,
            state: 'picked',
            keptFor: planned.state === 'picked' ? planned.keptFor : undefined,
          },
  };
}

async function runStepAsync(
  projectRoot: string,
  step: PlanStep,
  args: string[],
  output: SubprocessOutput,
  signal: AbortSignal
): Promise<StepResult> {
  if (step.id === 'install-stored-build') {
    const binPath = step.argv[0]!;
    const result = await spawnSubprocessAsync(binPath, args, {
      cwd: projectRoot,
      output: 'capture',
      signal,
      timeoutMs: 120_000,
    });
    if (result.timedOut)
      return { exitCode: 1, stdout: '', stderr: 'installer timed out after 120 seconds', binPath };
    return { ...result, exitCode: result.exitCode ?? 1, binPath };
  }
  if (step.argv[0] === 'eas') {
    return await runEasStepAsync(projectRoot, args, output, signal);
  }
  // @ref llp/0012-build-explain.rfc.md §What ships
  const logFile = prepareBuildLog(projectRoot, resolveBuildPlatform(step), output);
  if (output === 'inherit') {
    const exitCode = await runExpoAsync(projectRoot, args, { signal });
    return { exitCode, stdout: '', stderr: '', binPath: null };
  }
  const { cli, result } = await spawnExpoAsync(projectRoot, args, { output, signal, logFile });
  return {
    exitCode: result.exitCode ?? 1,
    stdout: result.stdout,
    stderr: result.stderr,
    logFileWritten: result.logFileWritten,
    binPath: cli.command,
  };
}

// @ref llp/0015-backend-selection-and-config.rfc.md §Running an `eas` step
async function runEasStepAsync(
  projectRoot: string,
  args: string[],
  output: SubprocessOutput,
  signal: AbortSignal
): Promise<StepResult> {
  const { resolveEasCliOrThrow, easCliArgs } =
    require('../utils/easCli') as typeof import('../utils/easCli');
  const { spawnSubprocessAsync } =
    require('../utils/subprocess') as typeof import('../utils/subprocess');

  const easCli = resolveEasCliOrThrow(projectRoot);
  const result = await spawnSubprocessAsync(easCli.command, easCliArgs(easCli, args), {
    cwd: projectRoot,
    output,
    signal,
  });
  return {
    exitCode: result.exitCode ?? 1,
    stdout: result.stdout,
    stderr: result.stderr,
    binPath: easCli.command,
  };
}

/**
 * Hand a failed `eas` step to a person when nobody is signed in. The project link is not asked for:
 * `dev --eas` asserts it before the plan starts, and a build profile can set it.
 */
async function assertSignInHeldAsync(
  projectRoot: string,
  failure: StepFailure,
  unseen: boolean
): Promise<void> {
  const blocker = easAnswered(failure) ? await findSignInBlockerAsync(projectRoot) : null;
  if (!blocker) return;
  throw needsHumanErrorFrom(blocker.needsHuman, {
    message: [
      `The plan stopped at "${failure.step.id}": "${invocationOf(failure)}" exited ${failure.exitCode}.`,
      `Why: a check after that failure found that ${blocker.why}`,
      `How: ${blocker.how}`,
      printedTail(failure, unseen),
    ]
      .filter(Boolean)
      .join('\n'),
  });
}

/** Whether the reader of the error saw no output: it was captured, or it went to a log. */
function isUnseen(output: SubprocessOutput, { detachedChild }: DevOptions): boolean {
  return output === 'capture' || detachedChild;
}

/** What a step printed, for a reader who did not see it. */
function printedTail(failure: StepFailure, unseen: boolean): string {
  const tail = unseen ? outputTail(`${failure.stdout}${failure.stderr}`, 12) : '';
  return tail ? `\nWhat the tool printed:\n${wrapUntrustedAppOutput(tail)}` : '';
}

function assertNotNeedsHuman(failure: StepFailure, platform: PlanPlatform): void {
  const invocation = invocationOf(failure);
  const needsHuman = classifySubprocessFailure({
    tool: failure.step.argv[0] === 'eas' ? 'eas' : 'expo',
    invocation,
    exitCode: failure.exitCode,
    stdout: failure.stdout,
    stderr: failure.stderr,
  });
  if (!needsHuman) {
    return;
  }

  throw needsHumanErrorFrom(
    needsHuman,
    stopPromptFor(needsHuman.scenario, failure, invocation, platform)
  );
}

function stopPromptFor(
  scenario: string,
  failure: StepFailure,
  invocation: string,
  platform: PlanPlatform
): { message: string; code?: string } {
  if (scenario === 'macos-automation') {
    // The first line of the crash: an unhandled rejection ends with Node's version footer.
    const said = firstLineMatching(failure, /osascript|Apple events|\(-1743\)/i);
    return {
      message: [
        `The plan stopped at "${failure.step.id}": macOS refused "${invocation}" permission to control Simulator.app.`,
        `Why: the Expo CLI's launch step drives Simulator.app through AppleScript, and macOS refuses an application that has not been granted Automation permission. The Expo CLI does not catch that rejection, so it ends the whole process${failure.devServerStep ? ' — the dev server this run started exited with it, and nothing is listening for this project now' : ''}.`,
        `How: grant the permission in System Settings › Privacy & Security › Automation, then run this command again. To keep going without it, run "${PROGRAM_PREFIX} dev --${platform} --detach" — the build is recorded, so the next run starts the dev server and opens the app through "xcrun simctl openurl", which needs no grant.`,
        // @ref llp/0004-smart-start-and-project-state.rfc.md §Decision table
        failure.buildRecorded
          ? `Note: the app it built is installed on the simulator already, so that build is recorded and "${PROGRAM_PREFIX} dev --${platform}" starts a dev server rather than building again.`
          : '',
        said ? `\nWhat the tool printed:\n${wrapUntrustedAppOutput(said)}` : '',
      ]
        .filter(Boolean)
        .join('\n'),
    };
  }

  // The Expo CLI appends the required question to its non-interactive error.
  const asked = lastNonEmptyLine(failure.stderr) ?? lastNonEmptyLine(failure.stdout);
  const cli = `${cliNameOf(failure.step)} CLI`;
  return {
    message: [
      `The plan stopped at "${failure.step.id}": "${invocation}" needed an answer and this run has no terminal to give one.`,
      `Why: the ${cli} asks before it does something it cannot decide, and a run with no terminal fails there instead of prompting. The question it asked is quoted below.`,
      `How: run the command above in a terminal once and answer it. If the answer is a value this CLI takes as a flag, pass that flag instead — "${PROGRAM_PREFIX} dev --help" lists them.`,
      asked ? `\nWhat it asked for:\n${wrapUntrustedAppOutput(asked)}` : '',
    ]
      .filter(Boolean)
      .join('\n'),
  };
}

function invocationOf(failure: StepFailure): string {
  return `npx ${failure.step.argv[0]} ${failure.args.join(' ')}`;
}

function cliNameOf(step: PlanStep): string {
  return step.argv[0] === 'eas' ? 'EAS' : 'Expo';
}

function firstLineMatching(failure: StepFailure, pattern: RegExp): string | null {
  return (
    `${failure.stderr}\n${failure.stdout}`
      .split('\n')
      .map((line) => line.trim())
      .find((line) => pattern.test(line)) ?? null
  );
}

/** The Expo CLI exits 0 on a signal, so this failure has no exit code to quote. */
function stoppedBeforeInstallError(failure: StepFailure, options: DevOptions): CommandError {
  const command = rerunDevCommand(options.platform, options.callerArgv);
  const error = new CommandError(
    'PLAN_STEP_FAILED',
    [
      `The plan stopped at "${failure.step.id}": "${invocationOf(failure)}" ended before it installed the app.`,
      'Why: the Expo CLI reported no install and exited 0, which it also does when a signal stops it. No build was recorded.',
      `How: run "${command}" again.`,
    ].join('\n')
  );
  error.suggestedCommand = command;
  error.exitCode = failure.exitCode;
  return error;
}

// @ref llp/0010-agent-conventions.rfc.md §Exit codes
function planStepFailedError(
  failure: StepFailure,
  output: SubprocessOutput,
  exitCode: number,
  options: DevOptions
): CommandError {
  const { platform, detachedChild, callerArgv } = options;
  const invocation = invocationOf(failure);
  const unseen = isUnseen(output, options);
  // @ref llp/0001-agentic-cli-on-expo-cli.rfc.md §Constraints
  const tool: WrapperCrashTool = failure.step.argv[0] === 'eas' ? 'eas' : 'expo';
  const wrapperCrash =
    unseen &&
    failure.binPath != null &&
    looksLikeWrapperCrash({
      tool,
      exitCode: failure.exitCode,
      stdout: failure.stdout,
      stderr: failure.stderr,
    });
  const explain = explainCommandFor(failure);
  const foreground = detachedChild ? foregroundDevCommand(platform, callerArgv) : null;
  const error = new CommandError(
    'PLAN_STEP_FAILED',
    [
      `The plan stopped at "${failure.step.id}": "${invocation}" exited ${exitCode}.`,
      failure.devServerStep
        ? `Why: that step is the one that starts the dev server, and its process has exited, so no dev server is running for this project. The exit code above is the ${cliNameOf(failure.step)} CLI's own, not this command's.`
        : `Why: every later step of the plan depends on this one, so nothing after it ran. The exit code above is the ${cliNameOf(failure.step)} CLI's own, not this command's.`,
      // @ref llp/0004-smart-start-and-project-state.rfc.md §Decision table
      failure.buildRecorded
        ? `Note: the app it built is installed on the device, so that build is recorded — the next "${PROGRAM_PREFIX} dev --${platform}" starts a dev server for it instead of building again.`
        : '',
      explain
        ? `How: run "${explain}" to see what failed in the build.`
        : foreground
          ? `How: run "${foreground}" in this terminal to watch the same start happen in the foreground.`
          : `How: run the command above yourself to see it fail with its whole output, or run "${PROGRAM_PREFIX} dev --${platform} --plan" to see the steps this plan is made of.`,
      wrapperCrash
        ? wrapperCrashDetail({ tool, exitCode: failure.exitCode }, failure.binPath!)
        : printedTail(failure, unseen),
    ]
      .filter(Boolean)
      .join('\n')
  );
  error.suggestedCommand = explain ?? foreground ?? invocation;
  error.exitCode = exitCode;
  return error;
}

function explainCommandFor(failure: StepFailure): string | null {
  const platform = resolveBuildPlatform(failure.step);
  return platform && failure.logFileWritten && !failure.buildRecorded
    ? `${PROGRAM_PREFIX} inspect:build-log --${platform} --last`
    : null;
}

function resolveEasBuildPlatform(step: PlanStep): NativePlatform {
  const index = step.argv.indexOf('--platform');
  return step.argv[index + 1] === 'android' ? 'android' : 'ios';
}

// @ref llp/0011-impact-and-freshness.rfc.md §The record has to hold the sources
async function recordBuildAsync(
  projectRoot: string,
  platform: NativePlatform,
  fingerprint: ProjectState['fingerprint'] | null,
  device: BoundDevice | undefined
): Promise<void> {
  if (!fingerprint?.hash) return;
  const appId = readConfiguredAppId(projectRoot, platform);
  recordLastBuildFingerprint(projectRoot, platform, {
    hash: fingerprint.hash,
    sources: fingerprint.sources ?? null,
    installed: device && appId ? await readInstalledCopyAsync(device, appId) : undefined,
  });
}

/**
 * Stop the app that `expo run:* --no-bundler` launched, so the dev server's open starts it cold.
 *
 * @ref llp/0004-smart-start-and-project-state.rfc.md §Risks — Risk 8. The Expo CLI launches it
 * against port 8081, whatever serves there. A foreign bundle that loaded there kept the app from
 * attaching to this run's dev server on Android.
 */
async function stopLaunchedAppAsync(
  projectRoot: string,
  step: PlanStep,
  acquired: AcquireResult | null
): Promise<void> {
  const platform = resolveBuildPlatform(step);
  if (platform == null || !step.argv.includes('--no-bundler')) return;
  if (acquired == null || acquired.device.backend === 'cloud') return;
  const appId = readConfiguredAppId(projectRoot, platform);
  if (appId == null) return;
  const stopped = await stopAppOnDeviceAsync({
    platform,
    deviceId: deviceIdOf(acquired.device),
    appId,
  });
  devEvent('launched_app_stopped', { platform, appId, ok: stopped.ok });
}

const RUNNABLE_CLIS = ['expo', 'eas'];

function assertRunnableStep(step: PlanStep): void {
  if (step.id !== 'install-stored-build' && !RUNNABLE_CLIS.includes(step.argv[0]!)) {
    throw new CommandError(
      'UNSUPPORTED_PLAN_STEP',
      `Cannot run the plan step "${step.id}": it invokes "${step.argv[0]}", and this version of ${PROGRAM_NAME} only runs the ${RUNNABLE_CLIS.map((cli) => `"${cli}"`).join(' and ')} CLIs. Update ${PROGRAM_NAME}, or run the step yourself with "npx ${step.argv.join(' ')}".`
    );
  }
}
