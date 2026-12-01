// @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization

import { spawnSync } from 'child_process';

/**
 * Whether a pid names a process that exists, by signal `0`, which delivers nothing. `EPERM` is a
 * process of another user (`sudo`): reading it as gone would report a stop that did not happen.
 * Node emulates signal `0` on Windows with the same answers.
 */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return (error as NodeJS.ErrnoException | undefined)?.code === 'EPERM';
  }
}

/**
 * Whether a pid is alive and not a zombie: `kill -0` succeeds for a killed process its parent has
 * not reaped. Asks `ps`, so use it only for a pid that should be gone.
 */
export function isProcessRunning(pid: number): boolean {
  if (!isProcessAlive(pid)) return false;
  if (process.platform === 'win32') return true;
  try {
    const { stdout } = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], {
      encoding: 'utf8',
      timeout: 2000,
    });
    return !stdout?.trim().startsWith('Z');
  } catch {
    return true;
  }
}
