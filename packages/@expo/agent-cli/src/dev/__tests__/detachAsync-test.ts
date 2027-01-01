// @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization
// What `dev --detach` makes of each answer on the lock, with the clock of its waits. The lock, the
// child and the bundler are fakes. `e2e/__tests__/dev-detach-test.ts` runs the real ones.

import { spawn, type ChildProcess, type SpawnOptions } from 'child_process';
import { EventEmitter } from 'events';
import fs from 'fs';
import { vol } from 'memfs';
import path from 'path';

import { devicesDisabled, hostBindsPlatform } from '../../deviceBinding';
import { deviceUnavailableError } from '../../deviceBinding/errors';
import { writeCloudBinding } from '../../deviceBinding/__tests__/fakeCloudBinding';
import { SIMCTL_CALL_TIMEOUT_MS } from '../../deviceBinding/ios';
import * as bindingSummary from '../../deviceBinding/summary';
import {
  probeDevServerLockAsync,
  readDevRunAsync,
  readDevServerLockAsync,
  type DevRunInfo,
  type DevServerLockInfo,
} from '../../devLock';
import { lockInfo, planningInfo } from '../../devLock/__tests__/fakeLock';
import { sharedBuildTimeoutError, SHARED_BUILD_WAIT_LINE } from '../../localBuilds/lock';
import * as Log from '../../log';
import { needsHumanError } from '../../needsHuman/error';
import type { StartPlan } from '../../project/types';
import { probeBundlerAsync } from '../../runtime/bundlerStatus';
import { waitForBundlerReadyAsync, type BundlerReadyResult } from '../../runtime/waitReady';
import { env } from '../../utils/env';
import { CommandError } from '../../utils/errors';
import { currentTunnelUrlAsync } from '../advertisedUrl';
import { devDetachAsync, type DevDetachOptions } from '../detachAsync';
import { CALLER_ARGV_ENV } from '../deviceOption';
import { claimDetachedLog, detachedLogPath, detachedPidLine } from '../logFile';
import { isProcessAlive } from '../processLiveness';
import { reopenEasAsync } from '../reopenEas';
import { resolveDevOptions, type DevOptions } from '../resolveOptions';
import { writeRunErrorSync } from '../runError';
import { DEV_LOCK_HELD } from '../runningDevServer';
import { assertAppBundleAsync, waitForDevAppAsync } from '../waitForDevApp';

vi.mock('../../devLock', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../devLock')>()),
  probeDevServerLockAsync: vi.fn(),
  readDevRunAsync: vi.fn(),
  readDevServerLockAsync: vi.fn(),
}));
vi.mock('../../log');
vi.mock('../../deviceBinding', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../deviceBinding')>()),
  devicesDisabled: vi.fn(),
  hostBindsPlatform: vi.fn(),
}));
vi.mock('../../runtime/waitReady', () => ({ waitForBundlerReadyAsync: vi.fn() }));
vi.mock('../../runtime/bundlerStatus', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../runtime/bundlerStatus')>()),
  probeBundlerAsync: vi.fn(),
}));
vi.mock('../reopenEas', () => ({ easOpenRefusalAsync: vi.fn(), reopenEasAsync: vi.fn() }));
vi.mock('../waitForDevApp', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../waitForDevApp')>()),
  assertAppBundleAsync: vi.fn(),
  waitForDevAppAsync: vi.fn(async () => ({ attached: true, loaded: true, waitedMs: 0 })),
}));
vi.mock('../processLiveness', () => ({ isProcessAlive: vi.fn() }));
vi.mock('../events', () => ({ event: vi.fn() }));
vi.mock('../../events', () => ({ event: vi.fn() }));
vi.mock('../advertisedUrl', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../advertisedUrl')>()),
  currentTunnelUrlAsync: vi.fn(),
}));

