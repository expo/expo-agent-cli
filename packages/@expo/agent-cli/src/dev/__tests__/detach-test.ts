// @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization
// The spawn itself (`detached`, `unref`, the file descriptors) is the e2e test's.

import fs from 'fs';
import path from 'path';
import { vol } from 'memfs';

import type { BundlerReadyResult } from '../../runtime/waitReady';
import { needsOpenPlatformGrace, notReadyError, resolveDetachFailure } from '../detachHealth';
import { buildDetachSpawn } from '../detachAsync';
import { detachFollowUps, type DevDetachResultJson } from '../detachReport';
import {
  claimDetachedLog,
  detachedLogPath,
  openDetachedLogSync,
  readDetachedLogSync,
  readLogFileSync,
  releaseOwnLogSync,
} from '../logFile';
import { resolveDevLogsOptions, DEFAULT_LOG_TAIL_LINES } from '../resolveLogsOptions';
import { resolveDevOptions } from '../resolveOptions';
import { lockInfo } from '../../devLock/__tests__/fakeLock';

const projectRoot = '/project';

afterEach(() => vol.reset());

describe(buildDetachSpawn, () => {
  // --detach would detach a detached run; the parent owns the wait and stdout (--wait-ready, --json).
  it.each([
    [['--ios'], ['--ios']],
    [['--detach', '--ios'], ['--ios']],
    [['--detach', '--wait-ready'], []],
    [['--detach', '--json'], []],
    [
      ['--detach', '--port', '8195', '--ios', '--no-agent-skills'],
      ['--port', '8195', '--ios', '--no-agent-skills'],
    ],
  ])(`runs this CLI's dev again on this Node, from %j`, (argv, kept) => {
    expect(buildDetachSpawn('/bin/cli.js', argv)).toMatchObject({
      command: process.execPath,
      args: ['/bin/cli.js', 'dev', ...kept],
    });
  });

  it(`is what resolveDevOptions hands it`, () => {
    const options = resolveDevOptions(['--ios', '--detach', '--wait-ready', '--port', '8195']);

    expect(options).toMatchObject({ detach: true, waitReady: true });
    expect(buildDetachSpawn('/bin/cli.js', options.detachArgv).args).toEqual([
      '/bin/cli.js',
      'dev',
      '--ios',
      '--port',
      '8195',
    ]);
  });
});

// @ref llp/0021-honest-reports.rfc.md §The rules
describe(resolveDetachFailure, () => {
  const healthy = { exited: false, verdict: null, statusAnswering: true };
  const verdict = (scenario: string | null, message: string) => ({
    scenario,
    message,
    code: null,
    exitCode: null,
    data: null,
    suggestedCommand: null,
  });

  it.each([
    ['a live child with a live bundler', healthy, null],
    ['a run that never claimed readiness', { ...healthy, statusAnswering: null }, null],
    ['a child that has exited', { ...healthy, exited: true }, 'child-exited'],
    [
      "the child's own scenario over the bare exit",
      {
        exited: true,
        verdict: verdict('macos-automation', 'macOS refused'),
        statusAnswering: false,
      },
      'needs-human',
    ],
    [
      'the scenario alone, before the exit is seen',
      { ...healthy, verdict: verdict('expo-prompt', 'Input is required') },
      'needs-human',
    ],
    [
      'an error with no scenario, however it is worded',
      {
        exited: true,
        verdict: verdict(null, 'CommandError: the plan stopped'),
        statusAnswering: true,
      },
      'child-exited',
    ],
    [
      'a bundler that stopped answering under a live child',
      { ...healthy, statusAnswering: false },
      'not-answering',
    ],
  ] as const)(`judges %s`, (_name, facts, expected) => {
    expect(resolveDetachFailure(facts)).toBe(expected);
  });
});

// @ref llp/0021-honest-reports.rfc.md §The rules
describe(needsOpenPlatformGrace, () => {
  it.each([
    ['a run whose dev-server step also opens the app', true, true, true],
    ['a run that opens nothing', true, false, false],
    ['a run that claimed no readiness but printed a dev server', null, true, true],
    ['a run whose bundler never answered', false, true, false],
  ] as const)(`re-checks %s: %s/%s -> %s`, (_name, ready, opensPlatform, expected) => {
    expect(needsOpenPlatformGrace({ ready, opensPlatform })).toBe(expected);
  });
});

// --wait-ready alone would wait for nothing, and --plan with --detach would run nothing.
it.each([
  [['--wait-ready'], /only means something with --detach/],
  [['--plan', '--detach'], /opposite things/],
])(`refuses the detach flags %j`, (argv, message) => {
  expect(() => resolveDevOptions(argv)).toThrow(message);
});

