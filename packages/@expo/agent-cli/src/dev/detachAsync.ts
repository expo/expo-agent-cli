// @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization
// @ref llp/0010-agent-conventions.rfc.md §Exit codes
import { spawn } from 'child_process';
import fs from 'fs';

import { devicesDisabled, hostBindsPlatform, localBackendOf } from '../deviceBinding';
import { SIMCTL_CALL_TIMEOUT_MS } from '../deviceBinding/ios';
import { readBindingSummaryAsync, type BindingSummary } from '../deviceBinding/summary';
import type { DevRunInfo, DevServerLockInfo } from '../devLock';
import { rerunDevCommand } from '../plan/rerun';
import type { NativePlatform } from '../plan/types';
import * as Log from '../log';
import { PROGRAM_PREFIX } from '../programName';
import { describeVersionMismatches, versionMismatchesSync } from '../project/versionMismatches';
import { env } from '../utils/env';
import { CommandError } from '../utils/errors';
import { detachedEventLogEnv } from '../utils/eventLogEnv';
import { NATIVE_BUILD_TIMEOUT_MS } from '../utils/nativeBuild';
import { currentTunnelUrlAsync } from './advertisedUrl';
import {
  childStartsSessionSync,
  knownSessionIdSync,
  waitForEasSessionAsync,
} from './detachEasProgress';
import {
  isOwnBundlerAnsweringAsync,
  notReadyError,
  runGoneErrorAsync,
  stillStartingError,
  waitForRunEndAsync,
  type ChildExit,
  type WatchedRun,
} from './detachHealth';
import { followsBuild, waitForDetachedStartupAsync } from './detachLockWait';
import { reportPastDeadline, startDetachProgress, type DetachProgress } from './detachProgress';
import { detachEas, reportDetachedAsync, type DetachedRun } from './detachReport';
import { TUNNEL_URL_WAIT_MS, waitForTunnelUrlAsync } from './detachTunnel';
import { CALLER_ARGV_ENV } from './deviceOption';
import { event } from './events';
import { buildsBeforeServing, isDevServerStep, withoutDetachArgs } from './forwardedArgs';
import { PRESERVE_EAS_REQUEST_ENV, recordLastDevRequest } from './lastRequest';
import {
  openDetachedLogSync,
  printDetachedLogPath,
  releaseOwnLogSync,
  runLogFileSync,
} from './logFile';
import { isProcessAlive } from './processLiveness';
import { easOpenRefusalAsync, reopenEasAsync } from './reopenEas';
import { easOpenPlatform, type DevOptions } from './resolveOptions';
import { removeRunErrorSync } from './runError';
import {
  DEV_LOCK_HELD,
  devServerRunningStopAsync,
  waitForPlanningRunAsync,
} from './runningDevServer';
import { assertSessionAppAsync } from './sessionApp';
import { waitForDetachedReadyAsync } from './waitForDetachedReady';
import {
  APP_READ_MIN_MS,
  appWaitOf,
  assertAppBundleAsync,
  waitForDevAppAsync,
  type DevAppReport,
  type DevRun,
  type ReuseSession,
} from './waitForDevApp';

/**
 * The command line the detached child is started with. Three flags are stripped:
 *
 * - `--detach`: the child would detach again, forever.
 * - `--wait-ready`: the wait is the parent's.
 * - `--json`: the parent owns stdout. In the child it would also switch the plan's subprocess
 *   output to `capture`, and that output is what the log file holds.
 *
 * @param binPath this process' own `process.argv[1]`.
 */
export function buildDetachSpawn(
  binPath: string,
  argv: string[]
): { command: string; args: string[] } {
  return { command: process.execPath, args: [binPath, 'dev', ...withoutDetachArgs(argv)] };
}

