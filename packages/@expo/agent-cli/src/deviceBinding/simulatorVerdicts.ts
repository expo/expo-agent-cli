// @ref llp/0035-one-device-per-worktree.rfc.md §Simulator report
// What `dev:stop --release` says about each simulator this CLI created. It reads and deletes nothing
// for the reap: the list here is not reap inventory.

import { parseSimulators, type SimulatorEntry } from '../device/simulators';
import { firstLine } from '../utils/text';
import { isCreatedSimulatorName } from './choose';
import type { CleanupReport } from './cleanup';
import { READ_LOCK_WAIT_MS } from './inspect';
import { SIMCTL_CALL_TIMEOUT_MS } from './ios';
import { isExpired } from './lease';
import { rootDeleted } from './reap';
import {
  bindingPathFor,
  listBindingFiles,
  readBindingFile,
  withRegistryLockAsync,
} from './registry';
import { defaultTools } from './tools';
import type { Binding, DeviceTools } from './types';

const HOUR_MS = 3_600_000;

export type SimulatorVerdict = { udid: string; name: string } &
  /** This run deleted it: its worktree no longer exists. */
  (
    | { kind: 'deleted'; projectRoot: string }
    /** Its worktree no longer exists and this run did not delete it. */
    | { kind: 'worktree-gone'; projectRoot: string; error: string | null }
    | { kind: 'in-use'; projectRoot: string; own: boolean }
    | { kind: 'parked'; projectRoot: string; own: boolean; idleHours: number }
    /** `deleteCommand` is null when an unreadable binding file can name this simulator. */
    | { kind: 'unbound'; state: string; deleteCommand: string | null }
  );

export interface SimulatorReport {
  verdicts: SimulatorVerdict[];
  error: string | null;
}

export interface BoundSimulator {
  binding: Binding;
  rootDeleted: boolean;
  /** The binding of the worktree that asks. */
  own: boolean;
}

export interface SimulatorVerdictInput {
  simulators: Pick<SimulatorEntry, 'udid' | 'name' | 'state'>[];
  /** Every readable local iOS binding, of any origin. */
  bound: BoundSimulator[];
  unreadableFiles: string[];
  /** The cleanup reports of this run. */
  reaped: CleanupReport[];
  now: Date;
}

/** Pure: one verdict per simulator that has a created name or that a `created` binding names. */
export function simulatorVerdicts(input: SimulatorVerdictInput): SimulatorReport {
  const { simulators, bound, unreadableFiles, reaped, now } = input;
  // `shutDown` tells a delete from a forgotten `explicit` binding.
  const deleted = reaped.filter(
    (report) =>
      report.backend === 'local-ios' &&
      report.reason === 'deleted-worktree' &&
      report.released === true &&
      report.shutDown
  );
  const deletedUdids = new Set(deleted.map((report) => report.id));
  const verdicts: SimulatorVerdict[] = deleted.map((report) => ({
    kind: 'deleted',
    udid: report.id,
    name: report.name,
    projectRoot: report.projectRoot ?? '',
  }));
  for (const { udid, name, state } of simulators) {
    if (deletedUdids.has(udid)) continue;
    const owner = ownerOf(udid, bound, now);
    const created =
      owner?.binding.device.backend === 'local-ios' && owner.binding.device.origin === 'created';
    if (!created && !isCreatedSimulatorName(name)) continue;
    if (!owner) {
      const deleteCommand = unreadableFiles.length > 0 ? null : `xcrun simctl delete ${udid}`;
      verdicts.push({ kind: 'unbound', udid, name, state, deleteCommand });
      continue;
    }
    const failed = reaped.find((report) => report.id === udid && report.error);
    const error = failed?.error ? firstLine(failed.error) : null;
    verdicts.push({ udid, name, ...boundVerdict(owner, error, now) });
  }
  const error =
    unreadableFiles.length > 0 && verdicts.some((verdict) => verdict.kind === 'unbound')
      ? `The CLI cannot read ${unreadableFiles.join(', ')}. That file can name any simulator, so the CLI prints no delete command.`
      : null;
  return { verdicts, error };
}

/** The binding that names `udid`; of two, the one that keeps the simulator longest. */
function ownerOf(udid: string, bound: BoundSimulator[], now: Date): BoundSimulator | null {
  const rank = (entry: BoundSimulator) =>
    entry.rootDeleted ? 2 : isExpired(entry.binding, now) ? 1 : 0;
  const [owner] = bound
    .filter(({ binding: { device } }) => device.backend === 'local-ios' && device.udid === udid)
    .sort((left, right) => rank(left) - rank(right));
  return owner ?? null;
}

function boundVerdict(
  { binding, rootDeleted: gone, own }: BoundSimulator,
  error: string | null,
  now: Date
) {
  const { projectRoot } = binding;
  if (gone) return { kind: 'worktree-gone' as const, projectRoot, error };
  if (!isExpired(binding, now)) return { kind: 'in-use' as const, projectRoot, own };
  const idleHours =
    Math.max(0, Math.floor((now.getTime() - Date.parse(binding.expiresAt)) / HOUR_MS)) || 0;
  return { kind: 'parked' as const, projectRoot, own, idleHours };
}

/**
 * The report of `dev:stop --release`, after its reap. The list is read before the lock and the
 * bindings under it, so the simulator of a `simctl create` that still runs is not in the list and
 * is never reported as one that no worktree uses.
 */
export async function reportSimulatorsAsync(
  projectRoot: string,
  reaped: CleanupReport[],
  { tools = defaultTools() }: { tools?: DeviceTools } = {}
): Promise<SimulatorReport> {
  try {
    const simulators = await listSimulatorsAsync(tools);
    const ownFile = bindingPathFor(projectRoot, 'ios', 'local-ios');
    const read = await withRegistryLockAsync(
      async () => {
        const bound: BoundSimulator[] = [];
        const unreadableFiles: string[] = [];
        for (const file of listBindingFiles('ios', 'local-ios')) {
          const result = readBindingFile(file);
          if (result.kind === 'unreadable') unreadableFiles.push(file);
          if (result.kind !== 'binding') continue;
          const { binding } = result;
          bound.push({
            binding,
            rootDeleted: rootDeleted(binding.projectRoot),
            own: file === ownFile,
          });
        }
        return { bound, unreadableFiles };
      },
      { waitMs: READ_LOCK_WAIT_MS, tools }
    );
    return simulatorVerdicts({ simulators, ...read, reaped, now: tools.now() });
  } catch (error) {
    return {
      verdicts: [],
      error: firstLine(error instanceof Error ? error.message : String(error)),
    };
  }
}

async function listSimulatorsAsync(tools: DeviceTools): Promise<SimulatorEntry[]> {
  const listed = await tools.simctl(['list', 'devices', '-j'], {
    timeoutMs: SIMCTL_CALL_TIMEOUT_MS,
  });
  const call = '"xcrun simctl list devices -j"';
  if (listed.spawnError) throw new Error(`could not run ${call}: ${listed.spawnError.message}`);
  if (listed.exitCode == null)
    throw new Error(`${call} did not answer in ${SIMCTL_CALL_TIMEOUT_MS / 1000} s`);
  if (listed.exitCode !== 0)
    throw new Error(
      `${call} exited ${listed.exitCode}: ${firstLine(listed.stderr) || 'no output'}`
    );
  try {
    if (typeof JSON.parse(listed.stdout).devices !== 'object') throw new Error('no devices');
  } catch {
    throw new Error(`${call} printed no device list`);
  }
  return parseSimulators(listed.stdout);
}
