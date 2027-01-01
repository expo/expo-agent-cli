// @ref llp/0005-runtime-loop-tools.rfc.md §A loaded app
import { evaluateInAppAsync, waitForLoadedAppAsync, type LoadedAppWait } from './appLoaded';
import { isSameApp } from '../navigate/target';
import type { CdpTarget } from './cdpClient';
import { probeDevServerAsync } from './devServer';
import {
  classifyTargets,
  debuggerIdOf,
  deviceInventoryForSelectionAsync,
  possibleSessionApps,
  type ClassifiedTargets,
  type TargetSelection,
} from './targetSelection';
import { scopedListClassifier } from './waitReady';

/** How long a device tool can take to place a changed target list for one question. */
const EVALUATE_MS = 2_000;

/** The app of one scope, while a run opens it. */
export interface ScopedApp {
  /** The targets of the app when the reader was made. */
  decisionTargets: CdpTarget[];
  /**
   * {@link possibleSessionApps} of the last list. Empty while an app that the scope read is out of
   * the list, because an app that loads can be out of it for a moment.
   */
  possibleSessionApps(): CdpTarget[];
  /** Wait for a loaded app until `deadline`. @see waitForLoadedAppAsync */
  waitAsync(
    deadline: number,
    options?: Parameters<typeof waitForLoadedAppAsync>[3]
  ): Promise<LoadedAppWait>;
  /** Evaluate in the app that a read command reads. Undefined when no app of the scope answers. */
  evaluateAsync(expression: string): Promise<unknown>;
}

/** A reload gives an app a new target id, not a new debugger id. */
const keyOf = (target: CdpTarget) => debuggerIdOf(target) ?? target.id;

/**
 * Read the apps of one scope: once now, for the decisions before an open, and again on each poll.
 * `navigate` and `dev --wait-ready` both read through it.
 *
 * The device tools are asked again for a changed list, within the budget of the wait that polls.
 *
 * @param appId the app that `--app-id` names. Another app on the same device is then not the app
 * that this run opens, so it does not count as attached.
 */
export async function scopedAppReaderAsync(
  devServerUrl: string,
  targetSelection: TargetSelection,
  projectRoot: string | null,
  appId: string | null = null
): Promise<ScopedApp> {
  const ofApp = (targets: CdpTarget[]) =>
    appId == null ? targets : targets.filter((target) => isSameApp(target.appId, appId));
  const first = await probeDevServerAsync(devServerUrl);
  const inventory = await deviceInventoryForSelectionAsync(
    ofApp(first.targets),
    targetSelection,
    projectRoot,
    { needsApp: true }
  );
  const place = scopedListClassifier(targetSelection, inventory, first.targets);
  let lastRead: CdpTarget[] = [];
  let possible: CdpTarget[] = [];
  const readOf = (targets: CdpTarget[], classified: ClassifiedTargets) => {
    const read = ofApp(classified.read);
    if (read.length > 0) lastRead = read;
    const isListed = (app: CdpTarget) => targets.some((target) => keyOf(target) === keyOf(app));
    possible = lastRead.every(isListed) ? ofApp(possibleSessionApps({ ...classified, read })) : [];
    return read;
  };
  const classify = async (targets: CdpTarget[], deadline: number) => ({
    read: readOf(targets, await place(targets, deadline)),
  });
  const decisionTargets = readOf(
    first.targets,
    classifyTargets(first.targets, targetSelection, inventory)
  );
  return {
    decisionTargets: first.reachable ? decisionTargets : [],
    possibleSessionApps: () => possible,
    waitAsync: async (deadline, options) =>
      await waitForLoadedAppAsync(devServerUrl, classify, deadline, options),
    evaluateAsync: async (expression) => {
      const { reachable, targets } = await probeDevServerAsync(devServerUrl);
      if (!reachable) return undefined;
      const { read } = await classify(targets, Date.now() + EVALUATE_MS);
      return (await evaluateInAppAsync(read, expression)).answer;
    },
  };
}
