// @ref llp/0005-runtime-loop-tools.rfc.md §The smoke gate
// @ref llp/0010-agent-conventions.rfc.md §Exit codes

import type { NativeCrashCheck } from '../runtime/nativeCrashes';
import type { ScreenshotResult } from '../device/screenshot';
import type { AcquireAction } from '../deviceBinding';
import type { FollowUp } from '../followups';
import type { RouteCheckJson } from '../navigate/routeCheck';
import type { BundleCheckJson } from '../runtime/bundleCheck';
import type { ScreenCover } from '../runtime/interact/screenCover';
import type { TargetReloadOutcome } from '../runtime/reload/attempt';
import type { DevServerSource } from '../runtime/devServer';
import type { RuntimeErrorRecord } from '../runtime/runtimeErrorCollector';
import type { SkippedApp } from '../runtime/targetSelection';
import type { SmokeAppMismatchKind } from './contract';

// The run order is `PHASE_ORDER` in `walk/walk.ts`.
// `reload`: @ref llp/0005-runtime-loop-tools.rfc.md §The app under test is the code on disk
export const SMOKE_ALWAYS_PHASE_IDS = [
  'dev-server',
  'bundler-ready',
  'bundle',
  'app',
  'reload',
  'route',
  'runtime',
  'errors',
  'screenshot',
] as const;

// Reported only by a run that performed them: a `skipped` row would read as a step that was owed.
// `start-session`: @ref llp/0027-everything-on-eas.rfc.md §smoke
// `install-app`: @ref llp/0005-runtime-loop-tools.rfc.md §Putting Expo Go on a simulator that has not got it
export const SMOKE_CONDITIONAL_PHASE_IDS = [
  'start-dev-server',
  'start-session',
  'boot-device',
  'install-app',
] as const;

export type SmokePhaseId =
  | (typeof SMOKE_ALWAYS_PHASE_IDS)[number]
  | (typeof SMOKE_CONDITIONAL_PHASE_IDS)[number];

// `skipped` is not a quiet `ok`: a phase that did not run has proved nothing.
export type SmokePhaseStatus = 'ok' | 'failed' | 'inconclusive' | 'skipped';

export interface SmokePhase {
  id: SmokePhaseId;
  status: SmokePhaseStatus;
  ms: number;
  /** Null only for a plain `ok`; a `skipped` phase always says why. */
  reason: string | null;
}

// A gate that cannot read the app must never report that the app is fine (llp/0005 §Android).
export type SmokeOutcome = 'passed' | 'failed' | 'inconclusive';

export type SmokeResource = 'dev-server' | 'device' | 'session';

export interface SmokeCleanupJson {
  resource: SmokeResource;
  /** The dev server's origin, or the device's id. */
  target: string | null;
  ok: boolean;
  reason: string | null;
  ms: number;
}

/** @ref llp/0035-one-device-per-worktree.rfc.md §Lifecycle smoke */
export interface SmokeBoundDeviceJson {
  id: string;
  name: string;
  /** `existing` when this run acquired nothing and the worktree's binding names the device it used. */
  action: AcquireAction | 'existing';
  /** Null for an `existing` device, which this run did not bind and keeps. */
  released: boolean | null;
  shutDown: boolean;
}

/** @ref llp/0005-runtime-loop-tools.rfc.md §The run brings its own environment */
export interface SmokeEnvironmentJson {
  devServer: 'reused' | 'started' | 'failed' | 'absent';
  device: 'reused' | 'booted' | 'failed' | 'absent';
  /** @ref llp/0005-runtime-loop-tools.rfc.md §The device that can open the app */
  deviceChoice: string | null;
  boundDevice: SmokeBoundDeviceJson | null;
  /** Newest first. A failed entry does not change the outcome, which is about the app. */
  cleanup: SmokeCleanupJson[];
}

/**
 * @ref llp/0005-runtime-loop-tools.rfc.md §The app under test is the code on disk
 * Says the app fetched the served bundle after this run arrived, not that it holds any edit.
 */
export interface SmokeReloadJson {
  disposition: 'not-needed' | 'reloaded' | 'unproved' | 'declined';
  /** The strongest label whose evidence is in this payload (llp/0021 §The rules band). Never `app-relaunch`. */
  verifiedBy:
    | 'message-socket-peers'
    | 'fresh-debugger-target'
    | 'dev-server-bundle'
    | 'debugger-context-replaced'
    | null;
  /** Metro never reuses a page id, so a target whose id is not here is an app that came back. */
  knownTargetIds: string[];
  freshTargets: number | null;
  commandSocketReconnected: boolean | null;
  targetOutcomes: TargetReloadOutcome[];
  bundleServed: boolean | null;
  /** Other platforms with listed apps when a reload broadcast was delivered. */
  reachedOtherPlatforms: ('ios' | 'android')[];
}

/** @ref llp/0006-agent-native-cli-surface.rfc.md §Output contract */
export interface SmokeResultJson {
  ok: boolean;
  outcome: SmokeOutcome;
  phases: SmokePhase[];
  devServerUrl: string;
  source: DevServerSource;
  projectRootMatched: boolean | null;
  /** Same fact as `environment.devServer === 'started'`; kept because callers branch on it. */
  started: boolean;
  environment: SmokeEnvironmentJson;
  appsConnected: number | null;
  skippedApps: SkippedApp[];
  bundle: BundleCheckJson;
  route: string | null;
  routeCheck: RouteCheckJson;
  platform: 'ios' | 'android';
  deviceId: string | null;
  /** `local-ios`, `local-android` or `cloud`: says what kind of id `deviceId` is. */
  deviceBackend: string | null;
  runtimeSupported: boolean | null;
  /**
   * The name of the focused screen in its own navigator, after the error window, as in
   * `runtime:tree`. Two screens can have one name. Null when no screen could be read.
   */
  focusedScreen: string | null;
  /**
   * Whether the app shows `route`. Null without `--route`, and when the app cannot tell. False for an
   * app with no view, also without `--route`. The `route` or the `app` row says why.
   * @ref llp/0005-runtime-loop-tools.rfc.md §The screen that the app shows
   */
  routeShown: boolean | null;
  /** The route that the app shows, with its query, or null when the app did not tell one. */
  screen: string | null;
  /** What is in front of the app. A cover stops a pass (llp/0018 §What covers the app). */
  coveredBy: ScreenCover;
  reload: SmokeReloadJson;
  /** @ref llp/0005-runtime-loop-tools.rfc.md §Expo Go is only a target for a project that fits in it */
  appMismatch: string | null;
  /** Null exactly when `appMismatch` is. Lets an agent pick the fix without matching English. */
  appMismatchKind: SmokeAppMismatchKind | null;
  errors: {
    nativeCrashCheck: NativeCrashCheck | null;
    windowMs: number | null;
    count: number | null;
    /** Records with their own stack. React Native reports an uncaught throw through the console path. */
    failing: number | null;
    logs: number | null;
    records: RuntimeErrorRecord[];
  };
  screenshot: ScreenshotResult;
  durationMs: number;
  /** Fields carrying text the app produced, fenced per llp/0008. */
  untrusted: string[];
  followups: FollowUp[];
}