export interface DevDetachOptions {
  /**
   * False for a caller that is part of another command's answer, such as `smoke`: a second report
   * in its `--json` stdout would make the run unparseable. The `cli:dev_detach` event still fires.
   */
  print?: boolean;
  /**
   * Whether to name the log on stderr before a wait. Defaults to {@link print}.
   *
   * @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization
   */
  printLogPath?: boolean;
  /** Report a dev server that is already running instead of stopping on it. */
  reuseRunning?: boolean;
  /** Keep a last dev request that still has an EAS session binding. */
  preserveEasRequest?: boolean;
  /**
   * Called with the child's pid right after the spawn, so a caller that stops what it started
   * learns the pid even when the start then throws.
   */
  onSpawn?: ((pid: number) => void) | null;
}

/**
 * What a detached run does beside this project's running dev server.
 *
 * @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization
 */
type OnRunning = 'stop' | 'follow-build' | 'reopen-eas' | 'reuse';

interface DetachContext {
  projectRoot: string;
  options: DevOptions;
  startedAt: number;
  /**
   * The deadline of the dev-server wait: `detachTimeoutMs` after the start of the run or its last
   * planning or building answer. With `--timeout`, the one deadline of every wait.
   */
  readyBy: number;
  print: boolean;
  printLogPath: boolean;
  progress: DetachProgress;
  onRunning: OnRunning;
  preserveEasRequest: boolean;
  onSpawn: ((pid: number) => void) | null;
}

/**
 * Start or follow one detached run. Return the report's code and whose run it is; throw for a
 * failed outcome.
 */
export async function devDetachAsync(
  projectRoot: string,
  options: DevOptions,
  {
    print = true,
    printLogPath = print,
    reuseRunning = false,
    preserveEasRequest = false,
    onSpawn = null,
  }: DevDetachOptions = {}
): Promise<DetachedRun> {
  const startedAt = Date.now();
  const onRunning: OnRunning = reuseRunning
    ? 'reuse'
    : options.deviceBackend === 'eas'
      ? 'reopen-eas'
      : options.waitReady
        ? 'follow-build'
        : 'stop';
  const progress = startDetachProgress({
    startedAt,
    timeoutMs: options.timeoutMs,
    print: printLogPath,
  });
  try {
    for (;;) {
      const running = await readRunBesideAsync(projectRoot, options, startedAt);
      const context: DetachContext = {
        projectRoot,
        options,
        startedAt,
        readyBy:
          options.timeoutMs == null
            ? Date.now() + options.detachTimeoutMs
            : startedAt + options.timeoutMs,
        print,
        printLogPath,
        progress,
        onRunning,
        preserveEasRequest,
        onSpawn,
      };
      if (running) {
        if (!followsRunning(onRunning, options, running)) {
          throw await devServerRunningStopAsync(projectRoot, running, options);
        }
        return await followRunningAsync(context, running);
      }
      const started = await startDetachedAsync(context);
      // Null: another run took the lock before the child, so that run decides now.
      if (started) return started;
    }
  } finally {
    progress.stop();
  }
}

/**
 * The run that holds this project's lock before this one spends anything, or null for none. A run
 * that plans has no answer yet for {@link followsRunning}, so this run waits for it.
 */
async function readRunBesideAsync(
  projectRoot: string,
  options: DevOptions,
  startedAt: number
): Promise<DevServerLockInfo | null> {
  const run = await waitForPlanningRunAsync(projectRoot, {
    silentMs: options.detachTimeoutMs,
    deadline:
      options.timeoutMs == null
        ? Date.now() + NATIVE_BUILD_TIMEOUT_MS
        : startedAt + options.timeoutMs,
  });
  if (run?.phase === 'planning') {
    // A local run follows a build only, and nothing says yet whether this run builds.
    const rerunFollows = options.deviceBackend === 'eas';
    throw stillStartingError(run, options, Date.now() - startedAt, rerunFollows);
  }
  return run;
}

function followsRunning(
  onRunning: OnRunning,
  options: DevOptions,
  lock: DevServerLockInfo
): boolean {
  if (onRunning === 'stop') return false;
  if (onRunning === 'follow-build') return followsBuild(options, lock);
  return true;
}

