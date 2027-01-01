// @ref llp/0027-everything-on-eas.rfc.md §The open is a session
// Never throws: `dev`'s server outlives a failed open, the same as for a local device.

import { claimable, readCloudBindings } from '../deviceBinding/cloud';
import { releaseStartedSessionAsync } from '../deviceBinding/cloudRelease';

import {
  probeCloudSessionAsync,
  readCloudSessionIdSync,
  CLOUD_SESSION_TIMEOUT_MS,
} from '../device/cloudSimulator';
import * as Log from '../log';
import { openRouteAsync } from '../navigate/openRoute';
import { probeDevServerAsync } from '../runtime/devServer';
import type { NativePlatform } from '../plan/types';
import { PROGRAM_PREFIX } from '../programName';
import { EAS_SIMULATOR_PROFILE } from '../toolchain/runsOn';
import { easCliArgs, resolveEasCli, type EasCli } from '../utils/easCli';
import { spawnCaptureAsync } from '../utils/spawnCapture';
import type { DevAppOpenResult } from '../devLock';
import type { CommandError } from '../utils/errors';
import { firstLine } from '../utils/text';
import { parseCachedBuild } from '../impact/buildCache';
import { event } from './events';
import { failedOpenOf, notOpenedText } from './openOutcome';
import {
  EAS_TUNNEL_WAIT_MS,
  ensureEasSessionAsync,
  otherPlatformRefusal,
  resolveEasOpenUrlAsync,
  waitForTunnelHostAsync,
  type EnsureEasSessionOptions,
} from './easSession';
import { findStartedSessionAsync, isLiveSession, type NamedStart } from './easSessionStart';

const BUILD_LOOKUP_TIMEOUT_MS = 60_000;

export type OpenAppOnEasOptions = EnsureEasSessionOptions & {
  /** Only a `--wait-ready` reopen needs the old targets, to tell the reloaded app from the old one. */
  readStaleTargets?: boolean;
};

/** The build a new session installs. */
export type SessionBuild = Pick<EnsureEasSessionOptions, 'buildId' | 'buildFingerprint'>;

export interface OpenAppOnEasReport {
  opened: boolean;
  /** Also the session that a failed start created. {@link sessionUp} says whether it is up. */
  sessionId: string | null;
  sessionUp: boolean;
  started: boolean;
  /** @see EnsureEasSessionReport */
  unnamedStart?: NamedStart;
  tunnelHost: string | null;
  sessionUrl: string | null;
  /** The app from before the reload. Null when no read was made. */
  targetsBeforeOpen: string[] | null;
  /** Null exactly when {@link opened} is true. */
  reason: string | null;
  refusal?: CommandError;
}

export function buildLatestSimulatorBuildArgs(platform: NativePlatform): string[] {
  return [
    'build:list',
    '--platform',
    platform,
    '--build-profile',
    EAS_SIMULATOR_PROFILE,
    '--status',
    'finished',
    '--limit',
    '1',
    '--json',
    '--non-interactive',
  ];
}

/**
 * Call only right after this run's `eas build`: then the newest finished build is this run's. The
 * build step is not parsed, because it runs in `inherit` mode to show its progress.
 */
export async function findLatestSimulatorBuildIdAsync(
  projectRoot: string,
  platform: NativePlatform,
  easCli: EasCli | null = resolveEasCli(projectRoot)
): Promise<string | null> {
  if (!easCli) {
    return null;
  }
  const result = await spawnCaptureAsync(
    easCli.command,
    easCliArgs(easCli, buildLatestSimulatorBuildArgs(platform)),
    { cwd: projectRoot, timeoutMs: BUILD_LOOKUP_TIMEOUT_MS }
  );
  if (result.spawnError || result.exitCode !== 0) {
    return null;
  }
  return parseCachedBuild(result.stdout)?.id ?? null;
}

/** The bound ids a run for `platform` counts, and whether a file names a session that is not its own. */
function recordedSessions(
  projectRoot: string,
  platform: NativePlatform
): { boundIds: string[]; other: boolean } {
  const bindings = claimable(readCloudBindings(projectRoot).bindings, platform, new Date());
  const dotenvId = readCloudSessionIdSync(projectRoot);
  const own = bindings.filter(({ device }) => device.platform === platform);
  return {
    boundIds: bindings.map(({ device }) => device.id),
    other:
      own.length < bindings.length ||
      (dotenvId != null && !own.some(({ device }) => device.id === dotenvId)),
  };
}

/** Whether another platform can have a session here, from this machine's files alone. */
export function mayHaveOtherPlatformSession(
  projectRoot: string,
  platform: NativePlatform
): boolean {
  return recordedSessions(projectRoot, platform).other;
}

/**
 * Read-only check before an open. Null when discovery is unsure: the open then decides. A session
 * with no platform counts, so this agrees with `ensureSessionAsync`.
 */
