// @ref llp/0035-one-device-per-worktree.rfc.md §Simulator report
// What `dev:stop --release` says about each simulator with a created name. It changes nothing, and
// its list is not reap inventory.

import type { SimulatorEntry } from '../device/simulators';
import { rootDeleted } from '../utils/dir';
import { firstLine } from '../utils/text';
import { isCreatedSimulatorName } from './choose';
import { READ_LOCK_WAIT_MS } from './inspect';
import { readIosInventoryAsync } from './ios';
import { isExpired } from './lease';
import {
  allRegistryDirectories,
  listBindingFiles,
  readBindingFile,
  withRegistryLockAsync,
} from './registry';
import { defaultTools } from './tools';
import type { Binding, DeviceTools } from './types';

const HOUR_MS = 3_600_000;

export type SimulatorVerdict = { udid: string; name: string } & (
  | /** A binding names it and the worktree no longer exists: a later reap deletes it. */ {
      kind: 'worktree-gone';
      projectRoot: string;
    }
  | { kind: 'in-use'; projectRoot: string }
  | /** `idleHours`: whole hours since the lease ended. The last use is not later than that. */ {
      kind: 'parked';
      projectRoot: string;
      idleHours: number;
    }
  | /** No binding names it. No command while a binding file is unreadable. */ {
      kind: 'unbound';
      deleteCommand: string | null;
    }
);

export interface SimulatorReport {
  verdicts: SimulatorVerdict[];
  /** Binding files that can name any simulator. While one exists, no delete command is given. */
  unreadableFiles: string[];
  /** Why the report did not run. */
  error: string | null;
}

export interface BoundSimulator {
  binding: Binding;
  rootDeleted: boolean;
}

export interface SimulatorVerdictInput {
  simulators: Pick<SimulatorEntry, 'udid' | 'name'>[];
  /** Every readable local iOS binding, of any origin. */
  bound: BoundSimulator[];
  unreadableFiles: string[];
  now: Date;
}

/** Pure: one verdict per listed simulator with a created name. */
export function simulatorVerdicts(input: SimulatorVerdictInput): SimulatorReport {
  const { simulators, bound, unreadableFiles, now } = input;
  const verdicts = simulators
    .filter(({ name }) => isCreatedSimulatorName(name))
    .map(({ udid, name }): SimulatorVerdict => {
      const owner = bound.find(
        ({ binding: { device } }) => device.backend === 'local-ios' && device.udid === udid
      );
      if (owner) return { udid, name, ...boundVerdict(owner, now) };
      const deleteCommand = unreadableFiles.length > 0 ? null : `xcrun simctl delete ${udid}`;
      return { kind: 'unbound', udid, name, deleteCommand };
    });
  return { verdicts, unreadableFiles, error: null };
}

function boundVerdict({ binding, rootDeleted: gone }: BoundSimulator, now: Date) {
  const { projectRoot } = binding;
  if (gone) return { kind: 'worktree-gone' as const, projectRoot };
  if (!isExpired(binding, now)) return { kind: 'in-use' as const, projectRoot };
  const idleHours = Math.floor((now.getTime() - Date.parse(binding.expiresAt)) / HOUR_MS);
  return { kind: 'parked' as const, projectRoot, idleHours };
}

/**
 * The report of `dev:stop --release`, after its reap. The list is read before the lock and the
 * bindings under it. A `simctl create` holds that lock until its binding is written, so a new
 * simulator is never reported as one that no worktree uses. The bindings of each Expo home count,
 * because all homes share the simulators of the machine.
 */
export async function reportSimulatorsAsync({
  tools = defaultTools(),
}: { tools?: DeviceTools } = {}): Promise<SimulatorReport> {
  const notRun = (error: string) => ({
    verdicts: [],
    unreadableFiles: [],
    error: firstLine(error),
  });
  try {
    const { simulators } = await readIosInventoryAsync(tools);
    const read = await withRegistryLockAsync(
      async () => {
        const bound: BoundSimulator[] = [];
        const unreadableFiles: string[] = [];
        const files = allRegistryDirectories().flatMap((directory) =>
          listBindingFiles('ios', 'local-ios', { directory, strict: true })
        );
        for (const file of files) {
          const result = readBindingFile(file);
          if (result.kind === 'unreadable') unreadableFiles.push(file);
          if (result.kind !== 'binding') continue;
          const { binding } = result;
          bound.push({ binding, rootDeleted: rootDeleted(binding.projectRoot) });
        }
        return { bound, unreadableFiles };
      },
      { waitMs: READ_LOCK_WAIT_MS, tools }
    );
    return simulatorVerdicts({ simulators, ...read, now: tools.now() });
  } catch (error) {
    return notRun(error instanceof Error ? error.message : String(error));
  }
}
