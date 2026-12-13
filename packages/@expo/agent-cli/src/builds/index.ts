// @ref llp/0012-build-explain.rfc.md
// `@expo/agent-cli inspect:build-log`, which the v1 narrowing renamed from `build:explain` (llp/0016): the
// `build` group it was in held one command that started nothing and one that waited on a build
// somebody else started, and `inspect` is the group named after what the caller is actually doing.
// The bare `build` verb is now a name this CLI does not have, answered by the absent-capability
// table in `src/commandRegistry.ts` with `npx eas build`.
//
// The directory is still `src/builds/` and not `src/inspect/`: it is what llp/0012 and the rule
// fixtures name throughout, and moving it would rewrite a hundred references to say nothing new.
// (`src/build/` was never available — the repository's `.gitignore` has `/packages/**/build/`.)

import { printCommandHelp } from '../help/format';
import type { CommandHelp } from '../help/types';
import { PROGRAM_NAME, PROGRAM_PREFIX } from '../programName';
import type { Command } from '../types';
import { assertWithOptionsArgs } from '../utils/args';
import { easCommandPrefix } from '../utils/easCli';
import { EXIT_OK, type OutcomeExitCode } from '../exitCodes';

export const inspectBuildLogHelp: CommandHelp = {
  command: 'inspect:build-log',
  usage: `${PROGRAM_PREFIX} inspect:build-log [--file] <path> | --stdin | <build-id> | --ios|--android --last`,
  options: [
    `--file <path>          Read the log from this file. For an existing file, --file is optional`,
    `--stdin                Read the log from stdin. Implied when stdin is not a terminal`,
    `--last                 Read the log of the last local native build ${PROGRAM_NAME} dev ran here.\n` +
      `                       Needs --ios or --android`,
    `--ios | --android      Narrow the rules to one platform's phases. With a build id, the\n` +
      `                       build's own platform is used when neither is passed`,
    `--context <n[:m]>      Lines of context around the match. Default: 8 before, 20 after`,
    `--all                  Report every match, not only the failing phase's first`,
    `--json                 Print the report as JSON`,
    `--no-followups         Skip the "Suggested next:" section of suggested follow-up commands`,
    `-h, --help             Usage info`,
  ],
  examples: [
    {
      run: `${PROGRAM_PREFIX} inspect:build-log .expo/dev/logs/dev-detached.log`,
      gets: 'the usual log file from dev --detach',
    },
    {
      run: `${PROGRAM_PREFIX} inspect:build-log <build-id>`,
      gets: 'the same for an EAS build, its log fetched from EAS',
    },
    {
      run: `${PROGRAM_PREFIX} inspect:build-log --stdin --json`,
      gets: 'the same from a piped log, as one object',
    },
    {
      run: `${PROGRAM_PREFIX} inspect:build-log --ios --last`,
      gets: `the same for the last iOS build ${PROGRAM_NAME} dev ran in this project`,
    },
  ],
  next: ['doctor', 'status'],
  json: {
    stdout: 'one object, and nothing else',
    stderr: 'progress and errors',
    keys: ['source', 'phases', 'failure', 'otherFailures', 'errorLines', 'logTail', 'followups'],
  },
  notes: [
    `Deterministic extraction, not summarization: a capped rule table, each rule with a fixture`,
    `and a test. Every answer carries the line it came from. "errorLines" carries the lines a`,
    `tool marked as an error, in the failing phase or the end of the log, rule or no rule.`,
    `Exit codes: 0 a report was produced, "no error located" included · 1 no report could be`,
    `produced · 22 what arrived is not text, most often a log still brotli-compressed.`,
    `<build-id> reads the log of that EAS build: "${easCommandPrefix()} build:view <build-id> --json"`,
    `names its log files, and they are downloaded and decoded here.`,
    `--last reads .expo/dev/logs/build-<platform>.log, which ${PROGRAM_NAME} dev writes during each local native`,
    `build when no terminal is watching it. A build on a terminal deletes it, and so does a build on`,
    `EAS: read that one by its id.`,
  ],
};

export const agentCliInspectBuildLog: Command = async (argv) => {
  const args = assertWithOptionsArgs(
    {
      // Types
      '--help': Boolean,
      // Aliases
      '-h': '--help',
    },
    {
      argv,
      // The rest is resolved by `resolveExplainOptions`, which reports a bad flag as a
      // CommandError.
      permissive: true,
      command: 'inspect:build-log',
      positionalArgs: 'own',
    }
  );

  if (args['--help']) {
    return printCommandHelp(inspectBuildLogHelp);
  }

  // Load modules after the help prompt so `npx @expo/agent-cli inspect:build-log -h` shows as fast as possible.
  const { findUpProjectRootOrAssert } =
    require('../utils/findUp') as typeof import('../utils/findUp');
  const { resolveExplainOptions } =
    require('./explain/resolveOptions') as typeof import('./explain/resolveOptions');
  const { explainAsync } =
    require('./explain/explainAsync') as typeof import('./explain/explainAsync');

  return (async (): Promise<OutcomeExitCode> => {
    const options = resolveExplainOptions(argv ?? [], {
      stdinIsTTY: !!process.stdin.isTTY,
      cwd: process.cwd(),
      projectRoot: () => findUpProjectRootOrAssert(process.cwd()),
    });
    await explainAsync(options);
    return EXIT_OK;
  })();
};
