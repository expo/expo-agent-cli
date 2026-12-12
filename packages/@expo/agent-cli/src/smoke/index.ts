import { printCommandHelp } from '../help/format';
import type { CommandHelp } from '../help/types';
import { PROGRAM_PREFIX } from '../programName';
import type { Command } from '../types';
import { assertWithOptionsArgs, DURATION_HELP_NOTE, DURATION_METAVAR } from '../utils/args';
import { SMOKE_ALWAYS_PHASE_IDS, SMOKE_CONDITIONAL_PHASE_IDS } from './types';

export const smokeHelp: CommandHelp = {
  command: 'smoke',
  usage: `${PROGRAM_PREFIX} smoke --ios|--android|--web`,
  options: [
    `--route <route>            Open this route before the error window`,
    `--ios, --android, --web    Platform to drive. Required: nothing here is guessed from the host`,
    `--platform <ios|android|web> The same, spelled the way --json reports it`,
    `--eas                      Drive this project's EAS Simulator session; start one when none is up`,
    `--start                    Start what is missing. The default; this only says it out loud`,
    `--no-start                 Read what is already running, and fail when nothing is`,
    `--window ${DURATION_METAVAR}        How long to watch for errors (default: 3s)`,
    `--timeout ${DURATION_METAVAR}       Budget for the phases that read the app (default: 3m, 1m with --no-start)`,
    `--screenshot <path>        Where to write the picture (default: under .expo/agent-cli/)`,
    `--no-screenshot            Take no picture`,
    `--dev-server-url <url>     Dev server to use (default: the project's own, then 8081)`,
    `--port <number>            Dev server on this port, short for --dev-server-url`,
    `--no-route-check           Open --route without checking it against the project's routes`,
    `--no-reload                Read the running app where it is, not on the code on disk`,
    `--json                     Print the result as JSON`,
    `--no-followups             Skip the "Suggested next:" section of suggested follow-up commands`,
    `-h, --help                 Usage info`,
  ],
  examples: [
    {
      run: `${PROGRAM_PREFIX} smoke --ios`,
      gets: 'the whole gate: it starts the dev server, boots a device, answers, and puts both back',
    },
    {
      run: `${PROGRAM_PREFIX} smoke --android --route /notes --json`,
      gets: 'the same on that route, as one object with a phase-by-phase record',
    },
    {
      run: `${PROGRAM_PREFIX} smoke --ios --no-start --window 5s`,
      gets: 'the same against the dev server you already have, watching five seconds for errors',
    },
  ],
  next: ['runtime:errors', 'runtime:reload', 'typecheck'],
  json: {
    stdout: 'one object, and nothing else',
    stderr: 'progress and errors',
    keys: [
      'ok',
      'outcome',
      'phases',
      'devServerUrl',
      'source',
      'projectRootMatched',
      'started',
      'environment',
      'appsConnected',
      'skippedApps',
      'bundle',
      'route',
      'routeCheck',
      'platform',
      'deviceId',
      'deviceBackend',
      'runtimeSupported',
      'reload',
      'appMismatch',
      'appMismatchKind',
      'errors',
      'screenshot',
      'durationMs',
      'untrusted',
      'followups',
    ],
  },
  notes: [
    `Phases: ${SMOKE_ALWAYS_PHASE_IDS.join(', ')},`,
    `and ${SMOKE_CONDITIONAL_PHASE_IDS.join(', ')} when this run did them.`,
    `0 passed · 20 failed · 22 inconclusive · 1 the command itself was wrong.`,
    `A running app is reloaded onto the code on disk (unproved: 22). A wrong Expo Go is replaced.`,
    `This run stops exactly what it started, and brings its own environment: it starts a dev`,
    `server and boots a device when there is none. A cold start it caused is not --timeout's.`,
    `It builds the development build when the project has none, and says so before it waits.`,
    `A native runtime with no debugger never passes (22). Errors from before its window are not in it.`,
    `--web checks the route's HTML, bundle requests and startup errors in headless Chrome or Chromium.`,
    `Set EXPO_AGENT_CLI_CHROME to the browser executable if it is outside the standard locations.`,
    `Web JSON includes ok, outcome, platform, devServerUrl, route, started, page, errors and untrusted.`,
    DURATION_HELP_NOTE,
  ],
};

export const agentCliSmoke: Command = async (argv) => {
  const args = assertWithOptionsArgs(
    {
      '--help': Boolean,
      '-h': '--help',
    },
    {
      argv,
      // `resolveSmokeOptions` owns the other flags and the positional arguments, and their errors.
      permissive: true,
      command: 'smoke',
      positionalArgs: 'own',
    }
  );

  if (args['--help']) {
    return printCommandHelp(smokeHelp);
  }

  // Load modules after the help prompt so `npx @expo/agent-cli smoke -h` shows as fast as possible.
  // @ref llp/0004-smart-start-and-project-state.rfc.md §Not an Expo app
  const { assertDependenciesInstalledSync, findUpExpoAppRootOrAssert } =
    require('../project/expoApp') as typeof import('../project/expoApp');
  const { parseSmokeArgs, resolveSmokeOptions, withConfiguredDevice } =
    require('./resolveOptions') as typeof import('./resolveOptions');
  const { readAgentCliSettings } = require('../settings') as typeof import('../settings');

  return (async () => {
    const smokeArgs = parseSmokeArgs(argv ?? []);
    if (smokeArgs['--web'] || smokeArgs['--platform'] === 'web') {
      const { resolveWebSmokeOptions, smokeWebAsync } = await import('./web');
      const options = resolveWebSmokeOptions(smokeArgs);
      const projectRoot = findUpExpoAppRootOrAssert(process.cwd());
      assertDependenciesInstalledSync(projectRoot);
      return await smokeWebAsync(projectRoot, options);
    }
    const resolved = resolveSmokeOptions(argv ?? [], smokeArgs);
    const projectRoot = findUpExpoAppRootOrAssert(process.cwd());
    assertDependenciesInstalledSync(projectRoot);
    const options = withConfiguredDevice(resolved, readAgentCliSettings(projectRoot).settings);

    const { smokeAsync } = require('./smokeAsync') as typeof import('./smokeAsync');
    return await smokeAsync(projectRoot, options, argv ?? []);
  })();
};
