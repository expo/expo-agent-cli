// @ref llp/0005-runtime-loop-tools.rfc.md §What proves a reload
import { evaluateJsFromCdpAsync, type CdpTarget } from './cdpClient';

// Metro's prelude sets the start time before installing require. Read both in one context.
// An older runtime or a debugger that cannot answer leaves the other proofs available.
const BUNDLE_START = `typeof globalThis.__r === 'function' && Number.isFinite(globalThis.__BUNDLE_START_TIME__)
  ? String(globalThis.__BUNDLE_START_TIME__) : undefined`;

export async function readBundleStartsAsync(targets: readonly CdpTarget[], budgetMs: number) {
  const starts = new Map<string, number>();
  if (budgetMs <= 0) return starts;
  await Promise.all(
    targets.map(async (target) => {
      // Older inspector proxies disconnect the current debugger when another one attaches.
      if (target.reactNative?.capabilities?.supportsMultipleDebuggers !== true) return;
      const value = await evaluateJsFromCdpAsync(
        target.webSocketDebuggerUrl,
        BUNDLE_START,
        Math.min(500, budgetMs)
      ).catch(() => undefined);
      const start = Number(value);
      if (value?.trim() && Number.isFinite(start)) starts.set(target.id, start);
    })
  );
  return starts;
}
