// @ref llp/0010-agent-conventions.rfc.md §Exit codes
import os from 'node:os';

import { CommandError } from '../utils/errors';
import type { SubprocessResult } from '../utils/subprocess';

/** Stop when a signal reached this step: its child can exit with 0, and that is not an answer. */
export function assertNotInterrupted({ interruptedBy }: SubprocessResult): void {
  if (!interruptedBy) {
    return;
  }
  const error = new CommandError(
    'TYPECHECK_INTERRUPTED',
    `The check stopped on ${interruptedBy} before it had an answer, so this project's types are unknown.`
  );
  error.exitCode = 128 + os.constants.signals[interruptedBy];
  throw error;
}
