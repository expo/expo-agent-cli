// Fakes and builders shared by the `phases*-test.ts` files: each case is a set of answers and the
// verdict they add up to.

import type { ScreenshotResult } from '../../device/screenshot';
import type { OpenRouteResult } from '../../navigate/openRoute';
import { notAsked } from '../../navigate/showRoute';
import type { BundleCheckResult } from '../../runtime/bundleCheck';
import type { DevServerDiscovery } from '../../runtime/devServer';
import type { RuntimeErrorRecord } from '../../runtime/runtimeErrorCollector';
import type { SmokeDeps, SmokeRun } from '../contract';
import { silentProgress } from '../progress';
import type { SmokeOptions } from '../resolveOptions';
import type { SmokePhase, SmokePhaseId, SmokePhaseStatus } from '../types';

type Answer<K extends keyof SmokeDeps> = SmokeDeps[K] extends (...args: never[]) => infer R
  ? Awaited<R>
  : never;

export function options(overrides: Partial<SmokeOptions> = {}): SmokeOptions {
  return {
    route: null,
    platform: 'ios',
    cloud: 'fallback',
    configuredEas: false,
    // Off here and on in the command: most cases are about a machine that has a dev server and a
    // device already.
    bootstrap: false,
    windowMs: 3_000,
    timeoutMs: 60_000,
    screenshotPath: null,
    screenshot: true,
    devServerUrl: null,
    routeCheck: true,
    reload: true,
    json: true,
    followups: false,
    ...overrides,
  };
}

export function discovery(overrides: Partial<DevServerDiscovery> = {}): DevServerDiscovery {
  return {
    reachable: true,
    targets: [],
    devServerUrl: 'http://127.0.0.1:8081',
    source: 'lock',
    ...overrides,
  };
}

export function bundle(overrides: Partial<BundleCheckResult> = {}): BundleCheckResult {
  return {
    outcome: 'ok',
    platform: 'ios',
    url: 'http://127.0.0.1:8081/index.bundle?platform=ios',
    error: null,
    waitedMs: 12,
    ...overrides,
  };
}

export function opened({
  route,
  ...overrides
}: Omit<Partial<OpenRouteResult>, 'route'> & { route?: string | null } = {}): OpenRouteResult {
  return {
    route: route ?? '/',
    url: 'exp://127.0.0.1:8081/--/?',
    devServerUrl: 'http://127.0.0.1:8081',
    devServerSource: 'lock',
    devServerReachable: true,
    deviceBackend: 'local-ios',
    hostType: 'localhost',
    connect: [{ target: 'expo-go', label: 'Expo Go', url: 'exp://127.0.0.1:8081' }],
    resolution: 'target app is Expo Go',
    target: 'expo go',
    platform: 'ios',
    deviceId: 'SIM-1',
    appId: null,
    command: 'xcrun simctl openurl SIM-1 exp://127.0.0.1:8081/--/?',
    exitCode: 0,
    stdout: '',
    stderr: '',
    routeCheck: { checked: true, ok: true, matched: '/', routeCount: 4, reason: null },
    isExpoGo: true,
    launch: null,
    routeSent: (overrides.exitCode ?? 0) === 0,
    adbPath: null,
    reverse: null,
    attach: {
      checked: false,
      confirmed: null,
      waitedMs: 0,
      targets: 0,
      loaded: null,
      recovery: null,
      alert: null,
      reason: 'this run did not wait for the app to attach',
    },
    shown: notAsked('this run did not wait for the app'),
    ...overrides,
  };
}

export function screenshot(overrides: Partial<ScreenshotResult> = {}): ScreenshotResult {
  return {
    path: '/project/.expo/agent-cli/smoke.png',
    ok: true,
    reason: null,
    platform: 'ios',
    deviceId: 'SIM-1',
    command: 'xcrun simctl io SIM-1 screenshot /project/.expo/agent-cli/smoke.png',
    bytes: 1024,
    ...overrides,
  };
}

/** React Native reports an uncaught throw through the console path, not `Runtime.exceptionThrown`. */
export function record(overrides: Partial<RuntimeErrorRecord> = {}): RuntimeErrorRecord {
  return {
    source: 'console',
    timestamp: 1,
    message: 'Error: BOOM',
    stack: '  at boom (src/app/index.tsx:12:3)',
    isError: true,
    ...overrides,
  };
}

export function reloaded(overrides: Partial<Answer<'reloadApp'>> = {}): Answer<'reloadApp'> {
  return {
    ok: true,
    verifiedBy: 'message-socket-peers',
    knownTargetIds: ['page-1'],
    freshTargets: 0,
    commandSocketReconnected: true,
    targetOutcomes: [],
    bundleServed: false,
    reachedOtherPlatforms: [],
    reason: null,
    ...overrides,
  };
}

export const UNPROVED_RELOAD = reloaded({
  ok: false,
  verifiedBy: null,
  commandSocketReconnected: false,
  reason: 'no client reconnected',
});

export const BOOTED: Answer<'bootDevice'> = {
  ok: true,
  deviceId: 'SIM-BOOTED',
  backend: 'local-ios',
  reason: null,
};

