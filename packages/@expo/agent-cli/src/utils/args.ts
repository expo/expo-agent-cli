// Common utilities for interacting with `args` library.
// These functions should be used by every command.
import arg from 'arg';

import { PROGRAM_NAME, PROGRAM_PREFIX } from '../programName';
import { CommandError } from './errors';
import { argParseError, longNameOf } from './unknownOption';

/**
 * What a command does with the arguments that are not options.
 *
 * Stated per command rather than inferred, and with no default, so the type checker asks the
 * question of every caller of {@link assertWithOptionsArgs} — including the next one somebody writes.
 * A command that drops an argument it has no place for reports success for work the caller did
 * not ask for.
 *
 * @ref llp/0010-agent-conventions.rfc.md §Registry rules
 */
export type PositionalArgPolicy =
  /** This command reads no positional arguments, so one that arrives is a `BAD_ARGS` error. */
  | 'none'
  /** This command reads `args._` itself and validates it there, e.g. `docs:search <query>`. */
  | 'own';

export interface AssertArgsOptions {
  argv: string[] | undefined;
  /** The command as a caller types it, e.g. `dev:stop`. Printed by the errors below. */
  command: string;
  /** What this command does with the arguments that are not options. */
  positionalArgs: PositionalArgPolicy;
  /**
   * One sentence for the caller who passed a positional argument to a `'none'` command, naming
   * what they probably meant — the flag that carries the value, most often.
   */
  strayHint?: string;
}

/** Whether an argument is a negative number, with or without a unit. No option has a digit for a name. */
export function isNegativeNumber(argument: string | undefined): boolean {
  return argument != null && /^-\d/.test(argument);
}

/** Stands before a value while `arg` runs. An argument cannot hold a NUL, so no typed value has one. */
const VALUE_MARK = '\0';

/**
 * Mark the values that `arg` reads wrong, so that it takes each one as it is.
 *
 * - `--tail -1`: `arg` reads `-1` as an option, unless the option is a `Number`. The options here are
 *   strings, so that an error can quote the value as typed.
 * - `--message=<text>`: `arg` drops the text after the first line.
 */
function markValues(schema: arg.Spec, argv: string[]): string[] {
  const marked: string[] = [];
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index]!;
    if (argument === '--') {
      return [...marked, ...argv.slice(index)];
    }
    const equals = argument.startsWith('--') ? argument.indexOf('=') : -1;
    const option = equals < 0 ? argument : argument.slice(0, equals);
    const type = option.startsWith('-') ? schema[longNameOf(schema, option)] : undefined;
    const takesValue = type != null && type !== Boolean;
    if (takesValue && equals >= 0) {
      marked.push(option, VALUE_MARK + argument.slice(equals + 1));
    } else if (takesValue && isNegativeNumber(argv[index + 1])) {
      marked.push(option, VALUE_MARK + argv[++index]);
    } else {
      marked.push(argument);
    }
  }
  return marked;
}

function withoutMark(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(withoutMark);
  }
  return typeof value === 'string' ? value.replace(VALUE_MARK, '') : value;
}

/**
 * Parse args, and throw a user's mistake as a `CommandError`.
 *
 * Thrown, not printed: `reportCmdError` attaches the `cli:error` event, the `Try:` line, the exit
 * code and the `--json` envelope to what a command throws (llp/0010 §The `--json` error envelope).
 */
function parse(schema: arg.Spec, argv: string[], command: string): arg.Result<arg.Spec> {
  try {
    const result = arg(schema, { argv: markValues(schema, argv) });
    return Object.fromEntries(
      Object.entries(result).map(([name, value]) => [name, withoutMark(value)])
    ) as arg.Result<arg.Spec>;
  } catch (error: any) {
    // Only errors from `arg` that do not start with `ARG_CONFIG_` are user input errors. The rest
    // are mistakes in this CLI's own schema.
    // See: https://github.com/vercel/arg/releases/tag/5.0.0
    if ('code' in error && error.code.startsWith('ARG_') && !error.code.startsWith('ARG_CONFIG_')) {
      throw argParseError(command, schema, error.message, error.code);
    }
    throw error;
  }
}

/**
 * Parse args, assert unknown options, and reject the positional arguments the command has no
 * place for.
 *
 * @param schema the `args` schema for parsing the command line arguments.
 * @returns processed args object.
 */
export function assertWithOptionsArgs(
  schema: arg.Spec,
  { argv, command, positionalArgs, strayHint }: AssertArgsOptions
): arg.Result<arg.Spec> {
  const result = parse(schema, argv ?? [], command);
  if (positionalArgs === 'none' && result._.length > 0) {
    throw strayArgumentError(command, result._, { hint: strayHint });
  }
  return result;
}

/**
 * The error for an argument a command has no place for.
 *
 * Shared by {@link assertWithOptionsArgs} and by the `resolve*Options` functions, so the one mistake
 * reads the same wherever it is caught.
 *
 * @param command the command as a caller types it, e.g. `dev:stop`.
 * @param positional the arguments that were not options, as `arg` collected them.
 * @param options.hint one sentence naming what the caller probably meant.
 */
