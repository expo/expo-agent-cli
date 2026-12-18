import {
  isNativePlatformFlag,
  namedPlatformFlags,
  resolvePlatformFlag,
} from '../plan/platformFlags';
import type { DeviceBackend, PlanPlatform } from '../plan/types';
import { rerunDevCommand } from '../plan/rerun';
import { PROGRAM_PREFIX } from '../programName';
import { resolveDeviceBackend } from '../settings/parse';
import { CONFIG_LOCATION } from '../settings/read';
import {
  EMPTY_SETTINGS,
  type AgentCliSettings,
  type BuildBackend,
  type RunTarget,
} from '../settings/types';
import { resolveDuration } from '../utils/args';
import { env } from '../utils/env';
import { CommandError } from '../utils/errors';
import { CALLER_ARGV_ENV, resolveDeviceOption, withoutDeviceArgs } from './deviceOption';
import { withoutPortArgs } from './forwardedArgs';
import { assertKnownDevFlags } from './knownFlags';

/**
 * `DEV_OWN_FLAGS` without `--device`, which `withoutDeviceArgs` strips with its value, and without
 * `--help`/`-h`, which never reach this resolver.
 */
const AGENT_CLI_ONLY_FLAGS = [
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
];

export interface DevOptions {
  /**
   * `plan` (`--plan`) emits the plan and exits without running it.
   *
   * @see llp/0004-smart-start-and-project-state.rfc.md §Plan contract
   */
  mode: 'run' | 'plan';
  device?: string;
  /** Arguments to append after the plan's own, when spawning the `expo` CLI. */
  expoArgs: string[];
  /** Sync skills shortly after the dev server starts, cleared by `--no-agent-skills`. */
  agentSkills: boolean;
  /** @ref llp/0005-runtime-loop-tools.rfc.md §Which platform is the caller's to say */
  platform: PlanPlatform;
  /** `--eas` or `--local`. A flag beats the config, which beats the probe (llp/0015 §The selection). */
  buildBackend: BuildBackend | null;
  /**
   * @ref llp/0027-everything-on-eas.rfc.md
   * `eas` from `--eas`, or from the config with no flag (llp/0015 §The device backend).
   */
  deviceBackend: DeviceBackend;
  deviceBackendSource: 'flag' | 'config' | 'default';
  /** `--go` or `--dev-client`, which `expo start` also takes. */
  runTarget: RunTarget | null;
  json: boolean;
  followups: boolean;
  /** @see llp/0023-fingerprint-caching.rfc.md */
  fingerprintCache: boolean;
  /**
   * `--no-open` clears it, for a caller that opens the app itself, like `smoke` or `navigate`.
   *
   * @ref llp/0026-dev-owns-the-open.rfc.md
   */
  open: boolean;
  /**
   * `--port`, or null. Every step that serves gets this port, or a free one when it is null. A named
   * port is a requirement: a run whose named port is taken fails (`src/dev/portCollision.ts`).
   */
  port: number | null;
  /** @see llp/0004-smart-start-and-project-state.rfc.md §Daemonization */
  detach: boolean;
  waitReady: boolean;
  detachTimeoutMs: number;
  /** An explicit timeout shares one deadline across the detached readiness waits. */
  sharedDetachDeadline?: true;
  /** The child's command line. The resolver stays the one place that reads argv. */
  detachArgv: string[];
  /** The command line the caller typed, which a How line repeats; a detached child's parent gives it. */
  callerArgv: string[];
  /** The child of a `dev --detach` keeps its EAS session when Metro exits (llp/0035 §Preserved sessions). */
  detachedChild: boolean;
}

/** The platform of the EAS session this run opens the app on, or null when it opens none on EAS. */
export function easOpenPlatform(options: DevOptions): 'ios' | 'android' | null {
  return options.deviceBackend === 'eas' &&
    options.open &&
    (options.platform === 'ios' || options.platform === 'android')
    ? options.platform
    : null;
}

