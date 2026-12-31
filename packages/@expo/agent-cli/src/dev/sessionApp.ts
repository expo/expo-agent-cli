// @ref llp/0035-one-device-per-worktree.rfc.md §Preserved sessions
// The app an EAS session was started with, and whether the project changed since.

import { probeCloudSessionAsync } from '../device/cloudSimulator';
import { claimable, readCloudBindings } from '../deviceBinding/cloud';
import type { SessionApp } from '../deviceBinding/types';
import type { DevServerLockInfo } from '../devLock';
import { sessionRebuildNeed } from '../plan/rebuildNeed';
import { rerunDevCommand } from '../plan/rerun';
import type { NativePlatform, RebuildNeed } from '../plan/types';
import { generateFingerprintAsync } from '../project/fingerprint';
import type { EnsureEasSessionOptions } from './easSession';
import { easOpenPlatform, type DevOptions } from './resolveOptions';
import { devServerRunningError } from './runningDevServer';

export async function sessionAppAsync(
  projectRoot: string,
  { platform, expoGo, buildFingerprint, fingerprintCache }: EnsureEasSessionOptions
): Promise<SessionApp | undefined> {
  if (expoGo) return 'expo-go';
  const fingerprint =
    buildFingerprint ??
    (await generateFingerprintAsync(projectRoot, { platform, cache: fingerprintCache })).hash;
  return fingerprint ? { fingerprint } : undefined;
}

/** What the app of the bound session needs. Null when no app is recorded, so the session cannot say. */
async function readSessionNeedAsync(
  projectRoot: string,
  platform: NativePlatform,
  { expoGo, fingerprintCache }: { expoGo: boolean; fingerprintCache?: boolean }
): Promise<{ id: string; rebuild: RebuildNeed } | null> {
  const session = readCloudBindings(projectRoot).bindings.find(
    ({ device }) => device.platform === platform
  )?.device;
  if (!session?.app) return null;
  const { hash } = await generateFingerprintAsync(projectRoot, {
    platform,
    cache: fingerprintCache,
  });
  return {
    id: session.id,
    rebuild: sessionRebuildNeed(session.app, { expoGo, fingerprint: hash }),
  };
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
  const { fingerprintCache } = options;
  const session = await readSessionNeedAsync(projectRoot, platform, { expoGo, fingerprintCache });
  return session?.id === probe.session.id ? session.rebuild : 'none';
}

/** The bound session, when the project changed since the session installed its app. */
export async function staleSessionAsync(
  projectRoot: string,
  options: DevOptions,
  lock: DevServerLockInfo,
  platform: NativePlatform,
  expoGo: boolean
): Promise<EnsureEasSessionOptions['staleSession']> {
  const { fingerprintCache } = options;
  const session = await readSessionNeedAsync(projectRoot, platform, { expoGo, fingerprintCache });
  if (!session || session.rebuild === 'none') return null;
  const { id, rebuild } = session;
  return {
    id,
    refusal: devServerRunningError({ lock, phase: 'serving', rebuild }, platform, {
      eas: true,
      devCommand: rerunDevCommand(platform, options.callerArgv),
    }),
  };
}
