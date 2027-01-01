// @ref llp/0035-one-device-per-worktree.rfc.md §Records
import { Log } from '../log';
import { easCommandPrefix } from '../utils/easCli';
import { firstLine } from '../utils/text';
import { killEmulatorIfOurs } from './android';
import { event } from './events';
import { killStep, withHow } from './manualStep';
import { shutdownSimulatorAsync } from './ios';
import { deviceReport } from './records';
import { restoreBindingIfGoneAsync } from './release';
import type { Binding, BoundDevice, DeviceTools, ReleasedDevice } from './types';

export type Cleanup = {
  binding: Binding;
  reason: string;
  reaped?: boolean;
  /** The binding file the section removed; a failed device action writes the binding back to it. */
  removedFile?: string;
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

export async function deleteSimulatorAsync(tools: DeviceTools, udid: string) {
  const result = await tools.simctl(['delete', udid], { timeoutMs: 60_000 });
  const ok =
    !result.spawnError &&
    (result.exitCode === 0 || /Invalid device|not found/i.test(result.stderr));
  return {
    ok,
    reason: ok
      ? null
      : (result.spawnError?.message ??
        `simctl delete ${udid} exited ${result.exitCode}: ${firstLine(result.stderr)}`),
  };
}

/** All actions run, even when one fails or acquisition refused after queuing them. */
export async function runCleanupAsync(
  actions: Cleanup[],
  tools: DeviceTools
): Promise<CleanupReport[]> {
  const reports: CleanupReport[] = [];
  const uncheckedRoots = new Set<string>();
  for (const item of actions) {
    const report = cleanupReport(item);
    let gone: string | null = null;
    try {
      const result = await actAsync(item, tools);
      report.released = result.ok;
      report.shutDown = result.shutDown ?? (result.ok && item.action !== 'forget');
      if (!result.ok) report.error = result.reason ?? 'device cleanup failed';
      gone = result.gone ?? null;
    } catch (error) {
      report.error = error instanceof Error ? error.message : String(error);
    }
    if (report.error && item.removedFile)
      report.error += await writeBackAsync(item.removedFile, item.binding, tools);
    const reason = gone ? 'device-gone' : item.reason;
    report.reason = reason;
    Log.error(progressLine(item, report, gone));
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

/** Report devices that stay as they are, because their release cannot be recorded. */
export function reportKept(actions: Cleanup[], why: string): CleanupReport[] {
  return actions.flatMap((item) => {
    const step = manualStep(item);
    if (!step) return [];
    const report = cleanupReport(item);
    const reason = withHow(`${item.reason}: ${why}`, step);
    Log.error(`Kept ${report.name}: ${reason}`);
    return [{ ...report, released: null, reason }];
  });
}

function cleanupReport(item: Cleanup): CleanupReport {
  return {
    ...deviceReport(item.binding),
    reason: item.reason,
    ...(item.reaped
      ? { projectRoot: item.binding.projectRoot, devServerCleanup: 'not-checked' as const }
      : {}),
  };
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

function progressLine(item: Cleanup, report: CleanupReport, deviceGone: string | null): string {
  const { projectRoot, device } = item.binding;
  if (!report.error && item.reaped && report.reason === 'deleted-worktree') {
    const worktreeGone = `${report.name}: its worktree ${projectRoot} no longer exists`;
    // The verb of a stop already names the session.
    if (item.action === 'stop-cloud') {
      return `${doneVerb(item)} ${worktreeGone}, so no other command can stop it.`;
    }
    return `${doneVerb(item)} ${deviceNoun(device)} ${worktreeGone}.`;
  }
  const detail = report.error ?? deviceGone;
  return `${report.error ? 'Could not release' : doneVerb(item)} ${report.name} (${report.reason})${detail ? `: ${detail}` : '.'}`;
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
  /** Why a `kill` signalled nothing: the instance had already exited. */
  gone?: string | null;
}> {
  const { device } = item.binding;
  const { action } = item;
  // runCleanupAsync writes back `removedFile` for every action, so no `removed` here.
  if (device.backend === 'cloud' && item.action === 'stop-cloud')
    return stopAndWriteBackAsync(item.stopRoot, device.id, tools);
  if (device.backend === 'local-ios' && action === 'delete')
    return deleteSimulatorAsync(tools, device.udid);
  if (device.backend === 'local-ios' && action === 'shutdown')
    return shutdownSimulatorAsync(tools, device.udid);
  if (device.backend === 'local-android' && device.origin.kind === 'spawned' && action === 'kill') {
    const result = killEmulatorIfOurs(tools, device.origin);
    if (result.failed) return { ok: false, reason: result.reason, shutDown: false };
    return { ok: true, reason: null, shutDown: result.killed, gone: result.reason };
  }
  return { ok: true, reason: null };
}