export async function otherPlatformRefusalAsync(
  projectRoot: string,
  platform: NativePlatform,
  server: { devServerRunning: boolean }
): Promise<CommandError | null> {
  const { boundIds, other } = recordedSessions(projectRoot, platform);
  const easCli = other ? resolveEasCli(projectRoot) : null;
  if (!easCli) {
    return null;
  }
  const probe = await probeCloudSessionAsync({
    projectRoot,
    easCli,
    platform,
    boundIds,
    timeoutMs: CLOUD_SESSION_TIMEOUT_MS,
  });
  return otherPlatformRefusal(projectRoot, probe, platform, server);
}

export async function openAppOnEasAsync(
  projectRoot: string,
  options: OpenAppOnEasOptions
): Promise<OpenAppOnEasReport> {
  const { platform } = options;
  const stillWanted = options.stillWanted ?? (() => true);
  const session = await ensureEasSessionAsync(projectRoot, options);
  const base = {
    sessionId: session.sessionId,
    sessionUp: session.ok || session.leftUp === true,
    started: session.started,
    unnamedStart: session.unnamedStart,
    tunnelHost: session.tunnelHost,
    sessionUrl: session.sessionUrl,
    refusal: session.refusal,
    targetsBeforeOpen: null as string[] | null,
  };
  if (!session.ok) {
    return { ...base, opened: false, reason: session.reason ?? 'no session was reached' };
  }
  // The session's own open leaves an Android development build on the launcher home screen
  // (ENG-29348), so that case sends the launcher URL as for a session that was already up.
  const sessionOpenLoadsApp = options.expoGo || platform === 'ios';
  if (session.started && sessionOpenLoadsApp) {
    event('open_app_eas_opened', { platform, sessionId: session.sessionId, started: true });
    return { ...base, opened: true, reason: null };
  }

  // The session can outlive Metro and its tunnel, so wait for the current tunnel.
  const tunnelHost = await waitForTunnelHostAsync(options, stillWanted);
  if (!tunnelHost) {
    return {
      ...base,
      opened: false,
      reason: stillWanted()
        ? `the dev server advertised no tunnel host within ${Math.round((options.waits?.tunnelMs ?? EAS_TUNNEL_WAIT_MS) / 1000)}s, and a session on EAS cannot reach this machine's loopback — the dev server has to run with --tunnel`
        : 'the dev server stopped before the app was opened',
    };
  }
  Log.progress(
    `Opening the app on EAS Simulator session ${session.sessionId}${session.started ? '' : ', which is already up'}.`
  );
  try {
    // A development build's bare scheme only navigates the loaded app, so send the launcher URL
    // to load the current tunnel. Expo Go's route URL already holds that host.
    const route = options.expoGo
      ? '/'
      : await resolveEasOpenUrlAsync(projectRoot, options, tunnelHost);
    if (!stillWanted()) {
      return { ...base, opened: false, reason: 'the dev server stopped before the app was opened' };
    }
    if (options.readStaleTargets && !options.expoGo) {
      base.targetsBeforeOpen = await readTargetIdsAsync(options.devServerUrl, stillWanted);
      if (base.targetsBeforeOpen == null) {
        return {
          ...base,
          opened: false,
          reason: stillWanted()
            ? 'the dev server did not list its debugger targets, so the app that the open replaces cannot be told from the new one'
            : 'the dev server stopped before the app was opened',
        };
      }
    }
    const result = await openRouteAsync(projectRoot, {
      route,
      platform,
      devServerUrl: options.devServerUrl,
      devServerUrlSource: 'discovered',
      routeCheck: false,
      command: 'navigate',
      opensExpoGo: options.expoGo,
      cloud: 'required',
    });
    if (result.exitCode !== 0) {
      return {
        ...base,
        opened: false,
        reason: `the session refused the deep link ("${result.command}" exited ${result.exitCode})`,
      };
    }
  } catch (error: unknown) {
    return {
      ...base,
      opened: false,
      reason: openFailureReason(error),
    };
  }
  event('open_app_eas_opened', {
    platform,
    sessionId: session.sessionId,
    started: session.started,
  });
  return { ...base, opened: true, reason: null };
}

function openFailureReason(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  return typeof error.cause === 'string' ? error.cause : firstLine(error.message);
}

const TARGET_READ_ATTEMPTS = 3;
const TARGET_READ_TIMEOUT_MS = 2000;
const TARGET_READ_RETRY_MS = 300;

async function readTargetIdsAsync(
  devServerUrl: string,
  stillWanted: () => boolean
): Promise<string[] | null> {
  for (let attempt = 0; attempt < TARGET_READ_ATTEMPTS && stillWanted(); attempt++) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, TARGET_READ_RETRY_MS));
    const probe = await probeDevServerAsync(devServerUrl, {
      signal: AbortSignal.timeout(TARGET_READ_TIMEOUT_MS),
    });
    if (probe.reachable) return probe.targets.map((target) => target.id);
  }
  return null;
}

