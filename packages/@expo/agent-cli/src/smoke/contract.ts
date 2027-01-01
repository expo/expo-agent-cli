// @ref llp/0005-runtime-loop-tools.rfc.md §The smoke gate
// Types only, so the formatter and the follow-ups can name a result without importing the walk.

import type { NativeCrashCheck, readNativeCrashesAsync } from '../runtime/nativeCrashes';
import type { ScreenshotResult } from '../device/screenshot';
import type { AcquireAction, ReleasedDevice } from '../deviceBinding';
import type { CloudPreference, DeviceBackend } from '../navigate/device';
import type { OpenRouteResult } from '../navigate/openRoute';
import type { RouteShown } from '../navigate/showRoute';
import type { ShownScreen } from '../runtime/shownScreen';
import type { RouteCheckJson } from '../navigate/routeCheck';
import type { BundleCheckResult } from '../runtime/bundleCheck';
import type { DevServerDiscovery } from '../runtime/devServer';
import type { RuntimeAppObservation } from '../runtime/cdpClient';
import type { ScreenCover } from '../runtime/interact/screenCover';
import type { RuntimeErrorRecord } from '../runtime/runtimeErrorCollector';
import type { SkippedApp } from '../runtime/targetSelection';
import type { AppConnectionResult, BundlerReadyResult } from '../runtime/waitReady';
import type { SmokeProgress } from './progress';
import type {
  SmokeEnvironmentJson,
  SmokeOutcome,
  SmokePhase,
  SmokeReloadJson,
  SmokeResource,
} from './types';

export interface SmokeStartResult {
  ok: boolean;
  devServerUrl: string | null;
  reason: string | null;
  /**
   * @ref llp/0005-runtime-loop-tools.rfc.md §It builds what the app needs, and says so first
   * Set on failure too: that is when it matters most.
   */
  built?: boolean;
  bound?: { id: string; name: string; action: AcquireAction | 'existing' };
  /** False when another run already held this project's lock: that dev server is not ours to stop. */
  started: boolean;
  /** A spawned child keeps the cleanup even when it lost the lock: only this run stops it. */
  spawned?: boolean;
  /** Set when nothing was started, because the app on the EAS session does not match. */
  appFit?: SmokeAppFit;
}

/** Never a throw: a failed install is a result. */
export interface SmokeInstallResult {
  ok: boolean;
  version: string | null;
  /** The version this replaced, so the row can say "replaced" rather than "installed" (llp/0021 §The rules). */
  replaced?: string | null;
  reason: string | null;
}

/** Never a throw: a cleanup that failed is a result. */
export interface SmokeReleaseResult {
  ok: boolean;
  target: string | null;
  reason: string | null;
  devices?: ReleasedDevice[];
}

export interface SmokeSessionResult {
  ok: boolean;
  sessionId: string | null;
  /** Whether this run started it, which is what registers the cleanup. */
  started: boolean;
  reason: string | null;
}

export interface SmokeEvaluateResult {
  observation?: RuntimeAppObservation;
  ok: boolean;
  /**
   * No `Runtime.evaluate` handler (llp/0005-runtime-loop-tools.rfc.md §Android).
   * Such a runtime also reports an empty error window, so the run must never pass on it.
   */
  unsupported: boolean;
  reason: string | null;
  /** Asks the app that answered. Never rejects: null when the app gives no answer. */
  readShownScreen?: () => Promise<ShownScreen | null>;
  /** What is in front of the app. `errorOverlay` is from the screen that was read. Never rejects. */
  readCover?: (errorOverlay: string | null) => Promise<ScreenCover>;
}

/**
 * @ref llp/0005-runtime-loop-tools.rfc.md §Expo Go is only a target for a project that fits in it
 * @ref llp/0005-runtime-loop-tools.rfc.md §The Expo Go on the device is not the Expo Go the SDK wants
 * Each kind has a different next action, so nothing downstream matches English (llp/0021 §The rules).
 * `expo-go-incompatible` needs a development build; `expo-go-version` needs the right Expo Go, which
 * smoke installs for itself.
 */
export type SmokeAppMismatchKind =
  | 'expo-go-incompatible'
  | 'expo-go-version'
  /**
   * @ref llp/0005-runtime-loop-tools.rfc.md §A refused link is a device without the app
   * A development build is this project's own artefact, so the answer is `dev --<platform>`.
   */
  | 'app-not-installed'
  /** @ref llp/0005-runtime-loop-tools.rfc.md §The app under test is the build of the project on disk */
  | 'stale-build';