/** The platform this run asks to open its app on, on any device backend; null when none. */
export function requestedOpenPlatform(options: DevOptions): 'ios' | 'android' | null {
  return options.mode === 'run' &&
    options.open &&
    (options.platform === 'ios' || options.platform === 'android')
    ? options.platform
    : null;
}

/**
 * The platform of the local device this run opens the app on, or null when it opens none there:
 * on EAS, or with devices off (`AGENT_CLI_NO_DEVICE=1`, llp/0002 §Tier 0).
 */
export function localOpenPlatform(options: DevOptions): 'ios' | 'android' | null {
  return options.deviceBackend === 'eas' || process.env.AGENT_CLI_NO_DEVICE === '1'
    ? null
    : requestedOpenPlatform(options);
}

/** Read once, and removed so the child's own subprocesses never inherit it. */
function callerArgvOf(argv: string[], detachedChild: boolean): string[] {
  const value = process.env[CALLER_ARGV_ENV];
  delete process.env[CALLER_ARGV_ENV];
  if (!detachedChild || value === undefined) return argv;
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) && parsed.every((arg) => typeof arg === 'string') ? parsed : argv;
  } catch {
    return argv;
  }
}

/**
 * @see llp/0003-knowledge-tools-and-skills.rfc.md §Skills shipped from Expo modules
 * @see llp/0004-smart-start-and-project-state.rfc.md §Plan contract
 * @throws {CommandError} `BAD_ARGS` when an option belongs to neither CLI, when two options ask
 * for opposite things, or when `--port` names something that is not a port.
 */
export function resolveDevOptions(
  argv: string[],
  settings: AgentCliSettings = EMPTY_SETTINGS
): DevOptions {
  // Before the combination rules: an unknown option has no meaningful combination.
  assertKnownDevFlags(argv);

  // Read leniently, so every error below can quote a command line that runs. The strict read comes
  // last, so a caller with two mistakes hears the more specific one first.
  const example = resolvePlatformFlag(argv) ?? 'ios';

  const detach = argv.includes('--detach');
  const waitReady = argv.includes('--wait-ready');
  if (waitReady && !detach) {
    throw waitReadyWithoutDetach(example, argv);
  }
  if (detach && argv.includes('--plan')) {
    throw detachWithPlan(example);
  }

  const { timeoutMs, remainingArgv } = resolveDetachTimeout(argv);
  const separator = remainingArgv.indexOf('--');
  const own = separator < 0 ? remainingArgv : remainingArgv.slice(0, separator);
  if (timeoutMs !== undefined && (!own.includes('--detach') || !own.includes('--wait-ready'))) {
    throw new CommandError('BAD_ARGS', '--timeout requires --detach --wait-ready.');
  }

  const buildBackend = resolveBuildBackend(argv, example);
  const runTarget = resolveRunTarget(argv, example);
  const port = resolvePort(argv, example);
  const device = resolveDeviceOption(argv);
  const open = !argv.includes('--no-open');
  const deviceBackend: DeviceBackend = resolveDeviceBackend(
    buildBackend,
    settings,
    resolvePlatformFlag(argv) ?? 'none'
  );
  const deviceBackendSource = buildBackend
    ? 'flag'
    : deviceBackend === 'eas'
      ? 'config'
      : 'default';
  const detachedChild = process.env.__EXPO_AGENT_CLI_DETACHED === '1';
  if (deviceBackend === 'eas') {
    assertEasRunFits(argv, deviceBackendSource === 'flag' ? 'flag' : 'config');
  }

  return {
    mode: argv.includes('--plan') ? 'plan' : 'run',
    ...(device === undefined ? {} : { device }),
    // `dev` sets `--port` on every step that serves. A native platform flag would make `expo start`
    // open the app a second time (llp/0026).
    expoArgs: [
      ...withoutPortArgs(
        withoutDeviceArgs(remainingArgv).filter(
          (arg) => !AGENT_CLI_ONLY_FLAGS.includes(arg) && !isNativePlatformFlag(arg)
        )
      ),
      // @ref llp/0027-everything-on-eas.rfc.md §The dev server is tunnelled
      ...(deviceBackend === 'eas' && !namesTunnel(argv) ? ['--tunnel'] : []),
    ],
    agentSkills: !argv.includes('--no-agent-skills'),
    platform: resolveRequiredPlatform(argv),
    buildBackend,
    deviceBackend,
    deviceBackendSource,
    runTarget,
    json: argv.includes('--json'),
    followups: !argv.includes('--no-followups'),
    fingerprintCache: !argv.includes('--no-fingerprint-cache'),
    open,
    port,
    detach,
    waitReady,
    detachTimeoutMs: timeoutMs ?? env.AGENT_CLI_DETACH_TIMEOUT_MS,
    ...(timeoutMs === undefined ? {} : { sharedDetachDeadline: true }),
    detachArgv: remainingArgv,
    callerArgv: callerArgvOf(argv, detachedChild),
    detachedChild,
  };
}

