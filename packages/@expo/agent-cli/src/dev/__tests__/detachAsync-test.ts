import { spawn, type ChildProcess, type SpawnOptions } from 'child_process';
import { EventEmitter } from 'events';
import fs from 'fs';
import { vol } from 'memfs';
import path from 'path';

import { readDevServerLockAsync, type DevServerLockInfo } from '../../devLock';
import { devicesDisabled, hostBindsPlatform } from '../../deviceBinding';
import { deviceUnavailableError } from '../../deviceBinding/errors';
import { writeCloudBinding } from '../../deviceBinding/__tests__/fakeCloudBinding';
import * as bindingSummary from '../../deviceBinding/summary';
import { SIMCTL_CALL_TIMEOUT_MS } from '../../deviceBinding/ios';
import { event as cliEvent } from '../../events';
import { sharedBuildTimeoutError, SHARED_BUILD_WAIT_LINE } from '../../localBuilds/lock';
import * as Log from '../../log';
import { waitForBundlerReadyAsync, type BundlerReadyResult } from '../../runtime/waitReady';
import { currentTunnelUrlAsync } from '../advertisedUrl';
import { reopenEasAsync } from '../reopenEas';
import { devDetachAsync, type DevDetachOptions } from '../detachAsync';
import { OPEN_PLATFORM_GRACE_MS } from '../detachHealth';
import { claimDetachedLog, detachedLogPath } from '../logFile';
import { isProcessAlive } from '../processLiveness';
import { env } from '../../utils/env';
import { CALLER_ARGV_ENV } from '../deviceOption';
import { resolveDevOptions, type DevOptions } from '../resolveOptions';
import { lockInfo } from '../../devLock/__tests__/fakeLock';
import { childLogOf } from './childLog';

vi.mock('../../devLock', () => ({ readDevServerLockAsync: vi.fn() }));
vi.mock('../../log');
vi.mock('../../deviceBinding', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../deviceBinding')>()),
  devicesDisabled: vi.fn(() => true),
  hostBindsPlatform: vi.fn(() => false),
}));
vi.mock('../../runtime/waitReady', () => ({ waitForBundlerReadyAsync: vi.fn() }));
vi.mock('../reopenEas', () => ({ easOpenRefusalAsync: vi.fn(), reopenEasAsync: vi.fn() }));
vi.mock('../waitForDevApp', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../waitForDevApp')>()),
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
const servingPlan = '  1. expo run:ios  ~minutes\n› Installing on iPhone\n';
const HANDOFF = 'Needs a human   macos-automation\n';
const HANDOFF_ERROR = 'NeedsHumanError: macOS refused Automation permission\n';
const WAIT = ['--ios', '--detach', '--wait-ready', '--local', '--json'];
const serving = lockInfo({
  url: 'http://127.0.0.1:8393',
  port: 8393,
  startedAt: new Date(0).toISOString(),
});
const iso = (ms: number) => new Date(ms).toISOString();

function readiness(ready = true): BundlerReadyResult {
  return {
    ready,
    projectRootMatched: true,
    reportedProjectRoot: projectRoot,
    timedOut: false,
    waitedMs: 0,
  };
}

let child: EventEmitter;

/**
 * A spawn that writes `log` and exits with `exitCode` after 50 ms; null keeps it running. Its run
 * claimed the project's log, as a child that holds the lock's address does.
 */
function spawnChild(
  log: string | null,
  exitCode: number | null = null,
  { projectLog = null }: { projectLog?: string | null } = {}
) {
  vi.mocked(spawn).mockImplementation(((
    _command: string,
    _args: string[],
    options: SpawnOptions
  ) => {
    claimDetachedLog(projectRoot, options.env);
    if (log != null) writeLog(log);
    // Another run made the project's log its own: the child's log keeps only its own name.
    if (projectLog != null) {
      fs.rmSync(logFile);
      writeLog(projectLog);
    }
    child = Object.assign(new EventEmitter(), { pid: 4242, unref: vi.fn() });
    if (exitCode != null) setTimeout(() => child.emit('exit', exitCode, null), 50);
    return child as unknown as ChildProcess;
  }) as never);
}

function writeLog(text: string) {
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  fs.writeFileSync(logFile, text);
}

/** A server that already runs, with the log its child wrote. */
function besideRunning(lock: DevServerLockInfo = serving, log = servingPlan) {
  vi.mocked(readDevServerLockAsync).mockReset().mockResolvedValue(lock);
  writeLog(log);
}

function detach(options: string[] | DevOptions = WAIT, hooks: DevDetachOptions = { print: false }) {
  return devDetachAsync(
    projectRoot,
    Array.isArray(options) ? resolveDevOptions(options) : options,
    hooks
  );
}

async function settle(run: Promise<unknown>): Promise<any> {
  const result = run.catch((error) => error);
  await vi.runAllTimersAsync();
  return result;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  vi.mocked(readDevServerLockAsync).mockResolvedValueOnce(null).mockResolvedValue(serving);
  spawnChild(servingPlan);
  vi.mocked(isProcessAlive).mockReturnValue(true);
  vi.mocked(waitForBundlerReadyAsync).mockResolvedValue(readiness());
});

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
  vol.reset();
});