const projectRoot = '/project';
const logFile = detachedLogPath(projectRoot);
const ownLogFile = logFile.replace(/\.log$/, `.${process.pid}.log`);
const lastRequestFile = path.join(projectRoot, '.expo', 'agent-cli-last-dev.json');
/** A run writes its error under its own pid, so the fake runs have the pid of this process. */
const PID = process.pid;
const OTHER_PID = PID + 1;
const WAIT = ['--ios', '--detach', '--wait-ready', '--local', '--json'];
const EAS_WAIT = ['--ios', '--eas', '--detach', '--wait-ready', '--json'];
const iso = (ms: number) => new Date(ms).toISOString();

function planOf(...argvs: string[][]): StartPlan {
  return {
    target: 'dev-client',
    rule: 'dev-client-stale',
    steps: argvs.map((argv, index) => ({
      id: `step-${index}`,
      argv,
      reason: 'r',
      timeClass: 'minutes',
      runsOn: null,
    })),
    reasons: [],
    buildLocation: null,
  };
}

const serving = lockInfo({
  url: 'http://127.0.0.1:8393',
  port: 8393,
  pid: PID,
  startedAt: iso(0),
  plan: planOf(['expo', 'start']),
});
const building = lockInfo({
  ...serving,
  phase: 'building',
  portReported: false,
  localOpenPlatform: 'ios',
});
const planning = planningInfo({ pid: PID, startedAt: iso(0) });
const other = (overrides: Partial<DevServerLockInfo> = {}) =>
  lockInfo({ ...serving, pid: OTHER_PID, ...overrides });

/** What this project's lock answers now. */
let answer: DevRunInfo | null;
/** Whether the run with {@link PID} lives. */
let alive: boolean;
const answerAt = (ms: number, run: DevRunInfo | null) =>
  setTimeout(() => {
    answer = run;
  }, ms);

/** The run with {@link PID} ends after `ms` and leaves `error`. Null: it was killed. */
function endAt(ms: number, error: CommandError | null, exitCode = error?.exitCode ?? 1) {
  setTimeout(() => {
    writeRunErrorSync(projectRoot, error);
    alive = false;
    if (answer?.pid === PID) answer = null;
    child?.emit('exit', error ? exitCode : null, error ? null : 'SIGKILL');
  }, ms);
}

let child: EventEmitter | null;

/** The next spawn: `start` runs in the new child. It claimed the project's log, as a child that holds the lock does. */
function onSpawnOnce(start: () => void, { claims = true } = {}) {
  vi.mocked(spawn).mockImplementationOnce(((_bin: string, _args: string[], opts: SpawnOptions) => {
    child = Object.assign(new EventEmitter(), { pid: PID, unref: vi.fn() });
    if (claims) claimDetachedLog(projectRoot, opts.env);
    const own = (opts.stdio as unknown[])[1];
    fs.writeSync(own as number, `${detachedPidLine(PID)}\nthe output of the run\n`);
    start();
    return child as unknown as ChildProcess;
  }) as never);
}

function besideRunning(run: DevRunInfo) {
  answer = run;
  fs.writeFileSync(logFile, `${detachedPidLine(run.pid)}\n`);
}

function readiness(overrides: Partial<BundlerReadyResult> = {}): BundlerReadyResult {
  return {
    ready: true,
    projectRootMatched: true,
    reportedProjectRoot: projectRoot,
    timedOut: false,
    waitedMs: 0,
    ...overrides,
  };
}

/** `devDetachAsync` to its end, or its error. */
async function detach(
  options: string[] | DevOptions = WAIT,
  hooks: DevDetachOptions = { print: false }
): Promise<any> {
  const run = devDetachAsync(
    projectRoot,
    Array.isArray(options) ? resolveDevOptions(options) : options,
    hooks
  ).catch((error) => error);
  await vi.runAllTimersAsync();
  return run;
}

