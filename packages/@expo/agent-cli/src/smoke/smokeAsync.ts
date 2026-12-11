// @ref llp/0005-runtime-loop-tools.rfc.md §The smoke gate
// @ref llp/0010-agent-conventions.rfc.md §Exit codes
// The decisions are in `phases.ts` and `walk/*`, given the deps so they can be tested against fakes.

import { lastDevSession, readLastDevRequest } from '../dev/lastRequest';
import { event } from '../events';
import { buildSmokeFollowUps, followUpsEnabled, reportFollowUps } from '../followups';
import * as Log from '../log';
import { EXPO_GO_APP_IDS } from '../navigate/target';
import { assertEasProjectConfiguredAsync } from '../needsHuman/easProject';
import { readInstalledVerdictAsync } from '../plan/rebuildNeed';
import { savedRequestArgs } from '../plan/rerun';
import { PROGRAM_PREFIX } from '../programName';
import { readConfiguredAppId } from '../runtime/appId';
import { readNativeCrashesAsync } from '../runtime/nativeCrashes';
import { describeSkippedApps, scopeJson } from '../runtime/targetSelection';
import { createAppDeps, waitForStableTargets } from './deps/app';
import { createDeviceDeps } from './deps/device';
import { createDevServerDeps } from './deps/devServer';
import { createSmokeDepsContext } from './deps/shared';
import { startPortArgs } from './deps/startArgs';
import { displayPhaseReason, formatSmokeResult, smokeResultToJson } from './format';
import type { CloudRouteCell, SmokeDeps, SmokeRun } from './contract';
import { runSmokePhasesAsync, smokeExitCode } from './phases';
import { buildSmokeProgress } from './progress';
import type { SmokeOptions } from './resolveOptions';
import { isFailingRecord } from './results';
import type { SmokeEnvironmentJson } from './types';
import type { OutcomeExitCode } from '../exitCodes';

/** @ref llp/0035-one-device-per-worktree.rfc.md §Lifecycle smoke */
export function cleanupLeft(environment: SmokeEnvironmentJson): {
  serverStopped: boolean;
  deviceReleased: boolean;
} {
  return {
    serverStopped: environment.cleanup.some(({ resource, ok }) => resource === 'dev-server' && ok),
    deviceReleased: environment.boundDevice?.released === true,
  };
}

// A tool error is thrown instead of returned, so it gets exit `1` like every other tool failure.
export async function smokeAsync(
  projectRoot: string,
  options: SmokeOptions,
  argv: string[]
): Promise<OutcomeExitCode> {
  if (options.cloud === 'required') {
    await assertEasProjectConfiguredAsync(projectRoot);
  }
  const run = await runSmokePhasesAsync(buildSmokeDeps(projectRoot, options), options);
  // Once per run, from the connection the verdict rests on, not once per wait.
  if (run.appsConnected != null && run.appsConnected > 0 && run.skippedApps.length > 0) {
    Log.progress(describeSkippedApps(run.skippedApps));
  }

  event('smoke', {
    outcome: run.outcome,
    devServerUrl: run.devServerUrl,
    source: run.discovery?.source ?? null,
    started: run.started,
    devServer: run.environment.devServer,
    device: run.environment.device,
    leftBehind: run.environment.cleanup.filter((entry) => !entry.ok).map((entry) => entry.resource),
    appsConnected: run.appsConnected,
    bundle: run.bundle?.outcome ?? null,
    runtimeSupported: run.runtimeSupported,
    errorCount: run.windowMs == null && run.errors.length === 0 ? null : run.errors.length,
    screenshot: run.screenshot.ok,
    durationMs: run.durationMs,
    phases: run.phases.map((phase) => ({ id: phase.id, status: phase.status, ms: phase.ms })),
  });

  const followups = followUpsEnabled(options.followups)
    ? await buildFollowUps(projectRoot, run, options, argv)
    : [];

  if (options.json) {
    Log.log(JSON.stringify(smokeResultToJson(run, options, followups), null, 2));
  } else {
    Log.log(formatSmokeResult(run, options));
  }
  reportFollowUps('smoke', followups, { json: options.json });

  if (run.outcome !== 'passed') {
    Log.error(explainOutcome(run, options));
  }
  return smokeExitCode(run.outcome);
}

