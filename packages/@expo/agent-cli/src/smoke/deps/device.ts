import path from 'path';

import type { EnsureEasSessionReport } from '../../dev/easSession';
import { lastDevSession } from '../../dev/lastRequest';
import {
  acquireDeviceAsync,
  acquireLine,
  deviceIdOf,
  deviceNameOf,
  devicesDisabled,
  localBackendOf,
  releaseWorktreeDevicesAsync,
  type Binding,
  type BoundDevice,
} from '../../deviceBinding';
import { releaseStartedSessionAsync } from '../../deviceBinding/cloudRelease';
import { checkExpoGoVersionAsync } from '../../device/expoGoVersion';
import { hasAppOnDeviceAsync } from '../../device/hasApp';
import { installDevBuildAsync } from '../../device/installDevBuild';
import { installExpoGoAsync } from '../../device/installExpoGo';
import { captureScreenshotAsync, defaultScreenshotPath } from '../../device/screenshot';
import * as Log from '../../log';
import { navigateDeviceOf, type DeviceBackend } from '../../navigate/device';
import { PROGRAM_PREFIX } from '../../programName';
import { readSdkVersionAsync } from '../../project/nodeModules';
import { EAS_SIMULATOR_PROFILE } from '../../toolchain/runsOn';
import type { SmokeAppFit, SmokeDeps, SmokeSessionResult } from '../contract';
import { decideInstall, type InstallFacts } from './decideInstall';
import { whatAndHow } from './reasons';
import { sessionAppMismatchAsync } from './sessionFit';
import type { SmokeDepsContext } from './shared';

interface DeviceState {
  bootBinding: Binding | undefined;
}

// @ref llp/0027-everything-on-eas.rfc.md §smoke
async function ensureEasSession(
  ctx: SmokeDepsContext,
  devServerUrl: string
): ReturnType<SmokeDeps['ensureEasSession']> {
  const { projectRoot, options } = ctx;
  ctx.setDevice(null);
  const { ensureEasSessionAsync } =
    require('../../dev/easSession') as typeof import('../../dev/easSession');
  const target = await ctx.targetAsync();
  const result = await ensureEasSessionAsync(projectRoot, {
    platform: options.platform,
    expoGo: target.installWithKind === 'expo-go',
    devServerUrl,
    buildId: null,
    sessionLabel: `${path.basename(projectRoot)} — agent-cli smoke`,
    keepSession: false,
    noBuildReason: `no EAS Simulator session is up, and EAS has no finished "${EAS_SIMULATOR_PROFILE}" build of this project's ${options.platform} fingerprint to start one with — "${PROGRAM_PREFIX} dev --${options.platform} --eas" builds it and starts the session; this gate compiles nothing`,
  });
  if (result.ok && result.sessionId) {
    ctx.setDevice({ backend: 'cloud', platform: options.platform, deviceId: result.sessionId });
  }
  return smokeSessionResult(result);
}

// @ref llp/0035-one-device-per-worktree.rfc.md §Lifecycle smoke — a child-owned binding is released by
// dev:stop; a binding acquired with a reused server is released by this hook.
async function releaseDevice(
  ctx: SmokeDepsContext,
  bound: DeviceState
): ReturnType<SmokeDeps['releaseDevice']> {
  const { projectRoot, options } = ctx;
  if (!bound.bootBinding) return { ok: true, target: null, reason: null };
  const devices = await releaseWorktreeDevicesAsync(projectRoot, {
    platform: options.platform,
    expected: bound.bootBinding,
  });
  if (devices.length === 0) {
    return {
      ok: false,
      target: null,
      reason:
        "this worktree's binding no longer names the device this run bound, so this run released nothing",
      devices,
    };
  }
  return {
    ok: devices.every((device) => device.released),
    target: devices.map((device) => device.id).join(', ') || null,
    reason: devices.find((device) => !device.released)?.reason ?? null,
    devices,
  };
}