/** Follow a running dev server's lock that {@link followsRunning} accepted. */
async function followRunningAsync(
  context: DetachContext,
  lock: DevServerLockInfo
): Promise<DetachedRun> {
  const { projectRoot, options, startedAt } = context;
  const run: WatchedRun = {
    pid: lock.pid,
    since: Date.parse(lock.startedAt),
    hasExited: () => !isProcessAlive(lock.pid),
    exit: null,
    ownLog: null,
  };
  if (lock.phase !== 'building') return await reuseRunningAsync(context, lock, run);
  if (context.printLogPath && runLogFileSync(projectRoot, lock.pid)) {
    printDetachedLogPath(projectRoot);
  }
  const wait = await waitForDetachedStartupAsync(projectRoot, options, {
    run,
    startedAt,
    readyBy: context.readyBy,
    // A busy-port retry can move this run off the port the follower named.
    follows: { port: context.onRunning === 'follow-build' ? options.port : null },
    see: context.progress.see,
  });
  switch (wait.kind) {
    case 'not-followed':
      throw await devServerRunningStopAsync(projectRoot, wait.lock, options);
    case 'no-server':
      throw await goneAsync(context, run, wait.last ?? lock);
    case 'building':
      return await reportBuildingRunAsync(context, wait.lock, true);
    case 'serving':
      return await reuseRunningAsync({ ...context, readyBy: wait.readyBy }, wait.lock, run);
  }
}

function goneAsync(
  { projectRoot, options, startedAt }: DetachContext,
  run: WatchedRun,
  last: DevRunInfo | null,
  { answered = false }: { answered?: boolean } = {}
): Promise<CommandError> {
  return runGoneErrorAsync(projectRoot, options, run, { last, answered, startedAt });
}

async function reportBuildingRunAsync(
  context: DetachContext,
  lock: DevServerLockInfo,
  alreadyRunning: boolean
): Promise<DetachedRun> {
  const { projectRoot, options, startedAt, print } = context;
  return reportDetachedAsync(projectRoot, options, {
    lock,
    alreadyRunning,
    app: null,
    startedAt,
    print,
    smokePlatform: options.platform,
    eas: detachEas(projectRoot, options),
    ready: null,
    projectRootMatched: null,
    tunnelUrl: null,
    device: await boundDeviceAsync(projectRoot, options),
  });
}

async function reuseRunningAsync(
  context: DetachContext,
  running: DevServerLockInfo,
  run: WatchedRun
): Promise<DetachedRun> {
  const { projectRoot, options, startedAt, print } = context;
  if (running.phase === 'finishing')
    throw await devServerRunningStopAsync(projectRoot, running, options);

  // Health first: no session is opened next to a server that is dying or not ready.
  if (run.hasExited()) throw await goneAsync(context, run, running);
  const { lock, ready, projectRootMatched } = await checkReadinessAsync(context, running, run);
  // Reuse only reads the current tunnel; it does not wait for a new one to appear.
  const tunnelUrl = await currentTunnelUrlAsync(projectRoot);
  const device = await boundDeviceAsync(projectRoot, options);
  const reopens = context.onRunning === 'reopen-eas';
  const easPlatform = reopens ? easOpenPlatform(options) : null;
  const followsSession =
    easPlatform != null && childStartsSessionSync(projectRoot, lock, easPlatform);
  const childOpens: DevRun = {
    kind: 'child-opens',
    easPlatform,
    boundPlatform: device?.platform ?? null,
    open: options.open,
  };
  if (context.onRunning !== 'reuse')
    await checkBundleAsync(context, lock, childOpens, !reopens || followsSession);
  // @ref llp/0035-one-device-per-worktree.rfc.md §Preserved sessions
  // A reopen beside a child still starting its session would start a second one, or exit 1 on a
  // queued one.
  const session: ReuseSession = !reopens
    ? { kind: 'none' }
    : followsSession
      ? await followSessionAsync(context, lock, run, tunnelUrl, easPlatform)
      : await reopenSessionAsync(context, lock, tunnelUrl);
  // Checked after all probes: any can outlast the running server.
  await assertServingAsync(context, lock, run, ready);
  if (session.kind === 'reopened') {
    recordLastDevRequest(projectRoot, options, { easApp: session.app });
  }
  const app = await appWaitAsync(context, lock, run, {
    ...(context.onRunning === 'follow-build'
      ? childOpens
      : { kind: 'reused', easPlatform: easOpenPlatform(options), session }),
  });
  return reportDetachedAsync(projectRoot, options, {
    lock,
    alreadyRunning: true,
    app,
    eas: easOpenPlatform(options)
      ? { sessionId: session.kind === 'none' ? null : session.sessionId }
      : null,
    ready,
    projectRootMatched,
    startedAt,
    print,
    tunnelUrl,
    device,
    smokePlatform: options.platform,
  });
}

