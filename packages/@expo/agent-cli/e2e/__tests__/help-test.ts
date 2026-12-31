// @ref llp/0024-cli-ui.rfc.md
//
// The help surface at the process boundary: what an agent that has been handed this CLI and
// nothing else actually gets back, and with which exit code.
//
// The unit suite (`src/help/__tests__/template-test.ts`) checks the template over every command in
// the registry, which is the part that can drift silently. What only a spawned process can answer
// is the rest of the contract: that a help request exits 0, that it is on stdout, that the on-ramp
// is reachable by all three spellings a caller will try, and that a `--json` run in a pipe carries
// no escape sequences into the object.
import path from 'node:path';
import { captureEvents } from '2g/api';

import {
  executeAgentCliAsync,
  readEvents,
  readStubExpoInvocations,
  setupFixtureAsync,
  spawnAgentCli,
} from '../utils';

describe('event logging for help and version', () => {
  // The direct Node spawn can inherit an extra descriptor on POSIX. Keep the file suite for
  // Windows and for exercising explicit LOG_EVENTS independently of pipe capture.
  it.skipIf(process.platform === 'win32')(
    'captures a one-shot Node command through 2g',
    async () => {
      const projectRoot = await setupFixtureAsync('go-app');
      const capture = captureEvents();
      spawnAgentCli(projectRoot, ['--version'], { capture });

      expect(await capture.collect()).toContainEqual(expect.objectContaining({ _e: 'root:init' }));
    }
  );

  it('uses the requested event file even when the spawn overrides contain stale IPC', async () => {
    const projectRoot = await setupFixtureAsync('go-app');
    const eventsFile = path.join(projectRoot, 'events.jsonl');
    const result = await executeAgentCliAsync(projectRoot, ['--version'], {
      env: {
        LOG_EVENTS: eventsFile,
        __eventLogIpc: path.join(projectRoot, 'closed.sock'),
        __eventLogProcessOrigin: '123',
      },
    });

    expect(result.exitCode).toBe(0);
    expect(readEvents(eventsFile)).toContainEqual(expect.objectContaining({ _e: 'root:init' }));
  });

  it.each([
    { args: ['--version'] },
    { args: ['--help'] },
    { args: ['runtime'] },
    { args: ['help', 'runtime'] },
    { args: ['help', 'workflow'] },
    { args: ['dev', '--help'] },
  ])('flushes the invocation for $args', async ({ args }) => {
    const projectRoot = await setupFixtureAsync('go-app');
    const eventsFile = path.join(projectRoot, 'events.jsonl');
    const result = await executeAgentCliAsync(projectRoot, args, {
      env: { LOG_EVENTS: eventsFile },
    });

    expect(result.exitCode).toBe(0);
    expect(readEvents(eventsFile)).toContainEqual(expect.objectContaining({ _e: 'root:init' }));
  });
});

describe('npx @expo/agent-cli --help', () => {
  let projectRoot: string;

  beforeEach(async () => {
    projectRoot = await setupFixtureAsync('go-app');
  });

  it('points at the on-ramp, and leaves the map to it', async () => {
    const result = await executeAgentCliAsync(projectRoot, ['--help']);

    expect(result.exitCode).toBe(0);
    // The map lives in `help workflow` alone; the top level carries the pointer and the listing.
    expect(result.stdout).not.toContain('What to run, in order');
    expect(result.stdout).toContain('New here? npx @expo/agent-cli help workflow');
    expect(result.stdout).toContain('status');
    expect(result.stdout).toMatch(/^\s*smoke[ \t]+[^\n]*--screenshot <path>/m);
  });
});

// The on-ramp is the thing a caller has to find *before* they know anything, so it answers to the
// topic name, and every near miss is answered with the line that works rather than with a listing.
describe('the on-ramp', () => {
  let projectRoot: string;

  beforeEach(async () => {
    projectRoot = await setupFixtureAsync('go-app');
  });

  it('answers `help workflow` with the whole protocol', async () => {
    const result = await executeAgentCliAsync(projectRoot, ['help', 'workflow']);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('What to run, in order');
    // The four things a driving agent has to know before its first command is worth running.
    expect(result.stdout).toContain('Exit codes');
    expect(result.stdout).toContain('--json');
    expect(result.stdout).toContain('Try:');
    expect(result.stdout).toContain('npx @expo/agent-cli status --build <id>');
  });

  // A topic is a positional, so the wrong shapes are a colon, a bare verb, and the name this topic
  // had for one unpublished day. Each is one hop from the line that works.
  it.each([['help:workflow'], ['workflow'], ['help:how-to'], ['how-to'], ['--how-to']])(
    'sends %s to `npx @expo/agent-cli help workflow`',
    async (typed) => {
      const result = await executeAgentCliAsync(projectRoot, [typed], { reject: false });

      expect(result.exitCode).not.toBe(0);
      expect(result.all).toContain('Try: npx @expo/agent-cli help workflow');
    }
  );

  // @ref llp/0010-agent-conventions.rfc.md §Needs-human protocol — **F145.** The screen said "a
  // failing command ends with a Try: line", and `Try:` appears on exactly one of the three bands a
  // command can fail in. The other two carry the same information under other names, deliberately:
  // exit 7 prints the needs-human block, whose second row *is* the recovery, and an outcome failure
  // prints the report and its `Suggested next:` list. An agent that had been promised `Try:` and got
  // neither looked for a recovery that was on the screen under a different heading
  // [observed — friction run 9, the `Try:` probe].
  it('names all three ways a failure hands back the recovery', async () => {
    const result = await executeAgentCliAsync(projectRoot, ['help', 'workflow']);

    expect(result.stdout).toContain('Try:');
    expect(result.stdout).toContain('Ask the user');
    expect(result.stdout).toContain('Suggested next:');
  });

  it('names the exit-code bands an agent branches on', async () => {
    const result = await executeAgentCliAsync(projectRoot, ['help', 'workflow']);

    for (const code of ['0', '1', '7', '20', '22']) {
      expect(result.stdout).toContain(`  ${code}   `);
    }
  });

  // The map lives in one screen only [confirmed, 2026-08-28: "move this to help workflow"].
  // Two screens that each claim to say what to run first are two screens that will one day
  // disagree, so the topic states the steps and the top level points at the topic.
  it('states the steps, which the top-level screen leaves to it', async () => {
    const topic = await executeAgentCliAsync(projectRoot, ['help', 'workflow']);

    const titles = [
      'Before you start',
      'Check the project',
      'Start the app',
      'Edit and reload',
      "Verify before you're done",
      'Deploy',
    ];
    const positions = titles.map((title) => topic.stdout.indexOf(title));
    expect(positions).not.toContain(-1);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    expect(topic.stdout).toContain('npx @expo/agent-cli dev --ios --local --detach');
    expect(topic.stdout).toContain('npx @expo/agent-cli dev --ios --local --plan');
  });
});

