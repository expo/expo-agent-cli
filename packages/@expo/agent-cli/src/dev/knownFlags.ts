// @ref llp/0010-agent-conventions.rfc.md §The `--json` error envelope
// @ref llp/0006-agent-native-cli-surface.rfc.md §Errors are prompts
// The two lists below are all that `dev` accepts, and anything else is refused before a step is
// decided. A plan that ends in `expo prebuild` or `expo run:*` forwards nothing, so an unknown flag
// would otherwise be dropped silently.
//
// `EXPO_START_FLAGS` copies the `expo start` schema by hand. Add a flag that `expo start` gains to
// it too, or `dev` refuses that flag.

import { isNegativeNumber } from '../utils/args';
import { unknownOptionError } from '../utils/unknownOption';

/**
 * Options `dev` acts on itself and never forwards. `--port`, `--go` and `--dev-client` are
 * `expo start`'s, so they are in the list below, though `dev` also reads them.
 */
export const DEV_OWN_FLAGS: readonly string[] = [
  '--device',
  '--eas',
  '--local',
  '--no-open',
  '--no-agent-skills',
  '--no-followups',
  '--no-fingerprint-cache',
  '--plan',
  '--json',
  '--detach',
  '--wait-ready',
  '--timeout',
];

/**
 * Options of `expo start` that `dev` forwards to the step its plan ends with. From the `assertArgs`
 * schema of `@expo/cli` `src/start/index.ts`, without `--help`/`-h`.
 */
export const EXPO_START_FLAGS: readonly string[] = [
  '--clear',
  '--max-workers',
  '--no-dev',
  '--minify',
  '--https',
  '--private-key-path',
  '--port',
  '--dev-client',
  '--scheme',
  '--android',
  '--ios',
  '--web',
  '--host',
  '--tunnel',
  '--lan',
  '--localhost',
  '--offline',
  '--go',
  '--reset-cache',
  '-c',
  '-p',
  '-a',
  '-i',
  '-w',
  '-m',
  '-d',
  '-g',
];

/** The options of both lists that take a value. */
export const DEV_VALUE_FLAGS: readonly string[] = [
  '--device',
  '--timeout',
  '--max-workers',
  '--private-key-path',
  '--port',
  '-p',
  '--scheme',
  '--host',
  '-m',
];

const KNOWN_DEV_FLAGS = new Set([...DEV_OWN_FLAGS, ...EXPO_START_FLAGS]);

/**
 * Refuse an option neither this command nor `expo start` has. An argument that begins with `-` is an
 * option, except a negative number after an option that takes a value.
 *
 * @throws {CommandError} `BAD_ARGS` naming the option, and the sibling command that has it when
 * one does ({@link import('../utils/unknownOption').OPTION_OWNERS}).
 */
export function assertKnownDevFlags(argv: readonly string[]): void {
  const separator = argv.indexOf('--');
  const own = separator >= 0 ? argv.slice(0, separator) : argv;

  for (const [index, arg] of own.entries()) {
    const isValue = isNegativeNumber(arg) && DEV_VALUE_FLAGS.includes(own[index - 1] ?? '');
    if (!arg.startsWith('-') || arg === '-' || isValue) {
      continue;
    }
    const flag = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg;
    if (!KNOWN_DEV_FLAGS.has(flag)) {
      throw unknownOptionError('dev', flag);
    }
  }
}