export function device(
  deviceId: string | null = 'SIM-1',
  backend: Answer<'probeDevice'>['backend'] = 'local-ios'
): Pick<SmokeDeps, 'probeDevice'> {
  return {
    probeDevice: async () =>
      deviceId
        ? { deviceId, backend, reason: null }
        : { deviceId, backend: null, reason: 'no simulator' },
  };
}

export const NOTHING_ATTACHED: Answer<'waitForAppConnection'> = {
  appsConnected: 0,
  timedOut: true,
  waitedMs: 1,
  skippedApps: [],
};

export const nothingAttaches: Pick<SmokeDeps, 'waitForAppConnection'> = {
  waitForAppConnection: async () => NOTHING_ATTACHED,
};

/** Nothing attached on the first look, so the run opens the app; one app on every look after. */
export function attachesAfterOpen(): Pick<SmokeDeps, 'waitForAppConnection'> {
  let looks = 0;
  return {
    waitForAppConnection: async () =>
      looks++ === 0 ? NOTHING_ATTACHED : { ...NOTHING_ATTACHED, appsConnected: 1, timedOut: false },
  };
}

/** No dev server on the first look, and one on every look after the run started it. */
export function startableDevServer(): Pick<SmokeDeps, 'discoverDevServer'> {
  let looks = 0;
  return { discoverDevServer: async () => discovery({ reachable: looks++ > 0 }) };
}

/** Every dependency answering the way a healthy project answers. */
export function deps(overrides: Partial<SmokeDeps> = {}): SmokeDeps {
  let clock = 0;
  return {
    discoverDevServer: async () => discovery(),
    startDevServer: async () => ({
      ok: true,
      devServerUrl: 'http://127.0.0.1:8081',
      reason: null,
      started: true,
    }),
    stopDevServer: async () => ({ ok: true, target: 'http://127.0.0.1:8081', reason: null }),
    releaseDevice: async () => ({ ok: true, target: 'SIM-BOOTED', reason: null }),
    readBoundDevice: () => null,
    readNativeCrashes: async () => ({ records: [], check: null }),
    bootDevice: async () => BOOTED,
    ensureEasSession: async () => ({
      ok: true,
      sessionId: 'sess-up',
      started: false,
      reason: null,
    }),
    cloudRoute: { current: 'fallback' },
    stopEasSession: async (sessionId) => ({ ok: true, target: sessionId, reason: null }),
    installNeededOnDevice: async () => false,
    installApp: async () => ({ ok: true, version: null, replaced: null, reason: null }),
    waitForStableTargets: async () => ({ stable: true }),
    waitForBundlerReady: async () => ({
      ready: true,
      projectRootMatched: true,
      reportedProjectRoot: '/project',
      timedOut: false,
      waitedMs: 5,
      skippedApps: [],
    }),
    checkEntryBundle: async () => bundle(),
    waitForAppConnection: async () => ({ ...NOTHING_ATTACHED, appsConnected: 1, timedOut: false }),
    ...device(),
    openRoute: async (route) => opened({ route }),
    checkAppFitsProject: async () => ({ mismatch: null, kind: null, note: null }),
    explainSilentApp: async () => null,
    reloadApp: async () => reloaded(),
    evaluate: async () => ({ ok: true, unsupported: false, reason: null }),
    collectErrors: async () => ({ ok: true, records: [], reason: null }),
    captureScreenshot: async () => screenshot(),
    progress: silentProgress,
    now: () => (clock += 10),
    ...overrides,
  };
}

/** A machine with no device until the run boots one; its probe then finds the device booted. */
export function bootableDevice(
  boot: SmokeDeps['bootDevice'] = async () => BOOTED
): Pick<SmokeDeps, 'probeDevice' | 'bootDevice'> {
  let found: Answer<'probeDevice'> = { deviceId: null, backend: null, reason: 'no simulator' };
  return {
    probeDevice: async () => found,
    bootDevice: async () => {
      const booted = await boot();
      if (booted.ok && booted.deviceId) {
        found = { deviceId: booted.deviceId, backend: booted.backend, reason: null };
      }
      return booted;
    },
  };
}

export function phaseOf(run: SmokeRun, id: SmokePhaseId): SmokePhase | undefined {
  return run.phases.find((phase) => phase.id === id);
}

export function statusOf(run: SmokeRun, id: SmokePhaseId): SmokePhaseStatus | undefined {
  return phaseOf(run, id)?.status;
}

export function reasonOf(run: SmokeRun, id: SmokePhaseId): string | null | undefined {
  return phaseOf(run, id)?.reason;
}

/** Every reported phase's status, by id, for `toMatchObject` against a table row. */
export function statuses(run: SmokeRun): Partial<Record<SmokePhaseId, SmokePhaseStatus>> {
  return Object.fromEntries(run.phases.map((phase) => [phase.id, phase.status]));
}

/** A clock that moves `ms` forward on every read. */
export function steppingClock(ms: number): () => number {
  let clock = 0;
  return () => (clock += ms);
}
