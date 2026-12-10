// @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization — ready includes the app.
import type { DevServerLockInfo } from '../devLock';
import { EXIT_OUTCOME_FAILED, EXIT_OUTCOME_TIMEOUT } from '../exitCodes';
import * as Log from '../log';
import type { NativePlatform } from '../plan/types';
import { PROGRAM_PREFIX } from '../programName';
import type { LoadedAppWait } from '../runtime/appLoaded';
import type { CdpTarget } from '../runtime/cdpClient';
import { resolveScopeAsync } from '../runtime/resolveTargetSelection';
import {
  CdpRuntimeErrorCollector,
  type RuntimeErrorRecord,
} from '../runtime/runtimeErrorCollector';
import { scopedAppReaderAsync } from '../runtime/scopedAppReader';
import type { TargetSelection } from '../runtime/targetSelection';
import { wrapUntrustedAppOutput } from '../runtime/untrusted';
import { CommandError } from '../utils/errors';
import { withSubprocessDeadlineAsync } from '../utils/subprocessDeadline';

export interface DevAppOpen {
  on: 'eas' | 'local';
  platform: NativePlatform;
  /** The app from before an open that reloads it. */
  staleTargetIds: readonly string[];
}

export type ReuseSession =
  | { kind: 'none' }
  /** The running child still starts the session; this run waited for its id. */
  | { kind: 'followed'; sessionId: string | null }
  /** This run opened the app on the session again; `staleTargetIds` is empty unless that reloads it. */
  | { kind: 'reopened'; sessionId: string | null; staleTargetIds: readonly string[] };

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

export type DevServerGone = { gone: 'exited' | 'not-answering' };

export function appWaitOf(waitReady: boolean, run: DevRun): DevAppOpen | null {
  if (!waitReady) return null;
  if (run.kind === 'reused') {
    const { session, easPlatform } = run;
    if (session.kind === 'none' || session.sessionId == null || easPlatform == null) return null;
    const staleTargetIds = session.kind === 'reopened' ? session.staleTargetIds : [];
    return { on: 'eas', platform: easPlatform, staleTargetIds };
  }
  if (run.easPlatform != null) return { on: 'eas', platform: run.easPlatform, staleTargetIds: [] };
  return run.open && run.boundPlatform != null
    ? { on: 'local', platform: run.boundPlatform, staleTargetIds: [] }
    : null;
}

/**
 * Waits on the scope that a runtime command with the run's flags reads.
 *
 * @throws {CommandError} exit 22 when the app fails to attach or run a bundle, and exit 20 when it reports errors.
 */
export async function waitForDevAppAsync(
  projectRoot: string,
  {
    lock,
    opened,
    budgetMs,
    strictDeadline,
    stillWanted,
  }: {
    lock: DevServerLockInfo;
    opened: DevAppOpen;
    budgetMs: number;
    strictDeadline?: boolean;
    stillWanted: () => boolean;
  }
): Promise<DevAppReport | DevServerGone> {
  const startedAt = Date.now();
  const readApp = async (): Promise<DevAppReport | DevServerGone> => {
    const targetSelection = await resolveScopeAsync({
      projectRoot,
      flags: { platform: opened.platform, eas: opened.on === 'eas' },
    });
    const reader = await scopedAppReaderAsync(lock.url, targetSelection, projectRoot);
    // The child ran `adb reverse` for a local Android open; an EAS session has no adb.
    const wait = reader.waiter(opened.on === 'local' && opened.platform === 'android');
    const readiness = await wait(startedAt + budgetMs, {
      stillWanted,
      staleTargetIds: opened.staleTargetIds,
    });
    if (!stillWanted()) return { gone: 'exited' };
    const waitedMs = Date.now() - startedAt;
    switch (readiness.kind) {
      case 'loaded': {
        const errors = await readStartupErrorsAsync(readiness.target, targetSelection);
        if (!stillWanted()) return { gone: 'exited' };
        reportStartupErrors(errors, lock, opened.platform);
        return { attached: true, loaded: readiness.loaded, waitedMs: Date.now() - startedAt };
      }
      case 'abandoned':
        return { gone: 'exited' };
      case 'not-attached':
        if (!readiness.devServerAnswered) return { gone: 'not-answering' };
        throw devAppWaitError(readiness, { lock, opened, waitedMs });
      case 'not-loaded':
        throw devAppWaitError(readiness, { lock, opened, waitedMs });
    }
  };
  const timeout = () =>
    devAppWaitError(
      { kind: 'not-attached', devServerAnswered: true },
      { lock, opened, waitedMs: budgetMs },
      true
    );
  if (strictDeadline && budgetMs <= 0) throw timeout();
  return strictDeadline
    ? await withSubprocessDeadlineAsync(budgetMs, timeout(), readApp)
    : await readApp();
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
    const errors = await collector.collectAsync();
    return errors.length > 0 || collector.capability.blind === false ? errors : null;
  } catch {
    return null;
  }
}

function devAppWaitError(
  wait: Extract<LoadedAppWait, { kind: 'not-loaded' | 'not-attached' }>,
  { lock, opened, waitedMs }: { lock: DevServerLockInfo; opened: DevAppOpen; waitedMs: number },
  readinessTimedOut = false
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
          readinessTimedOut
            ? `The dev server is up on ${lock.url} (pid ${lock.pid}), and the CLI could not confirm an app on ${where} was ready within ${waitedMs}ms.`
            : `The dev server is up on ${lock.url} (pid ${lock.pid}), and no app on ${where} attached to it within ${waitedMs}ms.`,
          readinessTimedOut
            ? 'Why: reading the app state used the remaining wait budget.'
            : `Why: --wait-ready waits for the app that the next runtime command reads, and the dev server lists no debugger target for it. The open may have failed, or the app may still load its first bundle. The dev server is still running.`,
          `How: run "${navigate}", which opens the app and waits for it. "${PROGRAM_PREFIX} dev:logs" says what the open did.`,
        ];
  const error = new CommandError(
    wait.kind === 'not-loaded' ? 'APP_NOT_LOADED' : 'DEV_DETACH_APP_NOT_ATTACHED',
    lines.join('\n')
  );
  error.suggestedCommand = navigate;
  error.exitCode = EXIT_OUTCOME_TIMEOUT;
  error.data = {
    url: lock.url,
    pid: lock.pid,
    platform,
    waitedMs,
    debuggerTargets: wait.kind === 'not-loaded' ? wait.targets : 0,
  };
  return error;
}
