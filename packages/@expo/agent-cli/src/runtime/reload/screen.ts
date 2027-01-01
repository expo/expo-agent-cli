// @ref llp/0005-runtime-loop-tools.rfc.md §The screen that the app shows
// Where a reload left the app: on `--route`, or on the screen that the app chose.
import { setTimeout as delay } from 'node:timers/promises';

import { resolveDeviceAsync, type NavigateDevice } from '../../navigate/device';
import { openRouteAsync } from '../../navigate/openRoute';
import { notAsked, readFirstViewAsync, shownOn, type RouteShown } from '../../navigate/showRoute';
import { isExpoGoAppId } from '../../navigate/target';
import { firstLine } from '../../utils/text';
import { evaluateInAppAsync } from '../appLoaded';
import type { CdpTarget } from '../cdpClient';
import { probeDevServerAsync } from '../devServer';
import type { RuntimeConnection } from '../preflight';
import { readShownScreenAsync, type ShownScreen } from '../shownScreen';
import { scopedListClassifier } from '../waitReady';
import { openOptionsOf } from './deviceReload';
import type { ReloadOptions } from './resolveOptions';

/** Where the app is after the reload. */
export interface Landing {
  device: NavigateDevice | null;
  /** The link of `--route`, or null when this run opened none. */
  url: string | null;
  /** Why `--route` was not opened, or null. */
  failure: string | null;
  shown: RouteShown;
}

/**
 * Open `--route` in the app that came back, as `navigate` does. Never throws: the reload happened,
 * and a link that fails must not hide its report.
 */
export async function landOnRouteAsync(
  projectRoot: string,
  options: ReloadOptions,
  known: NavigateDevice | null,
  {
    route,
    devServerUrl,
    budgetMs,
    appIds,
  }: {
    route: string;
    devServerUrl: string;
    budgetMs: number;
    /** The apps of before the reload: the app that did not attach again is one of them. */
    appIds: string[];
  }
): Promise<Landing> {
  let device = known;
  const failed = (failure: string): Landing => ({
    device,
    url: null,
    failure,
    shown: notAsked('the route was not opened'),
  });
  try {
    device ??= await resolveDeviceAsync(options.platform, {
      cloud: options.cloud ? 'required' : 'off',
      projectRoot,
    });
    const opened = await openRouteAsync(projectRoot, {
      ...openOptionsOf(options, devServerUrl, device),
      route,
      confirmAttachMs: budgetMs,
      reloading: true,
      opensExpoGo: appIds.length > 0 ? appIds.some(isExpoGoAppId) : undefined,
    });
    if (opened.routeSent) return { device, url: opened.url, failure: null, shown: opened.shown };
    return failed(
      `the device refused the link ("${opened.command}" exited ${opened.exitCode ?? 'on a signal'})`
    );
  } catch (error: unknown) {
    return failed(error instanceof Error ? firstLine(error.message) : String(error));
  }
}

/** How long the app has to answer before the reload. Each target that never answers takes 2 s. */
const ANSWER_BEFORE_MS = 2_000;

/** Ask the app of before the reload once. Null when no app answers. */
export async function screenBeforeReloadAsync({
  classifiedTargets,
}: RuntimeConnection): Promise<ShownScreen | null> {
  const answered = new AbortController();
  try {
    return await Promise.race([
      readScreenOfAsync(classifiedTargets.read),
      delay(ANSWER_BEFORE_MS, null, { signal: answered.signal }),
    ]);
  } finally {
    answered.abort();
  }
}

/** How long the reloaded app has to answer. An app that also gave no answer before gets less. */
const ANSWER_MS = 10_000;
const UNANSWERED_BEFORE_MS = 3_000;

/** The screen that the reloaded app chose by itself. */
export async function screenAfterReloadAsync(
  { devServerUrl, targets: known, targetSelection, deviceInventory }: RuntimeConnection,
  before: ShownScreen | null
): Promise<RouteShown> {
  const answerMs = before == null ? UNANSWERED_BEFORE_MS : ANSWER_MS;
  const deadline = Date.now() + answerMs;
  // The device facts are of before the reload, and the app can be new on the target list.
  const classify = scopedListClassifier(targetSelection, deviceInventory, known);
  const readAsync = async () => {
    const { targets } = await probeDevServerAsync(devServerUrl);
    const { read } = await classify(targets, deadline);
    const screen = await readScreenOfAsync(read);
    // The old runtime can answer for a moment, with the screen of before the reload.
    return screen?.bundleStart != null && screen.bundleStart === before?.bundleStart
      ? null
      : screen;
  };
  return shownOn(await readFirstViewAsync(readAsync, answerMs), null);
}

async function readScreenOfAsync(targets: readonly CdpTarget[]): Promise<ShownScreen | null> {
  return await readShownScreenAsync(
    async (expression) => (await evaluateInAppAsync(targets, expression)).answer
  );
}
