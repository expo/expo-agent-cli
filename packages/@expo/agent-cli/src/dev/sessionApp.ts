// @ref llp/0035-one-device-per-worktree.rfc.md §Preserved sessions
// The app an EAS session was started with, and whether a run can still use it.

import { isLive, probeCloudSessionAsync } from '../device/cloudSimulator';
import { claimable, readCloudBindings } from '../deviceBinding/cloud';
import type { SessionApp } from '../deviceBinding/types';
import type { DevServerLockInfo } from '../devLock';
import { EXIT_OUTCOME_FAILED } from '../exitCodes';
import { resolveLaunchTargetAsync } from '../plan/launchTarget';
import { sessionRebuildNeed } from '../plan/rebuildNeed';
import { rerunDevCommand } from '../plan/rerun';
import type { NativePlatform, RebuildNeed } from '../plan/types';
import { generateFingerprintAsync } from '../project/fingerprint';
import { CommandError } from '../utils/errors';
import type { EnsureEasSessionOptions } from './easSession';
import { easOpenPlatform, type DevOptions } from './resolveOptions';
import { devServerRunningError } from './runningDevServer';
import { runningRow } from './runPhase';

/** The app that a new session starts with. Undefined when its project could not be hashed. */
export async function sessionAppAsync(
  projectRoot: string,
  {
    platform,
    expoGo,
    buildId,
    buildFingerprint,
    fingerprintCache,
  }: Pick<
    EnsureEasSessionOptions,
    'platform' | 'expoGo' | 'buildId' | 'buildFingerprint' | 'fingerprintCache'
  >
): Promise<SessionApp | undefined> {
  if (expoGo) return 'expo-go';
  // Without a build id, the session installs a build that was looked up for the project of now.
  const fingerprint =
    buildId != null && buildFingerprint !== undefined
      ? buildFingerprint
      : (await generateFingerprintAsync(projectRoot, { platform, cache: fingerprintCache })).hash;
  return fingerprint ? { fingerprint } : undefined;
}

/** What a run needs from the app on its session. */
export interface SessionAppNeed {
  platform: NativePlatform;
  /** Null when the run did not resolve its target. */
  expoGo: boolean | null;
  fingerprintCache?: boolean;
}

/** What the recorded app needs. `none` when no app is recorded, because the session cannot say. */
async function sessionNeedAsync(
  projectRoot: string,
  app: SessionApp | undefined,
  { platform, expoGo, fingerprintCache }: SessionAppNeed
): Promise<RebuildNeed> {
  if (!app) return 'none';
  const fingerprint =
    app === 'expo-go' || expoGo
      ? null
      : (await generateFingerprintAsync(projectRoot, { platform, cache: fingerprintCache })).hash;
  return sessionRebuildNeed(app, { expoGo, fingerprint });
}

/**
 * The id of the bound session when a run would reuse it and its recorded app does not match the
 * project, or null. EAS is asked only about a session with such an app.
 */
export async function staleLiveSessionIdAsync(
  projectRoot: string,
  need: SessionAppNeed
): Promise<string | null> {
  const { platform } = need;
  const session = boundSession(projectRoot, platform);
  if (!session || (await sessionNeedAsync(projectRoot, session.app, need)) === 'none') return null;
  const { id } = session;
  // An ended session is replaced, not reused. An answer that EAS did not give proves no end.
  const probe = await probeCloudSessionAsync({ projectRoot, platform, boundIds: [id] });
  const reused = isLive(probe) ? probe.session.id === id : probe.state === 'unknown';
  return reused ? id : null;
}

/**
 * What `dev --eas --plan` beside a dev server needs, by the checks of a detached run in the same
 * state. Null when no session is up: a new one needs a build, so the plan decides.
 *
 * @throws {Error} with the reason, when the session could not be read.
 */
export async function readPlanSessionNeedAsync(
  projectRoot: string,
  options: DevOptions,
  lock: DevServerLockInfo,
  expoGo: boolean
): Promise<RebuildNeed | null> {
  // A run that opens nothing reuses the server.
  const platform = easOpenPlatform(options);
  if (!platform) return 'none';
  const { bindings, unreadable } = readCloudBindings(projectRoot);
  const broken = unreadable.find((file) => file.platform === platform);
  if (broken) throw new Error(`the EAS binding at ${broken.path} cannot be read`);
  const probe = await probeCloudSessionAsync({
    projectRoot,
    platform,
    boundIds: claimable(bindings, platform, new Date()).map(({ device }) => device.id),
  });
  if (probe.state === 'unknown' || probe.state === 'unavailable') throw new Error(probe.reason);
  if (probe.state === 'none' || probe.state === 'inactive') {
    // The server's own run still starts its session, and a restart would end that start.
    return lock.easPlatform != null && !lock.easOpenFinished ? 'none' : null;
  }
  if (probe.state !== 'active') return 'none';
  const bound = boundSession(projectRoot, platform);
  if (bound?.id !== probe.session.id) return 'none';
  const { fingerprintCache } = options;
  return sessionNeedAsync(projectRoot, bound.app, { platform, expoGo, fingerprintCache });
}

/**
 * Refuse a session whose app this `dev` cannot use. Each path that reuses a session calls this
 * before it does any work. `lock` is the dev server that the run found.
 */
export async function assertSessionAppAsync(
  projectRoot: string,
  options: DevOptions,
  { expoGo, lock }: Pick<SessionAppNeed, 'expoGo'> & { lock: DevServerLockInfo | null }
): Promise<void> {
  const platform = easOpenPlatform(options);
  if (!platform) return;
  const { fingerprintCache, callerArgv } = options;
  const id = await staleLiveSessionIdAsync(projectRoot, {
    platform,
    expoGo: expoGo ?? (await wantsExpoGoAsync(projectRoot, platform, options)),
    fingerprintCache,
  });
  if (id == null) return;
  const devCommand = rerunDevCommand(platform, callerArgv);
  throw lock
    ? devServerRunningError({ lock, phase: 'serving', rebuild: 'proven' }, platform, {
        eas: true,
        devCommand,
      })
    : keptSessionError(id, platform, devCommand);
}

/**
 * For a run with no plan of its own. A build that no longer fits has another fingerprint, so only a
 * session with Expo Go needs the plan.
 */
async function wantsExpoGoAsync(
  projectRoot: string,
  platform: NativePlatform,
  { runTarget }: DevOptions
): Promise<boolean | null> {
  if (boundSession(projectRoot, platform)?.app !== 'expo-go') return null;
  const target = await resolveLaunchTargetAsync(projectRoot, platform, 'required', runTarget);
  return target.installWithKind == null ? null : target.installWithKind === 'expo-go';
}

function boundSession(projectRoot: string, platform: NativePlatform) {
  return readCloudBindings(projectRoot).bindings.find(({ device }) => device.platform === platform)
    ?.device;
}

function keptSessionError(
  sessionId: string,
  platform: NativePlatform,
  devCommand: string
): CommandError {
  const row = runningRow({ phase: 'serving', rebuild: 'proven' }, devCommand, {
    eas: true,
    hasLog: true,
  });
  const error = new CommandError(
    'DEVICE_UNAVAILABLE',
    [
      `The app on EAS Simulator session ${sessionId} does not match this project, so nothing was started.`,
      `Why: ${row.why({ port: 0 })}`,
      `How: ${row.how({ smoke: '', navigate: '' })}`,
    ].join('\n')
  );
  error.suggestedCommand = row.command ?? undefined;
  error.exitCode = EXIT_OUTCOME_FAILED;
  error.data = { reason: 'stale-session-app', sessionId, platform };
  return error;
}
