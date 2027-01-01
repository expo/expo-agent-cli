// @ref llp/0004-smart-start-and-project-state.rfc.md §A busy port
// Which worktree has which dev server port: one file for the machine, written under the device
// registry's lock, so two runs that start at the same time cannot pick one port.

import fs from 'fs';
import path from 'path';

import { isStale } from '../deviceBinding/lease';
import { ownBindingFiles } from '../deviceBinding/records';
import { digestForRoot, readBindingFile, withRegistryLockAsync } from '../deviceBinding/registry';
import { WRITE_LOCK_WAIT_MS } from '../deviceBinding/release';
import { defaultTools } from '../deviceBinding/tools';
import { lockAddressFor } from '../devLock/address';
import { probeDevServerLockAsync } from '../devLock/client';
import { Log } from '../log';
import { writeFileAtomicSync } from '../utils/atomicWrite';
import { canonicalizeExistingPath } from '../utils/dir';
import { getAgentCliHomeDirectory } from '../utils/expoHome';
import { findFreePortAsync } from './portCollision';

/** Port to the project root of the run that took it last. */
type PortOwners = Record<string, string>;

/** The first port from `from` that binds and that no other worktree has, or null. */
export async function findOpenPortAsync(projectRoot: string, from: number): Promise<number | null> {
  for (let start = from; ;) {
    const port = await findFreePortAsync(start);
    if (port == null || (await otherOwnerAsync(projectRoot, port)) == null) return port;
    start = port + 1;
  }
}

/** {@link findOpenPortAsync}, and record the port as this worktree's. */
export async function takeOpenPortAsync(projectRoot: string, from: number): Promise<number | null> {
  const taken = await tryRecordAsync(async () => {
    const port = await findOpenPortAsync(projectRoot, from);
    if (port != null) writeOwner(projectRoot, port);
    return port;
  });
  return taken ?? (await findOpenPortAsync(projectRoot, from));
}

/**
 * Record a port this run did not search for: a named `--port`, or the one of a killed run. False
 * when the run of another worktree has it, which can record it until this one has the lock.
 */
export async function takePortAsync(projectRoot: string, port: number): Promise<boolean> {
  const taken = await tryRecordAsync(async () => {
    if ((await otherOwnerAsync(projectRoot, port, { runOnly: true })) != null) return false;
    writeOwner(projectRoot, port);
    return true;
  });
  return taken ?? true;
}

/**
 * The other worktree that has `port`: its `dev` run has it, also while that run builds and does not
 * listen yet, or, without `runOnly`, the worktree keeps a device.
 */
export async function otherOwnerAsync(
  projectRoot: string,
  port: number,
  { runOnly = false } = {}
): Promise<string | null> {
  const owner = readOwners()[port];
  if (owner == null || isSameRoot(owner, projectRoot)) return null;
  return (!runOnly && keepsDevice(owner)) || (await hasRunOnPortAsync(owner, port)) ? owner : null;
}

/** Null when nothing was recorded. That only lets another worktree pick the port, so a run goes on. */
async function tryRecordAsync<T>(record: () => Promise<T>): Promise<T | null> {
  try {
    return await withRegistryLockAsync(record, {
      waitMs: WRITE_LOCK_WAIT_MS,
      tools: defaultTools(),
    });
  } catch (error: unknown) {
    const why = error instanceof Error ? error.message.split('\n', 1)[0] : String(error);
    Log.warn(`The dev server's port was not recorded, so another worktree can pick it: ${why}`);
    return null;
  }
}

/** Whether the worktree keeps a local device, which can still show its app. */
function keepsDevice(root: string): boolean {
  const now = new Date();
  return ownBindingFiles(root).some(({ backend, file }) => {
    if (backend === 'cloud') return false;
    const read = readBindingFile(file);
    return read.kind === 'binding' && !isStale(read.binding, now);
  });
}

/** A run that still plans names no port: it is the one that wrote the record. */
async function hasRunOnPortAsync(root: string, port: number): Promise<boolean> {
  const run = await probeDevServerLockAsync(lockAddressFor(root).address);
  return run.status === 'named' ? run.info.port === port : run.status !== 'gone';
}

function isSameRoot(a: string, b: string): boolean {
  return digestForRoot(a) === digestForRoot(b);
}

function ownersPath(): string {
  return path.join(getAgentCliHomeDirectory(), 'dev-ports.json');
}

function readOwners(): PortOwners {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(ownersPath(), 'utf8'));
    return parsed != null && typeof parsed === 'object'
      ? Object.fromEntries(Object.entries(parsed).filter(([, root]) => typeof root === 'string'))
      : {};
  } catch {
    return {};
  }
}

/**
 * Only for a caller under the lock. A worktree that keeps a device also keeps its earlier ports: the
 * app on that device can still use one of them.
 */
function writeOwner(projectRoot: string, port: number): void {
  const keepsEarlier = keepsDevice(projectRoot);
  const kept = Object.entries(readOwners()).filter(
    ([, root]) => keepsEarlier || !isSameRoot(root, projectRoot)
  );
  const owners: PortOwners = {
    ...Object.fromEntries(kept),
    [port]: canonicalizeExistingPath(projectRoot),
  };
  writeFileAtomicSync(ownersPath(), `${JSON.stringify(owners, null, 2)}\n`);
}
