// @ref llp/0026-dev-owns-the-open.rfc.md
// Opens through `simctl` and `adb`, never AppleScript, so the platform flag never reaches `expo start`.

import { spawn } from 'child_process';

import { checkExpoGoVersionAsync } from '../device/expoGoVersion';
import { installExpoGoAsync } from '../device/installExpoGo';
import { simulatorHasAppAsync } from '../device/installedApps';
import { androidHasAppAsync } from '../device/androidApps';
import { deviceIdOf, type BoundDevice } from '../deviceBinding';
import * as Log from '../log';
import { navigateDeviceOf } from '../navigate/device';
import { openRouteAsync } from '../navigate/openRoute';
import { EXPO_GO_APP_IDS } from '../navigate/target';
import type { NativePlatform } from '../plan/types';
import { PROGRAM_PREFIX } from '../programName';
import { readSdkVersionAsync } from '../project/nodeModules';
import { event } from './events';

const EXPO_GO_APP_ID: Record<NativePlatform, string> = {
  ios: EXPO_GO_APP_IDS[0]!,
  android: EXPO_GO_APP_IDS[1]!,
};

export interface OpenAppReport {
  opened: boolean;
  deviceId: string | null;
  booted: boolean;
  installedExpoGo: boolean;
  /** Null exactly when {@link opened} is true. */
  reason: string | null;
}

/** Never throws: `dev`'s server outlives a failed open. */
export async function openAppOnDeviceAsync(
  projectRoot: string,
  options: {
    platform: NativePlatform;
    /** Expo Go is the one app this module may install. */
    expoGo: boolean;
    devServerUrl: string;
    /** A stage that started runs to its end, but no further stage begins for a dead dev server. */
    stillWanted?: () => boolean;
    interactive?: boolean;
    /** @ref llp/0035-one-device-per-worktree.rfc.md §How `dev` uses it */
    device?: BoundDevice | null;
    justBooted?: boolean;
  }
): Promise<OpenAppReport> {
  const { platform } = options;
  const stillWanted = options.stillWanted ?? (() => true);
  const stopped = (reason: string, partial: Partial<OpenAppReport> = {}): OpenAppReport => ({
    opened: false,
    deviceId: null,
    booted: false,
    installedExpoGo: false,
    reason,
    ...partial,
  });

  const bound = options.device ?? null;
  if (bound == null) {
    return stopped(
      `no ${platform === 'ios' ? 'iOS simulator' : 'Android emulator instance'} is bound to this worktree`
    );
  }
  const deviceId = deviceIdOf(bound);
  const booted = options.justBooted === true;

  // Fire and forget: nothing below needs the window.
  if (platform === 'ios' && options.interactive) {
    surfaceSimulatorWindow();
  }

  // A development build is installed by the plan's build, never by the open.
  let installedExpoGo = false;
  if (options.expoGo && stillWanted()) {
    const sdkVersion = await readSdkVersionAsync(projectRoot);
    const appId = EXPO_GO_APP_ID[platform];
    const has =
      platform === 'ios'
        ? await simulatorHasAppAsync(deviceId, appId).catch(() => null)
        : await androidHasAppAsync(deviceId, appId);
    const version =
      has === true ? await checkExpoGoVersionAsync(deviceId, platform, sdkVersion) : null;
    if (has !== true || version?.verdict === 'mismatch') {
      Log.progress(
        has === true
          ? `Replacing Expo Go with the release SDK ${sdkVersion ?? '(unknown)'} ships. A download of a few hundred megabytes — nothing is stuck.`
          : `Installing Expo Go for SDK ${sdkVersion ?? '(unknown)'}. A download of a few hundred megabytes — nothing is stuck.`
      );
      event('open_app_install_expo_go', { platform, replaced: has === true });
      const installed = await installExpoGoAsync(deviceId, platform, sdkVersion);
      if (!installed.ok) {
        return stopped(installed.reason ?? 'Expo Go could not be installed', {
          deviceId,
          booted,
        });
      }
      installedExpoGo = true;
    }
  }

  if (!stillWanted()) {
    return stopped('the dev server stopped before the app was opened', {
      deviceId,
      booted,
      installedExpoGo,
    });
  }

  try {
    const result = await openRouteAsync(projectRoot, {
      route: '/',
      platform,
      devServerUrl: options.devServerUrl,
      devServerUrlSource: 'discovered',
      routeCheck: false,
      command: 'navigate',
      opensExpoGo: options.expoGo,
      // On Android, the package keeps the link away from every other app.
      appId: options.expoGo ? EXPO_GO_APP_ID[platform] : undefined,
      device: bound ? navigateDeviceOf(bound) : undefined,
      launchDevClient: true,
    });
    if (result.exitCode !== 0) {
      return stopped(
        `the device refused the deep link ("${result.command}" exited ${result.exitCode})`,
        { deviceId, booted, installedExpoGo }
      );
    }
    event('open_app_opened', { platform, deviceId, booted, installedExpoGo });
    return { opened: true, deviceId, booted, installedExpoGo, reason: null };
  } catch (error: unknown) {
    return stopped(error instanceof Error ? firstLine(error.message) : String(error), {
      deviceId,
      booted,
      installedExpoGo,
    });
  }
}

export function openAppFailureLine(platform: NativePlatform, reason: string): string {
  return `The dev server is running and the app was not opened on ${platform}: ${reason}. Open it with "${PROGRAM_PREFIX} navigate /" once a device is up.`;
}

/** Xcode 27 renames Simulator.app to DeviceHub, so try that name when the first is refused. */
function surfaceSimulatorWindow(): void {
  try {
    const child = spawn('open', ['-a', 'Simulator'], { stdio: 'ignore', detached: true });
    child.once('error', () => {});
    child.once('exit', (code) => {
      if (code !== 0) {
        const fallback = spawn('open', ['-a', 'DeviceHub'], { stdio: 'ignore', detached: true });
        fallback.once('error', () => {});
        fallback.unref();
      }
    });
    child.unref();
  } catch {
    // The window is a courtesy.
  }
}

function firstLine(text: string): string {
  return text.split('\n', 1)[0] ?? text;
}
