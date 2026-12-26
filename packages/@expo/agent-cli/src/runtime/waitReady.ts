// @ref llp/0005-runtime-loop-tools.rfc.md
// "Has the bundler finished, and is it *my* bundler?" — the one question nothing else in this CLI
// could answer.
//
// `probeDevServerAsync` hits `/json/list`, which a dev server answers as soon as it listens, long
// before the first bundle exists. The readiness primitive is `GET /status` instead: the Expo dev
// server flushes its headers, awaits the bundler, and only then writes `packager-status:running`
// [observed — `packages/@expo/cli/src/start/server/metro/dev-server/createMetroMiddleware.ts`], so
// the request itself is the wait. That is why this issues **one long-lived request** rather than
// polling: a poll would abandon a wait that was already nearly over and start it again.
//
// The flushed headers carry `X-React-Native-Project-Root`, which is the only evidence over the wire
// that the dev server that answered belongs to this project — the caveat `discoverDevServerAsync`
// documents but cannot close.

import type { CdpTarget } from './cdpClient';
import { normalizeDevServerUrl, probeDevServerAsync } from './devServer';
import { decodeProjectRoot, matchProjectRoot, PROJECT_ROOT_HEADER } from './projectRootHeader';
import {
  classifyTargets,
  silentTool,
  refreshDeviceInventoryAsync,
  skippedAppsOf,
  type ClassifiedTargets,
  type DeviceInventory,
  type SkippedApp,
  type TargetSelection,
} from './targetSelection';

/** The body `GET /status` answers with once the bundler has finished. */
export const PACKAGER_STATUS_READY = 'packager-status:running';

/** How much of an unexpected `/status` body is quoted back in the reason. */
const BODY_EXCERPT_LENGTH = 80;

export interface WaitForBundlerReadyOptions {
  /** How long the request may take before it is aborted, in milliseconds. */
  timeoutMs: number;
  /** Project to compare the dev server's own project root against; null skips the comparison. */
  projectRoot?: string | null;
  /** Cancel the wait from outside, e.g. a budget shared with an earlier phase. */
  signal?: AbortSignal;
}

export interface BundlerReadyResult {
  /** The dev server answered `packager-status:running`, so the bundler is done. */
  ready: boolean;
  /**
   * Whether the dev server serves this project.
   *
   * Null when it cannot be decided: no project root was given, or the dev server named none.
   * `false` is a real answer — another project's Metro on the port this one was looked for on.
   */
  projectRootMatched: boolean | null;
  /** The project root the dev server named, decoded, or null when it named none. */
  reportedProjectRoot: string | null;
  /** The wait expired before the dev server answered. */
  timedOut: boolean;
  /** How long the wait took, in milliseconds. */
  waitedMs: number;
  /** Why readiness could not be confirmed. Absent when {@link ready} is true. */
  reason?: string;
}

/**
 * The first gap between two attempts, when nothing is listening on the port yet.
 *
 * @ref ./waitReady §waitForBundlerReadyAsync — the retry, and why there is one.
 *
 * **Small, and then it grows** ({@link NOT_LISTENING_RETRY_CEILING_MS}). A flat one-second poll was
 * the first cut, chosen because the long case is waiting out a native build and a faster rate would
 * hammer the port for twenty minutes. It was wrong for the *short* case, which this same function
 * also serves: a dev server that binds its port a few tens of milliseconds after the first probe
 * gets a whole second added to every run that races it, and one e2e case — a stub that answers
 * `/status` and then dies 400 ms later — stopped reproducing the ordering it exists to pin
 * [observed — tier0-linux, 2026-09-04; it passed on a faster macOS runner, which is what made the
 * first probe land after the bind there and before it on CI].
 *
 * So the gap starts at a tenth of a second, where a port that is nearly up is caught almost at
 * once, and doubles to the ceiling, where a native build is waited out at one request a second.
 */
const NOT_LISTENING_FIRST_RETRY_MS = 100;

/** The gap the retry grows to, and stays at. @see NOT_LISTENING_FIRST_RETRY_MS */
const NOT_LISTENING_RETRY_CEILING_MS = 1_000;

