// @ref llp/0005-runtime-loop-tools.rfc.md §Reloading the app
import { setTimeout as delay } from 'node:timers/promises';

import { evaluateJsFromCdpAsync, type CdpTarget } from '../cdpClient';
import { APP_RECONNECT_GRACE_MS, probeDevServerAsync } from '../devServer';
import { FOCUSED_SCREEN_EXPRESSION } from '../interact/expression';
import { classifyTargets } from '../targetSelection';
import { wrapUntrustedAppOutput } from '../untrusted';
import type { PreparedRungOne } from './rungOne';

export interface ScreenChange {
  before: string;
  after: string;
}

async function readScreen(target: CdpTarget, budgetMs: number): Promise<string | null> {
  if (budgetMs <= 0 || !target.reactNative?.capabilities?.nativePageReloads) return null;
  try {
    const value = await evaluateJsFromCdpAsync(
      target.webSocketDebuggerUrl,
      FOCUSED_SCREEN_EXPRESSION,
      Math.min(500, budgetMs)
    );
    return value && (value.startsWith('/') || value.startsWith('screen:')) ? value : null;
  } catch {
    return null;
  }
}

// A reload can replace the page id. Compare only the same app on the same logical device.
export async function screenBeforeReload(prepared: PreparedRungOne, budgetMs: number) {
  const targets = prepared.classifiedTargets.read;
  const [target] = targets;
  if (targets.length !== 1 || !target?.reactNative?.logicalDeviceId || !target.appId) return null;
  // Leave at least one peer reply window (1s) for the reload itself. On short
  // deadlines a stalled debugger can spend at most a tenth of the time left.
  const baselineMs = Math.min(budgetMs - 1000, Math.floor(budgetMs / 10));
  const before = await readScreen(target, baselineMs);
  return before == null ? null : { before, target, prepared };
}

export async function screenChangeAfterReload(
  devServerUrl: string,
  previous: Awaited<ReturnType<typeof screenBeforeReload>>,
  budgetMs: number
): Promise<ScreenChange | null> {
  if (!previous || budgetMs <= 0) return null;
  const { before, target, prepared } = previous;
  // Reconnection can precede both the bundle and the first React commit.
  const deadline = Date.now() + Math.min(APP_RECONNECT_GRACE_MS, budgetMs);
  while (Date.now() < deadline) {
    const { targets } = await probeDevServerAsync(devServerUrl, {
      signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
    });
    const { read } = classifyTargets(targets, prepared.targetSelection, prepared.deviceInventory);
    const [current] = read;
    if (
      read.length === 1 &&
      current &&
      current.appId === target.appId &&
      current.reactNative?.logicalDeviceId === target.reactNative?.logicalDeviceId
    ) {
      const after = await readScreen(current, deadline - Date.now());
      if (after != null) {
        if (before === after || before.startsWith('/') !== after.startsWith('/')) return null;
        return { before, after };
      }
    }
    await delay(Math.min(150, Math.max(0, deadline - Date.now())));
  }
  return null;
}

export function describeScreenChange({ before, after }: ScreenChange): string {
  return wrapUntrustedAppOutput(`The focused screen changed on reload from ${before} to ${after}.`);
}
