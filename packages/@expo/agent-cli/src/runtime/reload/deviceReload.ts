import { lastDevSession } from '../../dev/lastRequest';
import { liveCloudBindings } from '../../deviceBinding/cloud';
import { resolveDeviceAsync, type NavigateDevice } from '../../navigate/device';
import { prepareAppLoadAsync, type AppLoad, type OpenAppOptions } from '../../navigate/openRoute';
import { PROGRAM_PREFIX } from '../../programName';
import { firstLine } from '../../utils/text';
import { readConfiguredAppId, resolveAppId } from '../appId';
import { stopAppOnDeviceAsync } from '../appProcess';
import { type CdpTarget } from '../cdpClient';
import { type ReloadAttempt } from './attempt';
import { type ReloadOptions } from './resolveOptions';

/** The device a reload acts on, or why none was found. */
export type ReloadDeviceResolution =
  | { ok: true; device: NavigateDevice }
  | { ok: false; error: unknown };

/**
 * Resolve the device the relaunch rung acts on. A cloud session is reached with `--eas`, or when
 * the last `dev` opened its app on it (llp/0035 §Readers).
 */
export async function resolveReloadDeviceAsync(
  projectRoot: string,
  options: ReloadOptions
): Promise<ReloadDeviceResolution> {
  try {
    // @ref llp/0005-runtime-loop-tools.rfc.md §Cloud simulator.
    // `required` and never `fallback`: a machine with nothing booted is told it has nothing.
    return {
      ok: true,
      device: await resolveDeviceAsync(options.platform, {
        cloud: options.cloud ? 'required' : 'off',
        projectRoot,
      }),
    };
  } catch (error: unknown) {
    return { ok: false, error };
  }
}

/** What one relaunch amounted to, on each device backend. */
export interface RelaunchResult {
  attempt: ReloadAttempt;
  /** The device it acted on, or null when none was resolved. */
  device: NavigateDevice | null;
  /** The link that loaded the app again, or null when no app was loaded. */
  url: string | null;
}

/** Reload by stopping the app on a local device and opening it again. */
export async function reloadOnDeviceAsync(
  projectRoot: string,
  options: ReloadOptions,
  devServerUrl: string,
  own: (targets: CdpTarget[]) => CdpTarget[],
  resolution: ReloadDeviceResolution
): Promise<RelaunchResult> {
  if (!resolution.ok) {
    const { error } = resolution;
    // The local rungs answered for a worktree whose device is an EAS session, so their refusal (an
    // expired local lease, say) names the wrong device. Name the session instead. A refusal from
    // the last dev's session already names that session, so it passes through.
    const session =
      options.cloud || lastDevSession(projectRoot, options.platform) != null
        ? undefined
        : liveCloudBindings(projectRoot).find(
            (binding) => options.platform == null || binding.device.platform === options.platform
          );
    return {
      attempt: {
        method: 'device',
        ok: false,
        reason: session
          ? `this worktree's device is ${session.device.platform} EAS Simulator session ${session.device.id}; the relaunch acts on it only with --eas or when the last dev opened its app on it: run "${PROGRAM_PREFIX} runtime:reload --${session.device.platform} --eas"`
          : error instanceof Error
            ? error.message.split('\n')[0]!
            : String(error),
        leftAppStopped: null,
      },
      device: null,
      url: null,
    };
  }
  const { device } = resolution;

  // Before the stop, so a project with no link that starts the app again keeps its app.
  let load: AppLoad;
  try {
    load = await prepareAppLoadAsync(projectRoot, {
      ...openOptionsOf(options, devServerUrl, device),
      route: options.route,
    });
  } catch (error: unknown) {
    return {
      attempt: {
        method: 'device',
        ok: false,
        reason: `the app was not stopped, because this run has no link that starts it again: ${error instanceof Error ? firstLine(error.message) : String(error)}`,
        leftAppStopped: null,
      },
      device,
      url: null,
    };
  }

  const appId = await resolveAppIdAsync(projectRoot, devServerUrl, device, own, options.appId);
  const stopped = await stopAppOnDeviceAsync({
    platform: device.platform,
    deviceId: device.deviceId,
    appId,
    adb: device.adb,
    backend: device.backend,
    projectRoot,
  });
  if (!stopped.ok) {
    return {
      attempt: {
        method: 'device',
        ok: false,
        reason: `${stopped.command} failed: ${stopped.reason}`,
        // The stop is what failed, so the app is where it was.
        leftAppStopped: null,
      },
      device,
      url: null,
    };
  }

  const loaded = await load.loadAsync();
  if (loaded.exitCode !== 0) {
    return {
      attempt: {
        method: 'device',
        ok: false,
        reason: `the app was stopped, but the device refused the link that would start it again (${loaded.command})`,
        // Stopped and not started: the app is off the screen because of this run.
        leftAppStopped: appId,
      },
      device,
      url: null,
    };
  }

  return {
    attempt: {
      method: 'device',
      ok: true,
      reason: `${stopped.command}, then ${loaded.command}`,
      leftAppStopped: null,
    },
    device,
    url: load.url,
  };
}

/** How the opens of this command find their link: as `navigate` does, with the facts of this run. */
export function openOptionsOf(
  options: ReloadOptions,
  devServerUrl: string,
  device: NavigateDevice | null
): OpenAppOptions {
  return {
    device: device ?? undefined,
    platform: device?.platform ?? options.platform,
    scheme: options.scheme,
    appId: options.appId,
    devServerUrl,
    devServerUrlSource: options.devServerUrl == null ? 'discovered' : 'flag',
    // The preflight checked the route.
    routeCheck: false,
    command: 'runtime:reload',
    cloud: options.cloud ? 'required' : 'off',
  };
}

/**
 * The application id to stop, resolved the way `runtime:stop` resolves it.
 *
 * @see ../appId — the dev server outranks the app config, because the config says what a build of
 * this project would be called and the dev server says what is running.
 */
async function resolveAppIdAsync(
  projectRoot: string,
  devServerUrl: string,
  device: NavigateDevice,
  own: (targets: CdpTarget[]) => CdpTarget[],
  appIdOverride?: string
): Promise<string> {
  const { probeDevServerAsync } = require('../devServer') as typeof import('../devServer');
  const probe = await probeDevServerAsync(devServerUrl);
  return resolveAppId({
    platform: device.platform,
    appIdOverride,
    // Only this worktree's apps: a skipped app's id stops the wrong app (llp/0005 §Target owner).
    targetAppIds: own(probe.targets)
      .map((target) => target.appId)
      .filter(Boolean),
    configured: readConfiguredAppId(projectRoot, device.platform),
  }).appId;
}
