import {
  devicesDisabled,
  hostBindsPlatform,
  localBackendOf,
  type Binding,
} from '../../deviceBinding';
import { lastDevSession } from '../../dev/lastRequest';
import { lastEasRequest, readSessionTarget } from '../../dev/sessionTarget';
import { readCloudBindings } from '../../deviceBinding/cloud';
import { cloudBindingError } from '../../deviceBinding/errors';
import { isExpired } from '../../deviceBinding/lease';
import { bindingPathFor, readBindingFile } from '../../deviceBinding/registry';
import { readDevServerLockAsync, servedTarget } from '../../devLock';
import { localPortOf } from '../../devLock/port';
import { dependsOnDevClientSync } from '../../followups/projectFiles';
import type { CloudRouteCell } from '../contract';
import type { RunTarget } from '../../settings/types';
import type { SmokeOptions } from '../resolveOptions';
import { buildSmokeTargetSelection, type SmokeTargetSelection } from '../targetSelection';
import { resolveLaunchTargetAsync, type LaunchTarget } from '../../plan/launchTarget';
import { whatAndHow } from './reasons';

export interface SmokeDepsContext extends SmokeTargetSelection {
  readonly projectRoot: string;
  readonly options: SmokeOptions;
  /** Read `current` at call time. */
  readonly cloudRoute: CloudRouteCell;
  /** `null` until something asked for the target. */
  readonly installKind: LaunchTarget['installWithKind'];
  /**
   * Shared so no two phases disagree about the app. Lazy: a run that fails early spawns nothing.
   * An EAS session and a local device can have different apps. Left out, the run's route says which.
   */
  targetAsync(onSession?: boolean): Promise<LaunchTarget>;
  /**
   * @ref llp/0005-runtime-loop-tools.rfc.md §A build changes the project it was read from
   * Called after a start that compiled: `expo prebuild` can write the app id into the config.
   */
  forgetTarget(): void;
  ownBinding(): Binding | null;
  expiredCloudReason(): string | null;
}

export function createSmokeDepsContext(
  projectRoot: string,
  options: SmokeOptions,
  cloudRoute: CloudRouteCell
): SmokeDepsContext {
  const targets = new Map<boolean, Promise<LaunchTarget>>();
  let installKind: LaunchTarget['installWithKind'] = null;
  const requestedOnSession = (served: RunTarget | null) => {
    // With no server, this run starts `dev --eas`, which takes the last request or the project.
    if (served && readSessionTarget(projectRoot, options.platform) === 'dev-build') {
      return 'dev-build';
    }
    const last = lastEasRequest(projectRoot, options.platform);
    return last ? last.runTarget : served;
  };
  const resolveTargetAsync = async (onSession: boolean) => {
    const lock = await readDevServerLockAsync(projectRoot);
    const isOwn = lock != null && lock.port === localPortOf(options.devServerUrl ?? lock.url);
    const served = isOwn ? servedTarget(lock, dependsOnDevClientSync(projectRoot)) : null;
    const resolved = await resolveLaunchTargetAsync(
      projectRoot,
      options.platform,
      cloudRoute.current,
      onSession ? requestedOnSession(served) : served
    );
    installKind = resolved.installWithKind;
    return resolved;
  };
  const ctx: SmokeDepsContext = {
    ...buildSmokeTargetSelection(projectRoot, options, () => cloudRoute.current),
    projectRoot,
    options,
    cloudRoute,
    get installKind() {
      return installKind;
    },
    targetAsync: (
      onSession = cloudRoute.current === 'required' ||
        lastDevSession(projectRoot, options.platform) != null
    ) => {
      const target = targets.get(onSession) ?? resolveTargetAsync(onSession);
      targets.set(onSession, target);
      return target;
    },
    forgetTarget: () => targets.clear(),
    expiredCloudReason: () => {
      const { platform } = options;
      const { bindings } = readCloudBindings(projectRoot);
      const binding = bindings.find((entry) => entry.device.platform === platform);
      return binding && isExpired(binding, new Date())
        ? whatAndHow(cloudBindingError(platform, 'expired').message)
        : null;
    },
    ownBinding: () => {
      const bindsDevice =
        cloudRoute.current !== 'required' &&
        !devicesDisabled() &&
        hostBindsPlatform(options.platform);
      if (!bindsDevice) return null;
      const backend = localBackendOf(options.platform);
      const read = readBindingFile(bindingPathFor(projectRoot, options.platform, backend));
      return read.kind === 'binding' ? read.binding : null;
    },
  };
  return ctx;
}
