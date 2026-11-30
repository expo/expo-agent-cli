import {
  isNativePlatformFlag,
  namedPlatformFlags,
  resolvePlatformFlag,
} from '../plan/platformFlags';
import type { DeviceBackend, PlanPlatform } from '../plan/types';
import { PROGRAM_PREFIX } from '../programName';
import { resolveDeviceBackend } from '../settings/parse';
import { CONFIG_LOCATION } from '../settings/read';
import {
  EMPTY_SETTINGS,
  type AgentCliSettings,
  type BuildBackend,
  type RunTarget,
} from '../settings/types';
import { env } from '../utils/env';
import { CommandError } from '../utils/errors';
import { CALLER_ARGV_ENV, resolveDeviceOption, withoutDeviceArgs } from './deviceOption';
import { withoutPortArgs } from './forwardedArgs';
import { assertKnownDevFlags } from './knownFlags';

/**
 * Flags that `@expo/agent-cli dev` handles itself and does not forward to the `expo` CLI.
 *
 * The same list `DEV_OWN_FLAGS` names, minus `--help`/`-h`, which never reach this resolver: the
 * command module answers them and exits before it is called.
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

/**
 * What `@expo/agent-cli dev` does with the project.
 *
 * @see llp/0004-smart-start-and-project-state.rfc.md §Plan contract
 */
export type DevMode =
  /** Emit the plan, then run its steps. The default. */
  | 'run'
  /** Emit the plan of what must run, then exit without running it (`--plan`). */
  | 'plan';

