import { deviceIdOf } from '../../deviceBinding';
import { isExpoGoAppId } from '../../navigate/target';
import { openRouteAsync } from '../../navigate/openRoute';
import { readRebuildNeedAsync } from '../../plan/rebuildNeed';
import { checkExpoGoCompatibilityAsync, decidesAgainstExpoGo } from '../../project/expoGo';
import { APP_LOADED_EXPRESSION, appLoadedFromAnswer } from '../../runtime/appLoaded';
import { NO_BUNDLE_STATES, REFUSED_QUESTION_WHY } from '../../runtime/appLoadedText';
import { CdpClient, isMethodNotFoundError } from '../../runtime/cdpClient';
import { probeDevServerAsync } from '../../runtime/devServer';
import { readScreenCoverAsync } from '../../runtime/interact/screenCover';
import { markBundleSignalSync } from '../../runtime/reload/bundleSignal';
import { observeReloadAsync } from '../../runtime/reload/evidence';
import { prepareRungOneAsync, runRungOneAsync, settleRungOne } from '../../runtime/reload/rungOne';
import { CdpRuntimeErrorCollector, whyNotObserved } from '../../runtime/runtimeErrorCollector';
import { symbolicateRuntimeErrorsAsync } from '../../runtime/symbolicate';
import { readShownScreenAsync } from '../../runtime/shownScreen';
import type { TargetSelection } from '../../runtime/targetSelection';
import { waitForAppConnectionAsync } from '../../runtime/waitReady';
import { CommandError } from '../../utils/errors';
import { firstLine } from '../../utils/text';
import type { ExpoGoPlace, SmokeAppFit, SmokeDeps } from '../contract';
import { SCREEN_READ_TIMEOUT_MS } from '../timeouts';
import { expoGoVersionMismatch } from './device';
import { sessionAppMismatchAsync } from './sessionFit';
import type { SmokeDepsContext } from './shared';

const LIVENESS_TIMEOUT_MS = 5_000;

const TARGET_SETTLE_POLL_MS = 500;

// `flag` only when the caller named the URL: `openRouteAsync` skips the manifest lookup of the
// reachable host for a pinned URL. A failed device lookup is not kept, so this one looks again.
async function openRoute(
  ctx: SmokeDepsContext,
  ...[route, devServerUrl, attachBudgetMs, appReplaced]: Parameters<SmokeDeps['openRoute']>
): ReturnType<SmokeDeps['openRoute']> {
  const { projectRoot, options } = ctx;
  const lookup = await ctx.deviceAsync();
  if (lookup.device == null) throw lookup.error;
  return await openRouteAsync(projectRoot, {
    device: lookup.device,
    route,
    platform: options.platform,
    devServerUrl,
    devServerUrlSource: options.devServerUrl == null ? 'discovered' : 'flag',
    // With no `--route`, the caller named no route to check, and a project can have no `/`.
    routeCheck: options.routeCheck && route != null,
    command: 'smoke',
    cloud: ctx.cloudRoute.current,
    // @ref llp/0005-runtime-loop-tools.rfc.md §Loading the app is not navigating it.
    // The budget turns this open into a load.
    confirmAttachMs: attachBudgetMs,
    appReplaced,
  });
}

// @ref llp/0005-runtime-loop-tools.rfc.md §Expo Go is only a target for a project that fits in it
// Covers an Expo Go already attached when the run arrived, which the link decision never sees.
async function checkAppFitsProject(
  ctx: SmokeDepsContext,
  devServerUrl: string
): ReturnType<SmokeDeps['checkAppFitsProject']> {
  const { projectRoot } = ctx;
  const nothing = { mismatch: null, kind: null, note: null };
  // The session record covers both app kinds, so it comes before the checks of an answering Expo Go.
  const { device } = await ctx.deviceAsync();
  const onSession = device?.backend === 'cloud';
  const stale = onSession ? await sessionAppMismatchAsync(ctx, device.deviceId) : null;
  if (stale) return stale;
  // `read` only (@ref src/runtime/targetSelection §classifyTargets).
  const { classifiedTargets, targetSelection } = await ctx.targetSelectionAsync(devServerUrl);
  const expoGo = classifiedTargets.read.map((target) => target.appId).find(isExpoGoAppId);
  if (expoGo == null) {
    return (onSession ? null : await staleBuildMismatch(ctx)) ?? nothing;
  }

  // @ref llp/0005 §Expo Go is only a target for a project that fits in it
  // Only a ruled-out project is a mismatch, not an unknown one (@ref src/project/expoGo §RULES_OUT_EXPO_GO).
  if (decidesAgainstExpoGo(await checkExpoGoCompatibilityAsync(projectRoot)) === false) {
    return {
      mismatch: `the app that answered is Expo Go (${expoGo}), and this project cannot run in Expo Go — its native code is not in that runtime, so this window is about Expo Go rather than about this project`,
      kind: 'expo-go-incompatible' as const,
      expoGoPlace: expoGoPlace(targetSelection.device),
      note: null,
    };
  }

  // @ref llp/0005 §The Expo Go on the device is not the Expo Go the SDK wants
  // No device found means nothing to check, not something to report.
  // @ref llp/0005-runtime-loop-tools.rfc.md §Android — a cloud session's disk is not this machine's.
  const localDeviceId =
    device?.backend === 'local-ios' || device?.backend === 'local-android' ? device.deviceId : null;
  if (localDeviceId == null) {
    return nothing;
  }
  // `unknown` says nothing: it would be chatter on every offline run. A run that could install
  // already fixed a mismatch, so what reaches here is `--no-start`, and it blocks the pass.
  return (
    (await expoGoVersionMismatch(
      ctx,
      localDeviceId,
      `— so this window is about an Expo Go this SDK does not ship.`
    )) ?? nothing
  );
}

