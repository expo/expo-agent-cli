// @ref llp/0004-smart-start-and-project-state.rfc.md §The recorded build on the device

import { androidPackagePathsAsync, baseApkPath } from '../device/androidApps';
import { deviceIdOf, deviceNameOf, type BoundDevice } from '../deviceBinding';
import type { InstalledCopy } from '../plan/lastBuild';
import { simulatorAppPathAsync, simulatorInstallId } from './iosSimulator';

/** The install of the app on a local device, or undefined when the device does not tell. */
export async function readInstalledCopyAsync(
  device: BoundDevice,
  appId: string
): Promise<InstalledCopy | undefined> {
  const id = await readInstallIdAsync(device, appId).catch(() => undefined);
  return id ? { device: deviceIdOf(device), id } : undefined;
}

async function readInstallIdAsync(device: BoundDevice, appId: string): Promise<string | undefined> {
  switch (device.backend) {
    case 'local-android':
      return baseApkPath((await androidPackagePathsAsync(device.serial, appId)) ?? []);
    case 'local-ios': {
      const simulator = { identifier: device.udid, name: deviceNameOf(device) };
      const appPath = await simulatorAppPathAsync(simulator, appId);
      return appPath ? simulatorInstallId(appPath) : undefined;
    }
    case 'cloud':
      return undefined;
  }
}