/** Wait for the session that the running child starts. */
async function followSessionAsync(
  context: DetachContext,
  lock: DevServerLockInfo,
  run: WatchedRun,
  tunnelUrl: string | null,
  platform: NativePlatform
): Promise<ReuseSession> {
  const { projectRoot, options } = context;
  if (!options.waitReady) return { kind: 'followed', sessionId: null };
  const sessionId = await waitForEasSessionAsync(projectRoot, {
    platform,
    lock,
    tunnelUrl,
    since: Date.parse(lock.startedAt),
    knownId: knownSessionIdSync(projectRoot, platform),
    hasExited: run.hasExited,
    callerArgv: options.callerArgv,
    timeoutMs: waitBudgetMs(context, env.AGENT_CLI_EAS_SESSION_WAIT_MS),
  });
  if (sessionId == null) throw await goneAsync(context, run, lock, { answered: true });
  await assertSessionAppAsync(projectRoot, options, { expoGo: null, lock });
  return { kind: 'followed', sessionId };
}

/**
 * `--timeout` ends waits, not a session start. This process owns the start until the session is
 * bound, and only a bound session is one that `dev:stop --eas` and the next run can find.
 *
 * @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization
 */
async function reopenSessionAsync(
  context: DetachContext,
  lock: DevServerLockInfo,
  tunnelUrl: string | null
): Promise<ReuseSession> {
  const { projectRoot, options } = context;
  const late = options.timeoutMs == null ? undefined : reportPastDeadline(remainingMs(context));
  try {
    const reopen = await reopenEasAsync(projectRoot, options, lock, tunnelUrl);
    return {
      kind: 'reopened',
      app: reopen?.app,
      sessionId: reopen?.sessionId ?? null,
      staleTargetIds: reopen?.staleTargetIds ?? [],
    };
  } finally {
    clearTimeout(late);
  }
}