/**
 * Whether this failure is "nothing is listening there", rather than an answer.
 *
 * @ref ./waitReady §waitForBundlerReadyAsync
 *
 * `undici` reports a refused connection as a `TypeError: fetch failed` whose **`cause`** carries the
 * syscall code, so the code is what is read rather than the message — `fetch failed` is the same
 * sentence for every network failure there is. Measured rather than assumed
 * [observed, 2026-09-04: `127.0.0.1:<unbound>` gives `cause.code === 'ECONNREFUSED'`, and
 * `localhost:<unbound>` gives an `AggregateError` cause whose own `errors` are two of them, one per
 * address the name resolves to].
 *
 * `ENOTFOUND` is deliberately **not** in the list. A hostname that does not resolve is a settled
 * answer, and waiting twenty minutes for DNS to change its mind would turn a typo into a hang.
 */
function isNotListening(error: unknown): boolean {
  if (error == null || typeof error !== 'object') {
    return false;
  }
  const cause = (error as { cause?: unknown }).cause;
  const codes = [
    (error as { code?: unknown }).code,
    (cause as { code?: unknown } | undefined)?.code,
    // The `localhost` shape: one error per address, and any of them being a refusal means there
    // was nothing to talk to on that address.
    ...(((cause as { errors?: unknown[] } | undefined)?.errors ?? []) as { code?: unknown }[]).map(
      (entry) => entry?.code
    ),
  ];
  return codes.some(
    (value) =>
      typeof value === 'string' &&
      ['ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_SOCKET'].includes(
        value
      )
  );
}

/**
 * Wait for the dev server to finish bundling, and check whether it is this project's.
 *
 * Never throws: an unreachable dev server, a wrong answer and an expired budget are all results a
 * command has to report differently, and an exception would flatten them into one.
 *
 * **A refused connection is not an answer, so it is asked again.**
 * @ref llp/0005-runtime-loop-tools.rfc.md §A refused connection is not an answer
 *
 * The original design was one request and no loop, on the reasoning that `/status` answers only
 * once the bundler has finished — so the request *is* the wait. That holds exactly while something
 * is listening on the port, and the case it fails in is the expensive one: `expo run:ios` publishes
 * the dev-server lock at the **start** of its step, and the port does not open until Xcode has
 * finished, which is minutes later (llp/0004 §Daemonization, F125). The fetch was refused in about
 * ten milliseconds, the wait reported itself as over, and `smoke --ios` on a project that needs a
 * development build failed in 23 seconds having built nothing
 * [observed — Kudo, local run, 2026-09-04: `--wait-ready gave up after 10ms`].
 *
 * So a connection-level failure retries until the budget runs out, and everything else is returned
 * as it always was: a server that answered has answered, whatever it said.
 */