function expoGoPlace(device: TargetSelection['device']): ExpoGoPlace {
  if (device == null) return 'unbound-device';
  return device.backend === 'cloud' ? 'eas-session' : 'bound-device';
}

// @ref llp/0005-runtime-loop-tools.rfc.md §The app under test is the build of the project on disk
async function staleBuildMismatch(ctx: SmokeDepsContext): Promise<SmokeAppFit | null> {
  const { projectRoot, options } = ctx;
  // The installed check reads the device bound to this worktree, so the run must read that device.
  const { device } = await ctx.deviceAsync();
  const bound = ctx.ownBinding();
  if (device == null || bound == null || device.deviceId !== deviceIdOf(bound.device)) return null;
  const target = await ctx.targetAsync();
  if (target.installWithKind !== 'native-build') return null;
  if ((await readRebuildNeedAsync(projectRoot, options.platform, target)) !== 'proven') return null;
  return {
    mismatch:
      "the app that answered was built before a native change: its fingerprint is not the project's, so this window is about the old build",
    kind: 'stale-build',
    note: null,
  };
}

// @ref llp/0005-runtime-loop-tools.rfc.md §The app under test is the code on disk
// Only rung 1: the higher rungs relaunch the caller's app. The bundle mark comes before the
// broadcast, so `dev-server-bundle` can prove a bundle was served after it.
async function reloadApp(
  ctx: SmokeDepsContext,
  devServerUrl: string,
  timeoutMs: number
): ReturnType<SmokeDeps['reloadApp']> {
  const { projectRoot } = ctx;
  const deadline = Date.now() + timeoutMs;
  const remainingMs = () => Math.max(0, deadline - Date.now());
  const prepared = await prepareRungOneAsync(devServerUrl, projectRoot, await ctx.scopeAsync(), {
    budgetMs: remainingMs(),
    preflight: ctx.lastObservation(),
  });
  const bundleMark = markBundleSignalSync(projectRoot);
  const rungOne = await runRungOneAsync(devServerUrl, { prepared, budgetMs: remainingMs() });
  const result = {
    knownTargetIds: prepared.targets.map((target) => target.id),
    commandSocketReconnected: rungOne.churn.reconnected > 0,
    targetOutcomes: rungOne.attempt.method === 'page-reload' ? rungOne.attempt.outcomes : [],
    reachedOtherPlatforms:
      rungOne.attempt.method === 'dev-server' && rungOne.attempt.delivered === true
        ? [...new Set(prepared.classifiedTargets.otherPlatform.map((entry) => entry.platform))]
        : [],
  };
  const settled = settleRungOne(rungOne);
  if (!settled.ran) {
    return {
      ...result,
      ok: false,
      verifiedBy: null,
      freshTargets: 0,
      bundleServed: false,
      reason: rungOne.attempt.reason,
    };
  }
  const { verifiedBy, evidence } = await observeReloadAsync(devServerUrl, projectRoot, {
    prepared,
    mechanismProof: settled.proof,
    churn: rungOne.churn,
    attempts: [rungOne.attempt],
    bundleMark,
    timeoutMs: remainingMs(),
  });
  return {
    ...result,
    ok: verifiedBy != null,
    verifiedBy,
    freshTargets: evidence?.freshTargets ?? 0,
    bundleServed: evidence?.bundle.observed ?? false,
    reason: verifiedBy == null ? rungOne.attempt.reason : null,
  };
}

