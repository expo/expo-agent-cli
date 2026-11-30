import type { AppConnectionResult } from '../../runtime/waitReady';
import { noScreenshot } from '../results';
import { NATIVE_BUILD_TIMEOUT_MS } from '../../utils/nativeBuild';
import { APP_PROBE_MS, START_SESSION_TIMEOUT_MS } from '../timeouts';
import type { PhaseWalk, Step } from './walk';

export interface DeviceReady {
  /** The boot decision's app probe, reused by the `app` phase. */
  firstConnection: AppConnectionResult | null;
  /**
   * @ref llp/0005-runtime-loop-tools.rfc.md §Putting Expo Go on a simulator that has not got it
   * The `app` phase must open: a target the dev server still lists may be one the install killed.
   */
  appReplaced: boolean;
}

// @ref llp/0027-everything-on-eas.rfc.md §smoke
async function startSessionStep(walk: PhaseWalk): Promise<Step<null>> {
  const { deps, environment, cleanups, report } = walk;
  const { value: session } = await walk.record(
    'start-session',
    async () => {
      const result = await deps.ensureEasSession(report.devServerUrl);
      if (result.sessionId != null && result.started) {
        cleanups.push({
          resource: 'session',
          target: result.sessionId,
          release: () => deps.stopEasSession(result.sessionId!),
        });
      }
      return result.ok
        ? {
            status: 'ok' as const,
            reason: result.started
              ? `started EAS Simulator session ${result.sessionId} for this run`
              : `EAS Simulator session ${result.sessionId} was already up`,
            value: result,
          }
        : {
            status: 'failed' as const,
            reason: result.reason ?? 'no session came up, and nothing said why',
            value: result,
          };
    },
    { budgetMs: START_SESSION_TIMEOUT_MS, bootstrap: true }
  );
  if (session.ok && session.sessionId != null) {
    environment.device = session.started ? 'booted' : 'reused';
    return { next: null };
  }
  environment.device = 'failed';
  walk.skipRest(
    'app',
    'no EAS Simulator session was reached, so there was nothing to open the app on and nothing to read'
  );
  return {
    stop: walk.done('failed', {
      screenshot: noScreenshot('no EAS Simulator session was reached, so nothing was photographed'),
    }),
  };
}

// A device the boot created or spawned has no app, so the install skips the disk read (llp/0035 §Lifecycle smoke).
async function bootStep(
  walk: PhaseWalk
): Promise<Step<{ firstConnection: AppConnectionResult; createdByBoot: boolean }>> {
  const { deps, environment, cleanups } = walk;
  // The app first: one attached to this dev server is the app under test on any device, and a
  // healthy run then spawns no device tool.
  const firstConnection = await deps.waitForAppConnection(
    walk.report.devServerUrl,
    Math.min(walk.remaining(), APP_PROBE_MS)
  );
  if (firstConnection.appsConnected !== 0 || (await walk.deps.probeDevice()).deviceId != null) {
    return { next: { firstConnection, createdByBoot: false } };
  }
  const { value: boot } = await walk.record(
    'boot-device',
    async () => {
      const result = await deps.bootDevice();
      // After this run's own dev server, its dev:stop releases the device.
      if (result.ok && result.deviceId && !walk.report.started) {
        cleanups.push({
          resource: 'device',
          target: result.deviceId,
          release: () => deps.releaseDevice(),
        });
      }
      return result.ok && result.deviceId != null
        ? {
            status: 'ok' as const,
            reason: `booted ${result.deviceId} for this run${result.choice ? ` because ${result.choice}` : ''}`,
            value: result,
          }
        : {
            status: 'failed' as const,
            reason: result.reason ?? 'no device came up, and nothing said why',
            value: result,
          };
    },
    { bootstrap: true }
  );
  if (boot.ok && boot.deviceId != null) {
    environment.device = 'booted';
    environment.deviceChoice = boot.choice ?? null;
    environment.boundDevice = boot.bound
      ? { id: boot.deviceId, ...boot.bound, released: false, shutDown: false }
      : null;
    return {
      next: {
        firstConnection,
        createdByBoot: boot.bound?.action === 'created' || boot.bound?.action === 'spawned',
      },
    };
  }
  environment.device = 'failed';
  walk.skipRest(
    'app',
    'no device could be booted, so there was nothing to open the app on and nothing to read'
  );
  return {
    stop: walk.done('failed', {
      screenshot: noScreenshot('no device came up, so nothing was photographed'),
    }),
  };
}

// @ref llp/0005-runtime-loop-tools.rfc.md §Putting Expo Go on a simulator that has not got it
// Driven off the device, not the boot: a simulator left running may lack the app too.
async function installStep(walk: PhaseWalk, createdByBoot: boolean): Promise<Step<boolean>> {
  const { deps, environment } = walk;
  const { deviceId, backend } = await walk.deps.probeDevice();
  // Row 2 of the install table: no device, nothing to install onto, and no plan to read.
  if (deviceId == null || !(await deps.installNeededOnDevice(deviceId, backend, createdByBoot))) {
    return { next: false };
  }
  const releasedAfterRun =
    environment.boundDevice?.id === deviceId && environment.boundDevice.released !== null;
  // @ref llp/0005-runtime-loop-tools.rfc.md §The gate installs the app, whichever app it is
  // The build budget: this phase may compile.
  const { value: installed } = await walk.record(
    'install-app',
    async () => {
      const result = await deps.installApp(deviceId);
      return result.ok
        ? {
            status: 'ok' as const,
            reason: [
              `installed ${result.version ?? 'the app'} on ${deviceId}`,
              result.replaced ? `, replacing ${result.replaced}` : '',
              releasedAfterRun ? '' : `, and left it there`,
            ].join(''),
            value: result,
          }
        : {
            status: 'failed' as const,
            reason: result.reason ?? 'the install failed, and nothing said why',
            value: result,
          };
    },
    { budgetMs: NATIVE_BUILD_TIMEOUT_MS, bootstrap: true }
  );
  if (installed.ok) {
    // @ref llp/0005-runtime-loop-tools.rfc.md §Putting Expo Go on a simulator that has not got it
    // The install killed any app the boot probe saw attached, so that probe is dropped.
    return { next: true };
  }
  walk.skipRest('app', 'the app could not be installed, so there was nothing to open');
  return {
    stop: walk.done('failed', {
      deviceId: deviceId,
      deviceBackend: backend,
      screenshot: noScreenshot(
        'the app could not be installed, so there was nothing to photograph it running'
      ),
    }),
  };
}

export async function prepareDeviceStep(walk: PhaseWalk): Promise<Step<DeviceReady>> {
  const { options } = walk;
  if (!options.bootstrap) {
    return { next: { firstConnection: null, appReplaced: false } };
  }
  let firstConnection: AppConnectionResult | null = null;
  let createdByBoot = false;
  if (walk.deps.cloudRoute.current === 'required') {
    const session = await startSessionStep(walk);
    if ('stop' in session) return session;
  } else {
    const booted = await bootStep(walk);
    if ('stop' in booted) return booted;
    ({ firstConnection, createdByBoot } = booted.next);
  }
  const installed = await installStep(walk, createdByBoot);
  if ('stop' in installed) return installed;
  return {
    next: installed.next
      ? { firstConnection: null, appReplaced: true }
      : { firstConnection, appReplaced: false },
  };
}
