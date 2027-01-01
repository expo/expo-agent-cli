// @ref llp/0005-runtime-loop-tools.rfc.md §The app of an EAS session
// Learn which connected app is the EAS session's, when the target list cannot tell. This closes the
// app on the session and watches which app leaves the list.

import { recordSessionApp } from '../deviceBinding/sessionAppRecord';
import * as Log from '../log';
import { stopAppOnDeviceAsync } from '../runtime/appProcess';
import type { CdpTarget } from '../runtime/cdpClient';
import { probeDevServerAsync } from '../runtime/devServer';
import { debuggerIdOf } from '../runtime/targetSelection';
import { firstLine } from '../utils/text';
import type { NavigateDevice } from './device';
import { debugEvent } from './events';

/** How long an app that the session closed can take to leave the list. */
const LEAVE_BUDGET_MS = 4_000;
/** A reloading app is out of the list for about half a second, so a shorter absence shows nothing. */
const LEFT_FOR_MS = 2_000;
const LIST_POLL_MS = 250;

/**
 * Close the app ids of `apps` on the session, one after the other, until an app leaves the list. The
 * app that left alone is the session's, and is recorded.
 *
 * @returns that app, which the caller opens again, or null when the closes did not tell.
 */
export async function learnSessionAppAsync(
  projectRoot: string,
  {
    device,
    devServerUrl,
    apps,
  }: { device: NavigateDevice; devServerUrl: string; apps: readonly CdpTarget[] }
): Promise<CdpTarget | null> {
  for (const appId of new Set(apps.map((app) => app.appId))) {
    Log.progress(
      `Closing ${appId} on EAS Simulator session ${device.deviceId}, to learn which connected app is the session's.`
    );
    const closed = await stopAppOnDeviceAsync({
      platform: device.platform,
      deviceId: device.deviceId,
      appId,
      backend: 'cloud',
      projectRoot,
    });
    const left = closed.ok ? await appsThatLeftAsync(devServerUrl, apps) : [];
    debugEvent('session_app', { appId, closed: closed.ok, left: left.length });
    if (left.length === 0) continue;
    if (left.length > 1) return null;
    try {
      recordSessionApp({ sessionId: device.deviceId, debuggerId: debuggerIdOf(left[0]!)! });
    } catch (error: unknown) {
      Log.warn(
        `Could not record the app of EAS Simulator session ${device.deviceId}: ${firstLine(error instanceof Error ? error.message : String(error))}.`
      );
    }
    return left[0]!;
  }
  return null;
}

/** The apps that left the list and stayed away, once no other app is on its way out. */
async function appsThatLeftAsync(
  devServerUrl: string,
  apps: readonly CdpTarget[]
): Promise<CdpTarget[]> {
  const deadline = Date.now() + LEAVE_BUDGET_MS;
  const goneSince = new Map<CdpTarget, number>();
  for (;;) {
    const { reachable, targets } = await probeDevServerAsync(devServerUrl);
    const now = Date.now();
    if (reachable) {
      const listed = new Set(targets.map(debuggerIdOf));
      for (const app of apps) {
        if (listed.has(debuggerIdOf(app))) goneSince.delete(app);
        else if (!goneSince.has(app)) goneSince.set(app, now);
      }
      const settled = [...goneSince.values()].every((since) => now - since >= LEFT_FOR_MS);
      if (settled && (goneSince.size > 0 || now >= deadline)) return [...goneSince.keys()];
    }
    if (now >= deadline + LEFT_FOR_MS) return [];
    await new Promise((resolve) => setTimeout(resolve, LIST_POLL_MS));
  }
}
