// @ref llp/0035-one-device-per-worktree.rfc.md §Retire
// The one way this CLI deletes a simulator. The record leaves the worktree's slot first and is
// removed last, so a failed or interrupted delete keeps the proof that the CLI made the simulator.
import fs from 'fs';
import path from 'path';

import { firstLine } from '../utils/text';
import { listSimulatorAsync, shutdownSimulatorAsync } from './ios';
import { isIdle } from './lease';
import {
  readBindingFile,
  registryDirectory,
  removeBindingFile,
  withRegistryLockAsync,
  WRITE_LOCK_WAIT_MS,
  writeBindingFile,
} from './registry';
import { deviceIdOf, deviceNameOf, type Binding, type DeviceTools } from './types';

/** Named by the udid, not by a worktree: every reap finds the record, and no worktree binds it. */
function retiredPathFor(binding: Binding): string {
  return path.join(registryDirectory(), `${deviceIdOf(binding.device)}-ios-local-ios.json`);
}

export function isRetired(file: string, binding: Binding): boolean {
  return file === retiredPathFor(binding);
}

/** Take a created simulator out of its worktree's slot. Only for a caller under the lock. */
export function retireBinding(file: string, binding: Binding, tools: DeviceTools): void {
  if (isRetired(file, binding)) return;
  writeBindingFile(file, { ...binding, expiresAt: tools.now().toISOString() });
  fs.renameSync(file, retiredPathFor(binding));
}

/** Undo {@link retireBinding}, unless the worktree has a new device in its slot now. */
async function giveBackAsync(slot: string, binding: Binding, tools: DeviceTools): Promise<void> {
  await withRegistryLockAsync(
    async () => {
      if (readBindingFile(slot).kind !== 'none') return;
      writeBindingFile(slot, binding);
      removeBindingFile(retiredPathFor(binding));
    },
    { waitMs: WRITE_LOCK_WAIT_MS, tools }
  );
}

/** A process tries each delete once, so a `simctl` that hangs costs one time limit. */
const tried = new Set<string>();

export function deleteTried(binding: Binding): boolean {
  return tried.has(deviceIdOf(binding.device));
}

export interface SimulatorEnd {
  ok: boolean;
  deleted: boolean;
  /** The idle simulator was used in the meantime, so it went back to its worktree. */
  kept?: boolean;
  /** Why `ok` is false, or why there was nothing to delete. */
  reason: string | null;
  /** What `simctl` says of a simulator that was not there to delete. */
  gone?: 'device-gone' | 'renamed';
}

/**
 * Delete a retired simulator, then its record. `simctl` is asked again first: only the recorded
 * udid under the recorded name is deleted. Each failure keeps the record for the next reap.
 *
 * @param idleSlot set when the only reason is the idle limit: the slot that the record came from.
 */
export async function deleteRetiredAsync(
  binding: Binding,
  tools: DeviceTools,
  idleSlot?: string
): Promise<SimulatorEnd> {
  const udid = deviceIdOf(binding.device);
  tried.add(udid);
  const failed = (reason: string | null): SimulatorEnd => ({ ok: false, deleted: false, reason });
  const letGo = (gone: SimulatorEnd['gone'], reason: string): SimulatorEnd => {
    removeBindingFile(retiredPathFor(binding));
    return { ok: true, deleted: false, reason, gone };
  };
  const missing = () => letGo('device-gone', 'simctl does not list it any more');

  const listing = await listSimulatorAsync(tools, udid);
  if (listing.kind === 'timeout') return failed('"xcrun simctl list devices" did not answer');
  if (listing.kind === 'tool') return failed(listing.reason);
  if (listing.kind === 'missing') return missing();
  if (listing.name !== deviceNameOf(binding.device))
    return letGo('renamed', `left in place, because its name is now "${listing.name}"`);
  if (idleSlot && !isIdle(binding, listing, tools.now())) {
    await giveBackAsync(idleSlot, binding, tools);
    return { ok: true, deleted: false, reason: null, kept: true };
  }

  if (listing.state !== 'Shutdown') {
    const stopped = await shutdownSimulatorAsync(tools, udid);
    if (!stopped.ok) return failed(stopped.reason);
  }
  const result = await tools.simctl(['delete', udid], { timeoutMs: 60_000 });
  if (result.spawnError) return failed(result.spawnError.message);
  if (result.exitCode !== 0) {
    if (/Invalid device|not found/i.test(result.stderr)) return missing();
    return failed(`simctl delete ${udid} exited ${result.exitCode}: ${firstLine(result.stderr)}`);
  }
  removeBindingFile(retiredPathFor(binding));
  return { ok: true, deleted: true, reason: null };
}
