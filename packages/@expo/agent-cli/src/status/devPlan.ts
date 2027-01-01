// @ref llp/0004-smart-start-and-project-state.rfc.md §Status
// The plan that `dev` would make, for `next` and for the commands of the installed rows.

import type { LastDevRequest } from '../dev/lastRequest';
import { lookUpEasSimulatorBuildAsync } from '../plan/easBuildLookup';
import type { LastBuildRecord } from '../plan/lastBuild';
import type { DeviceBackend } from '../plan/types';
import type { ProjectState, StartPlan } from '../project/types';
import { resolveEasCli } from '../utils/easCli';
import { easBuildLookupTimeoutMs, simulatorBuildFromBuilds } from './easBuilds';
import { resolveDefaultPlatform } from './sections';
import type { Attempt, StatusOptions } from './statusAsync';
import type { BuildsStatus, InstalledStatus } from './types';

/** The device backend of the last `dev` request, then the config. A config that does not parse is reported elsewhere. */
export function configuredDeviceBackend(
  projectRoot: string,
  request: LastDevRequest | null,
  platform: string
): DeviceBackend {
  const { readAgentCliSettings, resolveDeviceBackend } =
    require('../settings') as typeof import('../settings');
  try {
    return resolveDeviceBackend(
      request?.buildBackend ?? null,
      readAgentCliSettings(projectRoot).settings,
      platform
    );
  } catch {
    return request?.buildBackend === 'eas' ? 'eas' : 'local';
  }
}

/**
 * The plan `@expo/agent-cli dev` would make, or null when it could not be made.
 *
 * Null rather than a throw: `status` exits 0 by contract and reports what it could not read, and a
 * project whose `@expo/agent-cli` config is invalid should still get every other line of the report. The
 * fallback is the plan the project's own state implies, which is what `buildNextActionStatus`
 * makes of a null.
 */
export async function attemptPlanAsync(
  projectRoot: string,
  state: ProjectState,
  lastBuild: LastBuildRecord,
  options: StatusOptions,
  request: LastDevRequest | null,
  deviceBackend: DeviceBackend,
  {
    readBuildsAsync,
    readInstalledAsync,
  }: {
    readBuildsAsync: () => Promise<Attempt<BuildsStatus>>;
    readInstalledAsync: () => Promise<Attempt<InstalledStatus> | null>;
  }
): Promise<StartPlan | null> {
  const { resolveStartPlanAsync } =
    require('../plan/resolveAsync') as typeof import('../plan/resolveAsync');
  const platform = options.platform ?? resolveDefaultPlatform(state);
  try {
    return (
      await resolveStartPlanAsync(projectRoot, state, {
        platform,
        requestedPlatform: platform,
        lastBuild,
        requestedBackend: request?.buildBackend,
        requestedTarget: request?.runTarget,
        deviceBackend,
        probeAppPresence: async () => {
          // `--device` reads another device than the bound one, which `dev` installs on.
          const installed = options.device ? null : await readInstalledAsync();
          const lost =
            installed &&
            'value' in installed &&
            installed.value.platforms.some(
              (entry) => entry.platform === platform && entry.reason === 'app-not-installed'
            );
          return { presence: lost ? 'missing' : 'unknown' };
        },
        lookUpEasBuild: async (root, platform) => {
          const builds = await readBuildsAsync();
          const reused = simulatorBuildFromBuilds(
            'value' in builds ? builds.value : null,
            platform
          );
          if (reused !== undefined) {
            return reused;
          }
          // On the budget of status's own lookup (llp/0011 §The build-cache lookup).
          return lookUpEasSimulatorBuildAsync(root, platform, {
            fingerprintCache: options.fingerprintCache,
            timeoutMs: options.buildLookupTimeoutMs ?? easBuildLookupTimeoutMs(resolveEasCli(root)),
          });
        },
      })
    ).plan;
  } catch {
    return null;
  }
}
