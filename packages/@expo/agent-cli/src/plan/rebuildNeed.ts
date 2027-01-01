// @ref llp/0004-smart-start-and-project-state.rfc.md §A native change beside a running dev server

import { devicesDisabled } from '../deviceBinding';
import type { SessionApp } from '../deviceBinding/types';
import { DEFAULT_RESPONSE_TIMEOUT_MS } from '../installedApp/fingerprintCheckProtocol';
import { checkInstalledAppAsync, type CheckStatus } from '../installedApp/installedAppAsync';
import { measureComparedFingerprintsAsync } from '../installedApp/projectFingerprints';
import type { PlanStep, StartPlan } from '../project/types';
import { withSubprocessDeadlineAsync } from '../utils/subprocessDeadline';
import type { DeviceBackend, NativePlatform, PlanPlatform, RebuildNeed } from './types';

const INSTALLED_READ_TIMEOUT_MS = 15_000;

type RebuildPlan = Pick<StartPlan, 'buildLocation' | 'easLookupFailure'> & {
  steps?: Pick<PlanStep, 'id'>[];
};

/**
 * The installed check can only veto the plan: the build record is behind the app while the run that
 * built it serves. A bare `dev` refuses an EAS route that nobody chose, so that plan is no need. A
 * plan that builds because EAS could not be asked for a finished build proves no need either.
 */
export function rebuildNeed(plan: RebuildPlan | null, installed: CheckStatus | null): RebuildNeed {
  const location = plan?.buildLocation;
  if (installed === 'up-to-date') return 'none';
  if (plan?.steps?.some(({ id }) => id === 'install-stored-build')) return 'stored';
  if (location == null || plan?.easLookupFailure) return 'none';
  if (location.runsOn === 'eas' && location.selection?.implicit) return 'none';
  return installed === 'rebuild-required' ? 'proven' : 'likely';
}

/**
 * The same question for an EAS session, which keeps the app it was started with. The binding holds
 * the answer, so a build lookup that fails cannot make a current app look old.
 */
export function sessionRebuildNeed(
  app: SessionApp,
  /** `expoGo` is null when the run did not resolve its target. Then only fingerprints compare. */
  project: { expoGo: boolean | null; fingerprint: string | null }
): RebuildNeed {
  const onExpoGo = app === 'expo-go';
  if (project.expoGo != null && project.expoGo !== onExpoGo) return 'proven';
  if (onExpoGo) return 'none';
  return project.fingerprint == null || app.fingerprint === project.fingerprint ? 'none' : 'proven';
}

/** Null when the device was not asked. Never throws. */
export async function readInstalledVerdictAsync(
  projectRoot: string,
  platform: NativePlatform,
  { fingerprintCache }: { fingerprintCache?: boolean } = {}
): Promise<CheckStatus | null> {
  if (devicesDisabled()) return null;
  try {
    await measureComparedFingerprintsAsync(projectRoot, [platform], { cache: fingerprintCache });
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

/** Asks the device only when the plan builds, and never for EAS: no local device has that app. */
export async function readRebuildNeedAsync(
  projectRoot: string,
  platform: PlanPlatform,
  plan: RebuildPlan | null,
  options: { fingerprintCache?: boolean; deviceBackend?: DeviceBackend } = {}
): Promise<RebuildNeed> {
  if (platform === 'web') return 'none';
  const planned = rebuildNeed(plan, null);
  if (planned === 'none' || options.deviceBackend === 'eas') return planned;
  return rebuildNeed(plan, await readInstalledVerdictAsync(projectRoot, platform, options));
}
