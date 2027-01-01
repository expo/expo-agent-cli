// @ref llp/0005-runtime-loop-tools.rfc.md §The smoke gate
// @ref llp/0010-agent-conventions.rfc.md §Exit codes
// The decisions are in `phases.ts` and `walk/*`, given the deps so they can be tested against fakes.

import { lastDevSession, readLastDevRequest } from '../dev/lastRequest';
import { liveCloudBindings } from '../deviceBinding/cloud';
import { event } from '../events';
import { buildSmokeFollowUps, followUpsEnabled, reportFollowUps } from '../followups';
import * as Log from '../log';
import { explainRouteMissing } from '../navigate/routeShownText';
import { isRouteMissing, type RouteShown } from '../navigate/showRoute';
import { assertEasProjectConfiguredAsync } from '../needsHuman/easProject';
import { savedRequestArgs } from '../plan/rerun';
import { PROGRAM_PREFIX } from '../programName';
import { REFUSED_QUESTION_REMEDY } from '../runtime/appLoadedText';
import { readNativeCrashesAsync } from '../runtime/nativeCrashes';
import { describeSkippedApps, scopeJson } from '../runtime/targetSelection';
import { quoteArgument } from '../utils/shellLine';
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
import { shellLine } from '../utils/shellLine';

/** @ref llp/0035-one-device-per-worktree.rfc.md §Lifecycle smoke */
export function cleanupLeft(environment: SmokeEnvironmentJson): {
  serverStopped: boolean;
  deviceReleased: boolean;
  sessionEnded: boolean;
} {
  return {
    serverStopped: environment.cleanup.some(({ resource, ok }) => resource === 'dev-server' && ok),
    deviceReleased: environment.boundDevice?.released === true,
    sessionEnded: environment.cleanup.some(({ resource, ok }) => resource === 'session' && ok),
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
  const run = await runSmokePhasesAsync(buildSmokeDeps(projectRoot, options, argv), options);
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
    coveredBy: run.coveredBy.kind,
    errorCount: run.windowMs == null && run.errors.length === 0 ? null : run.errors.length,
    screenshot: run.screenshot.ok,
    durationMs: run.durationMs,
    phases: run.phases.map((phase) => ({ id: phase.id, status: phase.status, ms: phase.ms })),
  });

  const followups = followUpsEnabled(options.followups)
    ? buildFollowUps(projectRoot, run, options, argv)
    : [];

  if (options.json) {
    Log.log(JSON.stringify(smokeResultToJson(run, options, followups), null, 2));
  } else {
    Log.log(formatSmokeResult(run, options));
  }
  reportFollowUps('smoke', followups, { json: options.json });

  if (run.outcome !== 'passed') {
    Log.error(explainOutcome(run, options, argv));
  }
  return smokeExitCode(run.outcome);
}

function buildFollowUps(projectRoot: string, run: SmokeRun, options: SmokeOptions, argv: string[]) {
  const request = readLastDevRequest(projectRoot);
  const devServerFound = run.discovery?.reachable ?? false;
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
    notShown: screenNotUnderTest(run),
    coveredBy: run.coveredBy,
    failing: run.errors.filter(isFailingRecord).length,
    nativeCrash: run.errors.some((record) => record.source === 'native-crash'),
    screenshotTaken: run.screenshot.ok,
    screenshotPath: run.screenshot.ok ? run.screenshot.path : null,
    route: options.route,
    platform: options.platform,
    reloadDisposition: run.reload.disposition,
    appMismatch: run.appMismatch,
    appMismatchKind: run.appMismatchKind,
    expoGoPlace: run.expoGoPlace,
    // @ref llp/0005-runtime-loop-tools.rfc.md §It builds what the app needs, and says so first
    buildAttempted: run.buildAttempted,
    ...cleanupLeft(run.environment),
    port: startPortArgs(options.devServerUrl)[1] ?? null,
    savedDevArgs: savedRequestArgs(request?.platform === options.platform ? request : null),
    // Only `--eas`: never suggest a billed session the caller did not ask for (llp/0005 §Cloud simulator).
    cloud: run.cloudRoute === 'required',
    onSession: run.mismatchOnSession,
  });
}

