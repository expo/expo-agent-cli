// @ref llp/0035-one-device-per-worktree.rfc.md §Records
// Let go of this worktree's own local bindings, one rule per origin. The file action runs under
// the lock, the device action after it.

import { PROGRAM_PREFIX } from '../programName';
import { killEmulatorIfOurs } from './android';
import { clearInspectCache } from './inspect';
import { killStep, withHow } from './manualStep';
import { listSimulatorAsync, shutdownSimulatorAsync } from './ios';
import { deviceReport } from './records';
import {
  bindingPathFor,
  readBindingFile,
  removeBindingFile,
  withRegistryLockAsync,
  writeBindingFile,
} from './registry';
import { deleteRetiredAsync, retireBinding } from './retire';
import { defaultTools } from './tools';
import {
  deviceIdOf,
  type Binding,
  type DevicePlatform,
  type DeviceTools,
  type ReleasedDevice,
} from './types';

/** The waits of `acquire` and release; read verbs wait less (`./inspect.ts`). */
export const WRITE_LOCK_WAIT_MS = 30_000;

/**
 * Let go of this worktree's local bindings, or only `platform`'s. Never reaps.
 * `expected` restricts failed-boot cleanup to that acquisition, leaving a replacement alone.
 *
 * A `created` simulator is deleted, or parked and shut down for the next run of this worktree; an
 * `explicit` device keeps its file with an expired lease; a `spawned` instance loses its file and
 * is killed; a simulator the inventory does not list loses its file.
 */
export async function releaseWorktreeDevicesAsync(
  projectRoot: string,
  {
    platform,
    tools = defaultTools(),
    expected,
    createdSimulator = 'park',
  }: {
    platform?: DevicePlatform;
    tools?: DeviceTools;
    expected?: Binding;
    createdSimulator?: 'park' | 'delete';
  } = {}
): Promise<ReleasedDevice[]> {
  const platforms: DevicePlatform[] = platform ? [platform] : ['ios', 'android'];
  const released: ReleasedDevice[] = [];
  for (const each of platforms) {
    const letGo =
      each === 'ios'
        ? await releaseIosAsync(projectRoot, tools, createdSimulator, expected)
        : await releaseAndroidAsync(projectRoot, tools, expected);
    if (letGo) {
      released.push(letGo);
    }
  }
  return released;
}

async function releaseIosAsync(
  projectRoot: string,
  tools: DeviceTools,
  createdSimulator: 'park' | 'delete',
  expected?: Binding
): Promise<ReleasedDevice | null> {
  const file = bindingPathFor(projectRoot, 'ios', 'local-ios');
  const before = readBindingFile(file);
  if (before.kind !== 'binding' || before.binding.device.backend !== 'local-ios') {
    return null;
  }
  if (expected && !sameBinding(before.binding, expected)) return null;
  const { udid, origin } = before.binding.device;
  if (origin === 'created' && createdSimulator === 'delete')
    return deleteOwnSimulatorAsync(file, before.binding, tools);
  const listing = await listSimulatorAsync(tools, udid);

  const letGo = await withRegistryLockAsync(
    async () => {
      const read = readBindingFile(file);
      if (read.kind !== 'binding' || !sameBinding(read.binding, before.binding)) {
        return null;
      }
      if (listing.kind === 'missing') {
        removeBindingFile(file);
        return { shutdown: false };
      }
      expireLease(file, read.binding, tools);
      return {
        shutdown:
          origin === 'created' && !(listing.kind === 'listed' && listing.state === 'Shutdown'),
      };
    },
    { waitMs: WRITE_LOCK_WAIT_MS, tools }
  );
  clearInspectCache();
  if (letGo == null) {
    return null;
  }
  const stopped = letGo.shutdown ? await shutdownSimulatorAsync(tools, udid) : null;
  return {
    ...deviceReport(before.binding),
    released: stopped?.ok ?? true,
    shutDown: stopped?.ok ?? false,
    reason: stopped?.reason ?? null,
  };
}

