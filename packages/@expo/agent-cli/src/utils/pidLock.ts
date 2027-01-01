// @ref llp/0035-one-device-per-worktree.rfc.md §Lock
// A lock between processes that a crashed holder cannot keep: a directory whose one marker file names
// the pid of the holder. The only way in is the rename of a complete directory onto the lock name. A
// lock with no marker is free, so the delete of an old lock directory does not have to work.

import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface PidLockHolder {
  pid: number;
  /** The path of the marker file. */
  marker: string;
}

/** The names that released CLI versions write: `pid-<pid>-<nonce>` and `<pid>-<nonce>`. */
const MARKER = /^(?:pid-)?(\d+)-/;

/**
 * Take `lock` when it is free or its holder is gone. Null: another process has it, so try again later.
 * The directory of `lock` must exist.
 *
 * @param prefix the start of the marker name. {@link MARKER} must find the pid in it.
 * @throws when this process cannot write the lock. A wait does not help then.
 */
export function tryPidLock(
  lock: string,
  {
    prefix,
    contents = '',
    isHolderGone,
  }: { prefix: string; contents?: string; isHolderGone: (holder: PidLockHolder) => boolean }
): (() => void) | null {
  const nonce = randomBytes(4).toString('hex');
  const marker = prefix + nonce;
  const staged = path.join(path.dirname(lock), `.lock-${nonce}`);
  // Not `mkdtemp`, which hides the marker from other users: a `sudo` run shares the home of its user.
  fs.mkdirSync(staged);
  try {
    fs.writeFileSync(path.join(staged, marker), contents);
    if (!renameTo(lock, staged)) {
      removeAbandoned(lock, isHolderGone);
      if (!renameTo(lock, staged)) return null;
    }
  } finally {
    fs.rmSync(staged, { recursive: true, force: true });
  }
  return () => {
    fs.rmSync(path.join(lock, marker), { force: true });
    removeEmpty(lock);
  };
}

/** The process that the marker in `lock` names, or null when there is no marker. */
export function pidLockHolder(lock: string): PidLockHolder | null {
  for (const name of onSharedPath(() => fs.readdirSync(lock)) ?? []) {
    const pid = MARKER.exec(name)?.[1];
    if (pid) return { pid: Number(pid), marker: path.join(lock, name) };
  }
  return null;
}

function renameTo(lock: string, staged: string): boolean {
  try {
    fs.renameSync(staged, lock);
    return true;
  } catch {
    return false;
  }
}

function removeAbandoned(lock: string, isHolderGone: (holder: PidLockHolder) => boolean): void {
  const holder = pidLockHolder(lock);
  if (holder) {
    if (!onSharedPath(() => isHolderGone(holder))) return;
    onSharedPath(() => fs.unlinkSync(holder.marker));
  }
  removeEmpty(lock);
}

/** `rmdir` never removes a directory with a marker, so it cannot remove the lock of a new holder. */
function removeEmpty(lock: string): void {
  try {
    fs.rmdirSync(lock);
  } catch {
    // The next take removes it.
  }
}

/**
 * Another process can delete a path in the lock before `call` gets to it. Windows then also refuses
 * `call` with EPERM or EBUSY while that delete runs. Each other refusal is real, such as a marker
 * that another user owns.
 */
function onSharedPath<T>(call: () => T): T | undefined {
  try {
    return call();
  } catch (error: unknown) {
    if (process.platform === 'win32' || (error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}