const printed = () => vi.mocked(Log.log).mock.calls.map((args) => args.join(' '));
const progress = () => vi.mocked(Log.progress).mock.calls.map((args) => args.join(' '));
const printedReport = () => JSON.parse(printed().find((text) => text.includes('"followups"'))!);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  answer = null;
  alive = true;
  child = null;
  vi.mocked(readDevRunAsync).mockImplementation(async () => answer);
  vi.mocked(readDevServerLockAsync).mockImplementation(async () =>
    answer?.phase === 'planning' ? null : answer
  );
  vi.mocked(probeDevServerLockAsync).mockImplementation(async () => {
    if (!answer) return { status: 'gone' };
    return answer.phase === 'planning'
      ? { status: 'planning', info: answer }
      : { status: 'named', info: answer };
  });
  vi.mocked(devicesDisabled).mockReturnValue(true);
  vi.mocked(isProcessAlive).mockImplementation((pid) => pid !== PID || alive);
  vi.mocked(waitForBundlerReadyAsync).mockImplementation(async () => readiness());
  vi.mocked(probeBundlerAsync).mockResolvedValue({
    answering: true,
    projectRootMatched: true,
  } as Awaited<ReturnType<typeof probeBundlerAsync>>);
  onSpawnOnce(() => (answer = serving));
});

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
  vol.reset();
});

describe('beside another run', () => {
  it.each(['serving', 'building', 'finishing'] as const)(
    'stops a local run on a %s lock and spends nothing',
    async (phase) => {
      besideRunning(other({ phase }));

      expect(await detach(['--ios', '--detach', '--local'])).toMatchObject({
        code: 'DEV_SERVER_RUNNING',
        exitCode: 20,
        data: { phase, pid: OTHER_PID },
      });
      expect(spawn).not.toHaveBeenCalled();
      expect(fs.existsSync(lastRequestFile)).toBe(false);
    }
  );

  it('waits for a run that plans, and follows the build that it then starts', async () => {
    besideRunning({ ...planning, pid: OTHER_PID });
    answerAt(200_000, other({ phase: 'building', localOpenPlatform: 'ios' }));
    answerAt(400_000, other({ startedAt: iso(400_000) }));

    expect(await detach()).toEqual({ code: 0, run: 'followed', pid: OTHER_PID });
    expect(spawn).not.toHaveBeenCalled();
  });

  // The parent saw a free lock, and another run took it before the child.
  describe('that takes the lock before the child', () => {
    beforeEach(() => {
      vi.mocked(spawn).mockReset();
      onSpawnOnce(
        () => {
          answer = other();
          endAt(50, new CommandError(DEV_LOCK_HELD, 'Another dev run holds the lock.'));
        },
        { claims: false }
      );
    });

    it('stops a local run on it, and leaves no file of the child', async () => {
      expect(await detach(['--ios', '--detach', '--local'])).toMatchObject({
        code: 'DEV_SERVER_RUNNING',
        data: { pid: OTHER_PID },
      });
      expect(fs.readdirSync(path.dirname(logFile))).toEqual([]);
    });

    it('reuses it for smoke', async () => {
      expect(await detach(WAIT, { print: false, reuseRunning: true })).toEqual({
        code: 0,
        run: 'followed',
        pid: OTHER_PID,
      });
    });

    it('opens the EAS session on it for dev --eas, and records the app that it opened', async () => {
      vi.mocked(reopenEasAsync).mockResolvedValueOnce({
        app: 'dev-build',
        sessionId: 'sess-1',
        staleTargetIds: [],
      });

      await detach(['--ios', '--eas', '--detach']);

      expect(reopenEasAsync).toHaveBeenCalledTimes(1);
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(JSON.parse(fs.readFileSync(lastRequestFile, 'utf8'))).toMatchObject({
        deviceBackend: 'eas',
        easApp: 'dev-build',
      });
    });
  });
});

