// @ref llp/0035-one-device-per-worktree.rfc.md §Reap
// The commands that a device message names.
import { PROGRAM_PREFIX } from '../programName';
import type { DevicePlatform } from './types';

/** With `platform`, the command keeps the worktree's device of the other platform. */
export function releaseCommand(platform?: DevicePlatform): string {
  return `${PROGRAM_PREFIX} dev:stop --release${platform ? ` --${platform}` : ''}`;
}

/** The command that ends a spawned emulator by hand. */
export function killStep(emulatorPid: number): string {
  return `kill ${emulatorPid}`;
}

/** Text followed by the How line for `step`. */
export function withHow(text: string, step: string): string {
  return `${text}\nHow: run "${step}".`;
}
