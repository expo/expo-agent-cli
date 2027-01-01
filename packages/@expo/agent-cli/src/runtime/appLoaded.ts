// @ref llp/0005-runtime-loop-tools.rfc.md §A loaded app

import {
  createDefaultTargetSelector,
  evaluateJsFromCdpAsync,
  isMethodNotFoundError,
  type CdpTarget,
} from './cdpClient';
import { probeDevServerAsync } from './devServer';

/** true: a bundle ran. false: the runtime answered that no bundle ran. null: cannot ask. */
export type AppLoaded = boolean | null;

// `__r` is the Metro `require`. Each Metro bundle defines it before any module runs.
export const APP_LOADED_EXPRESSION = `typeof globalThis.__r === 'function' ? 'bundle:ran' : 'bundle:none'`;

const APP_PROBE_MS = 1500;
/** The least a probe gets near a deadline: a probe that times out says nothing. */
const APP_PROBE_FLOOR_MS = 250;

/** 'bundle:ran' -> true, 'bundle:none' -> false, each other value -> null. */
export function appLoadedFromAnswer(value: unknown): AppLoaded {
  if (value === 'bundle:ran') return true;
  if (value === 'bundle:none') return false;
  return null;
}

/**
 * Ask the target that the default target selector returns for `targets`, which is the target that
 * a read command reads. Never throws.
 *
 * @param deadline caps the question at the time left, so a wait ends near its deadline.
 */
async function probeAppLoadedAsync(targets: readonly CdpTarget[], deadline: number) {
  const { answer, ...app } = await evaluateInAppAsync(targets, APP_LOADED_EXPRESSION, deadline);
  return { ...app, loaded: appLoadedFromAnswer(answer) };
}

/**
 * Evaluate in the target that a read command reads. `answer` is undefined when none comes.
 * `refused` is true for the answer "method not found".
 */
export async function evaluateInAppAsync(
  targets: readonly CdpTarget[],
  expression: string,
  deadline?: number
): Promise<{ target: CdpTarget | null; answer: unknown; refused: boolean }> {
  let target: CdpTarget | null = null;
  try {
    const choice = await createDefaultTargetSelector()([...targets]);
    if (choice == null || choice === 'silent') return { target, answer: undefined, refused: false };
    target = choice;
    const left = deadline == null ? Infinity : deadline - Date.now();
    const answer = await evaluateJsFromCdpAsync(
      target.webSocketDebuggerUrl,
      expression,
      Math.min(APP_PROBE_MS, Math.max(APP_PROBE_FLOOR_MS, left))
    );
    return { target, answer, refused: false };
  } catch (error: unknown) {
    return { target, answer: undefined, refused: isMethodNotFoundError(error) };
  }
}

/**
 * An open that reloads the app can leave the old app listed for a moment. So the wait ignores the
 * targets that were listed before the open, but only for this long.
 *
 * The id cannot tell the old app from the reloaded one: on an EAS Android session the reloaded app
 * keeps the same id. The reload came about 3 s after the open [observed live, 2026-12-04]. So after
 * 10 s, a target that is still listed is the reloaded app.
 */
export const STALE_TARGET_SETTLE_MS = 10_000;

/** How long a wait asks a runtime that gives no answer: a runtime that loads a bundle answers late. */
const UNREADABLE_SETTLE_MS = 15_000;
/**
 * @ref llp/0005-runtime-loop-tools.rfc.md §A reloading runtime answers like one with no debugger
 * How long an app may answer "method not found" before a command stops to ask.
 */
export const RELOAD_REFUSAL_MS = 5_000;
/** The least time that the new runtime gets to answer and to run its bundle after the last refusal. */
const BUNDLE_AFTER_REFUSAL_MS = 3_000;

/** How often the debugger target list is read again while a wait for a loaded app runs. */
const LOADED_APP_POLL_MS = 500;
/** How often a running probe checks `stillWanted`. */
const STILL_WANTED_CHECK_MS = 100;

/** One probe that the deadline and `stillWanted` both cut short, so neither waits on a hung request. */
async function probeUntilAsync(devServerUrl: string, deadline: number, stillWanted: () => boolean) {
  const stop = new AbortController();
  const abortAt = Math.max(deadline, Date.now() + APP_PROBE_FLOOR_MS);
  const timer = setInterval(() => {
    if (!stillWanted() || Date.now() >= abortAt) stop.abort();
  }, STILL_WANTED_CHECK_MS);
  try {
    return await probeDevServerAsync(devServerUrl, {
      signal: AbortSignal.any([stop.signal, AbortSignal.timeout(abortAt - Date.now())]),
    });
  } finally {
    clearInterval(timer);
  }
}

/**
 * How a wait for a loaded app ended.
 *
 * - `loaded`: the scope holds `targets`, and the runtime did not answer that no bundle ran. The selected debugger target is available when selection succeeded.
 * - `not-loaded`: the scope held `targets`, and the runtime answered that no bundle ran. `listed` is
 *   whether the scope still held a target at the last read.
 * - `not-attached`: the scope held no target at the deadline. `devServerAnswered` is whether any
 *   poll of the wait reached the dev server.
 * - `abandoned`: the caller's `stillWanted` said no first.
 */