export async function waitForBundlerReadyAsync(
  devServerUrl: string,
  { timeoutMs, projectRoot, signal }: WaitForBundlerReadyOptions
): Promise<BundlerReadyResult> {
  const url = `${normalizeDevServerUrl(devServerUrl)}/status`;
  const startedAt = Date.now();

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  // An unreferenced timer never keeps the process alive on its own.
  timer.unref?.();
  const abortFromCaller = () => controller.abort();
  signal?.addEventListener('abort', abortFromCaller, { once: true });

  // Held outside the try because the headers arrive before the body does: a request that goes on
  // to expire has already answered "whose dev server is this", and that answer must survive the
  // abort. It is the whole reason a request that times out is still worth reporting.
  let reported: string | null = null;
  let projectRootMatched: boolean | null = null;
  /** The last connection failure, for the report when the budget runs out without one answer. */
  let lastRefusal: string | null = null;
  /** The current gap between attempts, which grows (@ref ./waitReady §NOT_LISTENING_FIRST_RETRY_MS). */
  let retryMs = NOT_LISTENING_FIRST_RETRY_MS;

  try {
    for (;;) {
      try {
        const response = await fetch(url, {
          signal: controller.signal,
          headers: { connection: 'close' },
        });
        reported = decodeProjectRoot(response.headers.get(PROJECT_ROOT_HEADER));
        projectRootMatched = matchProjectRoot(reported, projectRoot);
        const body = (await response.text()).trim();

        if (!response.ok) {
          return {
            ready: false,
            projectRootMatched,
            reportedProjectRoot: reported,
            timedOut: false,
            waitedMs: Date.now() - startedAt,
            reason: `${url} answered ${response.status} ${response.statusText}`,
          };
        }
        if (body !== PACKAGER_STATUS_READY) {
          return {
            ready: false,
            projectRootMatched,
            reportedProjectRoot: reported,
            timedOut: false,
            waitedMs: Date.now() - startedAt,
            reason: `${url} answered "${excerpt(body)}" instead of "${PACKAGER_STATUS_READY}", so it is not an Expo dev server`,
          };
        }

        return {
          ready: true,
          projectRootMatched,
          reportedProjectRoot: reported,
          timedOut: false,
          waitedMs: Date.now() - startedAt,
        };
      } catch (error: unknown) {
        // The budget, or the caller, ended the wait. Either way there is nothing left to ask with.
        if (timedOut || controller.signal.aborted) {
          return {
            ready: false,
            projectRootMatched,
            reportedProjectRoot: reported,
            timedOut,
            waitedMs: Date.now() - startedAt,
            reason: timedOut
              ? lastRefusal == null
                ? `${url} did not answer "${PACKAGER_STATUS_READY}" within ${timeoutMs}ms, so the bundler was still working`
                : // A different sentence for a different fact: nothing ever listened on that port,
                  // which is a dev server that has not started rather than a bundler still working.
                  `nothing was listening on ${url} for ${timeoutMs}ms (${lastRefusal}), so no dev server had finished starting`
              : (lastRefusal ?? (error instanceof Error ? error.message : String(error))),
          };
        }
        // @ref ./waitReady §isNotListening. Anything else is an answer of a kind — a TLS failure, a
        // hostname that does not resolve — and retrying it would spend the whole budget on a
        // question already settled.
        if (!isNotListening(error)) {
          return {
            ready: false,
            projectRootMatched,
            reportedProjectRoot: reported,
            timedOut: false,
            waitedMs: Date.now() - startedAt,
            reason: error instanceof Error ? error.message : String(error),
          };
        }
        lastRefusal = error instanceof Error ? error.message : String(error);
        await new Promise((resolve) => setTimeout(resolve, retryMs));
        retryMs = Math.min(retryMs * 2, NOT_LISTENING_RETRY_CEILING_MS);
      }
    }
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abortFromCaller);
  }
}

export interface WaitForAppConnectionOptions {
  /** How long to keep asking, in milliseconds. */
  timeoutMs: number;
  /** How long to wait between two target-list reads. */
  intervalMs?: number;
  /**
   * Count only apps this scope reads, instead of every app attached. Unset reads every app.
   *
   * The fix for friction run 6's F51: with an iOS simulator and an Android emulator on one dev
   * server, `--android` waits used to be satisfied by the simulator, and every phase after them
   * read the wrong runtime.
   */
  targetSelection: TargetSelection;
  /** Initial device facts, read for `inventoryTargets`. */
  deviceInventory: DeviceInventory;
  /** The target list `deviceInventory` was read for. A poll that lists it again keeps the facts. */
  inventoryTargets: readonly Pick<CdpTarget, 'id'>[];
}

export interface AppConnectionResult {
  /**
   * Apps attached to the dev server that this wait counted.
   *
   * Scoped when a platform was named: it is the number of apps *on that platform*.
   */
  appsConnected: number;
  /** The wait expired with no app attached. */
  timedOut: boolean;
  /** How long the wait took, in milliseconds. */
  waitedMs: number;
  /**
   * Apps attached that are on another platform, when the scope names a platform or a device.
   *
   * Reported rather than dropped, because it is the difference between "no app is running" and
   * "the app that is running is the other platform's" — which are opposite next steps.
   */
  otherPlatformApps?: number;
  /** Apps attached that nothing placed in the scope. Never counted. */
  undeterminedApps?: number;
  /** Apps attached that another worktree's simulator or another device runs. Never counted. */
  skippedApps: SkippedApp[];
}

/** How often a wait asks again for a device tool answer that is unknown. */
const INVENTORY_RETRY_MS = 1000;

function listKey(targets: readonly Pick<CdpTarget, 'id'>[]): string {
  return targets.map((target) => target.id).join('\n');
}

/**
 * Classify every list a poll reads, and ask the device tools again for a changed list.
 *
 * @ref llp/0005-runtime-loop-tools.rfc.md §Which app a run reads
 * An unchanged list keeps its facts, so a target nothing places costs one tool read, not one per
 * poll. A changed list, such as a first app after an empty one, is read again within the budget, and
 * so is a tool answer that is unknown, at most once every {@link INVENTORY_RETRY_MS}; the
 * caller's inventory counts as the first read. A read that loses a tool's answer keeps the facts
 * that placed the last list, and leaves the list to be read again. `deadline` is the end of the wait
 * that reads.
 */
