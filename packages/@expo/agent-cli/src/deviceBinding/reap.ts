// @ref llp/0035-one-device-per-worktree.rfc.md §Reap
import fs from 'fs';

import type { IosInventory } from './choose';
import { runCleanupAsync, type Cleanup, type CleanupReport } from './cleanup';
import { clearInspectCache } from './inspect';
import { readIosInventoryAsync } from './ios';
import { isExpired, isIdle, pastIdleLimit } from './lease';
import { ownBindingFiles } from './records';
import {
  listBindingFiles,
  readBindingFile,
  removeBindingFile,
  withRegistryLockAsync,
  writeBindingFile,
} from './registry';
import { WRITE_LOCK_WAIT_MS } from './release';
import { deleteTried, isRetired, retireBinding } from './retire';
import { defaultTools } from './tools';
import type { CloudBinding } from './cloud';
import type { Binding, DeviceTools } from './types';

/** The longest an EAS Simulator session runs; a binding older than this names an ended session. */
const EAS_SESSION_CAP_MS = 115 * 60_000;

export function rootDeleted(root: string): boolean {
  try {
    fs.lstatSync(root);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

function pastSessionCap(binding: Binding, now: Date): boolean {
  return now.getTime() - Date.parse(binding.boundAt) > EAS_SESSION_CAP_MS;
}

/**
 * The cloud bindings of deleted worktrees whose session the reap stops. Reads files only: no `eas`
 * call and no registry lock, so `status` can name them.
 */
export function deletedWorktreeSessions(projectRoot: string, now: Date): CloudBinding[] {
  const own = new Set(ownBindingFiles(projectRoot).map(({ file }) => file));
  return [...listBindingFiles('ios', 'cloud'), ...listBindingFiles('android', 'cloud')].flatMap(
    (file) => {
      if (own.has(file)) return [];
      const read = readBindingFile(file);
      if (read.kind !== 'binding') return [];
      const { binding } = read;
      const { device } = binding;
      return device.backend === 'cloud' &&
        device.origin !== 'dotenv' &&
        rootDeleted(binding.projectRoot) &&
        !pastSessionCap(binding, now)
        ? [{ ...binding, device }]
        : [];
    }
  );
}

interface ReapOptions {
  /** The rows of llp/0035 §Records that need a device list are skipped without one. */
  inventory?: IosInventory;
  /** Also delete the simulators that were past the idle limit when `inventory` was read. */
  idleLimit?: boolean;
}

/** Called under the registry lock, after the caller's write. No device subprocesses here. */
export function reapSection(
  projectRoot: string,
  tools: DeviceTools,
  options: ReapOptions = {},
  actions: Cleanup[] = []
): Cleanup[] {
  const own = new Set(ownBindingFiles(projectRoot).map(({ file }) => file));
  const files = [
    ...listBindingFiles('ios', 'local-ios'),
    ...listBindingFiles('android', 'local-android'),
    ...listBindingFiles('ios', 'cloud'),
    ...listBindingFiles('android', 'cloud'),
  ];
  for (const file of files) {
    if (own.has(file)) continue;
    const read = readBindingFile(file);
    if (read.kind !== 'binding') continue;
    const binding = read.binding;
    const deleted = rootDeleted(binding.projectRoot);
    const retired = isRetired(file, binding);
    if (retired && deleteTried(binding)) continue;
    if (!deleted && !isExpired(binding, tools.now())) continue;
    const cleanup = chooseCleanup(binding, { deleted, retired }, projectRoot, tools, options);
    if (!cleanup) continue;
    if (cleanup.action === 'shutdown') {
      writeBindingFile(file, { ...binding, expiresAt: tools.now().toISOString() });
      actions.push(cleanup);
    } else if (cleanup.action === 'delete') {
      const unusedAt = options.inventory?.readAt ?? tools.now();
      actions.push({ ...cleanup, binding: retireBinding(file, binding, unusedAt) });
    } else {
      removeBindingFile(file);
      actions.push({ ...cleanup, removedFile: file });
    }
  }
  return actions;
}

/** @param callerRoot the worktree reaping; a deleted worktree's session is stopped from it. */
function chooseCleanup(
  binding: Binding,
  { deleted, retired }: { deleted: boolean; retired: boolean },
  callerRoot: string,
  tools: DeviceTools,
  { inventory, idleLimit }: ReapOptions
): Cleanup | null {
  const { device } = binding;
  const reason = deleted ? 'deleted-worktree' : 'expired';
  const result = (action: Exclude<Cleanup['action'], 'stop-cloud'>, why = reason): Cleanup => ({
    binding,
    action,
    reason: why,
    reaped: true,
  });
  if (device.backend === 'local-ios') {
    const listed = inventory?.simulators.find(({ udid }) => udid === device.udid);
    const explicit = device.origin === 'explicit';
    if (inventory && !(listed && (listed.isAvailable || !explicit)))
      return result('forget', 'device-gone');
    if (explicit) return deleted ? result('forget') : null;
    if ((deleted || retired) && process.platform === 'darwin')
      return result('delete', deleted ? reason : 'retired');
    if (listed && listed.state !== 'Shutdown') return result('shutdown');
    if (idleLimit && inventory && listed && isIdle(binding, listed.lastBootedAt, inventory.readAt))
      return result('delete', 'idle');
  }
  if (device.backend === 'local-android') {
    if (device.origin.kind === 'spawned')
      return tools.isPidAlive(device.origin.emulatorPid)
        ? result('kill')
        : result('forget', 'device-gone');
    if (deleted) return result('forget');
  }
  if (device.backend === 'cloud') {
    if (device.origin === 'dotenv') return result('forget');
    if (pastSessionCap(binding, tools.now())) return result('forget', 'session-cap');
    return {
      binding,
      action: 'stop-cloud',
      stopRoot: deleted ? callerRoot : binding.projectRoot,
      reason,
      reaped: true,
    };
  }
  return null;
}

/**
 * The reap that also deletes the simulators past the idle limit. For the start of a `dev`: the user
 * reads each line, and no time limit of a detached run counts.
 */
export async function reapWithIdleLimitAsync(
  projectRoot: string,
  { tools = defaultTools() }: { tools?: DeviceTools } = {}
): Promise<void> {
  const unused = listBindingFiles('ios', 'local-ios').some((file) => {
    const read = readBindingFile(file);
    return (
      read.kind === 'binding' &&
      read.binding.device.backend === 'local-ios' &&
      read.binding.device.origin === 'created' &&
      (rootDeleted(read.binding.projectRoot) ||
        isRetired(file, read.binding) ||
        pastIdleLimit(Date.parse(read.binding.expiresAt), tools.now()))
    );
  });
  if (!unused) return;
  // A list that fails stops nothing: this run asks `simctl` again when it binds its own device.
  const inventory = await readIosInventoryAsync(tools).catch(() => null);
  if (inventory) await reapDevicesAsync(projectRoot, { tools, inventory, idleLimit: true });
}

export async function reapDevicesAsync(
  projectRoot: string,
  { tools = defaultTools(), ...options }: ReapOptions & { tools?: DeviceTools } = {}
) {
  const actions: Cleanup[] = [];
  let reports: CleanupReport[] = [];
  let error: string | null = null;
  try {
    await withRegistryLockAsync(async () => reapSection(projectRoot, tools, options, actions), {
      tools,
      waitMs: WRITE_LOCK_WAIT_MS,
    });
  } catch (cause) {
    error = cause instanceof Error ? cause.message : String(cause);
  } finally {
    clearInspectCache();
    // A later file failure must not abandon an earlier queued emulator kill.
    reports = await runCleanupAsync(actions, tools);
  }
  return { reports, error };
}

/** Reap even a refused choice, then run every queued action outside the lock. */
export async function acquireSectionAsync<T>(
  projectRoot: string,
  tools: DeviceTools,
  work: (actions: Cleanup[]) => Promise<T>,
  inventory?: IosInventory
): Promise<T> {
  const actions: Cleanup[] = [];
  try {
    return await withRegistryLockAsync(
      async () => {
        try {
          return await work(actions);
        } finally {
          reapSection(projectRoot, tools, { inventory }, actions);
        }
      },
      { tools, waitMs: WRITE_LOCK_WAIT_MS }
    );
  } finally {
    clearInspectCache();
    await runCleanupAsync(actions, tools);
  }
}
