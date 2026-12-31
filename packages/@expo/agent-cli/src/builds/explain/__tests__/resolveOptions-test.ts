// @ref llp/0012-build-explain.rfc.md §What ships
// The resolver is pure — argv and two facts about the environment in, options out — so every
// combination a caller can type is asserted here, without a log and without a process.

import { vol } from 'memfs';
import path from 'node:path';

import { buildLogPath } from '../../../dev/logFile';
import { DEFAULT_CONTEXT_AFTER, DEFAULT_CONTEXT_BEFORE } from '../extract';
import { resolveExplainOptions } from '../resolveOptions';

const cwd = path.resolve('/project');
const noProject = () => {
  throw new Error('the project was asked for');
};
const PIPED = { stdinIsTTY: false, cwd, projectRoot: noProject };
const TERMINAL = { stdinIsTTY: true, cwd, projectRoot: noProject };
const BUILD_ID = '2f1c9f0e-6b1e-4a3d-9c1a-0b6f1e2d3c4a';

describe('the input source', () => {
  it('reads the file the caller named, resolved against the working directory', () => {
    expect(resolveExplainOptions(['--file', 'logs/build.log'], TERMINAL).source).toEqual({
      kind: 'file',
      path: path.resolve(cwd, 'logs/build.log'),
    });
  });

  it('leaves an absolute path alone', () => {
    const absolute = path.resolve('/tmp/build.log');
    expect(resolveExplainOptions(['--file', absolute], TERMINAL).source).toEqual({
      kind: 'file',
      path: absolute,
    });
  });

  it('reads stdin when asked, even on a terminal', () => {
    expect(resolveExplainOptions(['--stdin'], TERMINAL).source).toEqual({ kind: 'stdin' });
  });

  it('implies --stdin when something is piping in', () => {
    // `npx expo run:ios 2>&1 | npx @expo/agent-cli inspect:build-log` is the shape the command is for, and
    // making the caller also type `--stdin` would be a flag that only ever has one value.
    expect(resolveExplainOptions([], PIPED).source).toEqual({ kind: 'stdin' });
  });

  it('refuses to wait on a stdin nobody will write to', () => {
    expect(() => resolveExplainOptions([], TERMINAL)).toThrow(/stdin is a terminal/);
  });

  it.each([
    [['--file', 'a.log', '--stdin'], '--file a.log and --stdin were passed'],
    [['--file', 'a.log', BUILD_ID], `--file a.log and the build id ${BUILD_ID} were passed`],
    [['--stdin', BUILD_ID], `--stdin and the build id ${BUILD_ID} were passed`],
    [['--ios', '--last', '--file', 'a.log'], '--file a.log and --last were passed'],
    [['--ios', '--last', '--stdin'], '--stdin and --last were passed'],
    [['--ios', '--last', BUILD_ID], `The build id ${BUILD_ID} and --last were passed`],
  ])('refuses two sources in %j rather than picking one', (argv, first) => {
    expect(() => resolveExplainOptions(argv, PIPED)).toThrow(
      expect.objectContaining({ code: 'BAD_ARGS', message: expect.stringMatching(`^${first}`) })
    );
  });
});

describe('--last', () => {
  const IN_PROJECT = { ...PIPED, projectRoot: () => cwd };

  it.each(['ios', 'android'] as const)('reads the log dev kept for --%s', (platform) => {
    expect(resolveExplainOptions([`--${platform}`, '--last'], IN_PROJECT).source).toEqual({
      kind: 'last',
      platform,
      path: buildLogPath(cwd, platform),
    });
  });

  it('refuses no platform', () => {
    expect(() => resolveExplainOptions(['--last'], IN_PROJECT)).toThrow(
      expect.objectContaining({
        code: 'BAD_ARGS',
        suggestedCommand: 'npx @expo/agent-cli inspect:build-log --ios --last',
      })
    );
  });
});

