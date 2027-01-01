// @ref llp/0010-agent-conventions.rfc.md §Exit codes
import os from 'node:os';

import { CommandError } from '../utils/errors';
import type { SubprocessResult } from '../utils/subprocess';

/** Stop when a signal ended this step: its child can exit with 0, and that is not an answer. */
export function assertNotInterrupted({ signal }: SubprocessResult): void {
  if (!signal) {
    return;
  }
  const error = new CommandError(
    'TYPECHECK_INTERRUPTED',
    `The check stopped on ${signal} before it had an answer, so this project's types are unknown.`
  );
  error.exitCode = 128 + os.constants.signals[signal];
  throw error;
}
