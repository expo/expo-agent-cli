// @ref llp/0005-runtime-loop-tools.rfc.md §Cloud simulator

import path from 'path';
import {
  acquireCloudBindingAsync,
  claimCloudBindingsAsync,
  restoreRenewedLeaseAsync,
  type CloudBinding,
} from '../deviceBinding/cloud';
import { releaseStartedSessionAsync } from '../deviceBinding/cloudRelease';
import { cloudStopCommand } from '../deviceBinding/cleanup';
import type { SessionApp } from '../deviceBinding/types';

import {
  isLive,
  probeCloudSessionAsync,
  readCloudSessionIdSync,
  CLOUD_SESSION_ENV_FILE,
  CLOUD_SESSION_TIMEOUT_MS,
  type CloudPlatform,
  type CloudSessionProbe,
} from '../device/cloudSimulator';
import { otherPlatformSessionError } from '../device/cloudErrors';
import * as Log from '../log';
import { resolveRouteUrlAsync } from '../navigate/routeResolution';
import { lookUpEasSimulatorBuildAsync } from '../plan/easBuildLookup';
import type { NativePlatform } from '../plan/types';
import { PROGRAM_PREFIX } from '../programName';
import { EAS_SIMULATOR_PROFILE } from '../toolchain/runsOn';
import { easCliArgs, easCliLabel, easCommandPrefix, resolveEasCli } from '../utils/easCli';
import { spawnCaptureAsync } from '../utils/spawnCapture';
import { ensureGitExcludedAsync } from '../utils/gitExclude';
import { easFailureReason } from '../utils/easFailure';
import type { CommandError } from '../utils/errors';
import { firstLine } from '../utils/text';
import { fetchAdvertisedUrlAsync } from './advertisedUrl';
import { event } from './events';
import { sessionAppAsync } from './sessionApp';

export const EAS_TUNNEL_WAIT_MS = 120_000;

const TUNNEL_POLL_MS = 2_000;

/** Above the EAS CLI's own ten-minute ready wait, so the CLI gives up first and says why. */
export const EAS_SESSION_START_TIMEOUT_MS = 15 * 60_000;

export interface EnsureEasSessionOptions {
  platform: NativePlatform;
  expoGo: boolean;
  devServerUrl: string;
  /** Null for Expo Go. For a development build, null makes a new session look up the build. */
  buildId: string | null;
  /** The native project `buildId` was made from, when the project can have changed since. */
  buildFingerprint?: string | null;
  /** A session that must not be reused, because its app is older than the project. */
  staleSession?: { id: string; refusal: CommandError } | null;
  /** Whether that lookup may read the per-platform fingerprint out of the project's record. */
  fingerprintCache?: boolean;
  stillWanted?: () => boolean;
  /** What the session is called on expo.dev, for a person scanning the list later. */
  sessionName?: string;
  /** Only the progress line reads it here. @see llp/0035-one-device-per-worktree.rfc.md §Preserved sessions */
  keepSession: boolean;
  noBuildReason?: string;
  waits?: { tunnelMs?: number; sessionStartMs?: number };
}

export interface EnsureEasSessionReport {
  ok: boolean;
  sessionId: string | null;
  started: boolean;
  tunnelHost: string | null;
  openUrl: string | null;
  sessionUrl: string | null;
  /** What this run started the session with. */
  app?: SessionApp;
  /** Null exactly when {@link ok} is true. */
  reason: string | null;
  refusal?: CommandError;
  gitExclude?: 'added' | 'tracked' | 'overridden';
}

export function buildSessionStartArgs({
  platform,
  app,
  openUrl,
  name,
}: {
  platform: NativePlatform;
  app: { expoGo: true } | { expoGo: false; buildId: string };
  openUrl: string;
  name: string;
}): string[] {
  return [
    // Not `simulator:start`: only `simulator` takes `--expo-go`.
    'simulator',
    '--platform',
    platform,
    '--type',
    'agent-device',
    ...(app.expoGo ? ['--expo-go'] : ['--build-id', app.buildId]),
    '--open-url',
    openUrl,
    '--non-interactive',
    '--name',
    name,
    '--max-idle-time-minutes',
    '30',
  ];
}