export function strayArgumentError(
  command: string,
  positional: readonly (string | number)[],
  { hint }: { hint?: string } = {}
): CommandError {
  const stray = positional.map(String);
  const error = new CommandError(
    'BAD_ARGS',
    [
      `Unexpected argument: ${stray[0]}. "${PROGRAM_NAME} ${command}" reads no positional arguments${stray.length > 1 ? `, and ${stray.length} were passed (${stray.join(' ')})` : ''}.`,
      `Why: nothing in this command consumes it, so it would have been dropped and the command would have run as if it were not there — and reported success.`,
      hint
        ? `How: ${hint}`
        : `How: run "${PROGRAM_PREFIX} ${command} --help" for the options this command does take.`,
    ].join('\n')
  );
  error.suggestedCommand = `${PROGRAM_PREFIX} ${command} --help`;
  return error;
}

/**
 * Parse args and report unknown options as a `CommandError` instead of exiting.
 *
 * Use this when the arguments of a subcommand are resolved by a pure function: the caller keeps
 * one error path for both a bad flag and a bad value, and the resolver stays testable.
 *
 * @param command the command as a caller types it, e.g. `dev:stop`. Required, and not inferred,
 * because it is what the error names — both in the `Try:` line and in the sentence that says which
 * *other* command takes the option ({@link import('./unknownOption').OPTION_OWNERS}).
 */
export function parseArgsOrThrow(
  schema: arg.Spec,
  argv: string[],
  command: string
): arg.Result<arg.Spec> {
  return parse(schema, argv, command);
}

/**
 * Units a duration flag may be spelled with, as the milliseconds one of them is worth.
 *
 * A bare number stays milliseconds, which is what every flag meant before the units existed and
 * what a value computed by a caller still is. The suffixes exist for the durations a person types:
 * `--timeout 2700000` and `--timeout 45m` are the same wait, and only one of them can be read back.
 */
const DURATION_UNITS: Record<string, number> = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
};

/** A bare number in the same decimal spelling as the number in {@link DURATION_WITH_UNIT}. */
const BARE_DURATION = /^\d+(?:\.\d+)?$/;

/** A number with one of {@link DURATION_UNITS} attached, e.g. `90s`. */
const DURATION_WITH_UNIT = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/;

/**
 * The metavariable every duration flag prints in its `--help` option line.
 *
 * `<ms>` was a lie of omission: the flags have accepted `90s` and `2h` since the units existed, and
 * an agent that copies the stated type never tries anything else. One spelling here means a flag
 * that starts accepting durations cannot document itself as milliseconds by accident.
 */
export const DURATION_METAVAR = '<duration>';

/**
 * The line a `--help` prints once to say what {@link DURATION_METAVAR} accepts.
 *
 * Kept next to {@link resolveDuration} and to the error it throws, so the three spellings a user
 * can meet — the option line, this note, and the rejection — cannot drift apart.
 */
export const DURATION_HELP_NOTE =
  'Durations are milliseconds, or a number with a unit: 90s, 30m, 2h.';

/**
 * Read a duration flag in milliseconds, or fall back when the caller named none.
 *
 * The value arrives as a string rather than through a numeric `arg` handler, so an unusable one is
 * reported as the user typed it instead of as the `NaN` a handler would have produced.
 *
 * A bare number is milliseconds; `90s`, `30m` and `2h` are the same duration spelled the way a
 * person says it. Nothing else is accepted, so a typo is an error rather than a silently truncated
 * number — `Number('45min')` is `NaN`, but `parseInt` would have made it 45.
 *
 * Every command that waits takes one of these, so the rule lives here: one spelling of the error,
 * one answer for `0`, and one place to change either.
 *
 * @param value The raw flag value, or null/undefined when it was not passed.
 * @param flag The flag name, for the error message, e.g. `--timeout`.
 * @param fallback The duration to use when the flag was not passed.
 * @param allowZero Whether `0` is a duration this flag accepts, e.g. a window that collects
 *   nothing. A timeout of `0` is a mistake, so the flags that mean "wait" reject it.
 * @throws {CommandError} `BAD_ARGS` for a value that is not a usable duration.
 */
export function resolveDuration(
  value: unknown,
  flag: string,
  fallback: number,
  { allowZero }: { allowZero: boolean }
): number {
  if (value == null) {
    return fallback;
  }
  const duration = parseDuration(value);
  if (!Number.isFinite(duration) || duration < 0 || (!allowZero && duration <= 0)) {
    throw new CommandError(
      'BAD_ARGS',
      `${flag} must be a duration${allowZero ? ' of 0 or more' : ' greater than 0'} — milliseconds, or a number with a unit like 90s, 30m or 2h — but got ${value}.`
    );
  }
  return duration;
}

/** The milliseconds a duration value is worth, or `NaN` when it is not one. */
function parseDuration(value: unknown): number {
  if (typeof value === 'string') {
    const match = DURATION_WITH_UNIT.exec(value.trim());
    if (match) {
      return Number(match[1]) * DURATION_UNITS[match[2]!]!;
    }
    // `Number` alone would also read '', '1e3', '0x10' and '+100' as durations.
    return BARE_DURATION.test(value.trim()) ? Number(value) : NaN;
  }
  return Number(value);
}