describe('the wait for the dev server', () => {
  // The dev server gets its full wait after a long start.
  it('has no short limit while the run plans and builds', async () => {
    vi.mocked(spawn).mockReset();
    onSpawnOnce(() => {
      answer = planning;
      answerAt(300_000, building);
      answerAt(900_000, lockInfo({ ...serving, startedAt: iso(900_000) }));
    });

    expect(await detach()).toMatchObject({ code: 0, run: 'started' });
    expect(vi.mocked(waitForBundlerReadyAsync).mock.calls[0]![1]!.timeoutMs).toBeGreaterThan(
      119_000
    );
  });

  it('counts AGENT_CLI_DETACH_BUILD_TIMEOUT_MS from the start of the build', async () => {
    vi.stubEnv('AGENT_CLI_DETACH_BUILD_TIMEOUT_MS', '60000');
    vi.mocked(spawn).mockReset();
    onSpawnOnce(() => {
      answer = planning;
      answerAt(300_000, building);
    });

    try {
      expect(await detach()).toMatchObject({ code: 'DEV_DETACH_STILL_BUILDING', exitCode: 22 });
      expect(Date.now()).toBeGreaterThan(359_000);
      expect(Date.now()).toBeLessThanOrEqual(361_000);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([
    ['planning', planning, 'DEV_DETACH_STILL_PLANNING', 'reading the project'],
    [
      'planning on a device',
      { ...planning, planningStep: 'device' as const },
      'DEV_DETACH_STILL_PLANNING',
      'getting its device ready',
    ],
    ['building', building, 'DEV_DETACH_STILL_BUILDING', 'building'],
  ])('ends at --timeout on a run that is still %s', async (_name, run, code, doing) => {
    vi.mocked(spawn).mockReset();
    onSpawnOnce(() => (answer = run));

    const error = await detach([...WAIT, '--timeout', '30s']);

    expect(error).toMatchObject({ code, exitCode: 22, data: { pid: PID, url: run.url } });
    expect(error.message).toContain(`is still ${doing} after 30 s`);
    expect(Date.now()).toBeGreaterThan(29_000);
    expect(Date.now()).toBeLessThanOrEqual(30_000);
  });

  it('accepts a port that Metro did not report once 20 s have passed since its spawn', async () => {
    vi.mocked(spawn).mockReset();
    onSpawnOnce(() => (answer = lockInfo({ ...serving, portReported: false })));
    let askedAt = -1;
    vi.mocked(waitForBundlerReadyAsync).mockImplementationOnce(async () => {
      askedAt = Date.now();
      return readiness();
    });

    expect(await detach()).toMatchObject({ code: 0 });
    expect(askedAt).toBe(20_000);
  });

  it('fails within its budget when only another project answers', async () => {
    vi.mocked(waitForBundlerReadyAsync).mockImplementation(async () =>
      readiness({ projectRootMatched: false, reportedProjectRoot: '/sibling' })
    );

    const error = await detach({ ...resolveDevOptions(WAIT), detachTimeoutMs: 5000 });

    expect(error).toMatchObject({ code: 'DEV_DETACH_NOT_READY' });
    expect(error.message).toContain('/sibling');
    expect(Date.now()).toBe(5000);
  });

  // Metro exited, and the run still starts its EAS session.
  it('stops on a lock that turns finishing', async () => {
    answerAt(30_000, lockInfo({ ...serving, phase: 'finishing' }));
    vi.mocked(waitForBundlerReadyAsync).mockImplementation(
      (_url, options) =>
        new Promise((resolve) =>
          options.signal?.addEventListener('abort', () => resolve(readiness({ ready: false })))
        )
    );

    const error = await detach();

    expect(error).toMatchObject({
      code: 'DEV_DETACH_FAILED',
      suggestedCommand: 'npx @expo/agent-cli dev:stop --eas',
    });
    expect(error.message).toContain('finishing its EAS session start');
  });
});

// @ref llp/0021-honest-reports.rfc.md §The rules
describe('a run that ends', () => {
  const deviceError = deviceUnavailableError('no-ios-runtime', { platform: 'ios' });
  deviceError.suggestedCommand = 'xcodebuild -downloadPlatform iOS';
  /** Its open fails after its bundler answered. */
  const runIos = lockInfo({ ...serving, plan: planOf(['expo', 'run:ios']) });
  const MOMENTS: [string, () => void][] = [
    ['before it holds the lock', () => {}],
    ['while it plans', () => (answer = planning)],
    ['while it builds', () => (answer = building)],
    ['after its bundler answered, when its open fails', () => (answer = runIos)],
  ];

  // 200 s is more than the detach budget of 120 s.
  it.each(MOMENTS)('gives its own error when it ends %s', async (_name, start) => {
    vi.mocked(spawn).mockReset();
    onSpawnOnce(() => {
      start();
      endAt(answer?.phase === 'serving' ? 1_000 : 200_000, deviceError);
    });

    const error = await detach();

    expect(error).toMatchObject({
      code: 'DEVICE_UNAVAILABLE',
      exitCode: deviceError.exitCode,
      data: { reason: 'no-ios-runtime' },
      suggestedCommand: 'xcodebuild -downloadPlatform iOS',
    });
    // Another run can take the project's log as soon as this one ends.
    expect(error.message).toBe(`${deviceError.message}\nLog: ${ownLogFile}`);
    expect(fs.readFileSync(ownLogFile, 'utf8')).toContain('the output of the run');
  });

  it('gives its own error to a command that follows it, with the step a person must do', async () => {
    besideRunning(building);
    endAt(
      5_000,
      needsHumanError('macos-automation', {
        message: 'macOS refused it.',
        detectedBy: 'exit-signature',
      })
    );

    const error = await detach();

    expect(error).toMatchObject({
      exitCode: 7,
      needsHuman: { scenario: 'macos-automation', detectedBy: 'exit-signature' },
    });
    expect(error.message).toContain(
      `Log: ${logFile} (read it with "npx @expo/agent-cli dev:logs")`
    );
  });

  it('says that it waits for the build of another worktree, and gives the end of that wait', async () => {
    vi.mocked(spawn).mockReset();
    onSpawnOnce(() => {
      answer = { ...building, sharedBuildWaiting: true };
      endAt(1_000, sharedBuildTimeoutError());
    });

    expect(await detach(WAIT, { printLogPath: true })).toMatchObject({
      code: 'SHARED_BUILD_TIMEOUT',
      exitCode: 22,
    });
    expect(progress()).toContain(SHARED_BUILD_WAIT_LINE);
  });

  // An older process with the same pid left that error.
  it('gives no error from before the run started', async () => {
    writeRunErrorSync(projectRoot, deviceError);
    vi.setSystemTime(200_000);
    besideRunning(lockInfo({ ...building, startedAt: iso(200_000) }));
    endAt(1_000, null);

    expect(await detach()).toMatchObject({ code: 'DEV_DETACH_FAILED' });
  });

  // A lock that says `serving` does not say that the bundler answered this command.
  it.each([
    ['before its lock answered', null, false, 'DEV_DETACH_FAILED', 'ended during its start'],
    ['while it planned', planning, false, 'DEV_DETACH_FAILED', 'ended during its start'],
    ['while it built', building, false, 'DEV_DETACH_FAILED', 'ended during its build'],
    ['before its bundler answered', serving, false, 'DEV_DETACH_FAILED', 'ended during its start'],
    ['after its bundler answered', runIos, true, 'DEV_DETACH_DIED', 'is not running any more'],
  ] as [string, DevRunInfo | null, boolean, string, string][])(
    'names its end and its log when it was killed %s',
    async (_name, run, answered, code, says) => {
      vi.mocked(spawn).mockReset();
      onSpawnOnce(() => {
        answer = run;
        endAt(1_000, null);
      });
      const argv = ['--ios', '--detach', '--local', '--port', '8393', '--wait-ready'];
      vi.mocked(waitForBundlerReadyAsync).mockImplementationOnce(async () => {
        if (!answered) await new Promise((resolve) => setTimeout(resolve, 1_500));
        return readiness({ ready: answered });
      });

      const error = await detach(argv);

      expect(error.code).toBe(code);
      // `smoke --ios` and `smoke --android` show only the first line.
      expect(error.message.split('\n')[0]).toContain(says);
      expect(error.message.split('\n')[0]).toContain('on SIGKILL');
      expect(error.message).toContain(ownLogFile);
      expect(fs.readFileSync(ownLogFile, 'utf8')).toContain('the output of the run');
      // The caller's command in the foreground: a flag that is dropped can hide the failure.
      if (says === 'ended during its start') {
        expect(error.suggestedCommand).toBe('npx @expo/agent-cli dev --ios --local --port 8393');
      }
    }
  );

  it.each([
    ['silent', { answering: false }],
    ['foreign', { answering: true, projectRootMatched: false }],
  ])('reports a %s bundler under a run that lives', async (_name, probe) => {
    vi.mocked(probeBundlerAsync).mockResolvedValue(probe as never);

    expect(await detach()).toMatchObject({ code: 'DEV_DETACH_NOT_ANSWERING', exitCode: 20 });
  });

  it('keeps --eas in the restart commands, names the kept session, and opens no other', async () => {
    writeCloudBinding(projectRoot, 'ios', 'sess-bound', {
      boundAt: iso(0),
      expiresAt: iso(3_600_000),
    });
    besideRunning(lockInfo({ ...serving, easPlatform: 'ios' }));
    alive = false;

    const error = await detach(EAS_WAIT);

    expect(error).toMatchObject({ code: 'DEV_DETACH_DIED', exitCode: 20 });
    expect(error.message).not.toContain('bundler answered');
    expect(error.message).toContain('dev --ios --eas --detach --wait-ready');
    expect(error.message).toContain('To end EAS Simulator session sess-bound');
    expect(reopenEasAsync).not.toHaveBeenCalled();
  });
});

// Expo CLI reports no end of the open that `expo run:*` makes, so a start with no app wait watches
// the run for a moment.
it.each([
  ['expo run:ios serves', planOf(['expo', 'prebuild'], ['expo', 'run:ios']), 1_500],
  ['expo start serves', planOf(['expo', 'run:ios', '--no-bundler'], ['expo', 'start']), 0],
])('reports a run where %s after %#', async (_name, plan, tookMs) => {
  vi.mocked(spawn).mockReset();
  onSpawnOnce(() => (answer = lockInfo({ ...serving, plan })));

  expect(await detach()).toMatchObject({ code: 0, run: 'started' });
  expect(Date.now()).toBe(tookMs);
});

describe('the child', () => {
  const spawned = () =>
    vi.mocked(spawn).mock.calls[0] as unknown as [
      string,
      string[],
      { env: Record<string, string> },
    ];

  it("gets the caller's flags for its errors, --detach and --wait-ready too", async () => {
    const argv = ['--ios', '--device', 'Sim', '--detach', '--wait-ready', '--port', '8092'];
    await detach(argv);

    const [, args, options] = spawned();
    const childArgv = args.slice(args.indexOf('dev') + 1);
    vi.stubEnv('__EXPO_AGENT_CLI_DETACHED', options.env.__EXPO_AGENT_CLI_DETACHED);
    vi.stubEnv(CALLER_ARGV_ENV, options.env[CALLER_ARGV_ENV]);
    try {
      expect(childArgv).not.toContain('--detach');
      expect(resolveDevOptions(childArgv).callerArgv).toEqual(argv);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // The child's wait for another worktree's build has the build budget, which a longer
  // `--timeout` raises and a shorter one leaves.
  it.each([
    { timeout: '45m', buildMs: 2_700_000 },
    { timeout: '5s', buildMs: 1_800_000 },
  ])(
    'waits $buildMs ms for a shared build with --timeout $timeout',
    async ({ timeout, buildMs }) => {
      await detach([...WAIT, '--timeout', timeout]);

      for (const [name, value] of Object.entries(spawned()[2].env)) vi.stubEnv(name, value);
      try {
        expect(env.AGENT_CLI_DETACH_BUILD_TIMEOUT_MS).toBe(buildMs);
      } finally {
        vi.unstubAllEnvs();
      }
    }
  );

  // The claim of the project's log can fail. The run serves, and its own log stays.
  it("has its own log in the report when the project's log belongs to another run", async () => {
    vi.mocked(spawn).mockReset();
    fs.writeFileSync(logFile, `${detachedPidLine(777)}\n`);
    onSpawnOnce(() => endAt(1_000, null), { claims: false });

    const error = await detach();

    const ownLog = path.join(path.dirname(logFile), `dev-detached.${PID}.log`);
    expect(error.message).toContain(ownLog);
    expect(fs.readFileSync(ownLog, 'utf8')).toContain('the output of the run');
  });
});

// @ref llp/0035-one-device-per-worktree.rfc.md §How `dev` uses it
it("reads the bound device with the device check's timeout, not status's probe deadline", async () => {
  vi.mocked(devicesDisabled).mockReturnValue(false);
  vi.mocked(hostBindsPlatform).mockReturnValue(true);
  const summary = vi.spyOn(bindingSummary, 'readBindingSummaryAsync').mockResolvedValue([]);

  expect(await detach(['--ios', '--detach', '--local'])).toMatchObject({ code: 0 });
  expect(summary).toHaveBeenCalledWith(projectRoot, SIMCTL_CALL_TIMEOUT_MS);
});

// @ref llp/0035-one-device-per-worktree.rfc.md §Preserved sessions
describe('the EAS session under --wait-ready', () => {
  const lock = lockInfo({
    ...serving,
    easPlatform: 'ios',
    plan: planOf(['eas', 'build'], ['expo', 'start', '--dev-client', '--tunnel']),
  });
  const tunnelUrl = 'https://abc.tunnel.example';
  const start = (argv = EAS_WAIT) => detach(argv, { print: true });

  beforeEach(() => {
    vi.mocked(currentTunnelUrlAsync).mockResolvedValue(tunnelUrl);
    vi.mocked(spawn).mockReset();
    onSpawnOnce(() => (answer = lock));
  });

  function bindAt(id: string, boundAt: number, expiresAt: number) {
    writeCloudBinding(projectRoot, 'ios', id, { boundAt: iso(boundAt), expiresAt: iso(expiresAt) });
  }

  function bindLater(id: string, atMs: number) {
    setTimeout(() => bindAt(id, atMs, atMs + 3_600_000), atMs);
  }

  function finishOpenLater(atMs: number, renew: string | null = null) {
    setTimeout(() => {
      if (renew) bindAt(renew, -60_000, atMs + 3_600_000);
      answer = {
        ...lock,
        easOpenFinished: true,
        app: {
          platform: 'ios',
          device: null,
          open: renew
            ? { opened: true }
            : { opened: false, sessionId: null, reason: 'the account is at its session limit.' },
        },
      };
    }, atMs);
  }

  it.each([
    ['waits for a binding made after the spawn and reports its id', false],
    [
      'does not take an ended session bound before the spawn, and reports the session the child starts',
      true,
    ],
  ])('%s', async (_name, endedBefore) => {
    if (endedBefore) bindAt('sess-old', -60_000, 3_600_000);
    bindLater('sess-new', 3_000);

    expect(await start()).toMatchObject({ code: 0 });
    expect(Date.now()).toBeGreaterThanOrEqual(3_000);
    expect(printedReport()).toMatchObject({ eas: { sessionId: 'sess-new' } });
    expect(printedReport().followups.at(-1).why).toContain('sess-new');
  });

  it.each([
    [
      'takes the binding the child reused, which was live before the spawn, once its open finished',
      3_600_000,
    ],
    ['takes the expired binding the child renewed in place once its open finished', -1_000],
  ])('%s', async (_name, expiresAt) => {
    bindAt('sess-kept', -60_000, expiresAt);
    finishOpenLater(2_000, 'sess-kept');

    expect(await start()).toMatchObject({ code: 0 });
    expect(Date.now()).toBeGreaterThanOrEqual(2_000);
    expect(Date.now()).toBeLessThan(10_000);
    expect(printedReport()).toMatchObject({ eas: { sessionId: 'sess-kept' } });
  });

  // @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization — an explicit wait budget.
  it.each([
    { tunnelUp: true, timeout: null, endsAt: 185_000 },
    { tunnelUp: true, timeout: '70s', endsAt: 70_000 },
    { tunnelUp: false, timeout: '10s', endsAt: 10_000 },
  ])(
    'says that the session is pending after its own budget or --timeout $timeout (tunnelUp=$tunnelUp)',
    async ({ tunnelUp, timeout, endsAt }) => {
      if (!tunnelUp) vi.mocked(currentTunnelUrlAsync).mockResolvedValue(null);
      // Metro spends a part of the budget, so a session wait with its own budget ends later.
      vi.mocked(waitForBundlerReadyAsync).mockImplementationOnce(async () => {
        await new Promise((resolve) => setTimeout(resolve, 5_000));
        return readiness();
      });

      const error = await start([...EAS_WAIT, ...(timeout ? ['--timeout', timeout] : [])]);

      expect(error).toMatchObject({
        code: 'DEV_DETACH_SESSION_PENDING',
        exitCode: 22,
        data: {
          pid: PID,
          url: lock.url,
          tunnelUrl: tunnelUp ? tunnelUrl : null,
          platform: 'ios',
        },
      });
      expect(error.suggestedCommand).toContain(timeout ? `--timeout ${timeout}` : '--wait-ready');
      expect(Date.now()).toBeGreaterThanOrEqual(endsAt);
      expect(Date.now()).toBeLessThan(endsAt + 1_000);
      const beats = progress().filter((line) => line.startsWith('Still waiting'));
      expect(beats).toHaveLength(Math.floor(endsAt / 60_000));
      if (timeout === '70s') {
        expect(beats[0]).toBe(
          'Still waiting for the detached run after 60 s (--timeout is 70 s): has its dev server on http://127.0.0.1:8393.'
        );
      }
    }
  );

  it('gives the app its whole budget after a slow bundle', async () => {
    vi.mocked(assertAppBundleAsync).mockImplementationOnce(
      () => new Promise((resolve) => setTimeout(resolve, 100_000))
    );
    bindLater('sess-new', 103_000);

    expect(await start()).toMatchObject({ code: 0 });
    expect(vi.mocked(waitForDevAppAsync).mock.lastCall![1].budgetMs).toBe(120_000);
  });

  it('does not wait without --wait-ready, and the Session row says what waits for it', async () => {
    expect(await start(['--ios', '--eas', '--detach'])).toMatchObject({ code: 0 });
    expect(Date.now()).toBeLessThan(5_000);
    expect(printed().join('\n')).toMatch(/Session\s+not bound yet/);
    expect(printed().join('\n')).toContain('dev --ios --eas --detach --wait-ready');
  });

  describe('beside a running EAS Metro', () => {
    beforeEach(() => besideRunning(lock));

    afterEach(() => {
      expect(spawn).not.toHaveBeenCalled();
      expect(reopenEasAsync).not.toHaveBeenCalled();
    });

    it('follows a child whose session is starting and does not reopen', async () => {
      bindLater('sess-new', 2_000);

      expect(await start()).toMatchObject({ code: 0 });
      expect(printedReport()).toMatchObject({
        alreadyRunning: true,
        eas: { sessionId: 'sess-new' },
      });
    });

    it('follows a child that renews the expired binding from before its lock', async () => {
      bindAt('sess-kept', -60_000, -1_000);
      finishOpenLater(2_000, 'sess-kept');

      expect(await start()).toMatchObject({ code: 0 });
      expect(Date.now()).toBeLessThan(10_000);
      expect(printedReport()).toMatchObject({ eas: { sessionId: 'sess-kept' } });
    });

    it('reports no session and does not reopen without --wait-ready', async () => {
      expect(await start(['--ios', '--eas', '--detach', '--json'])).toMatchObject({ code: 0 });
      expect(printedReport()).toMatchObject({ eas: { sessionId: null } });
    });
  });
});