it.each(['ios', 'android'] as const)(
  'relays an app-open handoff during grace without claiming readiness on %s',
  async (platform) => {
    setTimeout(() => fs.appendFileSync(logFile, HANDOFF), 300);

    expect(
      await settle(detach([`--${platform}`, '--detach', '--local', '--json'], {}))
    ).toMatchObject({ code: 'DEV_DETACH_NEEDS_HUMAN', exitCode: 7 });
    expect(waitForBundlerReadyAsync).not.toHaveBeenCalled();
    expect(cliEvent).not.toHaveBeenCalledWith('dev_detach', expect.anything());
  }
);

// @ref llp/0004-smart-start-and-project-state.rfc.md §Dev-server lock
it.each([false, true])(
  'stops --wait-ready on a lock that turns finishing (reusing=%s)',
  async (reusing) => {
    let reads = 0;
    vi.mocked(readDevServerLockAsync)
      .mockReset()
      .mockImplementation(async () => {
        reads++;
        if (!reusing && reads === 1) return null;
        return Date.now() < 30_000 ? serving : { ...serving, phase: 'finishing' };
      });
    if (reusing) writeLog(servingPlan);
    vi.mocked(waitForBundlerReadyAsync).mockImplementation(
      (_url, options) =>
        new Promise((resolve) =>
          options.signal?.addEventListener('abort', () => resolve(readiness(false)))
        )
    );

    const result = detach(WAIT, { print: false, reuseRunning: reusing }).catch((error) => error);
    await vi.advanceTimersByTimeAsync(40_000);

    const error = await result;
    expect(error).toMatchObject({
      code: 'DEV_DETACH_FAILED',
      suggestedCommand: 'npx @expo/agent-cli dev:stop --eas',
    });
    expect(error.message).toContain('finishing its EAS session start');
    expect(error.message).not.toContain('still running');
  }
);

it.each([false, true])('detects death during the device probe (reusing=%s)', async (reusing) => {
  vi.mocked(devicesDisabled).mockReturnValue(false);
  vi.mocked(hostBindsPlatform).mockReturnValue(true);
  if (reusing) {
    besideRunning();
    vi.mocked(currentTunnelUrlAsync).mockResolvedValue(null);
  }
  vi.spyOn(bindingSummary, 'readBindingSummaryAsync').mockImplementationOnce(async () => {
    await new Promise((resolve) => setTimeout(resolve, 250));
    vi.mocked(isProcessAlive).mockReturnValue(false);
    return [];
  });

  expect(await settle(detach(WAIT, { reuseRunning: reusing }))).toMatchObject({
    code: 'DEV_DETACH_DIED',
    exitCode: 20,
  });
  expect(cliEvent).not.toHaveBeenCalledWith('dev_detach', expect.anything());
  expect(Log.log).not.toHaveBeenCalled();
});

/** Fail a status probe after the child exits, optionally before its handoff reaches the log. */
function diesDuringProbe(check: 'final check' | 'grace', handoffDelay: number | null) {
  const probe = vi.mocked(waitForBundlerReadyAsync);
  probe.mockResolvedValueOnce(readiness());
  if (check === 'grace') probe.mockResolvedValueOnce(readiness());
  probe.mockImplementationOnce(async () => {
    setTimeout(() => {
      // The PID is gone before the parent receives its exit event.
      vi.mocked(isProcessAlive).mockReturnValue(false);
      fs.appendFileSync(logFile, HANDOFF_ERROR);
    }, 400);
    if (handoffDelay != null) setTimeout(() => fs.appendFileSync(logFile, HANDOFF), handoffDelay);
    // The production liveness probe may retry for two seconds, outlasting the grace window.
    await new Promise((resolve) => setTimeout(resolve, 2000));
    return readiness(false);
  });
}