describe(readDetachedLogSync, () => {
  it(`answers null for a project that has never detached one`, () => {
    vol.fromJSON({ [`${projectRoot}/package.json`]: '{}' });

    expect(readDetachedLogSync(projectRoot, 10)).toBeNull();
  });

  it.each([
    ['the last lines, oldest first', 2, ['three', 'four'], true],
    ['the whole file, and says so', 100, ['one', 'two', 'three', 'four'], false],
  ])(`reads %s`, (_name, tail, lines, truncated) => {
    vol.fromJSON({ [detachedLogPath(projectRoot)]: 'one\ntwo\nthree\nfour\n' });

    expect(readDetachedLogSync(projectRoot, tail)).toEqual({
      logFile: detachedLogPath(projectRoot),
      lines,
      totalLines: 4,
      truncated,
    });
  });

  it(`strips the escape codes a bundler writes`, () => {
    vol.fromJSON({ [detachedLogPath(projectRoot)]: '\u001b[32mBundled 1200ms\u001b[0m\n' });

    expect(readDetachedLogSync(projectRoot, 10)!.lines).toEqual(['Bundled 1200ms']);
  });

  it(`gives the child one log for its whole life, which its run makes the project's log too`, () => {
    vol.fromJSON({ [detachedLogPath(projectRoot)]: 'from the last run\n' });

    const { logFile, fd, env } = openDetachedLogSync(projectRoot);
    fs.writeSync(fd, 'before the claim\n');
    expect(readDetachedLogSync(projectRoot, 10)!.lines).toEqual(['from the last run']);

    claimDetachedLog(projectRoot, env);
    fs.writeSync(fd, 'after the claim\n');
    const lines = ['before the claim', 'after the claim'];
    expect(readLogFileSync(logFile, 10)!.lines).toEqual(lines);
    expect(readDetachedLogSync(projectRoot, 10)!.lines).toEqual(lines);

    releaseOwnLogSync(projectRoot, logFile);
    expect(fs.readdirSync(path.dirname(logFile))).toEqual([
      path.basename(detachedLogPath(projectRoot)),
    ]);
    expect(readDetachedLogSync(projectRoot, 10)!.lines).toEqual(lines);
  });

  it(`keeps the own log, and the project's log as it was, when the claim fails`, () => {
    vol.fromJSON({ [detachedLogPath(projectRoot)]: 'from the last run\n' });
    const { logFile, fd, env } = openDetachedLogSync(projectRoot);
    fs.writeSync(fd, 'from this run\n');
    vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    });

    claimDetachedLog(projectRoot, env);
    releaseOwnLogSync(projectRoot, logFile);

    expect(readDetachedLogSync(projectRoot, 10)!.lines).toEqual(['from the last run']);
    expect(readLogFileSync(logFile, 10)!.lines).toEqual(['from this run']);
    expect(fs.readdirSync(path.dirname(logFile)).sort()).toEqual(
      [detachedLogPath(projectRoot), logFile].map((file) => path.basename(file)).sort()
    );
  });

  it(`removes a leftover own log once it is a day old`, () => {
    const dir = path.dirname(detachedLogPath(projectRoot));
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
    vol.fromJSON({
      [detachedLogPath(projectRoot)]: 'the project log\n',
      [path.join(dir, 'dev-detached.999998.log')]: 'a start that failed long ago\n',
      [path.join(dir, 'dev-detached.999999.log')]: 'a start that failed now\n',
    });
    fs.utimesSync(detachedLogPath(projectRoot), old, old);
    fs.utimesSync(path.join(dir, 'dev-detached.999998.log'), old, old);

    const { logFile } = openDetachedLogSync(projectRoot);

    expect(fs.readdirSync(dir).sort()).toEqual(
      ['dev-detached.999999.log', 'dev-detached.log', path.basename(logFile)].sort()
    );
  });

  it(`creates the log directory when the project has none`, () => {
    vol.fromJSON({ [`${projectRoot}/package.json`]: '{}' });

    expect(fs.existsSync(openDetachedLogSync(projectRoot).logFile)).toBe(true);
  });
});

describe(resolveDevLogsOptions, () => {
  it(`defaults to the last ${DEFAULT_LOG_TAIL_LINES} lines`, () => {
    expect(resolveDevLogsOptions([])).toEqual({
      tail: DEFAULT_LOG_TAIL_LINES,
      json: false,
      followups: true,
    });
  });

  it(`reads --tail`, () => {
    expect(resolveDevLogsOptions(['--tail', '30']).tail).toBe(30);
  });

  // `-5` reads as a flag, so `--tail` gets no value at all.
  it.each([
    [['--tail', '0'], /--tail must be a whole number/],
    [['--tail', 'lots'], /--tail must be a whole number/],
    [['--tail', '1.5'], /--tail must be a whole number/],
    [['--tail', '999999999'], /--tail must be a whole number/],
    [['--tail', '-5'], /with nothing after it/],
    [['30'], /--tail 30/],
  ])(`rejects %j`, (argv, message) => {
    expect(() => resolveDevLogsOptions(argv)).toThrow(message);
  });
});