function resolveDetachTimeout(argv: string[]): {
  timeoutMs: number | undefined;
  remainingArgv: string[];
} {
  const end = argv.indexOf('--');
  const own = end < 0 ? argv : argv.slice(0, end);
  const remainingArgv: string[] = [];
  let timeoutMs: number | undefined;
  for (let index = 0; index < own.length; index++) {
    const arg = own[index]!;
    if (arg === '--timeout' || arg.startsWith('--timeout=')) {
      const value = arg === '--timeout' ? own[++index] : arg.slice('--timeout='.length);
      if (!value?.trim() || value.startsWith('-')) {
        throw new CommandError('BAD_ARGS', '--timeout needs a positive duration such as 20m.');
      }
      timeoutMs = Math.ceil(
        resolveDuration(value, '--timeout', env.AGENT_CLI_DETACH_TIMEOUT_MS, { allowZero: false })
      );
      if (timeoutMs > 2_147_483_647) {
        throw new CommandError('BAD_ARGS', '--timeout must be at most 2147483647ms.');
      }
    } else {
      remainingArgv.push(arg);
    }
  }
  return {
    timeoutMs,
    remainingArgv: end < 0 ? remainingArgv : [...remainingArgv, ...argv.slice(end)],
  };
}

/**
 * @ref llp/0025-dev-requires-platform.rfc.md
 *
 * @throws {CommandError} `BAD_ARGS` for no platform, or for two at once.
 */
function resolveRequiredPlatform(argv: string[]): PlanPlatform {
  const named = namedPlatformFlags(argv);
  if (named.length > 1) {
    throw new CommandError(
      'BAD_ARGS',
      `--${named[0]} and --${named[1]} name two platforms, and one run plans for one. Run it twice, once per platform.`
    );
  }
  if (named.length === 0) {
    const error = new CommandError(
      'BAD_ARGS',
      `Missing platform. Usage: ${PROGRAM_PREFIX} dev --ios|--android|--web, for example: ${PROGRAM_PREFIX} dev --ios`
    );
    error.suggestedCommand = `${PROGRAM_PREFIX} dev --ios`;
    throw error;
  }
  return named[0]!;
}

/** Whether the argv already asks `expo start` for a tunnel, in either spelling. */
function namesTunnel(argv: readonly string[]): boolean {
  const host = argv.indexOf('--host');
  return argv.includes('--tunnel') || (host >= 0 && argv[host + 1] === 'tunnel');
}

/**
 * The combinations a device on EAS has no meaning with, whether `--eas` or the config put it there.
 *
 * @ref llp/0027-everything-on-eas.rfc.md
 * @throws {CommandError} `BAD_ARGS` for `--web`, which EAS Simulator has no device for, and for a
 * host the session cannot reach (`--lan`, `--localhost`, `--host lan|localhost`).
 */