/**
 * What holds the Expo Go that `smoke` read. Not `cloudRoute`: a run without `--eas` can read the
 * session of the last `dev`. `unbound-device`: no `runtime:*` command can reach that device.
 */
export type ExpoGoPlace = 'bound-device' | 'unbound-device' | 'eas-session';

/** @see SmokeDeps.checkAppFitsProject */
export interface SmokeAppFit {
  mismatch: string | null;
  /** Null exactly when {@link mismatch} is. */
  kind: SmokeAppMismatchKind | null;
  /** Set exactly when {@link kind} is `expo-go-incompatible`. */
  expoGoPlace?: ExpoGoPlace;
  /** A finding worth printing that decides nothing. */
  note: string | null;
  /** The mismatch is about the app on an EAS session. */
  onSession?: boolean;
}

export interface SmokeErrorsResult {
  observation?: RuntimeAppObservation;
  /** The app was observed to the end of the window. `records` count also when it was not. */
  ok: boolean;
  records: RuntimeErrorRecord[];
  /** Why the window is no proof of a healthy app. Null when it is. */
  reason: string | null;
}

/** Everything the runner needs from the outside world, so none of it happens here. */
export interface SmokeDeps {
  readonly cloudRoute: CloudRouteCell;
  discoverDevServer(explicitUrl: string | null): Promise<DevServerDiscovery>;
  startDevServer(): Promise<SmokeStartResult>;
  /** Never throws, and answers `ok` for a dev server that is already gone. */
  stopDevServer(): Promise<SmokeReleaseResult>;
  /**
   * @ref llp/0027-everything-on-eas.rfc.md §smoke
   * A development build with no finished simulator build on EAS is a failure here, never a build.
   */
  ensureEasSession(devServerUrl: string): Promise<SmokeSessionResult>;
  stopEasSession(sessionId: string): Promise<SmokeReleaseResult>;
  bootDevice(): Promise<{
    ok: boolean;
    deviceId: string | null;
    backend: DeviceBackend | null;
    reason: string | null;
    choice?: string | null;
    bound?: { name: string; action: AcquireAction };
  }>;
  releaseDevice(): Promise<SmokeReleaseResult>;
  readBoundDevice(): { id: string; name: string } | null;
  /**
   * @ref llp/0005-runtime-loop-tools.rfc.md §Putting Expo Go on a simulator that has not got it
   * Registers no cleanup: an installed app is given, not held, and the next run needs it.
   */
  installApp(deviceId: string): Promise<SmokeInstallResult>;
  /**
   * @ref llp/0005-runtime-loop-tools.rfc.md §The gate installs the app, whichever app it is
   * The install table from row 3; rows 1 and 2 are the walk's. Asked of any device the run settled on.
   */
  installNeededOnDevice(
    deviceId: string,
    backend: DeviceBackend | null,
    createdByBoot: boolean
  ): Promise<boolean>;
  waitForBundlerReady(devServerUrl: string, timeoutMs: number): Promise<BundlerReadyResult>;
  checkEntryBundle(devServerUrl: string, timeoutMs: number): Promise<BundleCheckResult>;
  waitForAppConnection(devServerUrl: string, timeoutMs: number): Promise<AppConnectionResult>;
  /** No device is an answer, not a failure. A failed lookup may be retried by a later phase. */
  probeDevice(): Promise<{
    deviceId: string | null;
    backend: DeviceBackend | null;
    reason: string | null;
  }>;
  /**
   * The dev server is passed in so that every phase talks to the same one.
   * @param route null when the caller named none, so the app stays on its first screen.
   * @param appReplaced this run just installed the app, so a listed app is the old process.
   */
  openRoute(
    route: string | null,
    devServerUrl: string,
    /** @ref llp/0005-runtime-loop-tools.rfc.md §Loading the app is not navigating it */
    attachBudgetMs: number,
    appReplaced?: boolean
  ): Promise<OpenRouteResult>;
  /**
   * @ref llp/0005-runtime-loop-tools.rfc.md §Expo Go is only a target for a project that fits in it
   * @ref llp/0005-runtime-loop-tools.rfc.md §The Expo Go on the device is not the Expo Go the SDK wants
   * All null when nothing could be decided: a check that could not run must not become a refusal.
   */
  checkAppFitsProject(devServerUrl: string): Promise<SmokeAppFit>;
  /**
   * @ref llp/0005-runtime-loop-tools.rfc.md §The Expo Go on the device is not the Expo Go the SDK wants
   * Asks the device, since no target attached for {@link checkAppFitsProject} to read. Null when
   * nothing there explains it.
   */
  explainSilentApp(
    deviceId: string | null,
    backend: DeviceBackend | null
  ): Promise<SmokeAppFit | null>;
  /**
   * @ref llp/0005-runtime-loop-tools.rfc.md §The app under test is the code on disk
   * Only `runtime:reload`'s rung 1: the gate must not stop the caller's app.
   */
  reloadApp(
    devServerUrl: string,
    timeoutMs: number
  ): Promise<{
    /** Observed to have reloaded, not only attempted. */
    ok: boolean;
    verifiedBy: SmokeReloadJson['verifiedBy'];
    knownTargetIds: string[];
    freshTargets: number;
    commandSocketReconnected: boolean;
    targetOutcomes: SmokeReloadJson['targetOutcomes'];
    bundleServed: boolean;
    reachedOtherPlatforms: SmokeReloadJson['reachedOtherPlatforms'];
    reason: string | null;
  }>;
  evaluate(devServerUrl: string): Promise<SmokeEvaluateResult>;
  readNativeCrashes(
    run: Pick<SmokeRun, 'devServerUrl' | 'deviceId' | 'observation'>,
    since: number
  ): ReturnType<typeof readNativeCrashesAsync>;
  collectErrors(devServerUrl: string, windowMs: number): Promise<SmokeErrorsResult>;
  captureScreenshot(deviceId: string, backend: DeviceBackend | null): Promise<ScreenshotResult>;
  /** Nothing says "rendered", so wait until the app stops re-registering targets. */
  waitForStableTargets(devServerUrl: string, timeoutMs: number): Promise<{ stable: boolean }>;
  /** @ref llp/0005-runtime-loop-tools.rfc.md §The gate says what it is doing while it does it */
  progress: SmokeProgress;
  now(): number;
}

