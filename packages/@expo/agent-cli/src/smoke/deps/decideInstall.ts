import type { ExpoGoVersionCheck } from '../../device/expoGoVersion';
import type { DeviceBackend } from '../../navigate/device';
import type { LaunchTarget } from '../../plan/launchTarget';

// `undefined` on a device read means not asked yet; `hasApp: null` means the device could not answer.
export interface InstallFacts {
  deviceId: string;
  createdByBoot: boolean;
  backend: DeviceBackend | null;
  kind: LaunchTarget['installWithKind'];
  appId: string | null;
  hasApp?: boolean | null;
  expoGoVerdict?: ExpoGoVersionCheck['verdict'];
}

export type InstallDecision =
  | { install: boolean }
  | { ask: 'hasApp'; deviceId: string; appId: string }
  | { ask: 'expoGoVerdict'; deviceId: string };

// The install table of llp/0005 §The gate installs the app, whichever app it is; comments are row
// numbers. Rows 1 and 2 are the walk's. A row that needs a device read answers `{ ask }`.
export function decideInstall(facts: InstallFacts): InstallDecision {
  if (facts.kind == null) return { install: false }; // 3
  if (facts.createdByBoot) return { install: true }; // 4
  if (facts.backend !== 'local-ios' && facts.backend !== 'local-android') {
    return { install: false }; // 5
  }
  if (facts.appId == null) return { install: facts.kind === 'native-build' }; // 6, 7
  if (facts.hasApp === undefined)
    return { ask: 'hasApp', deviceId: facts.deviceId, appId: facts.appId };
  if (facts.hasApp === null) return { install: false }; // 8
  if (!facts.hasApp) return { install: true }; // 9
  if (facts.kind === 'expo-go') {
    if (facts.expoGoVerdict === undefined)
      return { ask: 'expoGoVerdict', deviceId: facts.deviceId };
    if (facts.expoGoVerdict === 'mismatch') return { install: true }; // 10
  }
  return { install: false }; // 11
}