async function evaluate(
  ctx: SmokeDepsContext,
  devServerUrl: string
): ReturnType<SmokeDeps['evaluate']> {
  let client: CdpClient | undefined;
  try {
    const { targetSelection, deviceInventory } = await ctx.targetSelectionAsync(devServerUrl);
    // Any answer proves the debugger answers; only "no bundle ran" is unreadable (llp/0005 §A loaded app).
    client = new CdpClient({
      metroUrl: devServerUrl,
      targetSelection,
      deviceInventory,
    });
    const answer = await client.evaluateAsync(APP_LOADED_EXPRESSION, {
      awaitPromise: false,
      timeoutMs: LIVENESS_TIMEOUT_MS,
    });
    if (appLoadedFromAnswer(answer.value) === false) {
      return {
        ok: false,
        observation: client.selectedApp,
        unsupported: false,
        reason: `the app's runtime answers the debugger, and no JavaScript bundle ran in it: ${NO_BUNDLE_STATES}`,
      };
    }
    const app = client.selectedApp;
    const answered = client;
    return {
      ok: true,
      observation: app && { ...app, answeredAt: Date.now() },
      unsupported: false,
      reason: null,
      readShownScreen: () =>
        readShownScreenAsync((expression) => evaluateOrNothing(answered, expression)),
      readCover: (errorOverlay) =>
        readScreenCoverAsync({
          client: answered,
          device: targetSelection.device,
          projectRoot: ctx.projectRoot,
          errorOverlay,
          lookForDialog: true,
        }),
    };
  } catch (error: unknown) {
    if (isMethodNotFoundError(error)) {
      return {
        ok: false,
        observation: client?.selectedApp,
        unsupported: true,
        reason: `the app answered Runtime.evaluate with "method not found". ${REFUSED_QUESTION_WHY}`,
      };
    }
    return {
      ok: false,
      unsupported: false,
      observation: client?.selectedApp,
      reason: debuggerFailureReason(error),
    };
  }
}

/** The client keeps the target that it chose, so this needs no second selection. */
async function evaluateOrNothing(client: CdpClient, expression: string): Promise<unknown> {
  try {
    const { value } = await client.evaluateAsync(expression, {
      awaitPromise: false,
      timeoutMs: SCREEN_READ_TIMEOUT_MS,
    });
    return value;
  } catch {
    return undefined;
  }
}

async function collectErrors(
  ctx: SmokeDepsContext,
  devServerUrl: string,
  windowMs: number
): ReturnType<SmokeDeps['collectErrors']> {
  let collector: CdpRuntimeErrorCollector | undefined;
  try {
    const { targetSelection, deviceInventory } = await ctx.targetSelectionAsync(devServerUrl);
    collector = new CdpRuntimeErrorCollector({
      metroUrl: devServerUrl,
      durationMs: windowMs,
      targetSelection,
      deviceInventory,
    });
    const window = await collector.collectAsync();
    const reason = whyNotObserved(window);
    return {
      ok: reason == null,
      observation: collector.observation,
      records: await symbolicateRuntimeErrorsAsync(window.errors, devServerUrl, ctx.projectRoot),
      reason,
    };
  } catch (error: unknown) {
    return {
      ok: false,
      observation: collector?.observation,
      records: [],
      reason: `the app could not be watched (${debuggerFailureReason(error)})`,
    };
  }
}

// @ref ../timeouts §APP_SETTLE_MS. Stable means two reads that name the same target ids.
export async function waitForStableTargets(
  devServerUrl: string,
  timeoutMs: number
): ReturnType<SmokeDeps['waitForStableTargets']> {
  const deadline = Date.now() + timeoutMs;
  let previous: string | null = null;
  for (;;) {
    const probe = await probeDevServerAsync(devServerUrl);
    const ids = probe.targets
      .map((target) => target.id)
      .sort()
      .join(',');
    if (previous != null && ids === previous && ids !== '') {
      return { stable: true };
    }
    previous = ids;
    if (Date.now() + TARGET_SETTLE_POLL_MS >= deadline) {
      return { stable: false };
    }
    await new Promise((resolve) => setTimeout(resolve, TARGET_SETTLE_POLL_MS));
  }
}

// A refusal keeps its Why, because that names what was skipped.
function debuggerFailureReason(error: unknown): string {
  if (error instanceof CommandError) {
    return error.message
      .split('\n')
      .filter((line) => line.trim() && !line.startsWith('How:'))
      .join(' ');
  }
  return error instanceof Error ? firstLine(error.message) : String(error);
}

export function createAppDeps(ctx: SmokeDepsContext) {
  return {
    // Scoped to this run's platform, so another platform's app never answers for it.
    waitForAppConnection: async (devServerUrl, timeoutMs) => {
      const { targetSelection, deviceInventory, targets } =
        await ctx.targetSelectionAsync(devServerUrl);
      return await waitForAppConnectionAsync(devServerUrl, {
        timeoutMs,
        targetSelection,
        deviceInventory,
        inventoryTargets: targets,
      });
    },
    openRoute: (...args) => openRoute(ctx, ...args),
    checkAppFitsProject: (devServerUrl) => checkAppFitsProject(ctx, devServerUrl),
    reloadApp: (devServerUrl, timeoutMs) => reloadApp(ctx, devServerUrl, timeoutMs),
    evaluate: (devServerUrl) => evaluate(ctx, devServerUrl),
    collectErrors: (devServerUrl, windowMs) => collectErrors(ctx, devServerUrl, windowMs),
  } satisfies Partial<SmokeDeps>;
}
