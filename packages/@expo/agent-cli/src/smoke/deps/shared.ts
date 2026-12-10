import {
  devicesDisabled,
  hostBindsPlatform,
  localBackendOf,
  type Binding,
} from '../../deviceBinding';
import { readCloudBindings } from '../../deviceBinding/cloud';
import { cloudBindingError } from '../../deviceBinding/errors';
import { isExpired } from '../../deviceBinding/lease';
import { bindingPathFor, readBindingFile } from '../../deviceBinding/registry';
import type { CloudRouteCell } from '../contract';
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
  /** Shared so no two phases disagree about the app. Lazy: a run that fails early spawns nothing. */
  targetAsync(): Promise<LaunchTarget>;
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
  let target: Promise<LaunchTarget> | null = null;
  let installKind: LaunchTarget['installWithKind'] = null;
  const ctx: SmokeDepsContext = {
    ...buildSmokeTargetSelection(projectRoot, options, () => cloudRoute.current),
    projectRoot,
    options,
    cloudRoute,
    get installKind() {
      return installKind;
    },
    targetAsync: () =>
      (target ??= resolveLaunchTargetAsync(projectRoot, options.platform, cloudRoute.current).then(
        (resolved) => {
          installKind = resolved.installWithKind;
          return resolved;
        }
      )),
    forgetTarget: () => {
      target = null;
    },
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
