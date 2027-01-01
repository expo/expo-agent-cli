// @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization — ready includes the app.
import { readDevServerLockAsync, type DevAppOpenResult, type DevServerLockInfo } from '../devLock';
import { EXIT_OUTCOME_FAILED, EXIT_OUTCOME_TIMEOUT } from '../exitCodes';
import * as Log from '../log';
import { openRouteAsync } from '../navigate/openRoute';
import type { NativePlatform } from '../plan/types';
import { PROGRAM_PREFIX } from '../programName';
import type { LoadedAppWait } from '../runtime/appLoaded';
import { checkEntryBundleAsync, type BundleCheckPlatform } from '../runtime/bundleCheck';
import type { CdpTarget } from '../runtime/cdpClient';
import { resolveScopeAsync } from '../runtime/resolveTargetSelection';
import {
  CdpRuntimeErrorCollector,
  whyNotObserved,
  type RuntimeErrorRecord,
} from '../runtime/runtimeErrorCollector';
import { scopedAppReaderAsync } from '../runtime/scopedAppReader';
import type { TargetSelection } from '../runtime/targetSelection';
import { wrapUntrustedAppOutput } from '../runtime/untrusted';
import type { RunTarget } from '../settings/types';
import { smokeCommand } from '../smoke/suggest';
import { env } from '../utils/env';
import { CommandError } from '../utils/errors';
import { firstLine } from '../utils/text';
import { appNotOpenedError, type AppPlace } from './openOutcome';

/** A spent budget still gets one fair read, or a busy Metro looks dead. */
export const APP_READ_MIN_MS = 2000;

/** A device can refuse an open, or answer it late, and still start the app some seconds after. */
const FAILED_OPEN_GRACE_MS = 10_000;

/** A tool that runs beside the start, such as a code generator, can write a file late. */
const BROKEN_BUNDLE_RECHECK_MS = 5000;

export interface DevAppOpen extends AppPlace {
  /** Whether the run that holds the lock opens the app, so its lock says how the open ended. */
  byRun: boolean;
  /** The app from before an open that reloads it. */
  staleTargetIds: readonly string[];
}

export type ReuseSession =
  | { kind: 'none' }
  /** The running child still starts the session; this run waited for its id. */
  | { kind: 'followed'; sessionId: string | null }
  /** This run opened `app` on the session again; `staleTargetIds` is empty unless that reloads it. */
  | {
      kind: 'reopened';
      app?: RunTarget;
      sessionId: string | null;
      staleTargetIds: readonly string[];
    };

export type DevRun =
  | {
      /** A child that opens the app: the one this run spawned, or a local build it followed. */
      kind: 'child-opens';
      easPlatform: NativePlatform | null;
      boundPlatform: NativePlatform | null;
      open: boolean;
    }
  | {
      kind: 'reused';
      easPlatform: NativePlatform | null;
      /** `none` for a `smoke` reuse, which opens nothing. */
      session: ReuseSession;
    };

/** The `app` of the `--json` report: the app wait ended with a loaded app. */
export interface DevAppReport {
  attached: true;
  /** @see AppLoaded — never false here: an app that ran no bundle ends the wait with exit 22. */
  loaded: true | null;
  waitedMs: number;
}

export function appWaitOf(waitReady: boolean, run: DevRun): DevAppOpen | null {
  if (!waitReady) return null;
  if (run.kind === 'reused') {
    const { session, easPlatform } = run;
    if (session.kind === 'none' || session.sessionId == null || easPlatform == null) return null;
    const staleTargetIds = session.kind === 'reopened' ? session.staleTargetIds : [];
    return { on: 'eas', platform: easPlatform, byRun: session.kind === 'followed', staleTargetIds };
  }
  if (run.easPlatform != null)
    return { on: 'eas', platform: run.easPlatform, byRun: true, staleTargetIds: [] };
  return run.open && run.boundPlatform != null
    ? { on: 'local', platform: run.boundPlatform, byRun: true, staleTargetIds: [] }
    : null;
}

/**
 * Waits on the scope that a runtime command with the run's flags reads. Null: the dev server is gone.
 *
 * @throws {CommandError} exit 22 when the app fails to attach or run a bundle, and exit 20 when the
 * run could not open it or it reports errors.
 */