/** @ref llp/0005-runtime-loop-tools.rfc.md §The screen that the app shows */
function screenNotUnderTest({ route, shown }: SmokeRun): RouteShown | null {
  return shown != null && isRouteMissing(route, shown) ? shown : null;
}

// Built from the first phase that was not `ok`: the rest followed from it.
function explainOutcome(run: SmokeRun, options: SmokeOptions, argv: string[]): string {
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
    : explainNextStep(run, culprit, options, argv);
  return [what, `Why: ${why}`, `How: ${how}`].join('\n');
}

function explainNextStep(
  run: SmokeRun,
  culprit: SmokeRun['phases'][number] | undefined,
  options: SmokeOptions,
  argv: string[]
): string {
  if (run.outcome === 'failed') {
    return `Read the phase list above: every phase before the one that failed did answer, so the failure is about what that phase asked and nothing later. The "Suggested next:" line is the command that acts on it.`;
  }
  const others = run.reload.reachedOtherPlatforms;
  // With no debugger the runtime phase cannot pass either, so stopping the other app gains nothing.
  if (culprit?.id === 'reload' && others.length > 0 && run.runtimeSupported !== false) {
    // @ref llp/0005 §The app under test is the code on disk
    return `The broadcast also went to the app on ${others.join(' and ')}, so the command socket cannot prove which app reloaded. Run ${others.map((platform) => `"${[PROGRAM_PREFIX, 'runtime:stop', `--${platform}`, ...startPortArgs(options.devServerUrl)].join(' ')}"`).join(' and ')}, then run this gate again.`;
  }
  if (run.mismatchOnSession) {
    // @ref llp/0035-one-device-per-worktree.rfc.md §Preserved sessions
    return 'A session keeps its app, so looking again reads the same app. Run the first "Suggested next:" command, which ends the session and starts one with a matching app, then run this gate again.';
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
  if (run.appMismatchKind === 'expo-go-incompatible') {
    // @ref llp/0005 §Two mismatches, two next actions
    return `${notAFailure} This project needs a development build, and looking again reads the same Expo Go. Run the first "Suggested next:" command, which leaves Expo Go.`;
  }
  if (run.appMismatch != null) {
    // @ref llp/0009 §the no-useless-re-run rule.
    return `${notAFailure} The app that answered cannot run this project at all, so looking again reads the same wrong runtime — the development build is what has to exist first.`;
  }
  const notShown = screenNotUnderTest(run);
  const { serverStopped, deviceReleased, sessionEnded } = cleanupLeft(run.environment);
  const isEnded = serverStopped || deviceReleased || sessionEnded;
  if (run.coveredBy.kind !== 'unknown' || (notShown != null && isEnded)) {
    return 'Run the "Suggested next:" commands in order, then run this gate again.';
  }
  if (notShown != null) {
    return explainRouteMissing(notShown, {
      platform: options.platform,
      cloud: run.deviceBackend === 'cloud',
      devServerUrl: options.devServerUrl,
      again: `${PROGRAM_PREFIX} ${shellLine(['smoke', ...argv])}`,
    }).how;
  }
  if (run.runtimeSupported === false) {
    return `${notAFailure} ${REFUSED_QUESTION_REMEDY}`;
  }
  return `${notAFailure} Looking again is the honest next step, with a longer --timeout when a first build was still running.`;
}

// Each phase cites the function the command that owns that question calls, never a second reading.
export function buildSmokeDeps(
  projectRoot: string,
  options: SmokeOptions,
  argv: readonly string[] = [`--${options.platform}`]
): SmokeDeps {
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
    progress: buildSmokeProgress(options, {
      installKind: () => ctx.installKind,
      sessionBeside: () => {
        const device = ctx.lastTargetSelection()?.device;
        if (device == null || device.backend === 'cloud') return null;
        const session = liveCloudBindings(projectRoot).find(
          (binding) => binding.device.platform === options.platform
        );
        return session == null
          ? null
          : {
              id: session.device.id,
              command: `${PROGRAM_PREFIX} smoke ${[...argv, '--eas'].map(quoteArgument).join(' ')}`,
            };
      },
    }),
    now: () => Date.now(),
  };
}