/**
 * `Simulator session created (id: <id>)` prints before the ready wait, so a start that then fails
 * still names the session it billed. Without `--json` the id is followed by `, saved to …`.
 */
export function readSessionId(output: string): string | null {
  const created = /Simulator session created\s*\(id:\s*([^\s,)]+)/.exec(output);
  if (created) {
    return created[1]!;
  }
  const fromUrl = /simulator-sessions\/([^\s/)]+)/.exec(output);
  if (fromUrl) {
    return fromUrl[1]!;
  }
  const start = output.indexOf('{');
  if (start >= 0) {
    try {
      const parsed = JSON.parse(output.slice(start)) as { id?: unknown };
      if (typeof parsed.id === 'string' && parsed.id) {
        return parsed.id;
      }
    } catch {
      // Not the JSON of a session.
    }
  }
  return null;
}

export function readSessionUrl(output: string): string | null {
  return /https:\/\/expo\.dev\/\S*simulator-sessions\/[^\s)]+/.exec(output)?.[0] ?? null;
}

/** Reuses the session on `platform`, or starts one, then binds it. Never throws. */
export async function ensureEasSessionAsync(
  projectRoot: string,
  options: EnsureEasSessionOptions
): Promise<EnsureEasSessionReport> {
  const startedAt = new Date();
  const session = await ensureSessionAsync(projectRoot, options);
  if (
    session.sessionId &&
    session.started &&
    options.stillWanted?.() === false &&
    (await endedBeforeBindAsync(projectRoot, options.platform, session.sessionId))
  ) {
    const reason = `Session ${session.sessionId} ended before it was recorded; nothing is bound.`;
    Log.log(reason);
    const gitExclude = await excludeCloudSessionEnvFromGitAsync(projectRoot);
    return { ...session, ok: false, reason, ...(gitExclude && { gitExclude }) };
  }
  if (session.sessionId) {
    let binding: CloudBinding;
    try {
      binding = await acquireCloudBindingAsync(projectRoot, {
        platform: options.platform,
        id: session.sessionId,
        origin: session.started ? 'started' : 'dotenv',
        app: session.app,
        start: session.started
          ? { at: startedAt, dotenvId: () => readCloudSessionIdSync(projectRoot) }
          : undefined,
      });
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      if (!session.started)
        return {
          ...session,
          ok: false,
          reason: `EAS session ${session.sessionId} could not be recorded: ${why}`,
        };
      return await releaseUnrecordedStartAsync(projectRoot, session, session.sessionId, why);
    }
    if (binding.device.id !== session.sessionId)
      return {
        ...session,
        ok: false,
        sessionId: null,
        started: false,
        reason: `another run in this worktree started EAS session ${binding.device.id} at the same time, and ${CLOUD_SESSION_ENV_FILE} names it, so this run ended its own session ${session.sessionId} ("${cloudStopCommand(session.sessionId)}" ends it if that failed); run this again to use ${binding.device.id}`,
      };
    const gitExclude = await excludeCloudSessionEnvFromGitAsync(projectRoot);
    if (gitExclude) {
      return { ...session, gitExclude };
    }
  }
  return session;
}

// @ref llp/0035-one-device-per-worktree.rfc.md §Session start
async function excludeCloudSessionEnvFromGitAsync(
  projectRoot: string
): Promise<EnsureEasSessionReport['gitExclude']> {
  const excluded = await ensureGitExcludedAsync(projectRoot, CLOUD_SESSION_ENV_FILE);
  if (excluded.result === 'overridden') {
    Log.warn(
      `git does not ignore ${CLOUD_SESSION_ENV_FILE}, which holds this session's auth token: the rule ${excluded.rule} un-ignores it. Remove that rule, or "git add" can commit the token.`
    );
    return excluded.result;
  }
  if (excluded.result === 'added') {
    Log.progress(
      `Added ${CLOUD_SESSION_ENV_FILE} to git's info/exclude: it holds this session's auth token.`
    );
    return excluded.result;
  }
  if (excluded.result === 'tracked') {
    Log.warn(
      `git tracks ${CLOUD_SESSION_ENV_FILE}, which holds this session's auth token. Run "git rm --cached ${CLOUD_SESSION_ENV_FILE}" and list it in .gitignore.`
    );
    return excluded.result;
  }
  return undefined;
}