async function bootDevice(
  ctx: SmokeDepsContext,
  bound: DeviceState
): ReturnType<SmokeDeps['bootDevice']> {
  const { projectRoot, options } = ctx;
  ctx.setDevice(null);
  const platform = options.platform;
  const expired = ctx.expiredCloudReason();
  if (expired) return bootFailed(expired);
  // @ref src/navigate/device §resolveDeviceAsync — the session of the last `dev` is the device, and
  // one that gave no device is refused, not replaced by a local one.
  if (lastDevSession(projectRoot, platform)) {
    const { reason } = await ctx.deviceAsync();
    return bootFailed(
      reason == null
        ? `the ${platform} EAS session of the last "dev" came up while this run looked for it, so run this command again`
        : whatAndHow(reason)
    );
  }
  if (devicesDisabled()) {
    return bootFailed(
      `devices are off for this run (AGENT_CLI_NO_DEVICE), so no ${platform} device was bound`
    );
  }
  try {
    const acquired = await acquireDeviceAsync(projectRoot, platform);
    ctx.setDevice({ ...navigateDeviceOf(acquired.device), boundAt: acquired.binding?.boundAt });
    bound.bootBinding = acquired.binding;
    Log.progress(acquireLine(acquired));
    return {
      ok: true,
      deviceId: deviceIdOf(acquired.device),
      backend: localBackendOf(platform),
      choice: choiceOf(acquired.device),
      reason: null,
      bound: { name: deviceNameOf(acquired.device), action: acquired.action },
    };
  } catch (error: unknown) {
    return bootFailed(error instanceof Error ? whatAndHow(error.message) : String(error));
  }
}

function bootFailed(reason: string) {
  return { ok: false, deviceId: null, backend: null, choice: null, reason };
}

// @ref llp/0005-runtime-loop-tools.rfc.md §The gate installs the app, whichever app it is
// A `null` read is "could not look", never a licence to install (@ref src/device/hasApp §hasAppOnDeviceAsync).
async function installNeededOnDevice(
  ctx: SmokeDepsContext,
  deviceId: string,
  backend: DeviceBackend | null,
  createdByBoot: boolean
): ReturnType<SmokeDeps['installNeededOnDevice']> {
  const target = await ctx.targetAsync();
  const facts: InstallFacts = {
    deviceId,
    createdByBoot,
    backend,
    kind: target.installWithKind,
    appId: target.appId,
  };
  for (;;) {
    const decision = decideInstall(facts);
    if ('install' in decision) return decision.install;
    if (decision.ask === 'hasApp') {
      facts.hasApp = await hasAppOnDeviceAsync(decision.deviceId, backend, decision.appId);
    } else {
      facts.expoGoVerdict = (await checkExpoGoVersion(ctx, decision.deviceId)).verdict;
    }
  }
}

// @ref llp/0005-runtime-loop-tools.rfc.md §The gate installs the app, whichever app it is
async function installApp(
  ctx: SmokeDepsContext,
  deviceId: string
): ReturnType<SmokeDeps['installApp']> {
  const { projectRoot, options } = ctx;
  const target = await ctx.targetAsync();
  if (target.installWithKind == null) {
    return {
      ok: false,
      version: null,
      replaced: null,
      reason: 'the plan could not be read, so there is no app to install',
    };
  }
  if (target.installWithKind === 'expo-go') {
    return await installExpoGoAsync(
      deviceId,
      options.platform,
      await readSdkVersionAsync(projectRoot)
    );
  }
  // @ref llp/0005 §An app that cannot be named still has to be installed
  const built = await installDevBuildAsync(projectRoot, options.platform, deviceId, {
    // @ref src/device/installDevBuild §verifyInstalledAsync
    verifyInstalledAsync: async () =>
      target.appId == null
        ? null
        : await hasAppOnDeviceAsync(deviceId, localBackendOf(options.platform), target.appId),
  });
  // `expo run:*` reports no version and nothing it replaced.
  return {
    ok: built.ok,
    version: null,
    replaced: null,
    reason: built.reason,
  };
}

// @ref llp/0005-runtime-loop-tools.rfc.md §The Expo Go on the device is not the Expo Go the SDK wants
// @ref ../contract §SmokeDeps.explainSilentApp
async function explainSilentApp(
  ctx: SmokeDepsContext,
  deviceId: string | null,
  backend: DeviceBackend | null
): ReturnType<SmokeDeps['explainSilentApp']> {
  if (deviceId == null) return null;
  // An app from before a native change can crash at launch, so its session is asked here too.
  if (backend === 'cloud') return await sessionAppMismatchAsync(ctx, deviceId);
  if (backend !== 'local-ios' && backend !== 'local-android') return null;
  const target = await ctx.targetAsync();

  // @ref llp/0005-runtime-loop-tools.rfc.md §A refused link is a device without the app
  // Asked of every app first: a missing app is the commonest reason a device answers nothing.
  if (target.appId != null) {
    const has = await hasAppOnDeviceAsync(deviceId, backend, target.appId);
    if (has === false) {
      return {
        mismatch: [
          `the app this project runs (${target.appLabel ?? target.appId}) is not installed on ${deviceId}, so nothing there handles its link`,
          // @ref llp/0005-runtime-loop-tools.rfc.md §The gate installs the app, whichever app it is
          `a run without --no-start installs it.`,
        ].join(' — '),
        kind: 'app-not-installed' as const,
        note: null,
      };
    }
  }

  if (target.installWithKind !== 'expo-go') {
    return null;
  }
  return await expoGoVersionMismatch(
    ctx,
    deviceId,
    `— and an Expo Go built from another SDK takes the link, fails to load a bundle it cannot run, and registers no debugger target, which is what this wait was waiting for.`
  );
}

