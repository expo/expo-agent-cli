// @ref llp/0005-runtime-loop-tools.rfc.md §The smoke gate
// @ref llp/0010-agent-conventions.rfc.md §Registry rules

import type { CloudPreference } from '../navigate/device';
import { PROGRAM_PREFIX } from '../programName';
import { resolveDevServerTarget } from '../runtime/devServer';
import { parseArgsOrThrow, resolveDuration, strayArgumentError } from '../utils/args';
import { CommandError } from '../utils/errors';
import { settingsDeviceBackend } from '../settings/parse';
import type { AgentCliSettings } from '../settings/types';

// Long enough to catch what the app throws while it settles; longer makes a healthy run feel like a hang.
export const DEFAULT_SMOKE_WINDOW_MS = 3_000;

export const DEFAULT_SMOKE_TIMEOUT_MS = 60_000;

// Contains a cold first bundle. Starting a dev server and booting a device have their own budgets
// (`./timeouts.ts`), not taken from this one (llp/0005 §The run brings its own environment).
export const DEFAULT_SMOKE_START_TIMEOUT_MS = 180_000;

// `AGENT_CLI_COLD_ATTACH_MS` is a harness switch: stub apps never attach, and waiting proves nothing.
export function coldWaitMs(defaultMs: number): number {
  const named = Number(process.env.AGENT_CLI_COLD_ATTACH_MS);
  return Number.isFinite(named) && named > 0 ? named : defaultMs;
}

interface SharedSmokeOptions {
  route: string | null;
  bootstrap: boolean;
  windowMs: number;
  timeoutMs: number;
  devServerUrl: string | null;
  routeCheck: boolean;
  json: boolean;
  followups: boolean;
}

export interface WebSmokeOptions extends SharedSmokeOptions {
  platform: 'web';
  route: string;
}

export interface SmokeOptions extends SharedSmokeOptions {
  platform: 'ios' | 'android';
  readonly cloud: CloudPreference;
  /** Read only when the run starts its own dev server (llp/0015 §The device backend). */
  configuredEas: boolean;
  screenshotPath: string | null;
  screenshot: boolean;
  /** Keep a hand-navigated screen when --no-reload is set. */
  reload: boolean;
}

const SMOKE_ARGS = {
  '--route': String,
  '--platform': String,
  '--ios': Boolean,
  '--web': Boolean,
  '--android': Boolean,
  '--eas': Boolean,
  // The default, still accepted because people write it.
  '--start': Boolean,
  '--no-start': Boolean,
  '--window': String,
  '--timeout': String,
  '--screenshot': String,
  '--no-screenshot': Boolean,
  '--dev-server-url': String,
  // Sugar for the URL above (llp/0005 §One preflight for the runtime family).
  '--port': String,
  '--no-route-check': Boolean,
  // The default, still accepted because people write it.
  '--reload': Boolean,
  '--no-reload': Boolean,
  '--json': Boolean,
  '--no-followups': Boolean,
};

/** @ref llp/0015-backend-selection-and-config.rfc.md §The device backend */
export function withConfiguredDevice(
  options: SmokeOptions,
  settings: AgentCliSettings
): SmokeOptions {
  return {
    ...options,
    configuredEas:
      options.bootstrap &&
      options.cloud === 'fallback' &&
      settingsDeviceBackend(settings, options.platform) === 'eas',
  };
}

function parseOptions(argv: string[]) {
  return parseArgsOrThrow(SMOKE_ARGS, argv, 'smoke');
}

