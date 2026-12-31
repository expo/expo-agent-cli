// @ref llp/0035-one-device-per-worktree.rfc.md §Choice
import type { ExplicitRequest } from '../deviceBinding/explicit';
import { CommandError } from '../utils/errors';
import { takeValueFlag } from './forwardedArgs';

/** Set by a detached `dev` on its child, whose own argv lacks the parent's `--detach`, `--wait-ready` and `--json`. */
export const CALLER_ARGV_ENV = '__EXPO_AGENT_CLI_CALLER_ARGV';

/** `--device`'s value, and the caller's arguments without it, which a refusal's How repeats. */
export function explicitRequestOf(
  device: string | undefined,
  callerArgv: readonly string[]
): ExplicitRequest | undefined {
  return device === undefined ? undefined : { query: device, rerun: withoutDeviceArgs(callerArgv) };
}

export function resolveDeviceOption(argv: string[]): string | undefined {
  const { value } = takeValueFlag(argv, ['--device']);
  if (value !== undefined && (!value?.trim() || value.startsWith('-')))
    throw new CommandError(
      'BAD_ARGS',
      '--device needs a simulator name or ID, or an Android serial or model.'
    );
  return value;
}

export function withoutDeviceArgs(argv: readonly string[]): string[] {
  return takeValueFlag(argv, ['--device']).rest;
}
