import { printCommandHelp } from '../help/format';
import type { CommandHelp } from '../help/types';
import { PROGRAM_PREFIX } from '../programName';
import type { Command } from '../types';
import { assertWithOptionsArgs } from '../utils/args';

export const navigateHelp: CommandHelp = {
  command: 'navigate',
  usage: `${PROGRAM_PREFIX} navigate <route>`,
  options: [
    `--scheme <scheme>       URL scheme of the app, instead of the one in app.json`,
    `--ios                   Open the link on the iOS simulator bound to this worktree`,
    `--android               Open the link on the Android emulator bound to this worktree`,
    `--eas                   Open the link on this project's EAS Simulator session`,
    `--app-id <id>           Application id of the target app; only this app counts as attached`,
    `--dev-server-url <url>  Dev server to read (default: the project's own, then 8081)`,
    `--print-url             Print the URL and open nothing; needs no device`,
    `--attach-timeout <dur>  Wait for the app to load (default: 75s); one recovery adds up to 30s,\n` +
      `                        and with --eas, finding the app can start the wait again`,
    `--no-wait-attach        Send one link and do not wait; an app that is not loaded is only loaded`,
    `--json                  Print the result as JSON`,
    `--no-route-check        Open the link without checking the route against the project`,
    `--no-followups          Skip the "Suggested next:" section of suggested follow-up commands`,
    `-h, --help              Usage info`,
  ],
  examples: [
    {
      run: `${PROGRAM_PREFIX} navigate /`,
      gets: 'the app opens on the bound device, at the root route',
    },
    {
      run: `${PROGRAM_PREFIX} navigate /profile/42 --ios`,
      gets: 'that route opens on the bound iOS simulator',
    },
    {
      run: `${PROGRAM_PREFIX} navigate "/search?q=shoes" --json`,
      gets: 'the same as one object: the url, the device, and whether the app attached',
    },
    {
      run: `${PROGRAM_PREFIX} navigate / --print-url`,
      gets: 'the resolved URL only. Nothing is opened, and no device is needed',
    },
  ],
  next: ['runtime:tree', 'runtime:errors', 'smoke'],
  json: {
    stdout: 'one object, and nothing else',
    stderr: 'the device tool’s output, progress and errors',
    keys: [
      'route',
      'url',
      'devServerUrl',
      'devServerSource',
      'resolution',
      'target',
      'hostType',
      'connect',
      'printUrl',
      'deviceBackend',
      'platform',
      'deviceId',
      'appId',
      'command',
      'launch',
      'routeSent',
      'routeShown',
      'routeShownReason',
      'screen',
      'routeCheck',
      'reversedPort',
      'attached',
      'appLoaded',
      'attachWaitedMs',
      'attachRecovered',
      'attachAlert',
      'untrusted',
      'followups',
    ],
  },
  notes: [
    `The URL shape follows the app: Expo Go uses exp://<host>/--/<route>, a development build`,
    `uses <scheme>://<route>. Which one is running is read from the dev server, so start it with`,
    `"${PROGRAM_PREFIX} dev --ios|--android --detach" first.`,
    `--print-url resolves everything and opens nothing. Use it for a device this machine cannot`,
    `drive — a phone, a cloud simulator — and hand the URL to whatever opens it.`,
    `A tunnelled dev server changes the host in the URL, and that host is read from the log a`,
    `--detach run wrote. A server started in a terminal leaves none.`,
    `The run asks Expo Router which screen the app shows. Another screen than the route is exit 22.`,
  ],
};

export const agentCliNavigate: Command = async (argv) => {
  const args = assertWithOptionsArgs(
    {
      // Types
      '--help': Boolean,
      // Aliases
      '-h': '--help',
    },
    {
      argv,
      // The remaining options are resolved by `resolveNavigateOptions`.
      permissive: true,
      command: 'navigate',
      // The options and the positional arguments are resolved together, per action,
      // by this command's own `resolve*Options`; a permissive parse cannot tell an
      // unrecognized flag from a positional argument, so it must not judge either.
      positionalArgs: 'own',
    }
  );

  if (args['--help']) {
    return printCommandHelp(navigateHelp);
  }

  // Load modules after the help prompt so `npx @expo/agent-cli navigate -h` shows as fast as possible.
  // @ref llp/0004-smart-start-and-project-state.rfc.md §Not an Expo app — this command acts on the app, so it stops in a
  // directory that holds no app rather than planning work against whatever is there.
  const { findUpExpoAppRootOrAssert } =
    require('../project/expoApp') as typeof import('../project/expoApp');
  const { resolveNavigateOptions } =
    require('./resolveOptions') as typeof import('./resolveOptions');
  const { navigateAsync } = require('./navigateAsync') as typeof import('./navigateAsync');

  return (async () => {
    const options = resolveNavigateOptions(argv ?? []);
    const projectRoot = findUpExpoAppRootOrAssert(process.cwd());
    return await navigateAsync(projectRoot, options);
  })();
};