export async function waitForDevAppAsync(
  projectRoot: string,
  {
    lock,
    opened,
    budgetMs,
    rerun,
    stillWanted,
  }: {
    lock: DevServerLockInfo;
    opened: DevAppOpen;
    budgetMs: number;
    /** The `dev` command of the caller. */
    rerun: string;
    stillWanted: () => boolean;
  }
): Promise<DevAppReport | null> {
  const startedAt = Date.now();
  const targetSelection = await resolveScopeAsync({
    projectRoot,
    flags: { platform: opened.platform, eas: opened.on === 'eas' },
  });
  const reader = await scopedAppReaderAsync(lock.url, targetSelection, projectRoot);
  const { waitAsync } = reader;
  const { staleTargetIds } = opened;
  const deadline = startedAt + budgetMs;
  // A learn step closes the app, so the open of the run ends first, and the app gets time to load
  // over the tunnel. A wait that `--timeout` made shorter has no time to load the app again.
  const fullWaitMs = env.AGENT_CLI_DEV_APP_WAIT_MS;
  const canLearn = opened.on === 'eas' && budgetMs >= fullWaitMs;
  const learnAt = canLearn ? startedAt + fullWaitMs / 4 : Infinity;
  const open = opened.byRun ? watchOpen(projectRoot, lock.pid, opened.platform) : null;
  const mustLearn = () =>
    Date.now() >= learnAt &&
    (open == null || open.result != null) &&
    reader.possibleSessionApps().length > 0;
  let wait: LoadedAppWait;
  try {
    wait = await waitAsync(deadline, {
      stillWanted: () => stillWanted() && open?.result?.opened !== false && !mustLearn(),
      staleTargetIds,
    });
  } finally {
    open?.stop();
  }
  const failedOpen = open?.result?.opened === false ? open.result : null;
  if (wait.kind === 'abandoned' && failedOpen) {
    // An app that loaded wins over the failed open.
    const graceMs = Math.min(FAILED_OPEN_GRACE_MS, deadline - Date.now());
    wait = await waitAsync(Date.now() + Math.max(APP_READ_MIN_MS, graceMs), {
      stillWanted,
      staleTargetIds,
    });
  } else if (wait.kind === 'abandoned' && stillWanted()) {
    await openToLearnAsync(projectRoot, { lock, opened, stillWanted, deadline });
    wait = await waitAsync(deadline, { stillWanted });
  }
  if (!stillWanted()) return null;
  const waitedMs = Date.now() - startedAt;
  switch (wait.kind) {
    case 'loaded': {
      const errors = await readStartupErrorsAsync(wait.target, targetSelection);
      if (!stillWanted()) return null;
      reportStartupErrors(errors, lock, opened.platform);
      return { attached: true, loaded: wait.loaded, waitedMs: Date.now() - startedAt };
    }
    case 'abandoned':
      return null;
    case 'not-attached':
      if (!wait.devServerAnswered) return null;
      if (failedOpen) throw appNotOpenedError(lock, opened, failedOpen, rerun);
      throw devAppWaitError(wait, { lock, opened, waitedMs });
    case 'not-loaded':
      if (failedOpen) throw appNotOpenedError(lock, opened, failedOpen, rerun);
      throw devAppWaitError(wait, { lock, opened, waitedMs });
  }
}

const OPEN_POLL_MS = 500;

/** Read the run's lock until it says how the open of the app ended. */
function watchOpen(
  projectRoot: string,
  pid: number,
  platform: NativePlatform
): { readonly result: DevAppOpenResult | null; stop(): void } {
  let result: DevAppOpenResult | null = null;
  let stopped = false;
  void (async () => {
    while (!stopped && result == null) {
      const run = await readDevServerLockAsync(projectRoot);
      if (run?.pid === pid && run.app?.platform === platform) result = run.app.open;
      // The lock of an older CLI says only that the open ended.
      else if (run?.pid === pid && run.easOpenFinished) result = { opened: true };
      await new Promise((resolve) => setTimeout(resolve, OPEN_POLL_MS).unref());
    }
  })();
  return {
    get result() {
      return result;
    },
    stop: () => {
      stopped = true;
    },
  };
}

/**
 * Ask the dev server for the bundle that the app, or the web page, will load. A bundle that still
 * does not compile after {@link BROKEN_BUNDLE_RECHECK_MS} ends the wait: nothing can load it.
 *
 * @throws {CommandError} `DEV_BUNDLE_FAILED`, exit 20, with the bundler's own error. For a web page
 * that gets no bundle in time, `DEV_DETACH_NOT_READY`, exit 22: no app wait comes after this one.
 */