export function scopedListClassifier(
  targetSelection: TargetSelection,
  deviceInventory: DeviceInventory,
  inventoryTargets: readonly Pick<CdpTarget, 'id'>[],
  devServerUrl: string | null
): (targets: CdpTarget[], deadline: number) => Promise<ClassifiedTargets> {
  let inventoryListKey = listKey(inventoryTargets);
  let attemptedKey = inventoryListKey;
  let readAt = Date.now();
  return async (targets, deadline) => {
    const key = listKey(targets);
    const due = Date.now() - readAt >= INVENTORY_RETRY_MS;
    const unknown = silentTool(targetSelection, deviceInventory) != null;
    // A route open can stop a previously live app without removing its Metro registration.
    // Recheck recovered targets at attachment, even when the page id did not change.
    const recovered =
      deviceInventory.absentLocally != null && deviceInventory.absentLocally !== 'unknown';
    if (recovered && Date.now() >= deadline) {
      return classifyTargets(targets, targetSelection, { ...deviceInventory, absentLocally: null });
    }
    if (
      (recovered ||
        (key !== inventoryListKey && (key !== attemptedKey || due)) ||
        ((unknown || deviceInventory.absentLocally === 'unknown') && due)) &&
      Date.now() < deadline
    ) {
      attemptedKey = key;
      readAt = Date.now();
      const fresh = await refreshDeviceInventoryAsync(
        targets,
        targetSelection,
        deviceInventory,
        devServerUrl,
        Math.max(1, deadline - Date.now())
      );
      if (silentTool(targetSelection, fresh) == null || unknown || recovered) {
        deviceInventory = fresh;
        inventoryListKey = key;
      }
    }
    return classifyTargets(targets, targetSelection, deviceInventory);
  };
}

/**
 * Wait for at least one app to attach to the dev server.
 *
 * A poll, unlike the readiness wait above: the debugger target list is a snapshot with no
 * long-poll form, so there is nothing to hold a request open on. The first read happens before any
 * sleeping, so an app that is already attached costs one request.
 */