describe.each(['final check', 'grace'] as const)(
  'child exit during the %s status probe',
  (check) => {
    it.each([
      ['relays the handoff written while the status probe was pending', 500],
      ['waits for the handoff when only the error line is readable after the probe', 2200],
    ])('%s', async (_name, handoffDelay) => {
      diesDuringProbe(check, handoffDelay);

      expect(await settle(detach())).toMatchObject({
        code: 'DEV_DETACH_NEEDS_HUMAN',
        exitCode: 7,
        needsHuman: { scenario: 'macos-automation', detectedBy: 'detached-child-log' },
      });
    });

    it('bounds the extra wait when the child exits without a handoff', async () => {
      diesDuringProbe(check, null);

      expect(await settle(detach())).toMatchObject({ code: 'DEV_DETACH_DIED', exitCode: 20 });
      // One verdict wait after the failed probe, including the first grace poll if needed.
      expect(Date.now()).toBe(check === 'grace' ? 4100 : 4000);
    });
  }
);

describe('reusing a running server', () => {
  beforeEach(() => {
    besideRunning();
    vi.mocked(currentTunnelUrlAsync).mockResolvedValue(null);
  });

  afterEach(() => expect(spawn).not.toHaveBeenCalled());

  function reuse(waitReady = true) {
    return detach(
      { ...resolveDevOptions(['--ios', '--detach', '--local', '--json']), waitReady },
      { print: false, reuseRunning: true }
    );
  }

  async function failure(waitReady = true) {
    const result = await settle(reuse(waitReady));
    expect(cliEvent).not.toHaveBeenCalledWith('dev_detach', expect.anything());
    return result;
  }

  it.each([true, false])('detects death during tunnel lookup (waitReady=%s)', async (waitReady) => {
    vi.mocked(currentTunnelUrlAsync).mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      vi.mocked(isProcessAlive).mockReturnValue(false);
      return null;
    });

    expect(await failure(waitReady)).toMatchObject({ code: 'DEV_DETACH_DIED', exitCode: 20 });
    expect(Date.now()).toBe(2100); // Tunnel lookup plus one bounded verdict wait.
    if (!waitReady) expect(waitForBundlerReadyAsync).not.toHaveBeenCalled();
  });

  it.each([100, 300])('relays a readiness failure whose handoff arrives at %sms', async (delay) => {
    fs.utimesSync(logFile, new Date(-1000), new Date(-1000));
    vi.mocked(waitForBundlerReadyAsync).mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
      return readiness(false);
    });
    setTimeout(() => {
      vi.mocked(isProcessAlive).mockReturnValue(false);
      fs.appendFileSync(logFile, HANDOFF_ERROR);
    }, 50);
    setTimeout(() => fs.appendFileSync(logFile, HANDOFF), delay);

    expect(await failure()).toMatchObject({
      code: 'DEV_DETACH_NEEDS_HUMAN',
      exitCode: 7,
      needsHuman: { scenario: 'macos-automation', detectedBy: 'detached-child-log' },
    });
    expect(Date.now()).toBe(Math.max(200, delay));
  });

  it('reads the handoff after the final status probe', async () => {
    vi.mocked(waitForBundlerReadyAsync)
      .mockResolvedValueOnce(readiness())
      .mockImplementationOnce(async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        fs.appendFileSync(logFile, HANDOFF);
        return readiness(false);
      });

    expect(await failure()).toMatchObject({ code: 'DEV_DETACH_NEEDS_HUMAN', exitCode: 7 });
  });

  it.each(['silent', 'foreign'])('rejects a %s final status response', async (response) => {
    vi.mocked(waitForBundlerReadyAsync)
      .mockResolvedValueOnce(readiness())
      .mockResolvedValue({
        ...readiness(response !== 'silent'),
        projectRootMatched: response !== 'foreign',
      });

    expect(await failure()).toMatchObject({ code: 'DEV_DETACH_NOT_ANSWERING', exitCode: 20 });
    expect(Date.now()).toBe(0);
  });

  it.each([
    [true, 'old'],
    [false, 'old'],
    [true, 'missing'],
    [false, 'missing'],
    [true, 'current'],
  ] as const)('reports a healthy server (waitReady=%s, log=%s)', async (waitReady, log) => {
    if (log === 'old') {
      fs.appendFileSync(logFile, HANDOFF);
      fs.utimesSync(logFile, new Date(-1000), new Date(-1000));
    } else if (log === 'missing') {
      fs.unlinkSync(logFile);
    }

    expect(await settle(reuse(waitReady))).toEqual({ code: 0, run: 'followed', pid: 4242 });
    expect(cliEvent).toHaveBeenCalledWith(
      'dev_detach',
      expect.objectContaining({ alreadyRunning: true, pid: 4242, ready: waitReady ? true : null })
    );
    expect(waitForBundlerReadyAsync).toHaveBeenCalledTimes(waitReady ? 2 : 0);
    expect(Date.now()).toBe(0); // Reuse does not acquire the startup grace period.
  });
});