function spawnDetachedChild({ projectRoot, options, preserveEasRequest }: DetachContext) {
  const since = Date.now();
  const { logFile, fd, env: logEnv } = openDetachedLogSync(projectRoot);
  const { command, args } = buildDetachSpawn(resolveBinPath(), options.detachArgv);

  event('detach_spawn', { logFile, argv: args });
  const child = spawn(command, args, {
    cwd: projectRoot,
    detached: true,
    // An inherited stdin would keep this shell attached to the detached process.
    stdio: ['ignore', fd, fd],
    // The parent owns usage telemetry.
    env: {
      ...detachedEventLogEnv(process.env),
      __EXPO_AGENT_CLI_INTERNAL_INVOCATION: '1',
      __EXPO_AGENT_CLI_DETACHED: '1',
      [PRESERVE_EAS_REQUEST_ENV]: preserveEasRequest ? '1' : '0',
      [CALLER_ARGV_ENV]: JSON.stringify(options.callerArgv),
      // The child waits this long for another worktree's build. A short --timeout ends this run's
      // wait only, so it lowers nothing.
      AGENT_CLI_DETACH_BUILD_TIMEOUT_MS: String(
        Math.max(env.AGENT_CLI_DETACH_BUILD_TIMEOUT_MS, options.timeoutMs ?? 0)
      ),
      ...logEnv,
    },
  });
  fs.closeSync(fd);
  child.unref();

  const pid = child.pid ?? null;
  let exit: ChildExit | null = null;
  const childGone = new AbortController();
  const onEnd = (ended: ChildExit) => {
    exit = ended;
    childGone.abort();
  };
  child.once('exit', (code, signal) => onEnd({ code, signal }));
  child.once('error', () => onEnd({ code: null, signal: null }));
  const run: WatchedRun = {
    pid,
    since,
    hasExited: () => exit != null,
    signal: childGone.signal,
    get exit() {
      return exit;
    },
    /** One path for the child's whole life. */
    ownLog: logFile,
  };
  return {
    run,
    /** The project's log holds the file too, so this name can go. It stays for a child that ended. */
    releaseLog: () => {
      if (exit == null) releaseOwnLogSync(projectRoot, logFile);
    },
    /** For a child that stopped on another run: nothing reads its files. */
    discardFiles: () => {
      fs.rmSync(logFile, { force: true });
      if (pid != null) removeRunErrorSync(projectRoot, pid);
    },
  };
}

/** The time left until {@link DetachContext.readyBy}. */
function remainingMs({ readyBy }: DetachContext): number {
  return Math.max(0, readyBy - Date.now());
}

/** The time that a wait after the dev-server wait gets: its own budget, or the rest of `--timeout`. */
function waitBudgetMs(context: DetachContext, ownBudgetMs: number, minMs = 0): number {
  return Math.max(minMs, context.options.timeoutMs == null ? ownBudgetMs : remainingMs(context));
}

/** @returns null when another run took the lock before the child. */
async function startDetachedAsync(beforeLock: DetachContext): Promise<DetachedRun | null> {
  const { projectRoot, options, startedAt, readyBy, printLogPath } = beforeLock;
  // @ref llp/0035-one-device-per-worktree.rfc.md §One session per worktree
  // Reusing a running server gets the same refusal from reopenEasAsync.
  const easPlatform = easOpenPlatform(options);
  const refusal = easPlatform ? await easOpenRefusalAsync(projectRoot, easPlatform, null) : null;
  if (refusal) throw refusal;
  // The session bound before the spawn, expired or not, is the one the child reuses and renews.
  const keptSessionId = easPlatform ? knownSessionIdSync(projectRoot, easPlatform) : null;

  const child = spawnDetachedChild(beforeLock);
  const { run } = child;
  if (run.pid != null) beforeLock.onSpawn?.(run.pid);
  if (printLogPath) printDetachedLogPath(projectRoot);
  try {
    const wait = await waitForDetachedStartupAsync(projectRoot, options, {
      run,
      startedAt,
      readyBy,
      see: beforeLock.progress.see,
    }).finally(() => {
      // A run can end before its plan, and the plan for a stored build has other reasons.
      const mismatch = printLogPath
        ? describeVersionMismatches(versionMismatchesSync(projectRoot))
        : null;
      if (mismatch && !beforeLock.progress.hasSaid(mismatch)) Log.warn(mismatch);
    });
    // A build moved the deadline of the waits after it.
    const context = { ...beforeLock, readyBy: wait.readyBy };
    if (wait.kind === 'building') return await reportBuildingRunAsync(context, wait.lock, false);
    if (wait.kind === 'serving') {
      return await reportServingChildAsync(context, run, wait.lock, easPlatform, keptSessionId);
    }
    const error = await goneAsync(context, run, wait.kind === 'no-server' ? wait.last : null);
    if (error.code !== DEV_LOCK_HELD) throw error;
    child.discardFiles();
    return null;
  } finally {
    child.releaseLog();
  }
}

