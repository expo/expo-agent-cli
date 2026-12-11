import fs from 'node:fs';
import path from 'node:path';
import { setTimeout } from 'node:timers/promises';

import { isProcessRunning } from '../dev/processLiveness';
import { EXIT_OUTCOME_TIMEOUT } from '../exitCodes';
import { CommandError } from '../utils/errors';
import { buildStoreDirectory, type LocalBuildKey } from './store';

export type ReleaseBuildLock = () => void;

function removeMarker(lock: string, marker: string): void {
  fs.rmSync(path.join(lock, marker), { force: true });
  try {
    fs.rmdirSync(lock);
  } catch (error) {
    if (!hasCode(error, 'ENOENT', 'ENOTEMPTY', 'EEXIST')) throw error;
  }
}

function hasCode(error: unknown, ...codes: string[]): boolean {
  return error instanceof Error && 'code' in error && codes.some((code) => error.code === code);
}

export function tryBuildLock(key: LocalBuildKey): ReleaseBuildLock | null {
  const root = buildStoreDirectory();
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const lock = path.join(root, `${key}.lock`);
  const staged = fs.mkdtempSync(path.join(root, '.lock-'));
  const marker = `${process.pid}-${path.basename(staged)}`;
  try {
    fs.writeFileSync(path.join(staged, marker), '');
    try {
      fs.renameSync(staged, lock);
    } catch (error) {
      if (!hasCode(error, 'ENOTEMPTY', 'EEXIST', 'EPERM', 'EACCES')) throw error;
      removeDeadOwner(lock);
      return null;
    }
  } finally {
    fs.rmSync(staged, { recursive: true, force: true });
  }
  return () => removeMarker(lock, marker);
}

function removeDeadOwner(lock: string): void {
  try {
    for (const owner of fs.readdirSync(lock)) {
      const pid = Number(/^(\d+)-\.lock-/.exec(owner)?.[1]);
      if (pid > 0 && !isProcessRunning(pid)) removeMarker(lock, owner);
    }
  } catch (error) {
    if (!hasCode(error, 'ENOENT')) throw error;
  }
}

export const SHARED_BUILD_WAIT_LINE =
  'Waiting for another worktree to finish this local development build.';
export const SHARED_BUILD_TIMEOUT_CODE = 'SHARED_BUILD_TIMEOUT';

export function sharedBuildTimeoutError(): CommandError {
  const error = new CommandError(
    SHARED_BUILD_TIMEOUT_CODE,
    'Still waiting for the local development build from another worktree. Run the same dev command again to follow it.'
  );
  error.exitCode = EXIT_OUTCOME_TIMEOUT;
  return error;
}

export async function acquireBuildLockAsync(
  key: LocalBuildKey,
  options: { timeoutMs: number; waiting?: () => void; signal?: AbortSignal }
): Promise<ReleaseBuildLock> {
  const deadline = Date.now() + options.timeoutMs;
  for (let waiting = false; ; waiting = true) {
    options.signal?.throwIfAborted();
    if (waiting && Date.now() >= deadline) throw sharedBuildTimeoutError();
    const release = tryBuildLock(key);
    if (release) return release;
    if (!waiting) options.waiting?.();
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw sharedBuildTimeoutError();
    try {
      await setTimeout(Math.min(250, remaining), undefined, { signal: options.signal });
    } catch (error) {
      options.signal?.throwIfAborted();
      throw error;
    }
  }
}