// A concurrent `dev:stop --eas` may have ended the session after Metro stopped.
// @ref llp/0035-one-device-per-worktree.rfc.md §Preserved sessions
async function endedBeforeBindAsync(
  projectRoot: string,
  platform: NativePlatform,
  sessionId: string
): Promise<boolean> {
  const probe = await probeCloudSessionAsync({
    projectRoot,
    platform,
    boundIds: [sessionId],
    timeoutMs: CLOUD_SESSION_TIMEOUT_MS,
  });
  if (probe.state === 'unknown' || probe.state === 'unavailable') return false;
  return !(isLive(probe) && probe.session.id === sessionId);
}

// @ref llp/0035-one-device-per-worktree.rfc.md §Session binding
async function releaseUnrecordedStartAsync(
  projectRoot: string,
  session: EnsureEasSessionReport,
  sessionId: string,
  why: string
): Promise<EnsureEasSessionReport> {
  const release = await releaseStartedSessionAsync(projectRoot, sessionId, 'dev');
  if (release.outcome === 'stopped')
    return {
      ...session,
      ok: false,
      sessionId: null,
      started: false,
      reason: `this run started EAS session ${sessionId}, could not record it (${why}), and stopped it`,
    };
  if (release.outcome === 'kept')
    return {
      ...session,
      ok: false,
      started: false,
      reason: `this run started EAS session ${sessionId} and could not record it (${why}); ${release.reason}`,
    };
  return {
    ...session,
    ok: false,
    reason: `EAS session ${sessionId} could not be recorded (${why}) or stopped: ${release.reason}`,
  };
}

/** @ref llp/0035-one-device-per-worktree.rfc.md §One session per worktree */
export function otherPlatformSession(
  probe: CloudSessionProbe,
  platform: NativePlatform
): { sessionId: string; platform: CloudPlatform | null } | null {
  return isLive(probe) && probe.session.platform !== platform
    ? { sessionId: probe.session.id, platform: probe.session.platform }
    : null;
}