/** The report of a spawned child whose dev server serves. */
async function reportServingChildAsync(
  context: DetachContext,
  run: WatchedRun,
  serving: DevServerLockInfo,
  easPlatform: NativePlatform | null,
  keptSessionId: string | null
): Promise<DetachedRun> {
  const { projectRoot, options, startedAt, print } = context;
  const { lock, ready, projectRootMatched } = await checkReadinessAsync(context, serving, run);
  const tunnelUrl = await waitForTunnelUrlAsync(
    projectRoot,
    options,
    run.hasExited,
    Math.min(TUNNEL_URL_WAIT_MS, waitBudgetMs(context, TUNNEL_URL_WAIT_MS))
  );
  const device = await boundDeviceAsync(projectRoot, options);
  const opens: DevRun = {
    kind: 'child-opens',
    easPlatform,
    boundPlatform: device?.platform ?? null,
    open: options.open,
  };
  if (appWaitOf(options.waitReady, opens) == null) await openPlatformGraceAsync(context, lock, run);
  await checkBundleAsync(context, lock, opens, true);
  // Checked after the bundle, whose first compile can outlast the run.
  await assertServingAsync(context, lock, run, ready);

  // @ref llp/0035-one-device-per-worktree.rfc.md §Preserved sessions
  let eas = detachEas(projectRoot, options);
  if (easPlatform && ready) {
    const sessionId = await waitForEasSessionAsync(projectRoot, {
      platform: easPlatform,
      lock,
      tunnelUrl,
      since: startedAt,
      knownId: keptSessionId,
      hasExited: run.hasExited,
      callerArgv: options.callerArgv,
      timeoutMs: waitBudgetMs(context, env.AGENT_CLI_EAS_SESSION_WAIT_MS),
    });
    if (sessionId == null) throw await goneAsync(context, run, lock, { answered: true });
    eas = { sessionId };
  }
  const app = await appWaitAsync(context, lock, run, opens);

  return reportDetachedAsync(projectRoot, options, {
    lock,
    alreadyRunning: false,
    app,
    eas,
    ready,
    projectRootMatched,
    startedAt,
    print,
    tunnelUrl,
    device,
    smokePlatform: options.platform,
  });
}

/**
 * With `--wait-ready`, wait until the bundler answers for this project.
 *
 * @throws {CommandError} how the run ended, or `DEV_DETACH_NOT_READY` for a run that still lives.
 */
async function checkReadinessAsync(
  context: DetachContext,
  lock: DevServerLockInfo,
  run: WatchedRun
): Promise<{ lock: DevServerLockInfo; ready: true | null; projectRootMatched: true | null }> {
  if (!context.options.waitReady) return { lock, ready: null, projectRootMatched: null };
  const { lock: current, result } = await waitForDetachedReadyAsync(context.projectRoot, lock, {
    timeoutMs: remainingMs(context),
    hasExited: run.hasExited,
    signal: run.signal,
  });
  // @ref llp/0004-smart-start-and-project-state.rfc.md §Dev-server lock
  // Metro exited and the run still binds its session: there is no dev server to call not ready.
  if (current.phase === 'finishing' || run.hasExited()) {
    throw await goneAsync(context, run, current);
  }
  if (!result.ready || result.projectRootMatched === false) {
    throw notReadyError(context.options, current, result);
  }
  return { lock: current, ready: true, projectRootMatched: result.projectRootMatched };
}

/** @throws {CommandError} how the run went, when its dev server is gone. */
async function assertServingAsync(
  context: DetachContext,
  lock: DevServerLockInfo,
  run: WatchedRun,
  ready: true | null
): Promise<void> {
  // A run without `--wait-ready` claims nothing about the bundler, so a busy one is no failure.
  const answers = ready ? await isOwnBundlerAnsweringAsync(context.projectRoot, lock.url) : true;
  // @ref llp/0021-honest-reports.rfc.md §The rules — read after the probe, which can outlast the run.
  if (!answers || run.hasExited()) {
    throw await goneAsync(context, run, lock, { answered: ready === true });
  }
}