export function resolveSmokeOptions(argv: string[]): SmokeOptions | WebSmokeOptions {
  const args = parseOptions(argv);
  // @ref llp/0010-agent-conventions.rfc.md §Registry rules. A bare word is a caller who meant --route.
  // The platform is read leniently so the hint is a command line that works.
  if (args._.length > 0) {
    const named = namedPlatform(args) ?? 'ios|--android';
    throw strayArgumentError('smoke', args._, {
      hint: `to open a route before the error window, pass it as a flag: ${PROGRAM_PREFIX} smoke --${named} --route ${args._[0]}`,
    });
  }

  const platform = resolveSmokePlatform(args);

  if (args['--screenshot'] != null && args['--no-screenshot']) {
    throw new CommandError(
      'BAD_ARGS',
      [
        `--screenshot and --no-screenshot ask for opposite things, so this run has no rule for what to do.`,
        `Why: --screenshot names where to write the picture and --no-screenshot says not to take one; there is no reading of the pair that does both.`,
        `How: pass one. Use --screenshot ${args['--screenshot']} to choose the path, or --no-screenshot to skip the capture and everything it needs a device for.`,
      ].join('\n')
    );
  }

  if (args['--reload'] && args['--no-reload']) {
    throw new CommandError(
      'BAD_ARGS',
      [
        `--reload and --no-reload ask for opposite things, so this run has no rule for what to do.`,
        `Why: --reload says to put an app that is already running back on the code on disk before reading it, and --no-reload says to read it on the bundle it already has; there is no reading of the pair that does both.`,
        `How: pass one, or neither. Reloading an app this run found already attached is what this command does by default, so --reload is only the same thing spelled out loud.`,
      ].join('\n')
    );
  }

  if (args['--start'] && args['--no-start']) {
    throw new CommandError(
      'BAD_ARGS',
      [
        `--start and --no-start ask for opposite things, so this run has no rule for what to do.`,
        `Why: --start says to start a dev server and boot a device when there is none, and --no-start says to read what is already running and fail when nothing is; there is no reading of the pair that does both.`,
        `How: pass one, or neither. Starting what is missing is what this command does by default, so --start is only the same thing spelled out loud.`,
      ].join('\n')
    );
  }

  // @ref llp/0005-runtime-loop-tools.rfc.md §The run brings its own environment
  const bootstrap = !args['--no-start'];
  const common: SharedSmokeOptions = {
    route: args['--route'] ?? null,
    bootstrap,
    windowMs: resolveDuration(args['--window'], '--window', DEFAULT_SMOKE_WINDOW_MS, {
      allowZero: false,
    }),
    timeoutMs: resolveDuration(
      args['--timeout'],
      '--timeout',
      bootstrap ? DEFAULT_SMOKE_START_TIMEOUT_MS : DEFAULT_SMOKE_TIMEOUT_MS,
      { allowZero: false }
    ),
    devServerUrl: resolveDevServerTarget(args['--dev-server-url'], args['--port'], 'smoke'),
    routeCheck: !args['--no-route-check'],
    json: !!args['--json'],
    followups: !args['--no-followups'],
  };

  if (platform === 'web') return webOptions(args, common);

  return {
    ...common,
    route: common.route || null,
    platform,
    cloud: args['--eas'] ? 'required' : 'fallback',
    configuredEas: false,
    screenshotPath: args['--screenshot'] || null,
    screenshot: !args['--no-screenshot'],
    reload: !args['--no-reload'],
  };
}

function webOptions(
  args: ReturnType<typeof parseOptions>,
  common: SharedSmokeOptions
): WebSmokeOptions {
  for (const flag of ['--eas', '--screenshot', '--reload', '--no-reload'] as const) {
    if (args[flag] != null && args[flag] !== false) {
      throw new CommandError('BAD_ARGS', `${flag} is only supported for native smoke checks.`);
    }
  }
  const route = common.route ?? '/';
  // URL normalization may otherwise turn two slashes separated by a control character into an origin.
  const unsafe = Array.from(route).some((char) => char.charCodeAt(0) <= 32 || char === '\\');
  if (!route.startsWith('/') || route.startsWith('//') || unsafe) {
    throw new CommandError('BAD_ARGS', 'Pass a project-relative route beginning with /.');
  }
  return {
    ...common,
    platform: 'web',
    route,
    routeCheck: common.route != null && common.routeCheck,
    windowMs: webTimerMs(common.windowMs, '--window'),
    timeoutMs: webTimerMs(common.timeoutMs, '--timeout'),
  };
}

function webTimerMs(ms: number, flag: string): number {
  if (ms > 2147483647) {
    throw new CommandError(
      'BAD_ARGS',
      `${flag} must be at most 2147483647 milliseconds for web smoke.`
    );
  }
  return Math.ceil(ms);
}

function namedPlatform(args: { [flag: string]: unknown }): string | null {
  if (args['--ios']) {
    return 'ios';
  }
  if (args['--android']) {
    return 'android';
  }
  if (args['--web']) return 'web';
  const named = args['--platform'] == null ? null : String(args['--platform']);
  return named === 'ios' || named === 'android' || named === 'web' ? named : null;
}

function resolveSmokePlatform(args: { [flag: string]: unknown }): SmokeOptions['platform'] | 'web' {
  const named = args['--platform'] == null ? null : String(args['--platform']);
  const flags = (['ios', 'android', 'web'] as const).filter((platform) => args[`--${platform}`]);
  const [flagged] = flags;
  if (flags.includes('web') && flags.length > 1) {
    throw new CommandError('BAD_ARGS', 'Smoke checks one platform at a time.');
  }

  if (args['--ios'] && args['--android']) {
    throw new CommandError(
      'BAD_ARGS',
      `--ios and --android name two devices, and this command drives one. Run it twice, once per platform.`
    );
  }

  if (named != null && named !== 'ios' && named !== 'android' && named !== 'web') {
    throw new CommandError(
      'BAD_ARGS',
      `--platform ${named} is not a platform this command can drive. Pass ios, android or web.`
    );
  }

  if (named != null && flagged != null && named !== flagged) {
    throw new CommandError(
      'BAD_ARGS',
      `--${flagged} and --platform ${named} name two devices, and this command drives one. Pass one of them.`
    );
  }

  // @ref llp/0005-runtime-loop-tools.rfc.md §Which platform is the caller's to say
  // The host does not say which device the caller means.
  const platform = named ?? flagged;
  if (platform == null) {
    const error = new CommandError(
      'BAD_ARGS',
      `Missing platform. Usage: ${PROGRAM_PREFIX} smoke --ios|--android, for example: ${PROGRAM_PREFIX} smoke --ios`
    );
    error.suggestedCommand = `${PROGRAM_PREFIX} smoke --ios`;
    throw error;
  }

  return platform;
}