/** Everything one run of the phases established, before it is formatted or exited with. */
export interface SmokeRun {
  outcome: SmokeOutcome;
  phases: SmokePhase[];
  devServerUrl: string;
  discovery: DevServerDiscovery | null;
  projectRootMatched: boolean | null;
  started: boolean;
  environment: SmokeEnvironmentJson;
  appsConnected: number | null;
  skippedApps: SkippedApp[];
  bundle: BundleCheckResult | null;
  route: string | null;
  routeCheck: RouteCheckJson | null;
  /** Not in the output. */
  cloudRoute: CloudPreference;
  deviceId: string | null;
  deviceBackend: DeviceBackend | null;
  runtimeSupported: boolean | null;
  focusedScreen: string | null;
  /** What the app showed at the last read, or null when no read answered. */
  shown: RouteShown | null;
  coveredBy: ScreenCover;
  observation?: RuntimeAppObservation;
  /** @ref llp/0005-runtime-loop-tools.rfc.md §The app under test is the code on disk */
  reload: SmokeReloadJson;
  /** @ref llp/0005-runtime-loop-tools.rfc.md §Expo Go is only a target for a project that fits in it */
  appMismatch: string | null;
  appMismatchKind: SmokeAppMismatchKind | null;
  /** @see SmokeAppFit.expoGoPlace. Not in the output. */
  expoGoPlace?: ExpoGoPlace;
  /** Not in the output. @see SmokeAppFit.onSession */
  mismatchOnSession?: boolean;
  /** @ref llp/0005-runtime-loop-tools.rfc.md §It builds what the app needs, and says so first */
  buildAttempted: boolean;
  nativeCrashCheck?: NativeCrashCheck;
  windowMs: number | null;
  errors: RuntimeErrorRecord[];
  screenshot: ScreenshotResult;
  durationMs: number;
}

export interface RegisteredCleanup {
  resource: SmokeResource;
  target: string | null;
  release(): Promise<SmokeReleaseResult>;
}

/** Shared by the deps and the walk. Phase 1 sets `required` when the run takes the configured EAS route. */
export interface CloudRouteCell {
  current: CloudPreference;
}

export interface SmokeRunContext {
  startedAt: number;
  cleanups: RegisteredCleanup[];
  environment: SmokeEnvironmentJson;
}
