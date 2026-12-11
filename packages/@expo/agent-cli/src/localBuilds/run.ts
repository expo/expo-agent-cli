import { runAdbAsync } from '../device/adb';
import type { BoundDevice } from '../deviceBinding/types';
import { Log } from '../log';
import { clearFingerprintMemo, generateFingerprintAsync } from '../project/fingerprint';
import { env } from '../utils/env';
import { EXIT_OUTCOME_TIMEOUT } from '../exitCodes';
import { CommandError } from '../utils/errors';
import { spawnCaptureAsync } from '../utils/spawnCapture';
import { acquireBuildLockAsync, SHARED_BUILD_WAIT_LINE, tryBuildLock } from './lock';
import { installedBuildPath, storedAndroidInstallArgs } from './plan';
import { findBuildAsync, pruneBuildStore, publishBuildAsync, type LocalBuildKey } from './store';

export async function openSharedBuildAsync(key: LocalBuildKey, signal: AbortSignal) {
  try {
    const release = await acquireBuildLockAsync(key, {
      timeoutMs: env.AGENT_CLI_DETACH_BUILD_TIMEOUT_MS,
      signal,
      waiting: () => Log.progress(SHARED_BUILD_WAIT_LINE),
    });
    try {
      const artifact = await findBuildAsync(key);
      signal.throwIfAborted();
      return { artifact, release };
    } catch (error) {
      release();
      throw error;
    }
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof CommandError) throw error;
    Log.warn('The shared local development build store is unavailable. Building locally.');
    return null;
  }
}

export async function confirmSharedBuildFingerprintAsync(
  projectRoot: string,
  expected: string | null
): Promise<void> {
  clearFingerprintMemo(projectRoot);
  const { hash } = await generateFingerprintAsync(projectRoot, { cache: false });
  if (hash === expected) return;
  const error = new CommandError(
    'SHARED_BUILD_FINGERPRINT_CHANGED',
    'The native fingerprint could not be confirmed before installing the stored build. Run the same dev command again to resolve the current fingerprint.'
  );
  error.exitCode = EXIT_OUTCOME_TIMEOUT;
  throw error;
}

export async function installSharedBuildAsync(
  device: Exclude<BoundDevice, { backend: 'cloud' }>,
  artifact: string
): Promise<boolean> {
  const timeoutMs = 120_000;
  const result =
    device.backend === 'local-ios'
      ? await spawnCaptureAsync('xcrun', ['simctl', 'install', device.udid, artifact], {
          timeoutMs,
        })
      : await runAdbAsync(storedAndroidInstallArgs(device.serial, artifact), { timeoutMs });
  if (result.exitCode === 0) return true;
  Log.warn('The stored development build could not be installed. Building locally.');
  return false;
}

export async function saveSharedBuildAsync(
  projectRoot: string,
  platform: 'ios' | 'android',
  hash: string | null,
  key: LocalBuildKey,
  output: string
): Promise<void> {
  const source = installedBuildPath(output, platform);
  if (!source) return;
  try {
    // Prebuild, dependency installation or an edit during the run can move the fingerprint.
    // Publishing under the input hash would tell other worktrees the wrong binary matches.
    clearFingerprintMemo(projectRoot);
    const current = await generateFingerprintAsync(projectRoot, { cache: false });
    if (current.hash !== hash) return;
    await publishBuildAsync(key, source);
  } catch {
    Log.warn('The development build installed successfully but could not be saved for reuse.');
  }
}

export function pruneSharedBuilds(): void {
  try {
    pruneBuildStore(tryBuildLock);
  } catch {
    Log.warn('The shared local development build store could not be pruned.');
  }
}