// A spawned emulator's AVD, and nothing for an explicit serial.
function choiceOf(device: BoundDevice): string | null {
  if (device.backend !== 'local-android') {
    return deviceNameOf(device);
  }
  return device.origin.kind === 'spawned' ? device.origin.avd : null;
}

export function smokeSessionResult(
  result: Pick<EnsureEasSessionReport, 'ok' | 'sessionId' | 'started' | 'reason' | 'refusal'>
): SmokeSessionResult {
  return {
    ok: result.ok,
    sessionId: result.sessionId,
    started: result.started,
    reason: result.refusal ? whatAndHow(result.refusal.message) : result.reason,
  };
}

async function checkExpoGoVersion(ctx: SmokeDepsContext, deviceId: string) {
  return await checkExpoGoVersionAsync(
    deviceId,
    ctx.options.platform,
    await readSdkVersionAsync(ctx.projectRoot)
  );
}

// `unknown` is null: a version that could not be read says nothing.
export async function expoGoVersionMismatch(
  ctx: SmokeDepsContext,
  deviceId: string,
  lead: string
): Promise<SmokeAppFit | null> {
  const version = await checkExpoGoVersion(ctx, deviceId);
  if (version.verdict !== 'mismatch') {
    return null;
  }
  return {
    mismatch: [
      version.reason,
      lead,
      ctx.options.bootstrap
        ? `This run was allowed to install the right one and did not manage to.`
        : `--no-start told this run to change nothing; a run without it installs the right one.`,
    ].join(' '),
    kind: 'expo-go-version' as const,
    note: null,
  };
}

export function createDeviceDeps(ctx: SmokeDepsContext) {
  const bound: DeviceState = { bootBinding: undefined };
  return {
    ensureEasSession: (devServerUrl) => ensureEasSession(ctx, devServerUrl),
    stopEasSession: async (sessionId) => {
      const release = await releaseStartedSessionAsync(ctx.projectRoot, sessionId, 'smoke');
      return release.outcome === 'stopped'
        ? { ok: true, target: sessionId, reason: null }
        : { ok: false, target: sessionId, reason: release.reason };
    },
    readBoundDevice: () => {
      const binding = ctx.ownBinding();
      return binding && { id: deviceIdOf(binding.device), name: deviceNameOf(binding.device) };
    },
    releaseDevice: () => releaseDevice(ctx, bound),
    bootDevice: () => bootDevice(ctx, bound),
    installNeededOnDevice: (deviceId, backend, createdByBoot) =>
      installNeededOnDevice(ctx, deviceId, backend, createdByBoot),
    installApp: (deviceId) => installApp(ctx, deviceId),
    // `navigate`'s own device ladder. The reason keeps the refusal's How line: the command that binds one.
    probeDevice: async () => {
      const { device, reason } = await ctx.deviceAsync();
      return {
        deviceId: device?.deviceId ?? null,
        backend: device?.backend ?? null,
        reason: reason == null ? null : whatAndHow(reason),
      };
    },
    explainSilentApp: (deviceId, backend) => explainSilentApp(ctx, deviceId, backend),
    captureScreenshot: async (deviceId, backend) =>
      captureScreenshotAsync({
        platform: ctx.options.platform,
        deviceId,
        backend: backend ?? undefined,
        projectRoot: ctx.projectRoot,
        appId: backend === 'cloud' ? ((await ctx.targetAsync()).appId ?? undefined) : undefined,
        filePath: ctx.options.screenshotPath ?? defaultScreenshotPath(ctx.projectRoot),
      }),
  } satisfies Partial<SmokeDeps>;
}