// oxlint-disable-next-line max-lines-per-function -- known debt: split this before it grows
async function ensureSessionAsync(
  projectRoot: string,
  options: EnsureEasSessionOptions
): Promise<EnsureEasSessionReport> {
  const { platform } = options;
  const stillWanted = options.stillWanted ?? (() => true);
  const failed = (
    reason: string,
    partial: Partial<EnsureEasSessionReport> = {}
  ): EnsureEasSessionReport => ({
    ok: false,
    sessionId: null,
    started: false,
    tunnelHost: null,
    openUrl: null,
    sessionUrl: null,
    reason,
    ...partial,
  });
  const refused = (refusal: CommandError) => failed(firstLine(refusal.message), { refusal });

  // Probe before the tunnel wait: a reused session needs no URL from here, and a dev server with
  // no tunnel yet must not cost two minutes to find a session that was already up.
  const easCli = resolveEasCli(projectRoot);
  if (!easCli) {
    return failed(
      'no "eas" is in node_modules/.bin or on PATH, and no package runner ("npx" or "bunx") is on PATH to download one, so no EAS Simulator session could be reached'
    );
  }
  let claim: Awaited<ReturnType<typeof claimCloudBindingsAsync>>;
  try {
    claim = await claimCloudBindingsAsync(projectRoot, platform);
  } catch (error) {
    return failed(
      `the device registry could not be read, so no session was started: ${error instanceof Error ? firstLine(error.message) : String(error)}`
    );
  }
  if (claim.unreadable)
    return failed(
      `the EAS binding at ${claim.unreadable} cannot be read, so no session was started; remove that file after "${PROGRAM_PREFIX} dev:stop --eas"`
    );
  const probe = await probeCloudSessionAsync({
    projectRoot,
    easCli,
    platform,
    boundIds: claim.boundIds,
    timeoutMs: CLOUD_SESSION_TIMEOUT_MS,
  });
  // @ref llp/0035-one-device-per-worktree.rfc.md §Session binding (the provisional renew)
  if (claim.renewed && !(isLive(probe) && probe.session.id === claim.renewed.id))
    await restoreRenewedLeaseAsync(claim.renewed);
  if (probe.state === 'active' && probe.session.platform === platform) {
    if (options.staleSession?.id === probe.session.id) return refused(options.staleSession.refusal);
    event('open_app_eas_session_reused', { platform, sessionId: probe.session.id });
    return {
      ok: true,
      sessionId: probe.session.id,
      started: false,
      tunnelHost: null,
      openUrl: null,
      sessionUrl: null,
      reason: null,
    };
  }
  if (probe.state === 'unknown' || probe.state === 'unavailable') return failed(probe.reason);
  if (probe.state === 'queued' && probe.session.platform === platform)
    return failed(
      `EAS Simulator session ${probe.session.id} is not up yet${probe.session.status ? ` (status ${probe.session.status})` : ''}; run this again in a minute`,
      { sessionId: probe.session.id }
    );
  const other = otherPlatformSession(probe, platform);
  if (other) {
    return refused(
      otherPlatformSessionError(other.platform, {
        wanted: platform,
        sessionId: other.sessionId,
        devServerRunning: true,
      })
    );
  }
  if (!stillWanted()) {
    return failed('the dev server stopped before a session was started');
  }

  // After the reuse and before the tunnel wait: only a new session pays for the lookup, and a run
  // with no build fails without the wait.
  const buildId = options.expoGo
    ? null
    : (options.buildId ??
      (
        await lookUpEasSimulatorBuildAsync(projectRoot, platform, {
          fingerprintCache: options.fingerprintCache,
        })
      )?.id ??
      null);
  if (!options.expoGo && !buildId) {
    return failed(
      options.noBuildReason ??
        `no EAS build to install on a new session: nothing named a finished "${EAS_SIMULATOR_PROFILE}" build of this project for ${platform}. Build one with "${easCommandPrefix()} build --platform ${platform} --profile ${EAS_SIMULATOR_PROFILE}" and run this again.`
    );
  }

  // Before the waits below, so an edit made during them is a later project than the recorded one.
  const sessionApp = await sessionAppAsync(projectRoot, options);

  const tunnelHost = await waitForTunnelHostAsync(options, stillWanted);
  event('open_app_eas_tunnel', { platform, host: tunnelHost });
  if (!tunnelHost) {
    if (!stillWanted()) {
      return failed('the dev server stopped before its tunnel came up');
    }
    return failed(
      `the dev server advertised no tunnel host within ${Math.round((options.waits?.tunnelMs ?? EAS_TUNNEL_WAIT_MS) / 1000)}s, and a session on EAS cannot reach this machine's loopback — the dev server has to run with --tunnel`
    );
  }

  // Resolved as `navigate` resolves it, so the two commands never disagree about the link.
  let openUrl: string;
  try {
    openUrl = await resolveEasOpenUrlAsync(projectRoot, options, tunnelHost);
  } catch (error: unknown) {
    return failed(error instanceof Error ? firstLine(error.message) : String(error), {
      tunnelHost,
    });
  }

  if (!stillWanted()) {
    return failed('the dev server stopped before a session was started', { tunnelHost, openUrl });
  }

  const app = buildId ? ({ expoGo: false, buildId } as const) : ({ expoGo: true } as const);
  const args = buildSessionStartArgs({
    platform,
    app,
    openUrl,
    name: options.sessionName ?? `${path.basename(projectRoot)} — agent-cli dev`,
  });
  event('open_app_eas_session_start', {
    platform,
    app: options.expoGo ? 'expo-go' : 'dev-build',
    buildId,
  });
  Log.progress(
    `Starting an EAS Simulator session (${platform}) with ${
      options.expoGo ? 'the Expo Go this SDK ships' : `build ${buildId}`
    } — a few minutes, nothing is stuck. ${
      options.keepSession
        ? `The session bills until "${PROGRAM_PREFIX} dev:stop --eas".`
        : 'This run will stop the session afterwards.'
    }`
  );
  const result = await spawnCaptureAsync(easCli.command, easCliArgs(easCli, args), {
    cwd: projectRoot,
    timeoutMs: options.waits?.sessionStartMs ?? EAS_SESSION_START_TIMEOUT_MS,
  });
  const output = `${result.stdout}\n${result.stderr}`;
  const sessionId = readSessionId(output);
  const sessionUrl = readSessionUrl(output);
  if (result.spawnError) {
    return failed(`"${easCliLabel(easCli)} ${args[0]}" could not be run (${result.spawnError})`, {
      tunnelHost,
      openUrl,
    });
  }
  if (result.exitCode !== 0) {
    return failed(
      `${easFailureReason(result, `${easCliLabel(easCli)} ${args.join(' ')}`)}${
        sessionId
          ? ` — the session ${sessionId} was created before it failed and may be billing; "${cloudStopCommand(sessionId)}" ends it`
          : ''
      }`,
      {
        tunnelHost,
        openUrl,
        sessionId,
        sessionUrl,
        app: sessionApp,
        started: sessionId != null,
      }
    );
  }
  return {
    ok: true,
    sessionId,
    started: true,
    tunnelHost,
    openUrl,
    sessionUrl,
    app: sessionApp,
    reason: null,
  };
}