async function deleteOwnSimulatorAsync(
  file: string,
  binding: Binding,
  tools: DeviceTools
): Promise<ReleasedDevice | null> {
  const retired = await withRegistryLockAsync(
    async () => {
      const read = readBindingFile(file);
      if (read.kind !== 'binding' || !sameBinding(read.binding, binding)) return null;
      return retireBinding(file, read.binding, tools.now());
    },
    { waitMs: WRITE_LOCK_WAIT_MS, tools }
  );
  clearInspectCache();
  if (!retired) return null;
  const { ok, gone, reason } = await deleteRetiredAsync(retired, tools);
  const deleted = ok && !gone;
  return {
    ...deviceReport(binding),
    released: ok,
    shutDown: deleted,
    reason: deleted ? `deleted; the next "${PROGRAM_PREFIX} dev --ios" creates a new one` : reason,
  };
}

/** A `spawned` instance: remove the file, then kill the pid while it is ours. `explicit`: expire. */
async function releaseAndroidAsync(
  projectRoot: string,
  tools: DeviceTools,
  expected?: Binding
): Promise<ReleasedDevice | null> {
  const file = bindingPathFor(projectRoot, 'android', 'local-android');
  const before = readBindingFile(file);
  if (before.kind !== 'binding' || before.binding.device.backend !== 'local-android') {
    return null;
  }
  if (expected && !sameBinding(before.binding, expected)) return null;
  const { serial, origin } = before.binding.device;
  const letGo = await withRegistryLockAsync(
    async () => {
      const read = readBindingFile(file);
      if (read.kind !== 'binding' || !sameBinding(read.binding, before.binding)) {
        return false;
      }
      if (origin.kind === 'spawned') {
        removeBindingFile(file);
      } else {
        expireLease(file, read.binding, tools);
      }
      return true;
    },
    { waitMs: WRITE_LOCK_WAIT_MS, tools }
  );
  clearInspectCache();
  if (!letGo) {
    return null;
  }
  const killed = origin.kind === 'spawned' ? killEmulatorIfOurs(tools, origin) : null;
  const stillRunning =
    origin.kind === 'spawned' && killed?.failed === true && tools.isPidAlive(origin.emulatorPid);
  if (stillRunning) {
    await restoreBindingIfGoneAsync(
      file,
      { ...before.binding, expiresAt: tools.now().toISOString() },
      tools
    );
  }
  return {
    backend: 'local-android',
    platform: 'android',
    id: serial,
    name: origin.kind === 'spawned' ? `${origin.avd} on ${serial}` : serial,
    released: !stillRunning,
    shutDown: killed?.killed ?? false,
    reason: stillRunning
      ? withHow(killed?.reason ?? 'the kill failed', killStep(origin.emulatorPid))
      : (killed?.reason ?? null),
  };
}

/**
 * Write back a binding whose file was removed before its device action failed, so a retry still
 * finds the device. A file present again is a newer binding and stays.
 */
export async function restoreBindingIfGoneAsync(
  file: string,
  binding: Binding,
  tools: DeviceTools
): Promise<void> {
  await withRegistryLockAsync(
    async () => {
      if (readBindingFile(file).kind === 'none') writeBindingFile(file, binding);
    },
    { waitMs: WRITE_LOCK_WAIT_MS, tools }
  );
}

function expireLease(file: string, binding: Binding, tools: DeviceTools): void {
  writeBindingFile(file, { ...binding, expiresAt: tools.now().toISOString() });
}

/** Compare the acquisition too: a later dev may have rebound the same device. */
function sameBinding(a: Binding, b: Binding): boolean {
  const identity = ({ projectRoot, boundAt, device }: Binding) => [
    projectRoot,
    boundAt,
    device.backend,
    device.platform,
    deviceIdOf(device),
    device.backend === 'local-android' ? device.origin.kind : device.origin,
    ...(device.backend === 'local-android' && device.origin.kind === 'spawned'
      ? [device.origin.avd, device.origin.port, device.origin.emulatorPid]
      : []),
  ];
  return JSON.stringify(identity(a)) === JSON.stringify(identity(b));
}
