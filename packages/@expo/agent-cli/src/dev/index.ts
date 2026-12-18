import { printCommandHelp } from '../help/format';
import type { CommandHelp } from '../help/types';
import { PROGRAM_PREFIX } from '../programName';
import type { Command } from '../types';
import { assertWithOptionsArgs } from '../utils/args';

export const devRunHelp: CommandHelp = {
  command: 'dev:run',
  usage: `${PROGRAM_PREFIX} dev --ios|--android|--web`,
  options: [
    `--device <name|id>  Bind a local simulator by name/ID or an Android device by serial or model (adb devices -l)`,
    `--detach            Run the dev server in the background and give the terminal back`,
    `--wait-ready        With --detach, also wait for the bundler, the --eas session, and the app`,
    `--timeout <dur>     With --detach --wait-ready, share one wait budget (e.g. 20m, 90s, or milliseconds)`,
    `--plan              Print what must run to get this app on a device, then exit`,
    `--json              Print the plan as JSON, for --plan and for a run`,
    `--port <number>     Port for the dev server, so a busy 8081 needs no answer`,
    `--tunnel, --lan, --localhost   How a device reaches the dev server; passed to expo start`,
    `--ios, --android, --web   Platform to get the app onto. Required; one per run`,
    `--eas, --local      Where it all runs: on EAS (build, EAS Simulator session, tunnel) or here`,
    `--go, --dev-client  Which app to run the project in, when both would work`,
    `--no-open           Skip opening the app on a device; open it yourself with navigate`,
    `--no-agent-skills   Skip linking agent skills from installed packages`,
    `--no-followups      Skip the "Suggested next:" section of suggested follow-up commands`,
    `--no-fingerprint-cache   Hash the project again rather than revalidating the cached hash`,
    `-h, --help          Usage info`,
  ],
  examples: [
    {
      run: `${PROGRAM_PREFIX} dev --ios --plan`,
      gets: 'what would run to get this app on an iOS device, and why. Nothing runs',
    },
    {
      run: `${PROGRAM_PREFIX} dev --android --detach --wait-ready`,
      gets: 'the dev server in the background; its url, pid and log file are printed',
    },
    {
      run: `${PROGRAM_PREFIX} dev --ios --json --port 8082`,
      gets: 'the plan run on that exact port, reported as one object when it is done',
    },
    {
      run: `${PROGRAM_PREFIX} dev --ios --eas --plan`,
      gets: 'the plan for doing it all on EAS: the build there when needed, the app on an EAS Simulator session',
    },
  ],
  next: ['navigate', 'dev:logs', 'dev:stop', 'smoke'],
  json: {
    stdout: 'one object: the plan for --plan, the detached server for --detach',
    stderr: 'the Expo CLI’s own output, progress and errors',
    keys: [
      'target',
      'steps',
      'rule',
      'reasons',
      'buildLocation',
      'url',
      'port',
      'pid',
      'logFile',
      'ready',
      'app',
      'alreadyRunning',
      'followups',
    ],
  },
  notes: [
    `One command, whatever the project needs: the plan decides whether to prebuild, build, or just`,
    `serve. The platform flag is required; once the dev server is up, the app is opened on that`,
    `platform's simulator bound to this worktree, with Expo Go installed when missing. --no-open skips that step.`,
    `This command blocks until the dev server stops. Use --detach to get the terminal back.`,
    `A build runs in one of two places, and the plan picks before it prints. A local build`,
    `(expo prebuild + expo run:ios/run:android) needs Xcode or the Android SDK on this machine.`,
    `A cloud build (eas build) runs on EAS and needs an Expo account; when this machine cannot build,`,
    `the plan is the cloud one and says why. --eas also puts the app on EAS: a tunnelled dev server,`,
    `a development-simulator build when needed, and an EAS Simulator session (bills until stopped).`,
    `The project can choose, in package.json under expo.agent-cli: buildBackend, deviceBackend`,
    `(local or eas, per platform too) and target. deviceBackend "eas" acts like --eas; a flag wins.`,
    `The options of expo start are accepted and passed on. For expo start with nothing decided`,
    `for you, run "${PROGRAM_PREFIX} start" instead.`,
  ],
};

export const agentCliDev: Command = async (argv) => {
  const args = assertWithOptionsArgs(
    {
      '--help': Boolean,
      '-h': '--help',
    },
    {
      argv,
      // Every other option belongs to the `expo` CLI and is forwarded to the step that accepts it.
      permissive: true,
      command: 'dev',
      // `resolveDevOptions` judges options and positionals. A permissive parse cannot tell them apart.
      positionalArgs: 'own',
    }
  );

  if (args['--help']) {
    return printCommandHelp(devRunHelp);
  }

  // Load modules after the help prompt so `npx @expo/agent-cli dev -h` shows as fast as possible.
  // @ref llp/0004-smart-start-and-project-state.rfc.md §Not an Expo app
  const { assertDependenciesInstalledSync, findUpExpoAppRootOrAssert } =
    require('../project/expoApp') as typeof import('../project/expoApp');
  const { resolveDevOptions } = require('./resolveOptions') as typeof import('./resolveOptions');

  return (async () => {
    const projectRoot = findUpExpoAppRootOrAssert(process.cwd());
    const { readAgentCliSettings } = require('../settings') as typeof import('../settings');
    const options = resolveDevOptions(argv ?? [], readAgentCliSettings(projectRoot).settings);
    assertDependenciesInstalledSync(projectRoot);
    const owner = Number(process.env.__EXPO_AGENT_CLI_EAS_REOPEN_OWNER);
    delete process.env.__EXPO_AGENT_CLI_EAS_REOPEN_OWNER;
    if (process.send && Number.isSafeInteger(owner) && owner > 0) {
      const { runEasReopenWorkerAsync } = await import('./reopenEasWorker');
      await runEasReopenWorkerAsync(projectRoot, options, owner);
      return 0;
    }

    // @ref llp/0004-smart-start-and-project-state.rfc.md §Status
    const { devAsync } = require('./devAsync') as typeof import('./devAsync');
    return await devAsync(projectRoot, options);
  })();
};