async function buildFollowUps(
  projectRoot: string,
  run: SmokeRun,
  options: SmokeOptions,
  argv: string[]
) {
  const request = readLastDevRequest(projectRoot);
  const devServerFound = run.discovery?.reachable ?? false;
  const cleanup = cleanupLeft(run.environment);
  const portArgs = startPortArgs(options.devServerUrl);
  const observedDevice = run.observation?.scope.device;
  const appId =
    run.appMismatchKind === 'expo-go-incompatible'
      ? readConfiguredAppId(projectRoot, options.platform)
      : null;
  // Both recovery commands prefer the last live EAS session to a local binding.
  const expoGoRecovery =
    appId != null &&
    !EXPO_GO_APP_IDS.includes(appId) &&
    run.cloudRoute !== 'required' &&
    run.projectRootMatched === true &&
    !cleanup.serverStopped &&
    !cleanup.deviceReleased &&
    observedDevice != null &&
    observedDevice.backend !== 'cloud' &&
    lastDevSession(projectRoot, options.platform) == null &&
    (await readInstalledVerdictAsync(projectRoot, options.platform, {
      appId,
      expectedDeviceId:
        observedDevice.backend === 'local-ios' ? observedDevice.udid : observedDevice.serial,
    })) === 'up-to-date' &&
    lastDevSession(projectRoot, options.platform) == null
      ? {
          appId,
          devServerUrl: run.discovery?.source === 'flag' ? run.devServerUrl : null,
          routeCheck: options.routeCheck,
        }
      : undefined;
  return buildSmokeFollowUps({
    outcome: run.outcome,
    devServerFound,
    resumeEasDev:
      !devServerFound &&
      run.cloudRoute !== 'required' &&
      lastDevSession(projectRoot, options.platform) != null,
    bootstrap: options.bootstrap,
    foreignDevServer: run.projectRootMatched === false,
    bundle: run.bundle,
    argv,
    appsConnected: run.appsConnected,
    runtimeSupported: run.runtimeSupported,
    failing: run.errors.filter(isFailingRecord).length,
    nativeCrash: run.errors.some((record) => record.source === 'native-crash'),
    screenshotTaken: run.screenshot.ok,
    screenshotPath: run.screenshot.ok ? run.screenshot.path : null,
    route: options.route,
    platform: options.platform,
    reloadDisposition: run.reload.disposition,
    appMismatch: run.appMismatch,
    appMismatchKind: run.appMismatchKind,
    expoGoRecovery,
    // @ref llp/0005-runtime-loop-tools.rfc.md §It builds what the app needs, and says so first
    buildAttempted: run.buildAttempted,
    ...cleanup,
    port: portArgs[1] ?? null,
    savedDevArgs: savedRequestArgs(request?.platform === options.platform ? request : null),
    // Only `--eas`: never suggest a billed session the caller did not ask for (llp/0005 §Cloud simulator).
    cloud: run.cloudRoute === 'required',
  });
}

// Built from the first phase that was not `ok`: the rest followed from it.
function explainOutcome(run: SmokeRun, options: SmokeOptions): string {
  const nativeFailure = run.errors.some((record) => record.source === 'native-crash');
  const culprit = nativeFailure
    ? run.phases.find((phase) => phase.id === 'errors')
    : run.phases.find((phase) => phase.status === 'failed' || phase.status === 'inconclusive');
  const what =
    run.outcome === 'failed'
      ? `The smoke gate failed at "${culprit?.id ?? 'an unknown phase'}".`
      : `The smoke gate could not decide, at "${culprit?.id ?? 'an unknown phase'}".`;
  const why =
    (culprit && displayPhaseReason(culprit)) ??
    'no phase reported a reason, which is a bug in this command.';
  const how = nativeFailure
    ? 'Read the exception and stack in the native crash record, then rerun the gate after fixing the crash.'
    : explainNextStep(run, culprit, options);
  return [what, `Why: ${why}`, `How: ${how}`].join('\n');
}

