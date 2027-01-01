// @ref llp/0035-one-device-per-worktree.rfc.md §Retire
// The one way this CLI deletes a simulator. The record leaves the worktree's slot first and is
// removed last, so a failed or interrupted delete keeps the proof that the CLI made the simulator.
import fs from 'fs';
import path from 'path';

import { firstLine } from '../utils/text';
import { listSimulatorAsync, shutdownSimulatorAsync } from './ios';
import { registryDirectory, removeBindingFile, writeBindingFile } from './registry';
import { deviceIdOf, deviceNameOf, type Binding, type DeviceTools } from './types';

/** Named by the udid, not by a worktree: every reap finds the record, and no worktree binds it. */
function retiredPathFor(binding: Binding): string {
  return path.join(registryDirectory(), `${deviceIdOf(binding.device)}-ios-local-ios.json`);
}

export function isRetired(file: string, binding: Binding): boolean {
  return file === retiredPathFor(binding);
}

/**
 * Take a created simulator out of its worktree's slot. Only for a caller under the lock.
 *
 * @param unusedAt when the caller saw that the simulator can go. A later boot is a person's.
 */
export function retireBinding(file: string, binding: Binding, unusedAt: Date): Binding {
  if (isRetired(file, binding)) return binding;
  const retired = { ...binding, expiresAt: unusedAt.toISOString() };
  writeBindingFile(file, retired);
  fs.renameSync(file, retiredPathFor(binding));
  return retired;
}

/** A process tries each delete once, so a `simctl` that hangs costs one time limit. */
const tried = new Set<string>();

export function deleteTried(binding: Binding): boolean {
  return tried.has(deviceIdOf(binding.device));
}

export interface DeviceEnd {
  ok: boolean;
  /** Why `ok` is false, or `gone` in words. */
  reason: string | null;
  /** Why the CLI left the device alone: it is gone, or a person renamed or booted it. */
  gone?: 'device-gone' | 'renamed' | 'booted';
}

/**
 * Delete a retired simulator, then its record. `simctl` is asked again first: only the recorded
 * udid under the recorded name is deleted, and only when nobody booted it since it was retired.
 * Each failure keeps the record for the next reap.
 */
export async function deleteRetiredAsync(binding: Binding, tools: DeviceTools): Promise<DeviceEnd> {
  const udid = deviceIdOf(binding.device);
  tried.add(udid);
  const failed = (reason: string | null): DeviceEnd => ({ ok: false, reason });
  const letGo = (gone: DeviceEnd['gone'], reason: string): DeviceEnd => {
    removeBindingFile(retiredPathFor(binding));
    return { ok: true, reason, gone };
  };
  const missing = () => letGo('device-gone', 'simctl does not list it any more');

  // A shutdown takes time, and a person can act in it. So a list is always the call before the delete.
  for (let stopped = false; ; stopped = true) {
    const listing = await listSimulatorAsync(tools, udid);
    if (listing.kind === 'timeout') return failed('"xcrun simctl list devices" did not answer');
    if (listing.kind === 'tool') return failed(listing.reason);
    if (listing.kind === 'missing') return missing();
    if (listing.name !== deviceNameOf(binding.device))
      return letGo('renamed', `left in place, because its name is now "${listing.name}"`);
    if (listing.lastBootedAt > Date.parse(binding.expiresAt))
      return letGo('booted', 'left in place, because it was booted again');
    if (stopped || listing.state === 'Shutdown') break;
    // Two runs can delete one simulator, so a shutdown that fails proves nothing: the delete tells.
    const { timedOut, reason } = await shutdownSimulatorAsync(tools, udid);
    if (timedOut) return failed(reason);
  }
  const result = await tools.simctl(['delete', udid], { timeoutMs: 60_000 });
  if (result.spawnError) return failed(result.spawnError.message);
  if (result.exitCode !== 0) {
    if (/Invalid device|not found/i.test(result.stderr)) return missing();
    return failed(`simctl delete ${udid} exited ${result.exitCode}: ${firstLine(result.stderr)}`);
  }
  removeBindingFile(retiredPathFor(binding));
  return { ok: true, reason: null };
}