it.each([
  [
    'a child that stays healthy',
    [true, true, true],
    null,
    { code: 0, run: 'started' },
    OPEN_PLATFORM_GRACE_MS,
  ],
  [
    'a grace failure after status recovers',
    [true, true, false],
    null,
    { code: 'DEV_DETACH_NOT_ANSWERING', exitCode: 20 },
    OPEN_PLATFORM_GRACE_MS,
  ],
  [
    'a handoff during grace after status recovers',
    [true, true, false],
    300,
    { code: 'DEV_DETACH_NEEDS_HUMAN', exitCode: 7 },
    300,
  ],
  [
    'a live child whose bundler stopped answering, with no verdict wait',
    [true, false],
    null,
    { code: 'DEV_DETACH_NOT_ANSWERING', exitCode: 20 },
    0,
  ],
] as const)('settles %s', async (_name, probes, handoffAt, expected, at) => {
  const probe = vi.mocked(waitForBundlerReadyAsync);
  for (const ready of probes) probe.mockResolvedValueOnce(readiness(ready));
  if (handoffAt != null) setTimeout(() => fs.appendFileSync(logFile, HANDOFF), handoffAt);

  expect(await settle(detach())).toMatchObject(expected);
  expect(Date.now()).toBe(at);
});

describe('readiness belongs to this worktree', () => {
  const foreign = { ...readiness(), projectRootMatched: false, reportedProjectRoot: '/sibling' };

  function start() {
    return detach(
      { ...resolveDevOptions(WAIT), detachTimeoutMs: 5000 },
      { print: false, reuseRunning: true }
    );
  }

  beforeEach(() => vi.mocked(waitForBundlerReadyAsync).mockResolvedValue(foreign));

  it('fails within the original budget when only a foreign server answers', async () => {
    const error = await settle(start());

    expect(error).toMatchObject({ code: 'DEV_DETACH_NOT_READY' });
    expect(error.message).toContain('/sibling');
    expect(Date.now()).toBe(5000);
  });

  it('checks readiness even when reusing an existing server', async () => {
    vi.mocked(readDevServerLockAsync).mockReset().mockResolvedValue(serving);

    expect(await settle(start())).toMatchObject({ code: 'DEV_DETACH_NOT_READY' });
    expect(spawn).not.toHaveBeenCalled();
  });

  it("relays the child's failure instead of waiting on a foreign server until timeout", async () => {
    setTimeout(() => {
      fs.appendFileSync(logFile, HANDOFF);
      vi.mocked(isProcessAlive).mockReturnValue(false);
    }, 1000);

    expect(await settle(start())).toMatchObject({ code: 'DEV_DETACH_NEEDS_HUMAN', exitCode: 7 });
    expect(Date.now()).toBe(1000);
  });

  it.each(['final check', 'grace'])(
    'rejects a foreign server replacing ours during %s',
    async (check) => {
      const probe = vi.mocked(waitForBundlerReadyAsync);
      probe.mockResolvedValueOnce(readiness());
      if (check === 'grace') probe.mockResolvedValueOnce(readiness());

      expect(await settle(detach())).toMatchObject({ code: 'DEV_DETACH_NOT_ANSWERING' });
    }
  );
});

