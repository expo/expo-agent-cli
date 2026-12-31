// @ref llp/0035-one-device-per-worktree.rfc.md §Records
import { Log } from '../log';
import { easCommandPrefix } from '../utils/easCli';
import { killEmulatorIfOurs } from './android';
import { event } from './events';
import { killStep, withHow } from './manualStep';
import { shutdownSimulatorAsync } from './ios';
import { deviceReport } from './records';
import { restoreBindingIfGoneAsync } from './release';
import { deleteRetiredAsync } from './retire';
import {
  IDLE_LIMIT_DAYS,
  type Binding,
  type BoundDevice,
  type DeviceTools,
  type ReleasedDevice,
} from './types';

export type Cleanup = {
  binding: Binding;
  reason: string;
  reaped?: boolean;
  /**
   * The binding file the section removed; a failed device action writes the binding back to it.
   * A `delete` has none: its retired record stays until the simulator is gone.
   */
  removedFile?: string;
  /** Where the record of an idle simulator goes back to when it was used in the meantime. */
  idleSlot?: string;
} & (
  | { action: 'forget' | 'shutdown' | 'delete' | 'kill' }
  /** `stopRoot`: where `eas simulator:stop` runs; a deleted worktree's session stops from the caller's. */
  | { action: 'stop-cloud'; stopRoot: string }
);
export type CleanupReport = ReleasedDevice & {
  error?: string;
  /** Present for cross-worktree reaping; device cleanup does not inspect or stop Metro. */
  projectRoot?: string;
  devServerCleanup?: 'not-checked';
};

/** Why an action did nothing: the device is gone, or a person gave it another name. */
type Gone = { reason: 'device-gone' | 'renamed'; detail: string | null };

/** All actions run, even when one fails or acquisition refused after queuing them. */
export async function runCleanupAsync(
  actions: Cleanup[],
  tools: DeviceTools
): Promise<CleanupReport[]> {
  const reports: CleanupReport[] = [];
  const uncheckedRoots = new Set<string>();
  for (const item of actions) {
    const report: CleanupReport = {
      ...deviceReport(item.binding),
      reason: item.reason,
      ...(item.reaped
        ? { projectRoot: item.binding.projectRoot, devServerCleanup: 'not-checked' as const }
        : {}),
    };
    let gone: Gone | null = null;
    try {
      const result = await actAsync(item, tools);
      if (result.kept) continue;
      report.released = result.ok;
      report.shutDown = result.shutDown ?? (result.ok && item.action !== 'forget');
      if (!result.ok) report.error = result.reason ?? 'device cleanup failed';
      gone = result.gone ?? null;
    } catch (error) {
      report.error = error instanceof Error ? error.message : String(error);
    }
    if (report.error && item.removedFile)
      report.error += await writeBackAsync(item.removedFile, item.binding, tools);
    const reason = gone?.reason ?? item.reason;
    report.reason = reason;
    Log.error(progressLine(item, report, gone?.detail ?? null));
    // The How line rides on the error dev:stop prints, not on the progress line above.
    const step = report.error ? manualStep(item) : null;
    if (step && report.error) report.error = withHow(report.error, step);
    const root = item.binding.projectRoot;
    if (item.reaped && item.reason === 'deleted-worktree' && !uncheckedRoots.has(root)) {
      uncheckedRoots.add(root);
      Log.error(
        `No check was made for a dev server of ${root}. A CLI or Metro process of that worktree can still run.`
      );
    }
    if (item.reaped) event('device_binding_reaped', { reason });
    reports.push(report);
  }
  return reports;
}

