// @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization

import { PROGRAM_PREFIX } from '../programName';
import { parseArgsOrThrow, strayArgumentError } from '../utils/args';
import { CommandError } from '../utils/errors';

/** Holds a Metro start-up and the error after it, without filling an agent's context. */
export const DEFAULT_LOG_TAIL_LINES = 100;

/** So `--tail 1e9` is reported here, not read. */
const MAX_LOG_TAIL_LINES = 100_000;

export interface DevLogsOptions {
  tail: number;
  json: boolean;
  followups: boolean;
}

const LOGS_ARGS = {
  // Read as a string so an unusable value is reported as the user typed it.
  '--tail': String,
  '--json': Boolean,
  '--no-followups': Boolean,
};

/**
 * @throws {CommandError} `BAD_ARGS` for an unknown flag, an unusable `--tail`, or a stray argument.
 */
export function resolveDevLogsOptions(argv: string[]): DevLogsOptions {
  const args = parseArgsOrThrow(LOGS_ARGS, argv, 'dev:logs');
  if (args._.length > 0) {
    throw strayArgumentError('dev:logs', args._, {
      hint: `this command reads the log of this project's own detached dev server and takes no target. To read fewer or more lines, pass --tail ${args._[0]}.`,
    });
  }

  return {
    tail: resolveTail(args['--tail']),
    json: !!args['--json'],
    followups: !args['--no-followups'],
  };
}

/** `0` is rejected: no lines printed looks the same as an empty log. */
function resolveTail(value: unknown): number {
  if (value == null) {
    return DEFAULT_LOG_TAIL_LINES;
  }
  const tail = Number(value);
  if (!Number.isInteger(tail) || tail < 1 || tail > MAX_LOG_TAIL_LINES) {
    throw new CommandError(
      'BAD_ARGS',
      [
        `--tail must be a whole number of lines from 1 to ${MAX_LOG_TAIL_LINES}, but got ${String(value) || '(nothing)'}.`,
        `Why: it is how many lines from the end of the log to print, and a log has a whole number of them.`,
        `How: pass one, as in "${PROGRAM_PREFIX} dev:logs --tail 200". Leaving it out prints the last ${DEFAULT_LOG_TAIL_LINES}.`,
      ].join('\n')
    );
  }
  return tail;
}