// A `run:*` build has not reached Metro yet. The lock's `startedAt` bounds the wait.
describe('a lock whose port Metro has not reported', () => {
  const pending = lockInfo({
    portReported: false,
    url: 'http://127.0.0.1:8180',
    port: 8180,
    startedAt: iso(0),
  });

  beforeEach(() => {
    vi.mocked(readDevServerLockAsync)
      .mockReset()
      .mockResolvedValueOnce(null)
      .mockResolvedValue(pending);
  });

  it('accepts the lock once 20 s have passed since its spawn, and not before', async () => {
    const result = detach();
    await vi.advanceTimersByTimeAsync(19_500);
    expect(waitForBundlerReadyAsync).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(10_000);
    await expect(result).resolves.toMatchObject({ code: 0 });
    expect(waitForBundlerReadyAsync).toHaveBeenCalledWith(
      'http://127.0.0.1:8180',
      expect.anything()
    );
    expect(cliEvent).toHaveBeenCalledWith('dev_detach', expect.objectContaining({ port: 8180 }));
  });

  it('reports the unconfirmed lock when the budget runs out', async () => {
    const result = await settle(
      detach({
        ...resolveDevOptions(['--ios', '--detach', '--local', '--json']),
        detachTimeoutMs: 5000,
      })
    );

    expect(result).toMatchObject({ code: 0 });
    expect(Date.now()).toBeLessThan(20_000);
    expect(cliEvent).toHaveBeenCalledWith('dev_detach', expect.objectContaining({ port: 8180 }));
  });

  async function exitAfterSpawn(argv: string[]) {
    vi.mocked(isProcessAlive).mockReturnValue(false);
    const result = detach(argv).catch((error) => error);
    await vi.advanceTimersByTimeAsync(1000);
    child.emit('exit', 1, null);
    await vi.runAllTimersAsync();
    return result;
  }

  // The lock was read, and no bundler answered this run: the same error as for a lock never read.
  it.each([
    { argv: '--ios --detach --local --json --port 9000', next: '--ios --local --port 9000' },
    {
      argv: '--ios --detach --local --wait-ready --timeout 30s --port 9000',
      next: '--ios --local --port 9000',
    },
    { argv: '--ios --local -- --detach --wait-ready --clear', next: '--ios --local -- --clear' },
  ])(
    'reports a start that failed when the child exits after its lock answered ($argv)',
    async ({ argv, next }) => {
      spawnChild(`Detached dev run, pid 4242.\n${servingPlan}`);
      vi.mocked(waitForBundlerReadyAsync).mockResolvedValue(readiness(false));
      const error = await exitAfterSpawn(argv.split(' '));
      // The caller's command in the foreground: a flag that is dropped can hide the failure.
      expect(error).toMatchObject({
        code: 'DEV_DETACH_FAILED',
        suggestedCommand: `npx @expo/agent-cli dev ${next}`,
      });
      // `smoke --ios` and `smoke --android` show only the first line.
      expect(error.message.split('\n')[0]).toContain('exited with code 1');
      expect(error.message).toContain(`read what it printed in ${ownLogFile}`);
      expect(fs.existsSync(ownLogFile)).toBe(true);
      expect(Date.now()).toBeLessThan(20_000);
    }
  );

  it('reports a start that failed, not a build, when the child exits after its build', async () => {
    vi.mocked(readDevServerLockAsync)
      .mockReset()
      .mockResolvedValueOnce(null)
      .mockImplementation(async () => {
        if (Date.now() < 400) return { ...pending, phase: 'building' };
        return Date.now() < 800 ? pending : null;
      });

    expect(await exitAfterSpawn(WAIT)).toMatchObject({
      code: 'DEV_DETACH_FAILED',
      suggestedCommand: 'npx @expo/agent-cli dev --ios --local',
    });
  });

  it('keeps --eas in the next step and names the kept session when the child exits', async () => {
    writeCloudBinding(projectRoot, 'ios', 'sess-bound', {
      boundAt: iso(0),
      expiresAt: iso(3_600_000),
    });

    const error = await exitAfterSpawn(['--ios', '--detach', '--eas', '--json']);

    expect(error).toMatchObject({
      code: 'DEV_DETACH_FAILED',
      suggestedCommand: 'npx @expo/agent-cli dev --ios --eas',
    });
    expect(error.message).toContain('To end EAS Simulator session sess-bound');
    expect(error.message).not.toContain('Stop it with');
  });
});

