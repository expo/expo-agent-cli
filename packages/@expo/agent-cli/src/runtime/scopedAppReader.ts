// @ref llp/0005-runtime-loop-tools.rfc.md §A loaded app
import { waitForLoadedAppAsync, type LoadedAppWait } from './appLoaded';
import { isSameApp } from '../navigate/target';
import type { CdpTarget } from './cdpClient';
import { probeDevServerAsync } from './devServer';
import {
  classifyTargets,
  deviceInventoryForSelectionAsync,
  withAndroidReverseAsync,
  type TargetSelection,
} from './targetSelection';
import { scopedListClassifier } from './waitReady';

/** Wait for a loaded app of one scope until `deadline`. @see waitForLoadedAppAsync */
export type LoadedAppWaiter = (
  deadline: number,
  options?: Parameters<typeof waitForLoadedAppAsync>[3]
) => Promise<LoadedAppWait>;

/**
 * Read the apps of one scope: once now, for the decisions before an open, and again on each poll.
 * `navigate` and `dev --wait-ready` both read through it.
 *
 * The device tools are asked again for a changed list, within the budget of the wait that polls.
 * `adb reverse` is read after an own reverse, which can be what places an app beside a twin of the
 * same model.
 *
 * @param appId the app that `--app-id` names. Another app on the same device is then not the app
 * that this run opens, so it does not count as attached.
 */
export async function scopedAppReaderAsync(
  devServerUrl: string,
  targetSelection: TargetSelection,
  projectRoot: string | null,
  appId: string | null = null
): Promise<{
  decisionTargets: CdpTarget[];
  waiter: (readReverse: boolean) => LoadedAppWaiter;
}> {
  const ofApp = (targets: CdpTarget[]) =>
    appId == null ? targets : targets.filter((target) => isSameApp(target.appId, appId));
  const first = await probeDevServerAsync(devServerUrl);
  const inventory = await deviceInventoryForSelectionAsync(
    first.targets,
    targetSelection,
    projectRoot,
    devServerUrl
  );
  return {
    decisionTargets: first.reachable
      ? ofApp(classifyTargets(first.targets, targetSelection, inventory).read)
      : [],
    waiter: (readReverse) => {
      // Read once, on the first wait: a run that never waits asks no device tool.
      let classify: Parameters<typeof waitForLoadedAppAsync>[1] | null = null;
      return async (deadline, options) => {
        if (classify == null) {
          const facts = readReverse
            ? await withAndroidReverseAsync(targetSelection, inventory, devServerUrl)
            : inventory;
          const place = scopedListClassifier(targetSelection, facts, first.targets, devServerUrl);
          classify = async (...args) => ({ read: ofApp((await place(...args)).read) });
        }
        return await waitForLoadedAppAsync(devServerUrl, classify, deadline, options);
      };
    },
  };
}
