// @ref llp/0035-one-device-per-worktree.rfc.md §Reap
import fs from 'fs';

import { firstLine } from '../utils/text';
import type { IosInventory } from './choose';
import { reportKept, runCleanupAsync, type Cleanup, type CleanupReport } from './cleanup';
import { isRegistryUnwritable } from './errors';
import { clearInspectCache } from './inspect';
import { isExpired } from './lease';
import { ownBindingFiles } from './records';
import {
  listBindingFiles,
  readBindingFile,
  removeBindingFile,
  withRegistryLockAsync,
  writeBindingFile,
} from './registry';
import { WRITE_LOCK_WAIT_MS } from './release';
import { defaultTools } from './tools';
import type { CloudBinding } from './cloud';
import type { Binding, DeviceTools } from './types';

/** The longest an EAS Simulator session runs; a binding older than this names an ended session. */
export const EAS_SESSION_CAP_MS = 115 * 60_000;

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

/**
 * The stale bindings of other worktrees, each with what the reap does to it. Reads files only, and
 * throws when it cannot list them.
 */
function staleBindings(
  projectRoot: string,
  tools: DeviceTools,
  inventory?: IosInventory
): { file: string; cleanup: Cleanup }[] {
  const own = new Set(ownBindingFiles(projectRoot).map(({ file }) => file));
  const strict = { strict: true };
  const files = [
    ...listBindingFiles('ios', 'local-ios', strict),
    ...listBindingFiles('android', 'local-android', strict),
    ...listBindingFiles('ios', 'cloud', strict),
    ...listBindingFiles('android', 'cloud', strict),
  ];
  return files.flatMap((file) => {
    if (own.has(file)) return [];
    const read = readBindingFile(file);
    if (read.kind !== 'binding') return [];
    const binding = read.binding;
    const deleted = rootDeleted(binding.projectRoot);
    if (!deleted && !isExpired(binding, tools.now())) return [];
    const cleanup = chooseCleanup(binding, deleted, projectRoot, tools, inventory);
    return cleanup ? [{ file, cleanup }] : [];
  });
}

/** Called under the registry lock, after the caller's write. No device subprocesses here. */
export function reapSection(
  projectRoot: string,
  tools: DeviceTools,
  inventory?: IosInventory,
  actions: Cleanup[] = []
): Cleanup[] {
  for (const { file, cleanup } of staleBindings(projectRoot, tools, inventory)) {
    if (cleanup.action === 'shutdown') {
      writeBindingFile(file, { ...cleanup.binding, expiresAt: tools.now().toISOString() });
      actions.push(cleanup);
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
  deleted: boolean,
  callerRoot: string,
  tools: DeviceTools,
  inventory?: IosInventory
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
    const listed = inventory?.simulators.find(
      ({ udid, isAvailable }) => udid === device.udid && isAvailable
    );
    if (inventory && !listed) return result('forget', 'device-gone');
    if (device.origin === 'explicit') return deleted ? result('forget') : null;
    if (deleted && process.platform === 'darwin') return result('delete');
    if (listed && listed.state !== 'Shutdown') return result('shutdown');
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

/** Takes no lock when no binding is stale. A registry that cannot be written keeps the devices. */
export async function reapDevicesAsync(
  projectRoot: string,
  { tools = defaultTools() }: { tools?: DeviceTools } = {}
): Promise<{ reports: CleanupReport[]; error: string | null }> {
  const stale = staleBindings(projectRoot, tools);
  if (stale.length === 0) return { reports: [], error: null };
  const actions: Cleanup[] = [];
  let error: string | null = null;
  try {
    await withRegistryLockAsync(async () => reapSection(projectRoot, tools, undefined, actions), {
      tools,
      waitMs: WRITE_LOCK_WAIT_MS,
    });
  } catch (cause) {
    if (isRegistryUnwritable(cause)) {
      const kept = stale.map(({ cleanup }) => cleanup);
      return { reports: reportKept(kept, firstLine(cause.message)), error: null };
    }
    error = cause instanceof Error ? cause.message : String(cause);
  }
  clearInspectCache();
  // A later file failure must not abandon an earlier queued emulator kill.
  return { reports: await runCleanupAsync(actions, tools), error };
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
          reapSection(projectRoot, tools, inventory, actions);
        }
      },
      { tools, waitMs: WRITE_LOCK_WAIT_MS }
    );
  } finally {
    clearInspectCache();
    await runCleanupAsync(actions, tools);
  }
}
