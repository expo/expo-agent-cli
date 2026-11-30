// @ref llp/0004-smart-start-and-project-state.rfc.md §A native change beside a running dev server
// Whether the app on the device must be built again, from two answers that fail in different ways:
// the plan reads the build record, and the installed check reads the app itself.

import { devicesDisabled } from '../deviceBinding';
import { DEFAULT_RESPONSE_TIMEOUT_MS } from '../installedApp/fingerprintCheckProtocol';
import { checkInstalledAppAsync, type CheckStatus } from '../installedApp/installedAppAsync';
import type { StartPlan } from '../project/types';
import { withSubprocessDeadlineAsync } from '../utils/subprocessDeadline';
import type { NativePlatform, PlanPlatform, RebuildNeed } from './types';

export type { RebuildNeed };

/** One deadline for the fingerprint and the device read, as `status` gives its `installed` section. */
const INSTALLED_READ_TIMEOUT_MS = 15_000;

/**
 * The installed check can only veto the plan. A stale app under a plan that builds nothing is not a
 * need here: `dev` would not build it, so `dev:stop`, then `dev`, would change nothing. A build on
 * EAS that nobody asked for is not one either: a bare `dev` refuses that route, and no next command
 * spends EAS credits unasked (llp/0015 §The selection).
 */
export function rebuildNeed(
  plan: Pick<StartPlan, 'buildLocation'> | null,
  installed: CheckStatus | null
): RebuildNeed {
  const location = plan?.buildLocation;
  if (location == null || installed === 'up-to-date') return 'none';
  if (location.runsOn === 'eas' && location.selection?.implicit) return 'none';
  return installed === 'rebuild-required' ? 'proven' : 'likely';
}

/** What the bound device of one platform has installed, or null when it was not asked. Never throws. */
export async function readInstalledVerdictAsync(
  projectRoot: string,
  platform: NativePlatform,
  { fingerprintCache }: { fingerprintCache?: boolean } = {}
): Promise<CheckStatus | null> {
  if (devicesDisabled()) return null;
  try {
    const report = await withSubprocessDeadlineAsync(
      INSTALLED_READ_TIMEOUT_MS,
      'The installed-app check did not finish.',
      () =>
        checkInstalledAppAsync(projectRoot, {
          platforms: [platform],
          device: null,
          appId: null,
          fingerprintCache,
          // No phone is asked without a named device, so this budget is never spent.
          timeoutMs: DEFAULT_RESPONSE_TIMEOUT_MS,
        })
    );
    return report.platforms[platform]?.status ?? null;
  } catch {
    return null;
  }
}

/** {@link rebuildNeed} for a plan `dev` resolved, with the device asked only when the plan builds. */
export async function readRebuildNeedAsync(
  projectRoot: string,
  platform: PlanPlatform,
  plan: Pick<StartPlan, 'buildLocation'> | null,
  options: { fingerprintCache?: boolean } = {}
): Promise<RebuildNeed> {
  if (platform === 'web' || rebuildNeed(plan, null) === 'none') return 'none';
  return rebuildNeed(plan, await readInstalledVerdictAsync(projectRoot, platform, options));
}
