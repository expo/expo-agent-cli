// The run and the refusal beside a running dev server read one request, so they judge one plan.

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