/** Writes back a binding whose device action failed; returns the text to add to the error. */
export async function writeBackAsync(
  file: string,
  binding: Binding,
  tools: DeviceTools
): Promise<string> {
  try {
    await restoreBindingIfGoneAsync(file, binding, tools);
    return '';
  } catch (error) {
    return `; the binding was not written back: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/** The command that stops an EAS Simulator session by hand. */
export function cloudStopCommand(id: string): string {
  return `${easCommandPrefix()} simulator:stop --id ${id}`;
}

/**
 * Stop a cloud session, run in `root`. A failed stop writes back `removed`, the binding file the
 * caller's section took away, so a retry still finds the session.
 */
export async function stopAndWriteBackAsync(
  root: string,
  id: string,
  tools: DeviceTools,
  removed?: { file: string; binding: Binding }
): Promise<{ ok: boolean; reason: string | null }> {
  const result = await tools.stopCloud(root, id);
  if (result.ok || !removed) return result;
  const lost = await writeBackAsync(removed.file, removed.binding, tools);
  return lost ? { ok: false, reason: `${result.reason ?? 'the stop failed'}${lost}` } : result;
}

/** Why a reap let go of a device, as the end of a sentence about its worktree. */
const REAP_REASONS: Record<string, string> = {
  'deleted-worktree': 'no longer exists',
  idle: `did not use it for ${IDLE_LIMIT_DAYS} days`,
  retired: 'no longer uses it',
};

function progressLine(item: Cleanup, report: CleanupReport, deviceGone: string | null): string {
  const { projectRoot, device } = item.binding;
  const why = item.reaped && !report.error ? REAP_REASONS[report.reason ?? ''] : undefined;
  if (why) {
    const sentence = `${report.name}: its worktree ${projectRoot} ${why}`;
    // The verb of a stop already names the session.
    return item.action === 'stop-cloud'
      ? `${doneVerb(item)} ${sentence}, so no other command can stop it.`
      : `${doneVerb(item)} ${deviceNoun(device)} ${sentence}.`;
  }
  const detail = report.error ?? deviceGone;
  const verb = report.error ? 'Could not release' : deviceGone ? 'Released' : doneVerb(item);
  return `${verb} ${report.name} (${report.reason})${detail ? `: ${detail}` : '.'}`;
}

function doneVerb({ action }: Cleanup): string {
  if (action === 'delete') return 'Deleted';
  if (action === 'stop-cloud') return 'Stopped EAS Simulator session';
  return 'Released';
}

function deviceNoun(device: BoundDevice): string {
  if (device.backend === 'local-ios') return 'simulator';
  if (device.backend === 'cloud') return 'EAS Simulator session';
  return device.origin.kind === 'spawned' ? 'emulator' : 'Android device';
}

/** The command that does by hand what a failed device action did not. */
function manualStep({ binding: { device }, action }: Cleanup): string | null {
  if (device.backend === 'cloud' && action === 'stop-cloud') return cloudStopCommand(device.id);
  if (device.backend === 'local-ios' && (action === 'delete' || action === 'shutdown'))
    return `xcrun simctl ${action} ${device.udid}`;
  if (device.backend === 'local-android' && device.origin.kind === 'spawned' && action === 'kill')
    return killStep(device.origin.emulatorPid);
  return null;
}

async function actAsync(
  item: Cleanup,
  tools: DeviceTools
): Promise<{
  ok: boolean;
  reason: string | null;
  shutDown?: boolean;
  gone?: Gone | null;
  kept?: boolean;
}> {
  const { device } = item.binding;
  const { action } = item;
  // runCleanupAsync writes back `removedFile` for every action, so no `removed` here.
  if (device.backend === 'cloud' && item.action === 'stop-cloud')
    return stopAndWriteBackAsync(item.stopRoot, device.id, tools);
  if (device.backend === 'local-ios' && action === 'delete') {
    const end = await deleteRetiredAsync(item.binding, tools, item.idleSlot);
    const { ok, deleted, reason, gone, kept } = end;
    return { ok, reason, shutDown: deleted, gone: gone && { reason: gone, detail: reason }, kept };
  }
  if (device.backend === 'local-ios' && action === 'shutdown')
    return shutdownSimulatorAsync(tools, device.udid);
  if (device.backend === 'local-android' && device.origin.kind === 'spawned' && action === 'kill') {
    const result = killEmulatorIfOurs(tools, device.origin);
    if (result.failed) return { ok: false, reason: result.reason, shutDown: false };
    const gone = result.reason ? { reason: 'device-gone' as const, detail: result.reason } : null;
    return { ok: true, reason: null, shutDown: result.killed, gone };
  }
  return { ok: true, reason: null };
}