export async function resolveEasOpenUrlAsync(
  projectRoot: string,
  options: EnsureEasSessionOptions,
  tunnelHost: string
): Promise<string> {
  const resolved = await resolveRouteUrlAsync(projectRoot, {
    route: '/',
    platform: options.platform,
    devServerUrl: options.devServerUrl,
    devServerUrlSource: 'discovered',
    tunnelHost,
    routeCheck: false,
    command: 'navigate',
    cloud: 'required',
  });
  const target = options.expoGo ? 'expo-go' : 'dev-build';
  const connect = resolved.connect.find((entry) => entry.target === target);
  if (!connect) {
    throw new Error(
      `no URL to point ${options.expoGo ? 'Expo Go' : 'the development build'} at this dev server could be built — ${resolved.resolution}`
    );
  }
  // A full URL bypasses openRoute's host check, so refuse any host but the tunnel.
  const serverUrl = options.expoGo
    ? connect.url
    : new URL(connect.url).searchParams.get('__expo_url');
  if (!serverUrl || new URL(serverUrl).host !== tunnelHost) {
    throw new Error('the connection URL does not point at the current tunnel');
  }
  return connect.url;
}

export async function waitForTunnelHostAsync(
  options: EnsureEasSessionOptions,
  stillWanted: () => boolean
): Promise<string | null> {
  const deadline = Date.now() + (options.waits?.tunnelMs ?? EAS_TUNNEL_WAIT_MS);
  let announced = false;
  while (stillWanted()) {
    const advertised = await fetchAdvertisedUrlAsync(options.devServerUrl, {
      platform: options.platform,
    });
    if (advertised?.hostType === 'tunnel') {
      return advertised.host;
    }
    if (Date.now() >= deadline) {
      return null;
    }
    if (!announced) {
      announced = true;
      Log.progress(
        'Waiting for the dev server’s tunnel, which the EAS Simulator session opens the app through.'
      );
    }
    await new Promise((resolve) => setTimeout(resolve, TUNNEL_POLL_MS));
  }
  return null;
}