export async function waitForAppConnectionAsync(
  devServerUrl: string,
  {
    timeoutMs,
    intervalMs = 250,
    targetSelection,
    deviceInventory,
    inventoryTargets,
  }: WaitForAppConnectionOptions
): Promise<AppConnectionResult> {
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  const classify = scopedListClassifier(
    targetSelection,
    deviceInventory,
    inventoryTargets,
    devServerUrl
  );
  for (;;) {
    const probe = await probeDevServerAsync(devServerUrl);
    const classifiedTargets = await classify(probe.targets, deadline);
    const counted = classifiedTargets.read.length;
    const extra = {
      skippedApps: skippedAppsOf(classifiedTargets),
      ...(targetSelection.platform != null || targetSelection.device != null
        ? {
            otherPlatformApps: classifiedTargets.otherPlatform.length,
            undeterminedApps: classifiedTargets.undetermined.length,
          }
        : {}),
    };

    if (counted > 0) {
      return {
        appsConnected: counted,
        timedOut: false,
        waitedMs: Date.now() - startedAt,
        ...extra,
      };
    }
    if (Date.now() + intervalMs >= deadline) {
      return { appsConnected: 0, timedOut: true, waitedMs: Date.now() - startedAt, ...extra };
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

export interface WaitForFreshAppConnectionOptions extends Omit<
  WaitForAppConnectionOptions,
  'inventoryTargets'
> {
  /**
   * Debugger target ids the dev server listed *before* the app was reloaded.
   *
   * Empty means nothing was attached, in which case every target is new by definition — which is
   * the `--method device` case where "reload" and "start" are the same act.
   */
  knownTargetIds: readonly string[];
  /**
   * Stop the wait from outside, for a caller watching a second proof at the same time.
   *
   * `runtime:reload` watches this list *and* the dev server's own output, on every rung: some apps
   * register no target at all (a cloud simulator), and a relaunched app can come back under the page
   * id it had before. Whichever answers first ends both waits: running this one out to its budget
   * spent 90 s of a billed session on a reload the log had already proved, and 30 s of a local one
   * [both observed — 2026-08-27, live].
   */
  signal?: AbortSignal;
}

export interface FreshAppConnectionResult extends Omit<AppConnectionResult, 'skippedApps'> {
  /**
   * Targets the dev server listed that it had not listed before the reload.
   *
   * The only number a reload may be called a success on. `appsConnected` is kept beside it because
   * the two answer different questions, and their difference is the diagnosis: one connected and
   * zero fresh is an app that never acted on the broadcast, and zero of both is an app that went.
   */
  freshTargets: number;
}

/**
 * Wait for a debugger target the dev server had *not* listed before, i.e. for the app's JavaScript
 * runtime to register again after a reload.
 *
 * The difference from {@link waitForAppConnectionAsync} is the whole fix for friction run 4's F39
 * and F45. A reloading app's old target stays in `/json/list` for about half a second after the
 * broadcast [observed — 2026-08-23, notesapp on SDK 57 in Expo Go on iOS, port 8190: the target id
 * went `8a9d…-1` -> `8a9d…-2` at 761 ms, and the pre-reload id was still being served at 506 ms].
 * A wait that returns on the first non-empty list therefore returns on the *old* runtime, which is
 * why `runtime:reload` reported `appsConnected: 1` for an app that had quit (F45) and why
 * `runtime:errors` immediately afterwards could not find a target to talk to (F39).
 *
 * Metro's page ids come from a per-device counter, so a re-registered page is a new id rather than
 * the same one — the same never-reused-id property the message socket's peer churn relies on.
 */
export async function waitForFreshAppConnectionAsync(
  devServerUrl: string,
  {
    timeoutMs,
    intervalMs = 250,
    knownTargetIds,
    signal,
    targetSelection,
    deviceInventory,
  }: WaitForFreshAppConnectionOptions
): Promise<FreshAppConnectionResult> {
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  const known = new Set(knownTargetIds);
  let appsConnected = 0;
  // Only the run's own apps count: another app's new page proves nothing about this one.
  // The device facts were read for the list the reload started from.
  const classify = scopedListClassifier(
    targetSelection,
    deviceInventory,
    knownTargetIds.map((id) => ({ id })),
    devServerUrl
  );

  for (;;) {
    const probe = await probeDevServerAsync(devServerUrl);
    const own = (await classify(probe.targets, deadline)).read;
    appsConnected = own.length;
    const fresh = own.filter((target) => !known.has(target.id));
    if (fresh.length > 0) {
      return {
        appsConnected,
        freshTargets: fresh.length,
        timedOut: false,
        waitedMs: Date.now() - startedAt,
      };
    }
    // A caller watching a second proof has had it answered, so this one has nothing left to
    // decide. The counts are what the last read said, and `timedOut` is false: the budget did not
    // run out, the question was settled elsewhere.
    if (signal?.aborted) {
      return { appsConnected, freshTargets: 0, timedOut: false, waitedMs: Date.now() - startedAt };
    }
    if (Date.now() + intervalMs >= deadline) {
      return { appsConnected, freshTargets: 0, timedOut: true, waitedMs: Date.now() - startedAt };
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

/** Fit an unexpected answer on one line, so a stray HTML page does not become the error. */
function excerpt(body: string): string {
  const line = body.split('\n')[0]!;
  return line.length > BODY_EXCERPT_LENGTH ? `${line.slice(0, BODY_EXCERPT_LENGTH)}…` : line;
}

/**
 * How many debugger targets the dev server lists, asked until one appears or the budget runs out.
 *
 * @ref llp/0005-runtime-loop-tools.rfc.md §What proves a reload — F141. Deliberately *not* a wait
 * for a **fresh** target: the question here is only "is there a runtime on this dev server now",
 * which is the question every command after this reload will ask. Whether it is a new one was
 * already answered above, and answering it twice would make a report of the second answer.
 */
export async function countConnectedAppsAsync(
  devServerUrl: string,
  budgetMs: number,
  {
    targetSelection,
    deviceInventory,
  }: { targetSelection: TargetSelection; deviceInventory: DeviceInventory }
): Promise<number> {
  const deadline = Date.now() + budgetMs;
  for (;;) {
    const probe = await probeDevServerAsync(devServerUrl);
    const count = classifyTargets(probe.targets, targetSelection, deviceInventory).read.length;
    if (count > 0 || Date.now() + APP_RECONNECT_POLL_MS >= deadline) {
      return count;
    }
    await new Promise((resolve) => setTimeout(resolve, APP_RECONNECT_POLL_MS));
  }
}

/** How often that question is asked again. */
const APP_RECONNECT_POLL_MS = 200;
