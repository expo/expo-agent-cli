// @ref llp/0005-runtime-loop-tools.rfc.md §What proves a reload
import { CdpClient, type CdpTarget } from './cdpClient';
import type { TargetSelection } from './targetSelection';

// Metro's prelude sets the start time before installing require. Read both in one context.
const BUNDLE_START =
  "typeof globalThis.__r === 'function' ? globalThis.__BUNDLE_START_TIME__ : undefined";

export async function readBundleStartsAsync(
  targets: readonly CdpTarget[],
  targetSelection: TargetSelection,
  budgetMs: number,
  watch?: { signal?: AbortSignal; before: ReadonlyMap<string, number> }
) {
  const starts = new Map<string, number>();
  if (budgetMs <= 0 || !targets.length) return starts;
  const timeoutMs = Math.min(500, budgetMs);
  const done = new AbortController();
  const signal = AbortSignal.any([
    AbortSignal.timeout(timeoutMs),
    done.signal,
    ...(watch?.signal ? [watch.signal] : []),
  ]);
  await Promise.all(
    targets.map(async (target) => {
      // Older inspector proxies disconnect the current debugger when another one attaches.
      if (target.reactNative?.capabilities?.supportsMultipleDebuggers !== true) return;
      const before = watch?.before.get(target.id);
      if (watch && before == null) return;
      const client = new CdpClient({ selectedTarget: target, targetSelection, signal });
      const result = await client
        .evaluateAsync(BUNDLE_START, { timeoutMs, awaitPromise: false })
        .catch(() => undefined);
      const start = result?.value;
      if (result?.type !== 'number' || typeof start !== 'number' || !Number.isFinite(start)) return;
      if (before != null && start <= before) return;
      starts.set(target.id, start);
      // One matching app is enough. Close any outstanding inspector connections.
      if (watch) done.abort();
    })
  );
  return starts;
}