export interface DevOptions {
  mode: DevMode;
  device?: string;
  /** Arguments to append after the plan's own, when spawning the `expo` CLI. */
  expoArgs: string[];
  /** Sync skills shortly after the dev server starts, cleared by `--no-agent-skills`. */
  agentSkills: boolean;
  /**
   * Platform asked for on the command line, which the plan engine targets.
   *
   * Required, like `smoke`'s: the plan differs per platform — what gets built, which device the
   * app lands on — and the old host-based guess was wrong on any Mac developing for Android.
   *
   * @ref llp/0005-runtime-loop-tools.rfc.md §Which platform is the caller's to say
   */
  platform: PlanPlatform;
  /**
   * Where the caller asked the native build to run (`--eas`, `--local`), or null when neither.
   *
   * The top of the precedence ladder: a flag beats the project's `@expo/agent-cli` config, which beats
   * what the toolchain probe found (llp/0015 §The selection).
   */
  buildBackend: BuildBackend | null;
  /**
   * Where the app runs: a device on this machine, or an EAS Simulator session.
   *
   * @ref llp/0027-everything-on-eas.rfc.md
   * `eas` when `--eas` was passed, or when the config says `deviceBackend: "eas"` and no flag
   * overrides it (llp/0015 §The device backend). It also implies `--tunnel`, because a session on
   * EAS cannot reach this machine's loopback.
   */
  deviceBackend: DeviceBackend;
  /** Whether {@link deviceBackend} came from a flag, from the config, or from neither. */
  deviceBackendSource: 'flag' | 'config' | 'default';
  /**
   * Which app the caller asked the plan to aim at (`--go`, `--dev-client`), or null when neither.
   *
   * Both are `expo start` flags this command also reads, so asking for a development build on a
   * project Expo Go could run needs no name of its own.
   */
  runTarget: RunTarget | null;
  /** Print the plan as JSON instead of a table (`--json`). */
  json: boolean;
  /** Attach the state-aware next actions to the output, cleared by `--no-followups`. */
  followups: boolean;
  /**
   * Whether the probe's fingerprint may be answered out of the project's own `.expo` record
   * (`--no-fingerprint-cache` clears it).
   *
   * @see llp/0023-fingerprint-caching.rfc.md
   * The hash this command reads decides whether the plan contains a build, so the flag exists here
   * for the same reason it exists on `status`: a caller who wants the plan decided on a measurement
   * rather than on a revalidated record can say so.
   */
  fingerprintCache: boolean;
  /**
   * Whether this run opens the app on the platform's device once the dev server is up.
   * `--no-open` clears it, for a caller that opens the app itself — `smoke` does, and so does an
   * agent that follows with `navigate`.
   *
   * The open is this command's own act (`./openApp.ts`), through the device tools and never
   * AppleScript, so it works headless and needs no macOS Automation grant.
   *
   * @ref llp/0026-dev-owns-the-open.rfc.md
   */
  open: boolean;
  /**
   * Port the dev server is asked to listen on (`--port`), or null when the command line names none.
   *
   * `dev` owns the port: the flag is not forwarded as typed, and every step that serves gets
   * `--port` with this port, or with the free one `dev` picked when it is null. Naming it here also
   * gives the follow-ups a port they can vouch for.
   *
   * Naming it also makes the port a **requirement**: a run whose named port is taken fails rather
   * than moving to a free one (`src/dev/portCollision.ts`).
   */
  port: number | null;
  /**
   * Run the dev server in a process of its own and give the terminal back (`--detach`).
   *
   * @see llp/0004-smart-start-and-project-state.rfc.md §Daemonization
   */
  detach: boolean;
  /** Under `--detach`, also wait for the bundler to answer before reporting (`--wait-ready`). */
  waitReady: boolean;
  /** How long a detached start may take before the parent gives up on it. */
  detachTimeoutMs: number;
  /**
   * The command line to start the detached child with, i.e. this one minus the flags that are the
   * parent's. Recorded here so the resolver stays the one place that reads argv.
   */
  detachArgv: string[];
  /** The command line the caller typed, which a How line repeats; a detached child's parent gives it. */
  callerArgv: string[];
  /**
   * This run is the child of a `dev --detach`. It keeps the EAS session it starts when Metro exits
   * (llp/0035 §Preserved sessions).
   */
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
 * Split `@expo/agent-cli dev` arguments into the `expo start` passthrough, the skill-sync decision, and
 * the plan-engine inputs.
 *
 * Running the plan is the default; `--plan` is the escape hatch that runs nothing at all. The
 * plain `expo start` wrapper is a command of its own now (`@expo/agent-cli start`), so this resolver has
 * no passthrough mode to pick.
 *
 * @see llp/0003-knowledge-tools-and-skills.rfc.md §Skills shipped from Expo modules
 * @see llp/0004-smart-start-and-project-state.rfc.md §Plan contract
 * @throws {CommandError} `BAD_ARGS` when an option belongs to neither CLI, when two options ask
 * for opposite things, or when `--port` names something that is not a port.
 */
export function resolveDevOptions(
  argv: string[],
  settings: AgentCliSettings = EMPTY_SETTINGS
): DevOptions {
  // First, and before any of the combination rules below: an option neither this command nor
  // `expo start` has cannot have a meaningful interaction with one that exists, and it used to be
  // forwarded — reported by the Expo CLI a step later, or dropped outright by a plan that does not
  // end in `expo start` [friction run 5, F48-3].
  assertKnownDevFlags(argv);

  // For the errors below: the platform the caller named, read leniently, so every message can
  // quote a command line that would run. The strict read comes last — a caller with two things
  // wrong should hear about the more specific one first, the way `smoke` orders its errors.
  const example = resolvePlatformFlag(argv) ?? 'ios';

  const detach = argv.includes('--detach');
  const waitReady = argv.includes('--wait-ready');
  if (waitReady && !detach) {
    throw waitReadyWithoutDetach(example);
  }
  if (detach && argv.includes('--plan')) {
    throw detachWithPlan(example);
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
    // `--port` is stripped: `dev` owns the port and sets it on every step that serves
    // (`./portCollision.ts`). A native platform flag is stripped too: it names what the plan is
    // for, and this command performs the open itself (`./openApp.ts`) — handing it to `expo start`
    // would open the app a second way, through the osascript that dies without an Automation grant.
    // `--web` stays: serving the web bundle is `expo start`'s own job.
    expoArgs: [
      ...withoutPortArgs(
        withoutDeviceArgs(argv).filter(
          (arg) => !AGENT_CLI_ONLY_FLAGS.includes(arg) && !isNativePlatformFlag(arg)
        )
      ),
      // @ref llp/0027-everything-on-eas.rfc.md §The dev server is tunnelled
      // Implied, never asked for: an EAS Simulator session is a machine in a datacenter, and
      // `exp://127.0.0.1:8081` names *its* loopback. A caller who typed `--tunnel` already has it.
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
    detachTimeoutMs: env.AGENT_CLI_DETACH_TIMEOUT_MS,
    // The child's argv is built from the same list, so a flag added to this command reaches the
    // detached run without a second place to remember.
    detachArgv: argv,
    callerArgv: callerArgvOf(argv, detachedChild),
    detachedChild,
  };
}

/**
 * The platform this run is for. Required, and the one flag of this command with no default.
 *
 * It used to default from the host — iOS on a Mac, Android elsewhere — and the guessed platform
 * never reached `expo start`, so the plan opened nothing on a device. `smoke` dropped the same
 * guess for the same reason (llp/0005 §Which platform is the caller's to say); `dev` follows it,
 * with `--web` as a third answer because serving the web bundle is a plan this command owns.
 *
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
    // One line, like `smoke`'s: a required flag that was not passed is obvious from the command
    // line, and the reasoning lives here rather than in front of somebody who needs five characters.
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
 * Which app the caller asked the plan to aim at, or null when they did not say.
 *
 * `--go` and `--dev-client` are `expo start`'s own flags and keep being forwarded to it. What is
 * new is that this command reads them *first*, as the run target the plan is decided against: a
 * project Expo Go can run is planned as a development build when `--dev-client` says so.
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
function waitReadyWithoutDetach(example: string): CommandError {
  // The smoke example needs a device platform, which `web` is not.
  const smokeExample = example === 'web' ? 'ios' : example;
  const error = new CommandError(
    'BAD_ARGS',
    [
      `--wait-ready only means something with --detach, and --detach was not passed.`,
      `Why: without --detach this command runs the dev server in the foreground and does not return until it stops, so there is no moment at which it could report that the bundler is ready.`,
      `How: pass both ("${PROGRAM_PREFIX} dev --${example} --detach --wait-ready"), or check a dev server that is already running with "${PROGRAM_PREFIX} smoke --${smokeExample}".`,
    ].join('\n')
  );
  error.suggestedCommand = `${PROGRAM_PREFIX} dev --${example} --detach --wait-ready`;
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

/**
 * The port `--port` asked for, or null when it was not passed.
 *
 * Only before a `--` separator, which is where `readPortArg` stops too: everything after it is
 * forwarded to something else, and a `--port` there is that tool's. An unusable value is reported
 * here rather than by `expo start` a minute later, which is what every other flag of this command
 * already does.
 */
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
