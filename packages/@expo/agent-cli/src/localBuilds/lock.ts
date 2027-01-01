import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout } from 'node:timers/promises';

import { isProcessRunning } from '../dev/processLiveness';
import { EXIT_OUTCOME_TIMEOUT } from '../exitCodes';
import { CommandError } from '../utils/errors';
import { getAgentCliHomeDirectory } from '../utils/expoHome';
import { tryPidLock } from '../utils/pidLock';
import type { LocalBuildKey } from './store';

export type ReleaseBuildLock = () => void;

export function buildStoreDirectory(): string {
  return path.join(getAgentCliHomeDirectory(), 'local-builds-v1');
}

export function tryBuildLock(key: LocalBuildKey, deadline?: number): ReleaseBuildLock | null {
  return tryStoreLock(`${key}.lock`, deadline);
}

export function tryBuildPruneLock(): ReleaseBuildLock | null {
  return tryStoreLock('.prune.lock');
}

function tryStoreLock(name: string, deadline = Infinity): ReleaseBuildLock | null {
  const root = buildStoreDirectory();
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  ownStart ??= processIdentity(process.pid) ?? '';
  return tryPidLock(path.join(root, name), {
    marker: `${process.pid}-.lock-${randomBytes(4).toString('hex')}`,
    contents: ownStart,
    isHolderGone: ({ pid, marker }) => ownerGone(pid, marker, deadline),
  });
}

// A PID can outlive its owner in a leftover marker. Compare process identities, not
// elapsed lock age: a live native build may legitimately take hours.
function processStart(pid: number, deadline = Infinity): number | undefined {
  const windows = process.platform === 'win32';
  // A Windows owner can identify itself without starting PowerShell. A peer
  // compares against the OS creation time, which precedes Node initialization.
  if (windows && pid === process.pid) return Math.floor(performance.timeOrigin);
  // Cold PowerShell startup can take several seconds on a busy Windows host.
  // Never pass zero to spawnSync: that would disable its timeout.
  const timeout = windows ? Math.min(10_000, deadline - Date.now()) : 2000;
  if (timeout <= 0) return undefined;
  const { stdout, status } = spawnSync(
    windows ? 'powershell.exe' : 'ps',
    windows
      ? [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `([DateTimeOffset](Get-Process -Id ${pid}).StartTime).ToUnixTimeMilliseconds()`,
        ]
      : ['-p', String(pid), '-o', 'lstart='],
    {
      encoding: 'utf8',
      timeout,
      windowsHide: true,
      env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
    }
  );
  if (status !== 0 || !stdout?.trim()) return undefined;
  const start = windows ? Number(stdout.trim()) : Date.parse(stdout.trim() + ' UTC');
  return Number.isFinite(start) ? start : undefined;
}

// Linux derives wall-clock process start times from the boot time, which can
// change under clock corrections. Boot ID and kernel start ticks stay stable.
function processIdentity(pid: number, deadline?: number): string | undefined {
  if (process.platform !== 'linux') return processStart(pid, deadline)?.toString();
  try {
    const boot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    // Field 2 (comm) can itself contain spaces and closing parentheses.
    const ticks = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    if (boot && ticks && /^\d+$/.test(ticks)) return `linux:${boot}:${ticks}`;
  } catch {
    // Restricted procfs. Fall back to the PID liveness check.
  }
  return undefined;
}

const START_TIME_TOLERANCE_MS = 2000;
let ownStart: string | undefined;
let checkedWindowsOwner: { marker: string; until: number } | undefined;
function ownerGone(pid: number, marker: string, deadline: number): boolean {
  if (!isProcessRunning(pid)) return true;
  // Avoid launching PowerShell on every poll. Recheck periodically in case
  // the owner dies and its PID is reused during a long wait.
  if (checkedWindowsOwner?.marker === marker && performance.now() < checkedWindowsOwner.until)
    return false;
  const saved = fs.readFileSync(marker, 'utf8');
  const recorded = saved === '' ? fs.statSync(marker).mtimeMs : Number(saved);
  if (process.platform === 'win32' && pid !== process.pid) {
    // No existing process can have started after this threshold yet.
    if (Date.now() <= recorded + START_TIME_TOLERANCE_MS || Date.now() >= deadline) return false;
    checkedWindowsOwner = { marker, until: performance.now() + 30_000 };
  }
  const current = pid === process.pid ? ownStart : processIdentity(pid, deadline);
  if (current === undefined) return false;
  if (saved.startsWith('linux:')) return current.startsWith('linux:') && current !== saved;
  // Older markers have no identity. Only reclaim a marker clearly older than
  // the current process. Allow for timestamp rounding on both sides.
  const start = current.startsWith('linux:') ? processStart(pid) : Number(current);
  return start !== undefined && start > recorded + START_TIME_TOLERANCE_MS;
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
    const release = tryBuildLock(key, deadline);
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