/**
 * `expo run:*` opens the app in the process that serves, and a failed open ends that process after
 * the bundler answered. The Expo CLI reports no end of the open, so a run with no app wait gets a
 * short time to show it.
 *
 * @ref llp/0021-honest-reports.rfc.md §The rules
 */
const OPEN_PLATFORM_GRACE_MS = 1500;

async function openPlatformGraceAsync(
  context: DetachContext,
  lock: DevServerLockInfo,
  run: WatchedRun
): Promise<void> {
  const servingStep = lock.plan?.steps.find(isDevServerStep);
  if (!buildsBeforeServing(servingStep?.argv[1])) return;
  await waitForRunEndAsync(run, Math.min(OPEN_PLATFORM_GRACE_MS, remainingMs(context)));
}

/** The bundle check of a run that opens an app or the web page. */
async function checkBundleAsync(
  context: DetachContext,
  lock: DevServerLockInfo,
  opens: DevRun,
  byRun: boolean
): Promise<void> {
  const { projectRoot, options } = context;
  const opened =
    options.platform === 'web' && options.waitReady && options.open
      ? ({ on: 'local', platform: 'web' } as const)
      : appWaitOf(options.waitReady, opens);
  if (opened == null) return;
  await assertAppBundleAsync(
    projectRoot,
    lock,
    { ...opened, byRun },
    {
      timeoutMs: waitBudgetMs(context, env.AGENT_CLI_DEV_APP_WAIT_MS, APP_READ_MIN_MS),
      rerun: rerunDevCommand(options.platform, options.callerArgv),
    }
  );
}

/**
 * The app wait of `--wait-ready`, after the bundler and the session binding. Throws when it ends
 * with no loaded app; the dev server keeps running. A dev server that dies during the wait ends it
 * with the error of the run.
 *
 * @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization
 */
async function appWaitAsync(
  context: DetachContext,
  lock: DevServerLockInfo,
  run: WatchedRun,
  devRun: DevRun
): Promise<DevAppReport | null> {
  const opened = appWaitOf(context.options.waitReady, devRun);
  if (opened == null) return null;
  const result = await waitForDevAppAsync(context.projectRoot, {
    lock,
    opened,
    budgetMs: waitBudgetMs(context, env.AGENT_CLI_DEV_APP_WAIT_MS, APP_READ_MIN_MS),
    rerun: rerunDevCommand(context.options.platform, context.options.callerArgv),
    stillWanted: () => !run.hasExited(),
  });
  if (!result) throw await goneAsync(context, run, lock, { answered: true });
  return result;
}

/** Read from the binding file, under the same conditions `dev` binds under. */
async function boundDeviceAsync(
  projectRoot: string,
  options: DevOptions
): Promise<BindingSummary | null> {
  const platform = options.platform;
  if (
    (platform !== 'ios' && platform !== 'android') ||
    options.deviceBackend === 'eas' ||
    devicesDisabled() ||
    !hostBindsPlatform(platform)
  ) {
    return null;
  }
  const backend = localBackendOf(platform);
  return (
    (await readBindingSummaryAsync(projectRoot, SIMCTL_CALL_TIMEOUT_MS)).find(
      (entry) => entry.backend === backend
    ) ?? null
  );
}

/** This CLI's own entry script, so the child runs the same CLI as the parent. */
function resolveBinPath(): string {
  const bin = process.argv[1];
  if (!bin) {
    throw new CommandError(
      'DEV_DETACH_FAILED',
      `Could not work out which script to start in the background, because this process was started without one (process.argv[1] is empty). Run "${PROGRAM_PREFIX} dev --ios|--android|--web" instead, which needs no second process.`
    );
  }
  return bin;
}