export async function assertAppBundleAsync(
  projectRoot: string,
  lock: DevServerLockInfo,
  { on, platform, byRun }: { on: AppPlace['on']; platform: BundleCheckPlatform; byRun: boolean },
  { timeoutMs, rerun }: { timeoutMs: number; rerun: string }
): Promise<void> {
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  const checkAsync = (budgetMs: number) =>
    checkEntryBundleAsync(lock.url, { platform, timeoutMs: budgetMs, projectRoot });
  let check = await checkAsync(timeoutMs);
  if (check.outcome === 'broken') {
    const pauseMs = Math.min(BROKEN_BUNDLE_RECHECK_MS, Math.max(0, deadline - Date.now()));
    await new Promise((resolve) => setTimeout(resolve, pauseMs));
    check = await checkAsync(Math.max(APP_READ_MIN_MS, deadline - Date.now()));
  }
  const failure = check.error;
  if (failure == null) {
    if (platform === 'web' && check.outcome === 'timeout')
      throw pageNotReadyError(lock, Date.now() - startedAt);
    return;
  }
  const where = [failure.filename, failure.lineNumber, failure.column]
    .filter((part) => part != null)
    .join(':');
  const said = `${where ? `${where}: ` : ''}${failure.message}`;
  const eas = on === 'eas';
  // The run of a session goes on, so the same command waits for it. A local app is opened again.
  const [next, does] = eas
    ? [rerun, 'waits for the session and the app']
    : platform === 'web'
      ? [smokeCommand('web'), 'checks the page']
      : [`${PROGRAM_PREFIX} navigate / --${platform}`, 'opens the app and waits for it'];
  // The server renders the page before the page can name its bundle.
  const broken =
    platform === 'web' && check.url == null
      ? 'the page / of this project does not render'
      : `the ${platform} bundle of this project does not compile`;
  const error = new CommandError(
    'DEV_BUNDLE_FAILED',
    [
      `The dev server is up on ${lock.url} (pid ${lock.pid}), and ${broken}.`,
      wrapUntrustedAppOutput([said, failure.snippet].filter(Boolean).join('\n')),
      `Why: the ${platform === 'web' ? 'page' : 'app'} cannot load before this error is gone. The dev server still runs${eas && byRun ? ', and its run still starts the EAS Simulator session, which bills from its start' : ''}.`,
      `How: fix the error, then run "${next}", which ${does}. "${PROGRAM_PREFIX} dev:stop${eas ? ' --eas' : ''}" stops the run.`,
    ].join('\n')
  );
  error.exitCode = EXIT_OUTCOME_FAILED;
  error.suggestedCommand = next;
  error.data = {
    url: lock.url,
    pid: lock.pid,
    platform,
    type: failure.type,
    filename: failure.filename,
    lineNumber: failure.lineNumber,
    column: failure.column,
  };
  throw error;
}

function pageNotReadyError(lock: DevServerLockInfo, waitedMs: number): CommandError {
  const smoke = smokeCommand('web');
  const error = new CommandError(
    'DEV_DETACH_NOT_READY',
    [
      `The dev server is up on ${lock.url} (pid ${lock.pid}), and the web bundle of this project did not compile within ${waitedMs} ms.`,
      `Why: --wait-ready waits for the bundle that the page loads. The dev server still runs.`,
      `How: run "${smoke}", which waits for the bundle and checks the page. "${PROGRAM_PREFIX} dev:logs" shows what the bundler does. "${PROGRAM_PREFIX} dev:stop" stops the run.`,
    ].join('\n')
  );
  error.exitCode = EXIT_OUTCOME_TIMEOUT;
  error.suggestedCommand = smoke;
  error.data = { url: lock.url, pid: lock.pid, platform: 'web', waitedMs };
  return error;
}

/**
 * Open the app again, because the target list cannot tell which app is the session's.
 *
 * @ref llp/0005-runtime-loop-tools.rfc.md §The app of an EAS session
 */
