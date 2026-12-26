// @ref llp/0004-smart-start-and-project-state.rfc.md §A native change beside a running dev server

import { devicesDisabled } from '../deviceBinding';
import { DEFAULT_RESPONSE_TIMEOUT_MS } from '../installedApp/fingerprintCheckProtocol';
import { checkInstalledAppAsync, type CheckStatus } from '../installedApp/installedAppAsync';
import type { PlanStep, StartPlan } from '../project/types';
import { withSubprocessDeadlineAsync } from '../utils/subprocessDeadline';
import type { NativePlatform, PlanPlatform, RebuildNeed } from './types';

const INSTALLED_READ_TIMEOUT_MS = 15_000;

type RebuildPlan = Pick<StartPlan, 'buildLocation'> & { steps?: Pick<PlanStep, 'id'>[] };

/**
 * The installed check can only veto the plan: the build record is behind the app while the run that
 * built it serves. A bare `dev` refuses an EAS route that nobody chose, so that plan is no need.
 */
export function rebuildNeed(plan: RebuildPlan | null, installed: CheckStatus | null): RebuildNeed {
  const location = plan?.buildLocation;
  if (installed === 'up-to-date') return 'none';
  if (plan?.steps?.some(({ id }) => id === 'install-stored-build')) return 'stored';
  if (location == null) return 'none';
  if (location.runsOn === 'eas' && location.selection?.implicit) return 'none';
  return installed === 'rebuild-required' ? 'proven' : 'likely';
}

/** Null when the device was not asked. Never throws. */
export async function readInstalledVerdictAsync(
  projectRoot: string,
  platform: NativePlatform,
  {
    appId = null,
    fingerprintCache,
    expectedDeviceId,
  }: { appId?: string | null; fingerprintCache?: boolean; expectedDeviceId?: string } = {}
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
          appId,
          fingerprintCache,
          // No phone is asked without a named device, so this budget is never spent.
          timeoutMs: DEFAULT_RESPONSE_TIMEOUT_MS,
        })
    );
    const installed = report.platforms[platform];
    if (expectedDeviceId != null && installed?.device?.identifier !== expectedDeviceId) return null;
    return installed?.status ?? null;
  } catch {
    return null;
  }
}

/** Asks the device only when the plan builds. */
export async function readRebuildNeedAsync(
  projectRoot: string,
  platform: PlanPlatform,
  plan: RebuildPlan | null,
  options: { fingerprintCache?: boolean } = {}
): Promise<RebuildNeed> {
  if (platform === 'web' || rebuildNeed(plan, null) === 'none') return 'none';
  return rebuildNeed(plan, await readInstalledVerdictAsync(projectRoot, platform, options));
}
