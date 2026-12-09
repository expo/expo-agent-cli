import type { CloudPreference } from '../../navigate/device';
import { Log } from '../../log';
import { PROGRAM_PREFIX } from '../../programName';
import { firstLine } from '../../utils/text';
import type { StartPlan } from '../../project/types';
import type { SmokeOptions } from '../resolveOptions';
import { readNativeIosAppIdAsync } from '../../runtime/nativeIosAppId';

export interface SmokeTarget {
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
export async function resolveSmokeTargetAsync(
  projectRoot: string,
  options: SmokeOptions,
  route: CloudPreference
): Promise<SmokeTarget> {
  const { probeProjectStateAsync } =
    require('../../project/probe') as typeof import('../../project/probe');
  const { readLastBuildRecord } =
    require('../../plan/lastBuild') as typeof import('../../plan/lastBuild');
  const { resolveStartPlanAsync } =
    require('../../plan/resolveAsync') as typeof import('../../plan/resolveAsync');
  const { EXPO_GO_APP_ID, readConfiguredAppId } =
    require('../../runtime/appId') as typeof import('../../runtime/appId');

  const unknown: SmokeTarget = {
    buildLocation: null,
    appId: null,
    appLabel: null,
    installWith: null,
    // An unread plan can be an Expo Go project, so a development build is a guess: install nothing.
    installWithKind: null,
  };

  let plan;
  try {
    const state = await probeProjectStateAsync(projectRoot);
    plan = (
      await resolveStartPlanAsync(projectRoot, state, {
        platform: options.platform,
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
      `The start plan could not be read (${firstLine(error instanceof Error ? error.message : String(error))}), so smoke installs no app on the device.`
    );
    return unknown;
  }

  const expoGo = plan.rule === 'expo-go';
  const appId = expoGo
    ? EXPO_GO_APP_ID[options.platform]
    : (readConfiguredAppId(projectRoot, options.platform) ??
      (options.platform === 'ios' && route !== 'required'
        ? await readNativeIosAppIdAsync(projectRoot)
        : null));

  return {
    buildLocation: plan.buildLocation,
    appId,
    appLabel: expoGo ? 'Expo Go' : appId,
    // `expo start --ios` installs Expo Go (llp/0004 §Decision table); a development build is `dev`'s.
    installWith: expoGo
      ? `${PROGRAM_PREFIX} start --${options.platform}`
      : `${PROGRAM_PREFIX} dev --${options.platform}${route === 'required' ? ' --eas' : ''}`,
    installWithKind: expoGo ? 'expo-go' : 'native-build',
  };
}