function assertEasRunFits(argv: string[], source: 'flag' | 'config'): void {
  const example = resolvePlatformFlag(argv) ?? 'ios';
  if (resolveDeviceOption(argv) !== undefined) {
    throw new CommandError(
      'BAD_ARGS',
      source === 'flag'
        ? '--device selects a local device and cannot be used with --eas. How: remove --device to use EAS Simulator.'
        : `--device selects a local device, and ${CONFIG_LOCATION} puts the ${example} device on EAS (deviceBackend: "eas"). How: add --local to use a local device, or remove --device to use EAS Simulator.`
    );
  }
  // With the config, `--web` beside a native flag is a two-platform error, which the platform check reports.
  if (source === 'flag' && argv.includes('--web')) {
    throw opposite(
      '--eas and --web ask for two different places to run the app, so this run has no plan.',
      'Why: --eas runs the app on an EAS Simulator session, which is an iOS simulator or an Android emulator in the cloud; --web serves it to a browser on this machine, which needs no build and no device.',
      `How: pass one. "${PROGRAM_PREFIX} dev --web" serves the web app here; "${PROGRAM_PREFIX} deploy" is the EAS command for the web app.`,
      `${PROGRAM_PREFIX} dev --web`
    );
  }
  const host = argv.indexOf('--host');
  const named =
    argv.find((arg) => arg === '--lan' || arg === '--localhost') ??
    (host >= 0 && (argv[host + 1] === 'lan' || argv[host + 1] === 'localhost')
      ? `--host ${argv[host + 1]}`
      : null);
  if (named && source === 'config') {
    throw opposite(
      `${named} names a dev server address the EAS Simulator session cannot reach, and ${CONFIG_LOCATION} puts the ${example} device on EAS (deviceBackend: "eas"), so this run has no plan.`,
      `Why: the session runs in a datacenter, and a LAN or loopback address names this machine's network. The session needs a tunnel, which this command sets up on its own.`,
      `How: drop ${named} to run on EAS, or add --local to run on this machine.`,
      `${PROGRAM_PREFIX} dev --${example} --local ${named}`
    );
  }
  if (named) {
    throw opposite(
      `--eas and ${named} name a dev server address the EAS Simulator session cannot reach, so this run has no plan.`,
      `Why: --eas opens the app on a session in a datacenter, and a LAN or loopback address names this machine's network. The session needs a tunnel, which --eas sets up on its own.`,
      `How: drop ${named}. "${PROGRAM_PREFIX} dev --${example} --eas" tunnels the dev server itself.`,
      `${PROGRAM_PREFIX} dev --${example} --eas`
    );
  }
}

/**
 * Where the caller asked the build to run, or null when they did not say.
 *
 * @throws {CommandError} `BAD_ARGS` when both flags are passed, which asks for two places at once.
 */
function resolveBuildBackend(argv: readonly string[], example: string): BuildBackend | null {
  const eas = argv.includes('--eas');
  const local = argv.includes('--local');
  if (eas && local) {
    throw opposite(
      '--eas and --local name two different places for one build, so this run has no build to plan.',
      'Why: --eas builds in the cloud on EAS, which needs an Expo account; --local builds on this machine, which needs Xcode or the Android SDK. A plan contains one build, and it happens in one place.',
      'How: pass whichever you meant. Passing neither lets this command choose — the plan says which place it picked and why, before anything runs.',
      `${PROGRAM_PREFIX} dev --${example} --plan --eas`
    );
  }
  return eas ? 'eas' : local ? 'local' : null;
}

/**
 * Which app the caller asked the plan to aim at, or null. `--go` and `--dev-client` stay forwarded
 * to `expo start` too.
 *
 * @throws {CommandError} `BAD_ARGS` when both are passed.
 */
function resolveRunTarget(argv: readonly string[], example: string): RunTarget | null {
  const go = argv.includes('--go') || argv.includes('-g');
  const devClient = argv.includes('--dev-client') || argv.includes('-d');
  if (go && devClient) {
    throw opposite(
      '--go and --dev-client name two different apps to run the project in, so this run has no target to plan for.',
      'Why: --go runs the project inside Expo Go, which needs no native build; --dev-client runs it inside a development build of this project, which needs one. A plan aims at one of them.',
      'How: pass whichever you meant. Passing neither lets this command choose — Expo Go when it can run the project, a development build when it cannot.',
      `${PROGRAM_PREFIX} dev --${example} --plan --dev-client`
    );
  }
  return go ? 'expo-go' : devClient ? 'dev-build' : null;
}

