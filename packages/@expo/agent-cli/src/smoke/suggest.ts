// @ref llp/0005-runtime-loop-tools.rfc.md §Which platform is the caller's to say
// The one place that knows `smoke` and `dev` need a platform flag.

import { readProjectNativeDirsAsync } from '../project/nativeCode';
import type { NativePlatform, PlanPlatform } from '../plan/types';
import { PROGRAM_PREFIX } from '../programName';

export function smokeCommand(platform: NativePlatform): string {
  return `${PROGRAM_PREFIX} smoke --${platform}`;
}

export function devCommand(platform: PlanPlatform, flags?: string): string {
  return `${PROGRAM_PREFIX} dev --${platform}${flags ? ` ${flags}` : ''}`;
}

export function reconnectEasDevCommand(platform: NativePlatform, port: string | null): string {
  return `${devCommand(platform, '--eas --detach --wait-ready')}${port == null ? '' : ` --port ${port}`}`;
}

export function statedSmokePlatform(value: PlanPlatform | null | undefined): NativePlatform | null {
  return value === 'ios' || value === 'android' ? value : null;
}

// One checked-in native directory decides; otherwise the host. The same rule `status` uses.
export function defaultSmokePlatform(nativeDirs: {
  ios: boolean;
  android: boolean;
}): NativePlatform {
  if (nativeDirs.ios !== nativeDirs.android) {
    return nativeDirs.ios ? 'ios' : 'android';
  }
  return hostPlatform();
}

// For a suggestion only, never for a run: a default inside a command would be an invisible guess.
export function hostPlatform(): NativePlatform {
  return process.platform === 'darwin' ? 'ios' : 'android';
}

export async function defaultSmokePlatformAsync(projectRoot: string): Promise<NativePlatform> {
  return defaultSmokePlatform(await readProjectNativeDirsAsync(projectRoot));
}