describe('the positional source', () => {
  beforeEach(() => vol.reset());

  // Every EAS build id is a UUID. The disk alone cannot decide: a log that is not there would become a
  // build id.
  it.each([
    [BUILD_ID, { kind: 'eas', buildId: BUILD_ID }],
    ['build', { kind: 'file', path: path.resolve(cwd, 'build') }],
    [`${BUILD_ID}.log`, { kind: 'file', path: path.resolve(cwd, `${BUILD_ID}.log`) }],
  ])(
    'reads %s by its shape when no file is there, over the stdin a pipe implies',
    (argument, source) => {
      expect(resolveExplainOptions([argument], PIPED).source).toEqual(source);
    }
  );

  it('reads a file that is there, also when its name is a UUID', () => {
    vol.fromJSON({ [path.join(cwd, BUILD_ID)]: 'BUILD FAILED' });
    expect(resolveExplainOptions([BUILD_ID], PIPED).source).toEqual({
      kind: 'file',
      path: path.join(cwd, BUILD_ID),
    });
  });

  it('refuses a second positional argument', () => {
    expect(() => resolveExplainOptions(['a.log', BUILD_ID], PIPED)).toThrow(
      expect.objectContaining({
        code: 'BAD_ARGS',
        message: expect.stringContaining('one log path or EAS build id'),
      })
    );
  });
});

describe('the platform', () => {
  it.each([
    [['--ios'], 'ios'],
    [['--android'], 'android'],
    [[], null],
  ])('reads %j as %p', (argv, platform) => {
    expect(resolveExplainOptions(argv, PIPED).platform).toBe(platform);
  });

  it.each([[['--ios', '--android']], [['--ios', '--android', '--last']]])(
    'refuses both platforms in %j',
    (argv) => {
      expect(() => resolveExplainOptions(argv, PIPED)).toThrow(
        expect.objectContaining({
          code: 'BAD_ARGS',
          message: expect.stringContaining('How: pass only the platform the build ran on'),
          suggestedCommand: 'npx @expo/agent-cli inspect:build-log --help',
        })
      );
    }
  );

  it.each([
    [['--platform', 'ios'], 'pass --ios,'],
    [['-p', 'Android'], 'pass --android,'],
    [['--platform', 'web'], 'pass --ios or --android,'],
  ])('answers the retired %j with its replacement', (argv, replacement) => {
    expect(() => resolveExplainOptions(argv, PIPED)).toThrow(
      expect.objectContaining({
        code: 'BAD_ARGS',
        message: expect.stringContaining(replacement),
        suggestedCommand: 'npx @expo/agent-cli inspect:build-log --help',
      })
    );
  });
});

describe('--context', () => {
  it('defaults to more after the match than before it', () => {
    const options = resolveExplainOptions([], PIPED);
    expect(options.contextBefore).toBe(DEFAULT_CONTEXT_BEFORE);
    expect(options.contextAfter).toBe(DEFAULT_CONTEXT_AFTER);
  });

  it('takes one number for both sides', () => {
    expect(resolveExplainOptions(['--context', '12'], PIPED)).toMatchObject({
      contextBefore: 12,
      contextAfter: 12,
    });
  });

  it('takes two, so the asymmetry can be kept while the size changes', () => {
    expect(resolveExplainOptions(['--context', '4:40'], PIPED)).toMatchObject({
      contextBefore: 4,
      contextAfter: 40,
    });
  });

  it('accepts zero, which is the report with no context at all', () => {
    expect(resolveExplainOptions(['--context', '0'], PIPED)).toMatchObject({
      contextBefore: 0,
      contextAfter: 0,
    });
  });

  it.each(['lots', '4:', '1:2:3', ''])('refuses %p', (value) => {
    expect(() => resolveExplainOptions(['--context', value], PIPED)).toThrow(/is not a line count/);
  });

  it('refuses a negative, which the parser sees as another flag', () => {
    // `arg` reads `-3` as an option, so this arrives as "--context had no value" rather than as a
    // bad line count. Both are `BAD_ARGS` and both name `--context`, which is what a reader needs.
    expect(() => resolveExplainOptions(['--context', '-3'], PIPED)).toThrow(/--context/);
  });
});

describe('the rest of the flags', () => {
  it('defaults to a human report with follow-ups and one failure', () => {
    expect(resolveExplainOptions([], PIPED)).toMatchObject({
      all: false,
      json: false,
      followups: true,
    });
  });

  it('reads --all, --json and --no-followups', () => {
    expect(resolveExplainOptions(['--all', '--json', '--no-followups'], PIPED)).toMatchObject({
      all: true,
      json: true,
      followups: false,
    });
  });

  it('reads the short alias of --file', () => {
    expect(resolveExplainOptions(['-f', 'a.log', '--ios'], TERMINAL)).toMatchObject({
      source: { kind: 'file', path: path.resolve(cwd, 'a.log') },
      platform: 'ios',
    });
  });

  it('reports an unknown flag rather than ignoring it', () => {
    expect(() => resolveExplainOptions(['--bogus'], PIPED)).toThrow(/--bogus/);
  });
});