describe('an option value with a letter of `-h` or `-v` in it', () => {
  it.each([
    ['dev:stop', '--timeout', '-2h'],
    ['dev:logs', '--tail', '-1 for every run'],
  ])('is the value for `%s %s "%s"`, not a request for help', async (command, option, value) => {
    const projectRoot = await setupFixtureAsync('go-app');
    const result = await executeAgentCliAsync(projectRoot, [command, option, value], {
      reject: false,
    });

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toMatch(new RegExp(`${option} must be .* but got ${value}\\.`));
  });
});

describe('npx @expo/agent-cli help <command>', () => {
  let projectRoot: string;

  beforeEach(async () => {
    projectRoot = await setupFixtureAsync('go-app');
  });

  // One help block per command, in the registry, whichever way a caller asks for it.
  it('prints that command’s own help, in the template', async () => {
    const viaCommand = await executeAgentCliAsync(projectRoot, ['help', 'status']);
    const viaFlag = await executeAgentCliAsync(projectRoot, ['status', '--help']);

    // A caller who asks for the help gets it, whatever else is wrong.
    const withMistake = await executeAgentCliAsync(projectRoot, ['status', '--bogus', '-h']);

    expect(viaCommand.exitCode).toBe(0);
    expect(viaCommand.stdout).toBe(viaFlag.stdout);
    expect(withMistake.stdout).toBe(viaFlag.stdout);
    for (const section of ['Usage', 'Options', 'Examples', 'Typically next', 'JSON (--json)']) {
      expect(viaCommand.stdout).toContain(section);
    }
  });

  // `help prebuild` runs `expo prebuild --help` and ends with that CLI's code. Help returns the
  // inner command's result, and an adapter that awaited it and returned its own 0 still typechecks,
  // so only a run can tell.
  it('ends with the code of the expo CLI it asked for help', async () => {
    const result = await executeAgentCliAsync(projectRoot, ['help', 'prebuild'], {
      env: { STUB_EXPO_EXIT_CODE: '37' },
      reject: false,
    });

    expect(result.exitCode).toBe(37);
    expect(readStubExpoInvocations(projectRoot)[0]?.args).toEqual(['prebuild', '--help']);
  });

  it('lists the actions of a group, then the options of the action its bare name runs', async () => {
    const result = await executeAgentCliAsync(projectRoot, ['help', 'skills']);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('skills:sync');
    expect(result.stdout).toContain('skills:clean');
    expect(result.stdout).toContain('--dry-run');
  });

  // A name in none of the registry's lists is the same error here as anywhere else: the message,
  // and a `Try:` line that is one hop rather than a search.
  it('fails on a name neither CLI has, with the nearest one', async () => {
    const result = await executeAgentCliAsync(projectRoot, ['help', 'stauts'], { reject: false });

    expect(result.exitCode).toBe(1);
    expect(result.all).toContain('is not a command');
    expect(result.all).toContain('Try: npx @expo/agent-cli status --help');
  });
});

// @ref llp/0024-cli-ui.rfc.md §Colors are for humans
// The rule a terminal cannot show you: colour is off wherever the output may be parsed. These runs
// are piped, so chalk would already be off — what they pin is that nothing on these paths reaches
// for an escape sequence unconditionally.
describe('colour', () => {
  it('puts no escape sequences in a piped help screen', async () => {
    const projectRoot = await setupFixtureAsync('go-app');

    const result = await executeAgentCliAsync(projectRoot, ['--help']);

    expect(result.stdout).not.toContain('\u001b[');
  });

  it('puts no escape sequences in a --json report, and stdout parses', async () => {
    const projectRoot = await setupFixtureAsync('go-app');

    const result = await executeAgentCliAsync(projectRoot, ['status', '--json']);

    // JSON writes ESC as `\u001b`, and JSON.parse rejects a raw one.
    expect(result.stdout).not.toContain('\\u001b');
    expect(() => JSON.parse(result.stdout)).not.toThrow();
  });
});
