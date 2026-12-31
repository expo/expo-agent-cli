#!/usr/bin/env node
import { installEventLogger } from '2g';
import arg from 'arg';
import { boolish } from 'getenv';

import {
  flagsWithoutActionMessage,
  flagsWithoutActionSuggestion,
  unknownActionMessage,
  unknownCommandMessage,
  unknownCommandSuggestion,
} from './commandErrors';
import { commandGroups, resolveCommand } from './commandRegistry';
import { EXIT_OK, exitAsync, type CommandExit } from './exitCodes';
import { formatGroupHelp, formatTopLevelHelp } from './help/listing';
import * as Log from './log';
import { feedbackOfferLine, setFeedbackOfferSubject } from './feedback/offer';
import { PROGRAM_NAME, PROGRAM_PREFIX } from './programName';
import { markAsParentCommand } from './telemetry/parentCommand';
import { configureColor } from './utils/color';
import { CommandError, handleUncaughtException, reportCmdError } from './utils/errors';
import { DETACHED_EVENT_DEBUG_ENV } from './utils/eventLogEnv';
import { argvRequestsJson, setJsonRequested } from './utils/jsonMode';
import { versionNotice } from './versionNotice';

process.on('uncaughtException', handleUncaughtException);

// Dogfood tunnel v2 throughout the process tree, including detached dev servers.
// An explicit EXPO_UNSTABLE_TUNNEL_V2=0 keeps the previous tunnel implementation.
process.env.EXPO_UNSTABLE_TUNNEL_V2 ??= '1';

// Bridge the legacy `EXPO_DEBUG`/`DEBUG=expo:*` switches onto `2g`'s `LOG_DEBUG`, the same way
// `@expo/cli` does, so the two CLIs share one debug switch. This must run before
// `installEventLogger()` so the debug flag is honored when the session activates.
if (boolish('EXPO_DEBUG', false) || /(^|[,\s])expo(:|\*|$)/.test(process.env.DEBUG ?? '')) {
  process.env.EXPO_DEBUG = '1';
  process.env.LOG_DEBUG ??= '*';
}

const { version } = require('../package.json') as { version: string };

const args = arg(
  {
    // Types
    '--version': Boolean,
    '--help': Boolean,

    // Aliases
    '-v': '--version',
    '-h': '--help',
  },
  {
    permissive: true,
  }
);

// Check if we are running `npx @expo/agent-cli <command>` or `npx @expo/agent-cli`.
const subcommand = args._[0] ?? null;

// Command arguments come from the raw argv, not from `args._`: `arg` drops the `--` separator,
// and `install`/`start` forward everything after it to the package manager.
const rawArgv = process.argv.slice(2);
const commandArgs = subcommand == null ? [] : rawArgv.slice(rawArgv.indexOf(subcommand) + 1);

// @ref llp/0010-agent-conventions.rfc.md §The `--json` error envelope — the error path is one
// function shared by every command, and it runs after (often instead of) the command's own
// argument parsing, so the launcher answers "was JSON asked for" once, from the raw argv.
setJsonRequested(argvRequestsJson(commandArgs));

// @ref llp/0024-cli-ui.rfc.md §Colors are for humans — decided once, for the whole process, before
// any command builds a string. A `--json` run and a piped run print no escape sequences at all.
configureColor({
  json: argvRequestsJson(rawArgv),
  isTty: process.stdout.isTTY === true,
});

// Push the help flag onto the command args, e.g. for `npx @expo/agent-cli --help skills`. This runs before
// the command is resolved, so `@expo/agent-cli --help runtime` is the same request as `@expo/agent-cli runtime -h`.
if (
  subcommand != null &&
  args['--help'] &&
  !commandArgs.includes('--help') &&
  !commandArgs.includes('-h')
) {
  commandArgs.push('--help');
}

// @ref llp/0006-agent-native-cli-surface.rfc.md §The `@expo/agent-cli` launcher — the registry in
// `commandRegistry.ts` owns which names exist: its own commands, the actions of its groups, and
// the fixed set of `expo` commands it forwards. A name in none of them is an error, not a forward.
const resolution = subcommand == null ? null : resolveCommand(subcommand, commandArgs);

// Set up event logger output before any console output, so agents driving `@expo/agent-cli` read
// JSONL events instead of scraping the terminal. The canonical name of the command is logged,
// so `runtime eval` and `runtime:eval` are one command on the event stream.
installEventLogger({
  command: args['--version']
    ? `${PROGRAM_NAME} --version`
    : resolution == null
      ? `${PROGRAM_NAME} --help`
      : resolution.kind === 'command'
        ? `${PROGRAM_NAME} ${resolution.name}`
        : `${PROGRAM_NAME} ${subcommand}`,
  metadata: { version },
  debug: process.env[DETACHED_EVENT_DEBUG_ENV] === '1' ? true : undefined,
});

// Only registry-owned names enter remote telemetry. Raw arguments and local JSONL events
// can contain project data and credentials; they are not a telemetry payload.
// Detached dev servers re-enter this launcher for an invocation already recorded by their parent.
// Consume the marker here so it does not affect commands started by the upstream Expo process.
const isInternalInvocation = process.env.__EXPO_AGENT_CLI_INTERNAL_INVOCATION === '1';
delete process.env.__EXPO_AGENT_CLI_INTERNAL_INVOCATION;
if (!isInternalInvocation && !args['--version'] && !args['--help'] && resolution != null) {
  const name =
    resolution.kind === 'command'
      ? resolution.name
      : resolution.kind === 'passthrough'
        ? resolution.command
        : null;
  if (name != null && name !== 'help') {
    // Child CLI invocations inherit this command, including detached internal relaunches.
    markAsParentCommand(`expo-agent-cli ${name}`);
  }
  // Feedback records its event after loading project config, which can enable an opt-out.
  if (name !== 'help' && name !== 'feedback') {
    if (name != null) {
      const { recordCommand } = require('./telemetry') as typeof import('./telemetry');
      recordCommand(name, version);
    }
    // @ref llp/0029-feedback.rfc.md §Feedback offers
    if (resolution.kind !== 'group-help') {
      const subjectName =
        name ??
        (resolution.kind === 'unknown-action' || resolution.kind === 'flags-without-action'
          ? resolution.group
          : null);
      setFeedbackOfferSubject(
        subjectName == null ? PROGRAM_PREFIX : `${PROGRAM_PREFIX} ${subjectName}`
      );
    }
  }
}

