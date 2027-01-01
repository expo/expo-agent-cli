// @ref llp/0005-runtime-loop-tools.rfc.md §Expo Go is only a target for a project that fits in it
// Which app the EAS session of this worktree has. The dev server cannot say it: a session keeps its
// app, and a server that started later can be for the other one.

import { readCloudSessionIdSync } from '../device/cloudSimulator';
import { readCloudBindings } from '../deviceBinding/cloud';
import type { DevicePlatform } from '../deviceBinding/types';
import type { RunTarget } from '../settings/types';
import { readLastDevRequest, type LastDevRequest } from './lastRequest';

/** The last `dev` request, when it opened its app on an EAS session of this platform. */
export function lastEasRequest(
  projectRoot: string,
  platform: DevicePlatform
): LastDevRequest | null {
  const last = readLastDevRequest(projectRoot);
  return last?.deviceBackend === 'eas' && last.platform === platform ? last : null;
}

/**
 * The app on the session that `.env.eas-simulator` names, the only one that a run can drive.
 * Undefined when nothing says it.
 */
export function readSessionTarget(
  projectRoot: string,
  platform?: DevicePlatform
): RunTarget | undefined {
  const id = readCloudSessionIdSync(projectRoot);
  const device = readCloudBindings(projectRoot).bindings.find(
    (binding) => binding.device.id === id
  )?.device;
  if (!device || (platform && device.platform !== platform)) return undefined;
  if (device.app) return device.app === 'expo-go' ? 'expo-go' : 'dev-build';
  return lastEasRequest(projectRoot, device.platform)?.easApp;
}
