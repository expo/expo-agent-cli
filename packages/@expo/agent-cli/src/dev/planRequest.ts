// The run and the refusal beside a running dev server read one request, so they judge one plan.

import {
  inspectBindingAsync,
  localBackendOf,
  type AcquireResult,
  type DevicePlatform,
} from '../deviceBinding';
import { readLastBuildRecord } from '../plan/lastBuild';
import type { ResolveStartPlanOptions } from '../plan/resolveAsync';
import type { DevOptions } from './resolveOptions';

export function devPlanRequest(projectRoot: string, options: DevOptions): ResolveStartPlanOptions {
  return {
    platform: options.platform,
    requestedPlatform: options.platform,
    open: options.open,
    lastBuild: readLastBuildRecord(projectRoot),
    requestedBackend: options.buildBackend,
    requestedTarget: options.runTarget,
    // @ref llp/0027-everything-on-eas.rfc.md
    deviceBackend: options.deviceBackend,
    fingerprintCache: options.fingerprintCache,
  };
}

/**
 * The own binding of a caller that binds nothing: the device as `reused` when it is up or down, else
 * null. Null too for a caller with `--device`, which can name another device.
 */
export async function inspectOwnDeviceAsync(
  projectRoot: string,
  platform: DevicePlatform,
  options: Pick<DevOptions, 'device'>
): Promise<AcquireResult | null> {
  if (options.device !== undefined) return null;
  const inspection = await inspectBindingAsync(projectRoot, platform, localBackendOf(platform));
  return inspection.binding && (inspection.state === 'up' || inspection.state === 'not-up')
    ? { device: inspection.binding.device, justBooted: false, action: 'reused' }
    : null;
}