if (args['--version']) {
  printVersionNotice({ always: true });
  Log.log(version);
  void exitAsync(EXIT_OK);
} else if (resolution == null) {
  Log.log(formatTopLevelHelp());
  void exitAsync(EXIT_OK);
} else {
  dispatch(resolution);
}

/**
 * Print a listing that accompanies an error.
 *
 * On stdout for a person, on stderr for a `--json` run: there the only thing that may be on stdout
 * is the error envelope, or the caller's `JSON.parse` gets a help page (llp/0010 §The `--json`
 * error envelope).
 */
function logErrorListing(text: string): void {
  if (argvRequestsJson(commandArgs)) {
    Log.error(text);
  } else {
    Log.log(text);
  }
}

function dispatch(resolution: NonNullable<ReturnType<typeof resolveCommand>>): void {
  // No signal hooks are installed here. `install`, `start` and the `expo` passthrough hand the
  // terminal to the `expo` subprocess and forward the signals to it, in `utils/expoCli.ts`.
  switch (resolution.kind) {
    // @ref llp/0010-agent-conventions.rfc.md §The `--json` error envelope
    // The outermost catch of the CLI, and the only one: a command returns its exit code or throws,
    // its argument parsing included, and `runCommand` reports and exits. Every command funnels
    // through this one line, so the envelope is guaranteed rather than per command.
    case 'command':
      runCommand(resolution.load().then((exec) => exec(resolution.argv)));
      break;

    // @ref llp/0010-agent-conventions.rfc.md §Registry rules — the listing, and then the options of
    // the action the bare name runs. `@expo/agent-cli dev --help` used to print only the two action names,
    // so a caller checking the help of the command it was about to run never learned that `--plan`
    // exists — the one flag that makes `@expo/agent-cli dev` safe to run unattended. A group whose bare name
    // does something has to document what that something takes.
    case 'group-help': {
      const { defaultAction, actions } = commandGroups[resolution.group]!;
      Log.log(formatGroupHelp(resolution.group));
      if (!defaultAction) {
        void exitAsync(EXIT_OK);
        break;
      }
      runCommand(actions[defaultAction]!.load().then((exec) => exec(['--help'])));
      break;
    }

    // The listing comes first and the error last: the last line is what a driving agent acts on
    // (llp/0006 "errors are prompts").
    case 'unknown-action': {
      logErrorListing(formatGroupHelp(resolution.group));
      const error = new CommandError(
        'UNKNOWN_ACTION',
        unknownActionMessage(resolution.group, resolution.action)
      );
      error.suggestedCommand = `${PROGRAM_PREFIX} ${resolution.group} --help`;
      runCommand(Promise.reject(error));
      break;
    }

    // Options with no action used to print this listing and exit 0, which reads as success to an
    // agent that then waits for output that never comes (llp/0010 §Registry rules).
    case 'flags-without-action': {
      logErrorListing(formatGroupHelp(resolution.group));
      const error = new CommandError(
        'UNKNOWN_ACTION',
        flagsWithoutActionMessage(resolution.group, resolution.flags)
      );
      // For a group named after another CLI's verb this is that CLI's command, with these flags on
      // it: `@expo/agent-cli build --platform ios` recovers with `npx eas build --platform ios`.
      error.suggestedCommand = flagsWithoutActionSuggestion(resolution.group, resolution.flags);
      runCommand(Promise.reject(error));
      break;
    }

    case 'unknown-command': {
      const error = new CommandError('UNKNOWN_COMMAND', unknownCommandMessage(resolution.command));
      // One close name is a recovery to run; several are a choice, and the message lists them.
      error.suggestedCommand = unknownCommandSuggestion(resolution.command);
      runCommand(Promise.reject(error));
      break;
    }

    case 'passthrough':
      runCommand(
        import('./passthrough').then((i) =>
          i.agentCliPassthrough(resolution.command)(resolution.argv)
        )
      );
      break;
  }
}

/**
 * The one end of every command, and the only place a finished command exits: with the code it
 * returned, or, for anything it threw, its loading and argument parsing included, with the code
 * `reportCmdError` gives after printing it (llp/0010 §Exit codes).
 */
function runCommand(run: Promise<CommandExit>): void {
  run
    .then(
      (code) => {
        // On any other code, the command already printed the line that its caller must read last.
        if (code === EXIT_OK) {
          printVersionNotice({ always: false });
          const offer = feedbackOfferLine({ kind: 'success' });
          if (offer) {
            Log.warn(offer);
          }
        }
        return exitAsync(code);
      },
      (error: unknown) => {
        printVersionNotice({ always: false });
        return exitAsync(reportCmdError(error));
      }
    )
    .catch(handleUncaughtException);
}

// @ref llp/0028-command-telemetry.rfc.md §Version notice
function printVersionNotice(options: { always: boolean }): void {
  const notice = isInternalInvocation ? null : versionNotice(version, options);
  if (notice) {
    Log.warn(notice);
  }
}