// @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization
describe(notReadyError, () => {
  const lock = lockInfo({ startedAt: '2026-08-25T00:00:00.000Z' });
  const logFile = '/project/.expo/dev.log';
  const timedOut: BundlerReadyResult = {
    ready: false,
    projectRootMatched: null,
    reportedProjectRoot: null,
    timedOut: true,
    waitedMs: 120_000,
    reason: 'http://127.0.0.1:8081/status did not answer within 120000ms',
  };

  it(`keeps the wait's reason, names the split stack and the platform gate, and recovers into dev:logs`, () => {
    const { message, suggestedCommand } = notReadyError(lock, logFile, timedOut);

    expect(message).toContain('[::1]:8081');
    expect(message).toContain('127.0.0.1:8081');
    expect(message).toContain('lsof -nP -iTCP:8081 -sTCP:LISTEN');
    expect(message).toContain('did not answer within 120000ms');
    expect(message).toContain('this is about the wait, not about the server');
    // @ref llp/0005-runtime-loop-tools.rfc.md §Which platform is the caller's to say
    expect(message).toContain('smoke --ios');
    expect(suggestedCommand).toBe('npx @expo/agent-cli dev:logs');
  });

  it(`says so when the answer came from another project's dev server`, () => {
    const message = notReadyError(lock, logFile, {
      ...timedOut,
      projectRootMatched: false,
      reportedProjectRoot: '/other-project',
    }).message;

    expect(message).toContain('/other-project');
    expect(message).toContain('which is not this project');
    expect(message).not.toContain('this is about the wait, not about the server');
  });
});

describe(detachFollowUps, () => {
  function report(overrides: Partial<DevDetachResultJson> = {}): DevDetachResultJson {
    return {
      url: 'http://127.0.0.1:8081',
      port: 8081,
      pid: 1234,
      logFile: '/project/.expo/dev/logs/dev-detached.log',
      ready: null,
      projectRootMatched: null,
      alreadyRunning: false,
      phase: 'serving',
      portMoved: null,
      tunnelUrl: null,
      device: null,
      eas: null,
      app: null,
      waitedMs: 10,
      followups: [],
      ...overrides,
    };
  }

  it(`names the platform the caller passed on the smoke rung`, () => {
    const [first] = detachFollowUps(report({ ready: null }), 'android');
    expect(first).toMatchObject({ id: 'smoke', command: 'npx @expo/agent-cli smoke --android' });
  });

  it(`is the smoke, dev:logs and dev:stop rungs without EAS`, () => {
    expect(detachFollowUps(report({ ready: null }), 'ios')).toEqual([
      expect.objectContaining({ id: 'smoke', command: 'npx @expo/agent-cli smoke --ios' }),
      expect.objectContaining({ id: 'dev-logs' }),
      {
        id: 'dev-stop',
        command: 'npx @expo/agent-cli dev:stop',
        why: 'A detached dev server outlives this shell, so this is what ends it.',
      },
    ]);
  });

  it(`drops the smoke rung once the bundler has answered`, () => {
    expect(detachFollowUps(report({ ready: true }), 'ios').map((f) => f.id)).not.toContain('smoke');
  });

  // @ref llp/0041-web-smoke.rfc.md
  it(`keeps the smoke rung for web, because a ready bundler does not show that the page loads`, () => {
    const [first] = detachFollowUps(report({ ready: true }), 'web');
    expect(first).toMatchObject({ id: 'smoke', command: 'npx @expo/agent-cli smoke --web' });
  });

  // @ref llp/0015-backend-selection-and-config.rfc.md §The device backend
  it(`names --eas on the gate and the stop of a run whose device is on EAS`, () => {
    const followups = detachFollowUps(report({ ready: null }), 'ios', { sessionId: null });
    expect(followups[0]?.command).toBe('npx @expo/agent-cli smoke --ios --eas');
    expect(followups.map((followup) => followup.command)).toContain(
      'npx @expo/agent-cli dev:stop --eas'
    );
  });

  // @ref llp/0035-one-device-per-worktree.rfc.md §Preserved sessions
  it.each([
    ['sess-1', 'sess-1'],
    [null, 'dev:logs'],
  ])(`ends on EAS with dev:stop --eas (session %s), whose why names %s`, (sessionId, named) => {
    const last = detachFollowUps(report(), 'ios', { sessionId }).at(-1);
    expect(last).toMatchObject({ id: 'dev-stop', command: 'npx @expo/agent-cli dev:stop --eas' });
    expect(last?.why).toContain(named);
  });
});
