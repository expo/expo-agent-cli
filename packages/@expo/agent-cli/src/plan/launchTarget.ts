import type { CloudPreference } from '../navigate/device';
import { Log } from '../log';
import { PROGRAM_PREFIX } from '../programName';
import { firstLine } from '../utils/text';
import type { StartPlan } from '../project/types';
import type { NativePlatform } from './types';
import type { ResolveStartPlanOptions } from './resolveAsync';
import { readNativeIosAppIdAsync } from '../runtime/nativeIosAppId';

export interface LaunchTarget {
  /** @ref llp/0005-runtime-loop-tools.rfc.md §It builds what the app needs, and says so first */
  buildLocation: StartPlan['buildLocation'];
  /**
   * @ref llp/0005-runtime-loop-tools.rfc.md §The device that can open the app
   * The plan's rule decides it: an Expo Go project may still declare a bundle identifier.
   */
  appId: string | null;
  appLabel: string | null;
  installWith: string | null;
  /**
   * @ref llp/0005-runtime-loop-tools.rfc.md §The gate installs the app, whichever app it is
   * `null` is a plan that could not be read, so this run installs nothing.
   */
  installWithKind: 'expo-go' | 'native-build' | null;
}

/** Never throws. */
export async function resolveLaunchTargetAsync(
  projectRoot: string,
  platform: NativePlatform,
  route: CloudPreference,
  requestedTarget?: ResolveStartPlanOptions['requestedTarget']
): Promise<LaunchTarget> {
  const { probeProjectStateAsync } =
    require('../project/probe') as typeof import('../project/probe');
  const { readLastBuildRecord } = require('./lastBuild') as typeof import('./lastBuild');
  const { resolveStartPlanAsync } = require('./resolveAsync') as typeof import('./resolveAsync');
  const { EXPO_GO_APP_ID, readConfiguredAppId } =
    require('../runtime/appId') as typeof import('../runtime/appId');

  const unknown: LaunchTarget = {
    buildLocation: null,
    appId: null,
    appLabel: null,
    installWith: null,
    // An unread plan can be an Expo Go project, so a development build is a guess: install nothing.
    installWithKind: null,
  };

  const configuredAppIdAsync = async () =>
    readConfiguredAppId(projectRoot, platform) ??
    (platform === 'ios' && route !== 'required'
      ? await readNativeIosAppIdAsync(projectRoot)
      : null);

  let plan;
  try {
    const state = await probeProjectStateAsync(projectRoot);
    if (state.app !== 'ready') {
      return { ...unknown, appId: await configuredAppIdAsync() };
    }
    plan = (
      await resolveStartPlanAsync(projectRoot, state, {
        platform,
        requestedTarget,
        lastBuild: readLastBuildRecord(projectRoot),
        // @ref llp/0027-everything-on-eas.rfc.md §smoke — the same plan `dev --eas` makes.
        ...(route === 'required'
          ? { requestedBackend: 'eas' as const, deviceBackend: 'eas' as const }
          : {}),
      })
    ).plan;
  } catch (error: unknown) {
    // A courtesy, not a gate: refusing on an unread plan would stop runs that would have worked.
    Log.warn(
      `The start plan could not be read (${firstLine(error instanceof Error ? error.message : String(error))}), so the launch target could not be identified.`
    );
    return unknown;
  }

  const expoGo = plan.rule === 'expo-go';
  const appId = expoGo ? EXPO_GO_APP_ID[platform] : await configuredAppIdAsync();

  return {
    buildLocation: plan.buildLocation,
    appId,
    appLabel: expoGo ? 'Expo Go' : appId,
    // `expo start --ios` installs Expo Go (llp/0004 §Decision table); a development build is `dev`'s.
    installWith: expoGo
      ? `${PROGRAM_PREFIX} start --${platform}`
      : `${PROGRAM_PREFIX} dev --${platform}${route === 'required' ? ' --eas' : ''}`,
    installWithKind: expoGo ? 'expo-go' : 'native-build',
  };
}