/**
 * A foreground `dev` stops the session it started when Metro exits; a detached child keeps it.
 * The signal handlers stay installed until `finishAsync` returns.
 */
// @ref llp/0035-one-device-per-worktree.rfc.md §Preserved sessions
export function easRunLifecycle(
  projectRoot: string,
  {
    platform,
    expoGo,
    fingerprintCache,
    keepSession,
    onOpened,
  }: {
    platform: NativePlatform;
    expoGo: boolean;
    fingerprintCache?: boolean;
    keepSession: boolean;
    onOpened?: () => void;
  }
): {
  /** A failed open never stops Metro. */
  open(run: { devServerUrl: string; stillWanted: () => boolean } & SessionBuild): void;
  /** How the open ended. Never resolves without an open. */
  finished: Promise<DevAppOpenResult>;
  /** Waits for the open, so an in-flight session start cannot escape cleanup. */
  finishAsync(): Promise<void>;
} {
  let task: Promise<OpenAppOnEasReport> | undefined;
  let markFinished!: (open: DevAppOpenResult) => void;
  const finished = new Promise<DevAppOpenResult>((resolve) => (markFinished = resolve));
  return {
    finished,
    open({ devServerUrl, stillWanted, buildId, buildFingerprint }) {
      task = openAppOnEasForRunAsync(projectRoot, {
        platform,
        expoGo,
        devServerUrl,
        buildId,
        buildFingerprint,
        fingerprintCache,
        stillWanted,
        keepSession,
        onOpened,
      });
      void task.then((report) =>
        markFinished(report.opened ? { opened: true } : failedOpenOf(report))
      );
    },
    async finishAsync() {
      if (!task) return;
      Log.progress('Finishing EAS session work before exiting.');
      const session = await task;
      if (!session.started) return;
      let { sessionId } = session;
      if (session.unnamedStart) {
        const easCli = keepSession ? null : resolveEasCli(projectRoot);
        // EAS gave no answer after the start, and can have one now.
        const found = easCli
          ? await findStartedSessionAsync(projectRoot, easCli, session.unnamedStart)
          : 'unknown';
        if (found === 'unknown') {
          Log.warn(
            `This run leaves an EAS Simulator session that it cannot name: ${session.reason}.`
          );
          return;
        }
        if (found === 'none' || !isLiveSession(found)) return;
        sessionId = found.id;
      }
      if (keepSession || !sessionId) return;
      const release = await releaseStartedSessionAsync(projectRoot, sessionId, 'dev');
      if (release.outcome === 'stopped')
        Log.progress(`Stopped EAS Simulator session ${sessionId}, created by this run.`);
      else if (release.outcome === 'kept')
        Log.progress(`Kept EAS Simulator session ${sessionId}: ${release.reason}.`);
      else Log.warn(`Could not stop EAS Simulator session ${sessionId}: ${release.reason}.`);
    },
  };
}

/** Never throws. @ref llp/0027-everything-on-eas.rfc.md §The open is a session */
async function openAppOnEasForRunAsync(
  projectRoot: string,
  options: OpenAppOnEasOptions & { stillWanted: () => boolean; onOpened?: () => void }
): Promise<OpenAppOnEasReport> {
  const { platform, stillWanted } = options;
  let report: OpenAppOnEasReport;
  try {
    report = await openAppOnEasAsync(projectRoot, options);
  } catch (error: unknown) {
    report = {
      opened: false,
      sessionId: null,
      sessionUp: false,
      started: false,
      tunnelHost: null,
      sessionUrl: null,
      targetsBeforeOpen: null,
      reason: openFailureReason(error),
    };
  }
  if (report.opened) options.onOpened?.();
  if (!stillWanted()) return report;
  if (report.opened) {
    Log.progress(
      `Opened the app on EAS Simulator session ${report.sessionId ?? '(id unknown)'}${
        report.started ? ', started by this run' : ', which was already up'
      }.${report.sessionUrl ? ` Watch it at ${report.sessionUrl}.` : ''} ${
        report.started && !options.keepSession
          ? `This run stops the session when the dev server exits. Use Ctrl-C or "${PROGRAM_PREFIX} dev:stop --eas".`
          : `It bills until "${PROGRAM_PREFIX} dev:stop --eas".`
      }`
    );
    return report;
  }
  const { state, how } = notOpenedText({ on: 'eas', platform }, failedOpenOf(report));
  Log.warn(
    report.refusal
      ? `The app was not opened on an EAS Simulator session.\n${report.refusal.message}`
      : `${state} The dev server is up. How: ${how}`
  );
  return report;
}