async function openToLearnAsync(
  projectRoot: string,
  {
    lock,
    opened: { platform },
    stillWanted,
    deadline,
  }: {
    lock: DevServerLockInfo;
    opened: DevAppOpen;
    stillWanted: () => boolean;
    deadline: number;
  }
): Promise<void> {
  try {
    await openRouteAsync(projectRoot, {
      // With a route, the open also asks the app for its screen, and that takes no `stillWanted`.
      route: null,
      platform,
      devServerUrl: lock.url,
      devServerUrlSource: 'discovered',
      routeCheck: false,
      command: 'navigate',
      cloud: 'required',
      confirmAttachMs: Math.max(1, deadline - Date.now()),
      stillWanted: () => stillWanted() && Date.now() < deadline,
    });
  } catch (error: unknown) {
    Log.warn(
      `The app was not opened again on the EAS Simulator session: ${firstLine(error instanceof Error ? error.message : String(error))}`
    );
  }
}

function reportStartupErrors(
  errors: RuntimeErrorRecord[] | null,
  lock: DevServerLockInfo,
  platform: NativePlatform
): void {
  const command = `${PROGRAM_PREFIX} runtime:errors --${platform}`;
  if (errors == null) {
    Log.warn(`Could not read runtime errors from the attached app. Try: ${command}`);
    return;
  }
  const [first] = errors;
  if (!first) return;
  const count = errors.length;
  const message = first.message.length > 1000 ? `${first.message.slice(0, 1000)}…` : first.message;
  const diagnostic = wrapUntrustedAppOutput(message);
  const error = new CommandError(
    'DEV_APP_REPORTED_ERRORS',
    `The app attached and reported ${count} runtime error(s). The dev server is still running at ${lock.url}.\nFirst observed error:\n${diagnostic}\nHow: run "${command}" to start a new error observation.`
  );
  error.exitCode = EXIT_OUTCOME_FAILED;
  error.suggestedCommand = command;
  error.data = { url: lock.url, platform, count };
  throw error;
}

async function readStartupErrorsAsync(
  target: CdpTarget | null,
  targetSelection: TargetSelection
): Promise<RuntimeErrorRecord[] | null> {
  if (target == null) return null;
  const collector = new CdpRuntimeErrorCollector({
    selectedTarget: target,
    targetSelection,
  });
  try {
    const window = await collector.collectAsync();
    return window.errors.length > 0 || whyNotObserved(window) == null ? window.errors : null;
  } catch {
    return null;
  }
}

function devAppWaitError(
  wait: Extract<LoadedAppWait, { kind: 'not-loaded' | 'not-attached' }>,
  { lock, opened, waitedMs }: { lock: DevServerLockInfo; opened: DevAppOpen; waitedMs: number }
): CommandError {
  const { platform } = opened;
  const eas = opened.on === 'eas';
  const navigate = `${PROGRAM_PREFIX} navigate /${eas ? ' --eas' : ''} --${platform}`;
  const where = eas
    ? `the Expo simulator session of this worktree`
    : `the ${platform} device bound to this worktree`;
  const lines =
    wait.kind === 'not-loaded'
      ? [
          `The dev server is up on ${lock.url} (pid ${lock.pid}), and the app on ${where} attached to it but ran no JavaScript bundle within ${waitedMs}ms.`,
          `Why: --wait-ready waits for the app that the next runtime command reads, and its runtime answers that no bundle ran. It may still load its first bundle, or show a launcher or an error screen. The dev server is still running.`,
          `How: run "${navigate}", which waits for the bundle. "${PROGRAM_PREFIX} dev:logs" shows what the bundler did.`,
        ]
      : [
          `The dev server is up on ${lock.url} (pid ${lock.pid}), and no app on ${where} attached to it within ${waitedMs}ms.`,
          `Why: --wait-ready waits for the app that the next runtime command reads, and the dev server lists no debugger target for it. The app may not have started, or it may still load its first bundle. The dev server is still running.`,
          `How: run "${navigate}", which opens the app and waits for it. "${PROGRAM_PREFIX} dev:logs" says what the open did.`,
        ];
  const error = new CommandError(
    wait.kind === 'not-loaded' ? 'APP_NOT_LOADED' : 'DEV_DETACH_APP_NOT_ATTACHED',
    lines.join('\n')
  );
  error.suggestedCommand = navigate;
  error.exitCode = EXIT_OUTCOME_TIMEOUT;
  error.data = { url: lock.url, pid: lock.pid, platform, waitedMs };
  return error;
}