// @ref llp/0035-one-device-per-worktree.rfc.md §How `dev` uses it
describe('the bound device', () => {
  beforeEach(() => {
    vi.mocked(devicesDisabled).mockReturnValue(false);
    vi.mocked(hostBindsPlatform).mockReturnValue(true);
  });

  it("reads its binding with the device check's timeout, not status's probe deadline", async () => {
    const summary = vi.spyOn(bindingSummary, 'readBindingSummaryAsync').mockResolvedValue([]);

    expect(await settle(detach(['--ios', '--detach', '--local']))).toMatchObject({ code: 0 });
    expect(summary).toHaveBeenCalledWith(projectRoot, SIMCTL_CALL_TIMEOUT_MS);
  });

  // @ref llp/0035-one-device-per-worktree.rfc.md §Preserved sessions
  it.each([true, false])(
    'opens no session next to a running server that died (waitReady=%s)',
    async (waitReady) => {
      besideRunning();
      vi.mocked(isProcessAlive).mockReturnValue(false);
      vi.mocked(waitForBundlerReadyAsync).mockResolvedValue(readiness(false));

      const error = await settle(
        detach({ ...resolveDevOptions(['--ios', '--detach', '--eas']), waitReady })
      );
      expect(error).toMatchObject({ code: 'DEV_DETACH_DIED' });
      expect(error.message).not.toContain('bundler answered');
      expect(reopenEasAsync).not.toHaveBeenCalled();
    }
  );

  it('names dev:stop --eas when the bundler of an EAS run never answers', async () => {
    vi.mocked(waitForBundlerReadyAsync).mockResolvedValue(readiness(false));

    const error = await settle(detach(['--ios', '--detach', '--eas', '--wait-ready', '--json']));

    expect(error).toMatchObject({ code: 'DEV_DETACH_NOT_READY' });
    expect(error.message).toContain('dev:stop --eas');
  });

  it('reports a shared build wait that ended between lock polls', async () => {
    vi.mocked(readDevServerLockAsync).mockReset().mockResolvedValue(null);
    spawnChild(childLogOf(sharedBuildTimeoutError()).join('\n') + '\n', 22);

    const error = await settle(detach(WAIT, { printLogPath: true }));

    expect(error).toMatchObject({ code: 'SHARED_BUILD_TIMEOUT', exitCode: 22 });
    expect(Log.progress).toHaveBeenCalledWith(SHARED_BUILD_WAIT_LINE);
  });

  // detached-device-error-relayed
  it("rethrows the child's device refusal unchanged: code, exit, data and Try line", async () => {
    vi.mocked(readDevServerLockAsync).mockReset().mockResolvedValue(null);
    const refusal = deviceUnavailableError('no-ios-runtime', { platform: 'ios' });
    refusal.suggestedCommand = 'xcodebuild -downloadPlatform iOS';
    spawnChild(`${childLogOf(refusal).join('\n')}\n`, 7);

    const error = await settle(detach(['--ios', '--detach', '--local']));

    expect(error).toMatchObject({
      code: 'DEVICE_UNAVAILABLE',
      exitCode: 7,
      data: { reason: 'no-ios-runtime' },
      suggestedCommand: 'xcodebuild -downloadPlatform iOS',
    });
    expect(error.message).toBe(refusal.message);
  });

  it("gives the child's --device refusal the caller's flags, --detach and --wait-ready too", async () => {
    vi.mocked(readDevServerLockAsync).mockReset().mockResolvedValue(null);
    const argv = ['--ios', '--device', 'Sim', '--detach', '--wait-ready', '--port', '8092'];
    spawnChild(null, 1);

    await settle(detach(argv));

    const [, args, options] = vi.mocked(spawn).mock.calls[0]! as unknown as [
      string,
      string[],
      { env: NodeJS.ProcessEnv },
    ];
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

  // `smoke` raises the budget of a run that builds. The child's wait beside a run that plans is a
  // part of that budget, so the child must resolve the same one. The child's wait for another
  // worktree's build has the build budget, which a longer `--timeout` raises.
  it.each([
    { options: { ...resolveDevOptions(WAIT), detachTimeoutMs: 1_800_000 }, buildMs: 1_800_000 },
    { options: resolveDevOptions([...WAIT, '--timeout', '45m']), buildMs: 2_700_000 },
    { options: resolveDevOptions([...WAIT, '--timeout', '5s']), buildMs: 1_800_000 },
  ])("gives the child its parent's budgets (%#)", async ({ options: parent, buildMs }) => {
    vi.mocked(readDevServerLockAsync).mockReset().mockResolvedValue(null);
    spawnChild(null, 1);

    await settle(detach(parent));

    const [, args, options] = vi.mocked(spawn).mock.calls[0]! as unknown as [
      string,
      string[],
      { env: Record<string, string> },
    ];
    for (const [name, value] of Object.entries(options.env)) vi.stubEnv(name, value);
    try {
      const childOptions = resolveDevOptions(args.slice(args.indexOf('dev') + 1));
      expect(childOptions.detachTimeoutMs).toBe(parent.detachTimeoutMs);
      expect(env.AGENT_CLI_DETACH_BUILD_TIMEOUT_MS).toBe(buildMs);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

// @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization — the log.
describe("a child whose log is not the project's log", () => {
  const OTHER_RUN = 'Detached dev run, pid 777.\n  Dev server: port 8394, because 8081 is taken.\n';
  const ownLogs = () =>
    fs.readdirSync(path.dirname(logFile)).filter((name) => name !== path.basename(logFile));

  // A claim that failed: the child serves, and the project's log is still the older one.
  it("reads a run that serves from the child's own log, and keeps that log", async () => {
    spawnChild(servingPlan, null, { projectLog: OTHER_RUN });

    await settle(detach(WAIT, {}));

    const report = JSON.parse(String(vi.mocked(Log.log).mock.calls.at(-1)![0]));
    expect(report.portMoved).toBeNull();
    expect(
      ownLogs().map((name) => fs.readFileSync(path.join(logFile, '..', name), 'utf8'))
    ).toEqual([servingPlan]);
  });

  // A run that waited for this child took the project's log.
  it("reports a child that never named its run from the child's own log, and keeps that log", async () => {
    vi.mocked(readDevServerLockAsync).mockReset().mockResolvedValue(null);
    spawnChild('Detached dev run, pid 4242.\nthe child said why\n', 1, { projectLog: OTHER_RUN });

    const error = await settle(detach(WAIT));

    expect(error).toMatchObject({
      code: 'DEV_DETACH_FAILED',
      suggestedCommand: 'npx @expo/agent-cli dev --ios --local',
    });
    expect(error.message).toContain('the child said why');
    expect(error.message).not.toContain('pid 777');
    expect(error.message).toContain(path.join(path.dirname(logFile), ownLogs()[0]!));
  });
});

/** The log of a detached `dev --eas` child: its pid on line 1, then its plan. */
function easChildLog(pid: number, ...after: string[]): string {
  return [
    `Detached dev run, pid ${pid}.`,
    'Smart start plan (rule: dev-client-stale, target: dev-client)',
    '',
    '  1. eas build --platform ios --profile development-simulator --non-interactive  ~many minutes  eas',
    '     Builds the ios development build in the cloud on EAS.',
    '  2. expo start --dev-client --tunnel --port 8082                                ~seconds',
    '     Starts the dev server through a tunnel, for the build above.',
    '',
    ...after,
    '',
  ].join('\n');
}

// @ref llp/0035-one-device-per-worktree.rfc.md §Preserved sessions
describe('the EAS session under --wait-ready', () => {
  const lock = lockInfo({
    url: 'http://127.0.0.1:8082',
    port: 8082,
    startedAt: iso(0),
    easPlatform: 'ios',
  });
  const finished = { ...lock, easOpenFinished: true };
  const tunnel = {
    url: 'https://abc.tunnel.example',
    host: 'abc.tunnel.example',
    hostType: 'tunnel',
  };
  const EAS_WAIT = ['--ios', '--eas', '--detach', '--wait-ready', '--json'];

  beforeEach(() => {
    vi.mocked(readDevServerLockAsync)
      .mockReset()
      .mockResolvedValueOnce(null)
      .mockResolvedValue(lock);
    vi.mocked(currentTunnelUrlAsync).mockResolvedValue(tunnel.url);
    spawnChild(easChildLog(4242, '✔ Build finished'));
  });

  function start(argv = EAS_WAIT) {
    return settle(detach(argv, { print: true }));
  }

  function printedReport() {
    const printed = vi
      .mocked(Log.log)
      .mock.calls.map(([text]) => String(text))
      .find((text) => text.includes('"followups"'))!;
    return JSON.parse(printed);
  }

  function sessionProgressLines() {
    return vi
      .mocked(Log.progress)
      .mock.calls.map((args) => args.join(' '))
      .filter((line) => line.includes('EAS Simulator session'));
  }

  function bindAt(id: string, boundAt: number, expiresAt: number) {
    writeCloudBinding(projectRoot, 'ios', id, { boundAt: iso(boundAt), expiresAt: iso(expiresAt) });
  }

  function bindLater(id: string, atMs: number) {
    setTimeout(() => bindAt(id, atMs, atMs + 3_600_000), atMs);
  }

  function finishOpenLater(atMs: number, renew: string | null = null) {
    setTimeout(() => {
      if (renew) bindAt(renew, -60_000, atMs + 3_600_000);
      vi.mocked(readDevServerLockAsync).mockResolvedValue(finished);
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
    const lines = sessionProgressLines();
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain('sess-new');
  });

  it.each([
    [
      'takes the binding the child reused, which was live before the spawn, once its open finished',
      3_600_000,
      null,
    ],
    [
      'takes the expired binding the child renewed in place once its open finished',
      -1_000,
      'sess-kept',
    ],
  ])('%s', async (_name, expiresAt, renew) => {
    bindAt('sess-kept', -60_000, expiresAt);
    finishOpenLater(2_000, renew);

    expect(await start()).toMatchObject({ code: 0 });
    expect(Date.now()).toBeGreaterThanOrEqual(2_000);
    expect(Date.now()).toBeLessThan(10_000);
    expect(printedReport()).toMatchObject({ eas: { sessionId: 'sess-kept' } });
  });

  it('stops the wait when the open finished and no binding is live, and says the same command reopens', async () => {
    finishOpenLater(2_000);

    const error = await start();

    expect(error).toMatchObject({ code: 'DEV_DETACH_SESSION_PENDING', exitCode: 22 });
    expect(Date.now()).toBeLessThan(10_000);
    expect(error.message).toContain('already returned without a session binding');
    expect(error.message).toContain('reopens');
    expect(error.message).not.toContain('keeps going');
  });

  it('exits 22 with DEV_DETACH_SESSION_PENDING, the pid and the tunnel when the wait runs out', async () => {
    const error = await start();

    expect(error).toMatchObject({
      code: 'DEV_DETACH_SESSION_PENDING',
      exitCode: 22,
      data: { pid: 4242, url: lock.url, tunnelUrl: tunnel.url, platform: 'ios' },
    });
    expect(error.suggestedCommand).toMatch(/dev --ios .*--eas.*--wait-ready/);
    expect(error.message).toContain('dev:stop --eas');
    expect(cliEvent).not.toHaveBeenCalledWith('dev_detach', expect.anything());
    expect(Date.now()).toBeGreaterThanOrEqual(180_000);
    expect(Date.now()).toBeLessThan(210_000);
  });

  // @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization — an explicit wait budget.
  it.each([
    { tunnelUp: true, timeout: '70s', endsAt: 70_000 },
    { tunnelUp: false, timeout: '10s', endsAt: 10_000 },
  ])(
    'ends each wait at one --timeout $timeout (tunnelUp=$tunnelUp)',
    async ({ tunnelUp, timeout, endsAt }) => {
      if (!tunnelUp) vi.mocked(currentTunnelUrlAsync).mockResolvedValue(null);
      // Metro spends a part of the budget, so a session wait with its own budget ends later.
      vi.mocked(waitForBundlerReadyAsync).mockImplementationOnce(async () => {
        await new Promise((resolve) => setTimeout(resolve, 5_000));
        return readiness();
      });

      const error = await start([...EAS_WAIT, '--timeout', timeout]);

      expect(error).toMatchObject({ code: 'DEV_DETACH_SESSION_PENDING', exitCode: 22 });
      expect(error.suggestedCommand).toContain(`--timeout ${timeout}`);
      expect(Date.now()).toBeGreaterThanOrEqual(endsAt);
      expect(Date.now()).toBeLessThan(endsAt + 1_000);
      const beats = vi
        .mocked(Log.progress)
        .mock.calls.filter(([line]) => String(line).startsWith('Still waiting'));
      expect(beats).toEqual(
        endsAt > 60_000
          ? [['Still waiting for the detached run after 60 s (--timeout is 70 s).']]
          : []
      );
    }
  );

  it("reports the child's exit when it dies while the session starts", async () => {
    setTimeout(() => vi.mocked(isProcessAlive).mockReturnValue(false), 1_000);

    expect(await start()).toMatchObject({ code: 'DEV_DETACH_DIED', exitCode: 20 });
  });

  it('does not wait without --wait-ready, and the Session row says what waits for it', async () => {
    expect(await start(['--ios', '--eas', '--detach'])).toMatchObject({ code: 0 });
    expect(Date.now()).toBeLessThan(5_000);
    const printed = vi
      .mocked(Log.log)
      .mock.calls.map(([text]) => String(text))
      .join('\n');
    expect(printed).toMatch(/Session\s+not bound yet/);
    expect(printed).toContain('dev --ios --eas --detach --wait-ready');
  });

  describe('beside a running EAS Metro', () => {
    beforeEach(() => besideRunning(lock, easChildLog(4242, '✔ Build finished')));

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