/** Two flags that ask for opposite things, in the three sentences every error here is made of. */
function opposite(what: string, why: string, how: string, suggestedCommand: string): CommandError {
  const error = new CommandError('BAD_ARGS', [what, why, how].join('\n'));
  error.suggestedCommand = suggestedCommand;
  return error;
}

/** `--wait-ready` waits for a dev server this run would not have started. */
function waitReadyWithoutDetach(example: PlanPlatform, argv: string[]): CommandError {
  if (argv.includes('--plan')) {
    const plan = rerunDevCommand(example, argv, { preserveRunMode: true });
    return opposite(
      '--wait-ready cannot be used with --plan.',
      'Why: a plan starts no dev server, so there is nothing to wait for.',
      `How: omit --wait-ready to see the plan with "${plan}".`,
      plan
    );
  }
  const command = rerunDevCommand(example, argv);
  // The smoke example needs a device platform, which `web` is not.
  const smokeExample = example === 'web' ? 'ios' : example;
  const error = new CommandError(
    'BAD_ARGS',
    [
      `--wait-ready only means something with --detach, and --detach was not passed.`,
      `Why: without --detach this command runs the dev server in the foreground and does not return until it stops, so there is no moment at which it could report that the bundler is ready.`,
      `How: pass both ("${command}"), or check a dev server that is already running with "${PROGRAM_PREFIX} smoke --${smokeExample}".`,
    ].join('\n')
  );
  error.suggestedCommand = command;
  return error;
}

/** `--plan` runs nothing, so there is nothing to detach. */
function detachWithPlan(example: string): CommandError {
  const error = new CommandError(
    'BAD_ARGS',
    [
      `--plan and --detach ask for opposite things, so this run would do nothing.`,
      `Why: --plan prints what would run and exits without running it, and --detach is about where the run goes. There is no plan-shaped thing to put in the background.`,
      `How: run "${PROGRAM_PREFIX} dev --${example} --plan" to see the plan, then "${PROGRAM_PREFIX} dev --${example} --detach" to run it in the background.`,
    ].join('\n')
  );
  error.suggestedCommand = `${PROGRAM_PREFIX} dev --${example} --plan`;
  return error;
}

/** The port `--port` asked for, or null. Only before `--`, where `readPortArg` stops too. */
function resolvePort(argv: string[], example: string): number | null {
  const separator = argv.indexOf('--');
  const own = separator >= 0 ? argv.slice(0, separator) : argv;

  let raw: string | undefined;
  let named = false;
  for (const [index, arg] of own.entries()) {
    if (arg === '--port' || arg === '-p') {
      named = true;
      raw = own[index + 1];
    } else if (/^(--port|-p)=/.test(arg)) {
      named = true;
      raw = arg.slice(arg.indexOf('=') + 1);
    }
  }
  if (!named) {
    return null;
  }

  // A flag that was passed and named nothing is a mistake, not an absent flag.
  const port = Number(raw);
  if (raw == null || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw badPort(raw ?? '', example);
  }
  return port;
}

function badPort(raw: string, example: string): CommandError {
  const error = new CommandError(
    'BAD_ARGS',
    [
      `--port must be a port number from 1 to 65535, but got ${raw || '(nothing)'}.`,
      `Why: the value is handed to "expo start", which listens on it.`,
      `How: pass one, as in "${PROGRAM_PREFIX} dev --${example} --port 8082". Leaving --port out lets this command pick a free port.`,
    ].join('\n')
  );
  error.suggestedCommand = `${PROGRAM_PREFIX} dev --${example} --port 8082`;
  return error;
}