export type LoadedAppWait =
  | { kind: 'loaded'; targets: number; loaded: true | null; target: CdpTarget | null }
  | { kind: 'not-loaded'; targets: number; listed: boolean }
  | { kind: 'not-attached'; devServerAnswered: boolean }
  | { kind: 'abandoned' };

/** The targets of the scope when the wait ended: zero unless an app was attached. */
export function loadedAppWaitTargets(wait: LoadedAppWait): number {
  return wait.kind === 'loaded' || wait.kind === 'not-loaded' ? wait.targets : 0;
}

/** The last answer to the bundle question, as {@link AppLoaded}. */
export function loadedAppWaitLoaded(wait: LoadedAppWait): AppLoaded {
  if (wait.kind === 'loaded') return wait.loaded;
  return wait.kind === 'not-loaded' ? false : null;
}

/**
 * Wait until the scope holds a debugger target and its runtime does not answer that no bundle ran,
 * until the deadline, or until `stillWanted` says no. The one poll for a loaded app: `navigate`,
 * `dev --wait-ready` and the preflight of the `runtime:*` commands wait with it.
 *
 * @param classify places a target list in the caller's scope.
 * @param staleTargetIds targets listed before an open that reloads the app: they are the app from
 * before the reload, so they count only after {@link STALE_TARGET_SETTLE_MS}.
 */
export async function waitForLoadedAppAsync(
  devServerUrl: string,
  classify: (targets: CdpTarget[], deadline: number) => Promise<{ read: CdpTarget[] }>,
  deadline: number,
  {
    stillWanted = () => true,
    staleTargetIds = [],
    settleUnreadable = false,
    waitOutReload = false,
    firstTargets,
    earlier,
  }: {
    stillWanted?: () => boolean;
    staleTargetIds?: readonly string[];
    /**
     * This run moved the app, so ask a runtime that cannot answer again, for
     * {@link UNREADABLE_SETTLE_MS} or {@link RELOAD_REFUSAL_MS}.
     */
    settleUnreadable?: boolean;
    /** Ask an app that answers "method not found" again, for {@link RELOAD_REFUSAL_MS}. */
    waitOutReload?: boolean;
    /** The target list that the caller read a moment ago. The first question uses it. */
    firstTargets?: CdpTarget[];
    /** The last wait for the same app. This wait goes on from its "no bundle ran". */
    earlier?: LoadedAppWait;
  } = {}
): Promise<LoadedAppWait> {
  const stale = new Set(staleTargetIds);
  const staleUntil = Date.now() + STALE_TARGET_SETTLE_MS;
  const refusalsEndAt = waitOutReload ? Date.now() + RELOAD_REFUSAL_MS : 0;
  // An app that a poll saw stays the answer when the list is empty for the last read: a short gap
  // in the list must not start a recovery that stops a loading app.
  let seen: Extract<LoadedAppWait, { kind: 'loaded' | 'not-loaded' }> | null =
    earlier?.kind === 'not-loaded' ? earlier : null;
  let reached = false;
  let reloads = false;
  let given = firstTargets;
  let settleUntil = Infinity;
  /** Whether a runtime that did not say that a bundle ran ends the wait. */
  const endsWait = (refused: boolean): boolean => {
    // An app that reloads answers soon, so no answer from it does not end the wait.
    if (!settleUnreadable) return !reloads || refused;
    // Each time counts from the first answer of its kind.
    const now = Date.now();
    settleUntil = Math.min(settleUntil, now + (refused ? RELOAD_REFUSAL_MS : UNREADABLE_SETTLE_MS));
    return now >= settleUntil;
  };
  for (;;) {
    const probe = given
      ? { reachable: true, targets: given }
      : await probeUntilAsync(devServerUrl, deadline, stillWanted);
    given = undefined;
    reached ||= probe.reachable;
    const scoped = probe.reachable ? (await classify(probe.targets, deadline)).read : [];
    const read =
      Date.now() < staleUntil ? scoped.filter((target) => !stale.has(target.id)) : scoped;
    if (read.length > 0) {
      const { loaded, target, refused } = await probeAppLoadedAsync(read, deadline);
      if (refused && Date.now() < refusalsEndAt) {
        reloads = true;
        deadline = Math.max(deadline, Date.now() + BUNDLE_AFTER_REFUSAL_MS);
        // No answer does not take back an earlier "no bundle ran" (ENG-30853).
      } else if (loaded === false || (loaded == null && seen?.kind === 'not-loaded')) {
        seen = { kind: 'not-loaded', targets: read.length, listed: true };
        settleUntil = Infinity;
      } else {
        seen = { kind: 'loaded', targets: read.length, loaded, target };
        if (loaded || endsWait(refused)) return seen;
      }
    } else {
      settleUntil = Infinity;
      if (probe.reachable && seen?.kind === 'not-loaded') {
        seen = { kind: 'not-loaded', targets: seen.targets, listed: false };
      }
    }
    if (!stillWanted()) return { kind: 'abandoned' };
    if (Date.now() >= deadline) {
      return seen ?? { kind: 'not-attached', devServerAnswered: reached };
    }
    await new Promise((resolve) => setTimeout(resolve, LOADED_APP_POLL_MS));
  }
}
