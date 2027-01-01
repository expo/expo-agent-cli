import { Log } from '../log';
import type { NativePlatform } from '../plan/types';
import { clearFingerprintMemo, generateFingerprintAsync } from '../project/fingerprint';
import { env } from '../utils/env';
import { EXIT_OUTCOME_TIMEOUT } from '../exitCodes';
import { CommandError } from '../utils/errors';
import { acquireBuildLockAsync, SHARED_BUILD_WAIT_LINE, tryBuildLock } from './lock';
import { installedBuildPath } from './plan';
import {
  buildKey,
  findBuildAsync,
  pruneBuildStore,
  publishBuildAsync,
  type LocalBuildKey,
} from './store';

export async function openSharedBuildAsync(
  key: LocalBuildKey,
  signal: AbortSignal,
  onWait: (waiting: boolean) => void
) {
  let waiting = false;
  try {
    const release = await acquireBuildLockAsync(key, {
      timeoutMs: env.AGENT_CLI_DETACH_BUILD_TIMEOUT_MS,
      signal,
      waiting: () => {
        waiting = true;
        onWait(true);
        Log.progress(SHARED_BUILD_WAIT_LINE);
      },
    });
    if (waiting) {
      onWait(false);
      waiting = false;
    }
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
    if (waiting) onWait(false);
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

/** `hash` is the project that the build compiled. `heldKey` is the key that this run has locked. */
export async function saveSharedBuildAsync(
  projectRoot: string,
  {
    platform,
    hash,
    heldKey,
  }: { platform: NativePlatform; hash: string | null; heldKey: LocalBuildKey },
  output: string
): Promise<void> {
  const source = installedBuildPath(output, platform);
  if (!source) {
    Log.progress('Build not shared because Expo CLI provided no artifact path in captured output.');
    return;
  }
  try {
    // An install of dependencies or an edit during the build can move the fingerprint.
    // Publishing under the input hash would tell other worktrees the wrong binary matches.
    clearFingerprintMemo(projectRoot);
    const current = await generateFingerprintAsync(projectRoot, { cache: false });
    const key = buildKey(platform, hash);
    if (!key || current.hash !== hash) {
      Log.progress(
        'Build not shared because the native fingerprint changed or could not be verified.'
      );
      return;
    }
    // Prebuild can write the app id, and then the build has another key than the one this run holds.
    const release = key === heldKey ? null : tryBuildLock(key);
    if (key !== heldKey && !release) return;
    try {
      await publishBuildAsync(key, source);
    } finally {
      release?.();
    }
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
