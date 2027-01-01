// @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization
// @ref llp/0010-agent-conventions.rfc.md §Exit codes
import { IDLE_LIMIT_DAYS } from '../deviceBinding/types';
import { printCommandHelp } from '../help/format';
import type { CommandHelp } from '../help/types';
import { PROGRAM_PREFIX } from '../programName';
import type { Command } from '../types';
import { assertWithOptionsArgs, DURATION_HELP_NOTE, DURATION_METAVAR } from '../utils/args';

export const devStopHelp: CommandHelp = {
  command: 'dev:stop',
  usage: `${PROGRAM_PREFIX} dev:stop`,
  options: [
    `--release             Also delete this worktree’s simulator and end its emulator`,
    `--ios, --android      With --release, let go of the device of this platform only`,
    `--eas                 Also end this project's EAS Simulator session (bills until stopped)`,
    `--port <port>         Look at this port when no lock answers for the project`,
    `--signal <signal>     SIGTERM (default), SIGINT, or SIGKILL`,
    `--force               Stop a dev server on --port that no lock answers for`,
    `--timeout ${DURATION_METAVAR}  How long to wait for it to go (default: 10s)`,
    `--json                Print the result as JSON`,
    `--no-followups        Skip the "Suggested next:" section of suggested follow-up commands`,
    `-h, --help            Usage info`,
  ],
  examples: [
    {
      run: `${PROGRAM_PREFIX} dev:stop`,
      gets: 'this project’s dev server is signalled and gone; exit 0 if none was running',
    },
    {
      run: `${PROGRAM_PREFIX} dev:stop --release`,
      gets: 'the end of a session: the dev server is gone, and so are the devices dev made here',
    },
    {
      run: `${PROGRAM_PREFIX} dev:stop --port 8081 --force`,
      gets: 'stops a dev server on that port that this CLI did not start',
    },
    {
      run: `${PROGRAM_PREFIX} dev:stop --eas`,
      gets: 'the dev server, and the EAS Simulator session a dev --eas run opened the app on',
    },
  ],
  next: ['dev', 'status'],
  json: {
    stdout: 'one object, and nothing else',
    stderr: 'progress and errors',
    keys: [
      'stopped',
      'pid',
      'port',
      'url',
      'lockHeld',
      'signal',
      'forced',
      'forceRefusedBy',
      'processStillRunning',
      'easPlatform',
      'portStillAnswering',
      'reason',
      'detail',
      'untracked',
      'session',
      'devices',
      'reaped',
      'simulators',
      'deviceError',
      'waitedMs',
      'followups',
    ],
  },
  notes: [
    `Devices stay bound by default. --release deletes the simulator that dev made for this worktree,`,
    `with its app data, and ends the emulator. It never deletes a device that dev did not make.`,
    `dev --ios also deletes a simulator that its worktree did not use for ${IDLE_LIMIT_DAYS} days. For one that no`,
    `worktree binds, --release on macOS prints the "xcrun simctl delete" command and deletes nothing.`,
    `${PROGRAM_PREFIX} stop is this same command. It stops the DEV SERVER; stopping the app`,
    `on the device is "${PROGRAM_PREFIX} runtime:stop", which is a different thing to stop.`,
    `It signals the process named by this project's dev-server lock, so there is no port to`,
    `guess at. A dev server a killed run of this project left (its run record outlived it, and`,
    `its /status names this project) is stopped too. Any other port with no lock behind it is`,
    `reported, left alone, and stopped only by --force, when the port and the process both look`,
    `like one.`,
    `Exit codes: 0 stopped, or nothing was running · 20 something is still there.`,
    DURATION_HELP_NOTE,
  ],
};

export const agentCliDevStop: Command = async (argv) => {
  const args = assertWithOptionsArgs(
    {
      '--help': Boolean,
      '-h': '--help',
    },
    {
      argv,
      // `resolveDevStopOptions` resolves the other options and rejects a stray argument
      // (llp/0010 §Registry rules, rule d).
      permissive: true,
      command: 'dev:stop',
      positionalArgs: 'own',
    }
  );

  if (args['--help']) {
    return printCommandHelp(devStopHelp);
  }

  // Load modules after the help prompt so `dev:stop -h` shows fast.
  const { findUpProjectRootOrAssert } =
    require('../utils/findUp') as typeof import('../utils/findUp');
  const { resolveDevStopOptions } =
    require('./resolveStopOptions') as typeof import('./resolveStopOptions');

  return (async () => {
    const options = resolveDevStopOptions(argv ?? []);
    const projectRoot = findUpProjectRootOrAssert(process.cwd());
    const { devStopAsync } = require('./stopAsync') as typeof import('./stopAsync');
    return await devStopAsync(projectRoot, options);
  })();
};
