// @ref llp/0035-one-device-per-worktree.rfc.md §Records
// @ref llp/0035-one-device-per-worktree.rfc.md §Lock
// The registry directory, its binding files, and the one machine-wide lock every write runs under.

import { randomBytes } from 'crypto';
import fs from 'fs';
import path from 'path';

import { writeFileAtomicSync } from '../utils/atomicWrite';
import { digestOf } from '../devLock/address';
import { canonicalizeExistingPath } from '../utils/dir';
import { getAgentCliHomeDirectory, getAllExpoHomeDirectories } from '../utils/expoHome';
import { pidLockHolder, tryPidLock, type PidLockHolder } from '../utils/pidLock';
import { registryLockedError } from './errors';
import { event } from './events';
import { commandOf } from './tools';
import {
  parseBinding,
  type Binding,
  type BindingBackend,
  type DevicePlatform,
  type DeviceTools,
} from './types';

const LOCK_POLL_MS = 100;
const LOCK_NAME = '.lock';

export function registryDirectory(): string {
  return path.join(getAgentCliHomeDirectory(), 'bindings');
}

export function digestForRoot(projectRoot: string): string {
  return digestOf(canonicalizeExistingPath(projectRoot));
}

export function bindingPathFor(
  projectRoot: string,
  platform: DevicePlatform,
  backend: BindingBackend
): string {
  return path.join(
    registryDirectory(),
    `${digestForRoot(projectRoot)}-${platform}-${backend}.json`
  );
}

/** The registry of each Expo home. All of them bind the simulators of one machine. */
export function allRegistryDirectories(): string[] {
  return getAllExpoHomeDirectories().map((home) => path.join(home, 'agent-cli', 'bindings'));
}

/**
 * Every binding file of one platform and backend, of every worktree. With `strict`, a directory
 * that exists and cannot be listed throws, for a caller that reads "no file" as "no binding".
 */
export function listBindingFiles(
  platform: DevicePlatform,
  backend: BindingBackend,
  { directory = registryDirectory(), strict = false } = {}
): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(directory);
  } catch (error: unknown) {
    if (strict && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return [];
  }
  const suffix = `-${platform}-${backend}.json`;
  return names.filter((name) => name.endsWith(suffix)).map((name) => path.join(directory, name));
}

export type BindingRead =
  | { kind: 'none' }
  | { kind: 'unreadable' }
  | { kind: 'binding'; binding: Binding };

export function readBindingFile(file: string): BindingRead {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { kind: 'none' };
    }
    return { kind: 'unreadable' };
  }
  try {
    const binding = parseBinding(JSON.parse(text));
    return binding ? { kind: 'binding', binding } : { kind: 'unreadable' };
  } catch {
    return { kind: 'unreadable' };
  }
}

/** Only for a caller under the lock. */
export function writeBindingFile(file: string, binding: Binding): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileAtomicSync(file, `${JSON.stringify(binding, null, 2)}\n`);
}

/** Only for a caller under the lock. */
export function removeBindingFile(file: string): void {
  fs.rmSync(file, { force: true });
}

/** Run `work` while this process holds the registry lock. No nesting. */
export async function withRegistryLockAsync<T>(
  work: () => Promise<T>,
  { waitMs, tools }: { waitMs: number; tools: Pick<DeviceTools, 'isPidAlive'> }
): Promise<T> {
  const release = await takeRegistryLockAsync(waitMs, tools);
  try {
    return await work();
  } finally {
    release();
  }
}

async function takeRegistryLockAsync(
  waitMs: number,
  tools: Pick<DeviceTools, 'isPidAlive'>
): Promise<() => void> {
  const directory = registryDirectory();
  const lock = path.join(directory, LOCK_NAME);
  const isHolderGone = ({ pid }: PidLockHolder) => {
    if (tools.isPidAlive(pid)) return false;
    event('device_registry_lock_removed', { lock, pid });
    return true;
  };
  const deadline = Date.now() + waitMs;
  fs.mkdirSync(directory, { recursive: true });
  for (;;) {
    const marker = `pid-${process.pid}-${randomBytes(4).toString('hex')}`;
    const release = tryPidLock(lock, { marker, isHolderGone });
    if (release) return release;
    if (Date.now() >= deadline) throw registryLockedError(describeLock(lock));
    await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_MS));
  }
}

function describeLock(lock: string): {
  pid: number | null;
  ageMs: number | null;
  command: string | null;
} {
  const holder = pidLockHolder(lock);
  if (holder == null) {
    return { pid: null, ageMs: null, command: null };
  }
  let ageMs: number | null = null;
  try {
    ageMs = Date.now() - fs.statSync(holder.marker).mtimeMs;
  } catch {
    // The holder gave up between the two reads.
  }
  return { pid: holder.pid, ageMs, command: commandOf(holder.pid) || null };
}