function explainNextStep(
  run: SmokeRun,
  culprit: SmokeRun['phases'][number] | undefined,
  options: SmokeOptions
): string {
  if (run.appMismatchKind === 'expo-go-incompatible' && run.cloudRoute !== 'required') {
    return `Open the project in its development build, then run this gate again. If you need to create the build, run "${PROGRAM_PREFIX} dev --${options.platform}".`;
  }
  if (run.outcome === 'failed') {
    return `Read the phase list above: every phase before the one that failed did answer, so the failure is about what that phase asked and nothing later. The "Suggested next:" line is the command that acts on it.`;
  }
  const others = run.reload.reachedOtherPlatforms;
  // With no debugger the runtime phase cannot pass either, so stopping the other app gains nothing.
  if (culprit?.id === 'reload' && others.length > 0 && run.runtimeSupported !== false) {
    // @ref llp/0005 §The app under test is the code on disk
    return `The broadcast also went to the app on ${others.join(' and ')}, so the command socket cannot prove which app reloaded. Run ${others.map((platform) => `"${[PROGRAM_PREFIX, 'runtime:stop', `--${platform}`, ...startPortArgs(options.devServerUrl)].join(' ')}"`).join(' and ')}, then run this gate again.`;
  }
  if (run.appMismatchKind === 'stale-build') {
    // @ref llp/0005 §The app under test is the build of the project on disk
    return 'The app answered, and it is the build from before a native change, so every reading above is about the old build. Looking again reads the same build. Run the first "Suggested next:" command, which builds the app again, then run this gate again.';
  }
  const notAFailure =
    'Nothing was shown to be wrong and nothing was proved right, so this is not a failure to act on.';
  if (run.appMismatchKind === 'expo-go-version') {
    // @ref llp/0005 §The Expo Go on the device is not the Expo Go the SDK wants.
    return `${notAFailure} The Expo Go on the device is built from another SDK, so looking again reads the same wrong runtime — a run without --no-start installs the release this SDK ships and reads that.`;
  }
  if (run.appMismatch != null) {
    // @ref llp/0009 §the no-useless-re-run rule.
    return `${notAFailure} The app that answered cannot run this project at all, so looking again reads the same wrong runtime — the development build is what has to exist first.`;
  }
  if (run.runtimeSupported === false) {
    return `${notAFailure} This runtime carries no debugger, so no window read from it will ever say anything — a development build, or iOS, is what answers.`;
  }
  return `${notAFailure} Looking again is the honest next step, with a longer --timeout when a first build was still running.`;
}

// Each phase cites the function the command that owns that question calls, never a second reading.
export function buildSmokeDeps(projectRoot: string, options: SmokeOptions): SmokeDeps {
  const cloudRoute: CloudRouteCell = { current: options.cloud };
  const ctx = createSmokeDepsContext(projectRoot, options, cloudRoute);
  return {
    cloudRoute,
    ...createDevServerDeps(ctx),
    ...createDeviceDeps(ctx),
    ...createAppDeps(ctx),
    readNativeCrashes: async ({ devServerUrl, deviceId, observation }, since) => {
      const selection = observation?.scope ?? ctx.lastTargetSelection();
      const scopedId = selection && scopeJson(selection).device?.id;
      if (!selection?.boundAt || !scopedId || (deviceId != null && deviceId !== scopedId)) {
        return { check: null, records: [] };
      }
      return readNativeCrashesAsync({
        projectRoot,
        platform: options.platform,
        devServerUrl,
        deviceId: scopedId,
        boundAt: selection.boundAt,
        appId: observation?.appId ?? (await ctx.targetAsync()).appId,
        since,
        runtimeAnsweredAt: observation?.answeredAt,
      });
    },
    waitForStableTargets,
    // @ref llp/0005-runtime-loop-tools.rfc.md §The gate says what it is doing while it does it
    progress: buildSmokeProgress(options, { installKind: () => ctx.installKind }),
    now: () => Date.now(),
  };
}
