// @ref llp/0035-one-device-per-worktree.rfc.md §Preserved sessions
// The app an EAS session was started with, and whether the project changed since.

import { readCloudBindings } from '../deviceBinding/cloud';
import type { SessionApp } from '../deviceBinding/types';
import type { DevServerLockInfo } from '../devLock';
import { sessionRebuildNeed } from '../plan/rebuildNeed';
import { rerunDevCommand } from '../plan/rerun';
import type { NativePlatform } from '../plan/types';
import { generateFingerprintAsync } from '../project/fingerprint';
import type { EnsureEasSessionOptions } from './easSession';
import type { DevOptions } from './resolveOptions';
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

/** The bound session, when the project changed since the session installed its app. */
export async function staleSessionAsync(
  projectRoot: string,
  options: DevOptions,
  lock: DevServerLockInfo,
  platform: NativePlatform,
  expoGo: boolean
): Promise<EnsureEasSessionOptions['staleSession']> {
  const session = readCloudBindings(projectRoot).bindings.find(
    ({ device }) => device.platform === platform
  )?.device;
  if (!session?.app) return null;
  const { hash } = await generateFingerprintAsync(projectRoot, {
    platform,
    cache: options.fingerprintCache,
  });
  const rebuild = sessionRebuildNeed(session.app, { expoGo, fingerprint: hash });
  if (rebuild === 'none') return null;
  return {
    id: session.id,
    refusal: devServerRunningError({ lock, phase: 'serving', rebuild }, platform, {
      eas: true,
      devCommand: rerunDevCommand(platform, options.callerArgv),
    }),
  };
}
