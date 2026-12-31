// @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization

import { releaseCommand } from '../deviceBinding/manualStep';
import { PROGRAM_PREFIX } from '../programName';
import { parseArgsOrThrow, resolveDuration, strayArgumentError } from '../utils/args';
import { CommandError } from '../utils/errors';

export const DEFAULT_DEV_STOP_TIMEOUT_MS = 10_000;

export const DEFAULT_DEV_STOP_SIGNAL: NodeJS.Signals = 'SIGTERM';

/** A closed list: with `SIGHUP` or `SIGUSR2` the caller would have to know what a dev server does with one. */
export const DEV_STOP_SIGNALS: NodeJS.Signals[] = ['SIGTERM', 'SIGINT', 'SIGKILL'];

export interface DevStopOptions {
  /**
   * `--eas`: also end this project's EAS Simulator session.
   * @ref llp/0027-everything-on-eas.rfc.md §dev:stop
   */
  eas: boolean;
  /** `--release` deletes the created simulator. Internal: smoke parks it for its next run. */
  release: false | 'delete' | 'park';
  /** The one platform to release, or both when it is absent. */
  platform?: 'ios' | 'android';
  /** Port to look at when no lock answers, or null to look at none (llp/0005 §Stopping the app rejects 8081). */
  port: number | null;
  signal: NodeJS.Signals;
  /** Stop a dev server on `--port` that no lock answers for. */
  force: boolean;
  /** How long to wait for it to go, in milliseconds. */
  timeoutMs: number;
  /** Print the result as one JSON object instead of the human summary (`--json`). */
  json: boolean;
  /** Attach the state-aware next actions to the output, cleared by `--no-followups`. */
  followups: boolean;
}

const DEV_STOP_ARGS = {
  '--eas': Boolean,
  '--release': Boolean,
  '--ios': Boolean,
  '--android': Boolean,
  '--port': String,
  '--signal': String,
  '--force': Boolean,
  '--timeout': String,
  '--json': Boolean,
  '--no-followups': Boolean,
  '-p': '--port',
};

/**
 * @throws {CommandError} `BAD_ARGS` for an unusable port, signal or timeout, a platform with no
 * `--release`, or a positional argument.
 */
export function resolveDevStopOptions(argv: string[]): DevStopOptions {
  const args = parseArgsOrThrow(DEV_STOP_ARGS, argv, 'dev:stop');

  // @ref llp/0010-agent-conventions.rfc.md §Registry rules.
  if (args._.length > 0) {
    throw strayArgumentError('dev:stop', args._, {
      hint: `this command stops the dev server of the project it runs in. To name a port, pass it as a flag: ${PROGRAM_PREFIX} dev:stop --port ${args._[0]}`,
    });
  }

  const signal = (args['--signal'] ?? DEFAULT_DEV_STOP_SIGNAL) as NodeJS.Signals;
  if (!DEV_STOP_SIGNALS.includes(signal)) {
    throw new CommandError(
      'BAD_ARGS',
      `--signal is "${args['--signal']}", which is not one of ${DEV_STOP_SIGNALS.join(', ')}. Leave it out for SIGTERM, which lets the dev server shut its bundler down.`
    );
  }

  const [platform, second] = (['ios', 'android'] as const).filter((it) => args[`--${it}`]);
  if (platform && !args['--release']) {
    throw new CommandError(
      'BAD_ARGS',
      `--${platform} chooses the device that --release lets go of, and --release is absent.\nHow: run "${releaseCommand(second ? undefined : platform)}".`
    );
  }

  return {
    eas: !!args['--eas'],
    release: args['--release'] ? 'delete' : false,
    ...(platform && !second ? { platform } : {}),
    port: args['--port'] == null ? null : parsePort(args['--port']),
    signal,
    force: !!args['--force'],
    timeoutMs: resolveDuration(args['--timeout'], '--timeout', DEFAULT_DEV_STOP_TIMEOUT_MS, {
      allowZero: false,
    }),
    json: !!args['--json'],
    followups: !args['--no-followups'],
  };
}

function parsePort(value: unknown): number {
  const port = Number(String(value).trim());
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new CommandError(
      'BAD_ARGS',
      `--port is "${value}", which is not a TCP port. Pass the port the dev server listens on, for example --port 8081.`
    );
  }
  return port;
}
