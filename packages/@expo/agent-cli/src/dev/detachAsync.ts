// @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization
// @ref llp/0010-agent-conventions.rfc.md §Exit codes
import { spawn } from 'child_process';
import fs from 'fs';
import { otherPlatformSessionError } from '../device/cloudErrors';
import {
  buildEndedError,
  detachFailureError,
  isOwnBundlerAnsweringAsync,
  lostDevServerError,
  needsOpenPlatformGrace,
  notStartedError,
  OPEN_PLATFORM_GRACE_MS,
  readChildVerdictSync,
  relayedDeviceError,
  relayedSharedBuildOutcome,
  relayedSpawnRefusal,
  resolveDetachFailure,
  waitFailureAsync,
  waitForChildVerdictAsync,
  watchOpenPlatformGraceAsync,
} from './detachHealth';
import { followsBuild, waitForDetachedStartupAsync } from './detachLockWait';
import {
  detachEas,
  reportDetached,
  WHOLE_LOG,
  type DetachedRun,
  type DetachEas,
} from './detachReport';
import { otherPlatformSessionAsync } from './openAppEas';
import { reopenEasAsync } from './reopenEas';
import { devServerRunningStopAsync } from './runningDevServer';
import { assertSessionAppAsync } from './sessionApp';

import { devicesDisabled, hostBindsPlatform, localBackendOf } from '../deviceBinding';
import { SIMCTL_CALL_TIMEOUT_MS } from '../deviceBinding/ios';
import { readBindingSummaryAsync, type BindingSummary } from '../deviceBinding/summary';
import { readDevServerLockAsync, type DevServerLockInfo } from '../devLock';
import type { NativePlatform } from '../plan/types';
import { PROGRAM_PREFIX } from '../programName';
import { defaultSmokePlatformAsync, statedSmokePlatform } from '../smoke/suggest';
import { EXIT_NEEDS_HUMAN } from '../exitCodes';
import { SHARED_BUILD_TIMEOUT_CODE, SHARED_BUILD_WAIT_LINE } from '../localBuilds/lock';
import * as Log from '../log';
import { env } from '../utils/env';
import { CommandError } from '../utils/errors';
import { detachedEventLogEnv } from '../utils/eventLogEnv';
import { notReadyInTimeError, reportPastDeadline, reportWaitEachMinute } from './detachTimeout';
import { currentTunnelUrlAsync, TUNNEL_URL_WAIT_MS, waitForTunnelUrlAsync } from './detachTunnel';
import {
  childOpensPlatform,
  parseDetachedChildPid,
  parseDetachedChildVerdict,
  VERDICT_LOG_LINES,
  WAITS_BESIDE_PLANNING_RUN,
} from './childVerdict';
import {
  childStartsSessionSync,
  knownSessionIdSync,
  waitForEasSessionAsync,
} from './detachEasProgress';
import { CALLER_ARGV_ENV } from './deviceOption';
import { event } from './events';
import {
  detachedLogPath,
  openDetachedLogSync,
  printDetachedLogPath,
  readDetachedLogSync,
  readLogFileSync,
  releaseOwnLogSync,
  type DetachedLogRead,
} from './logFile';
import { isProcessAlive } from './processLiveness';
import { PRESERVE_EAS_REQUEST_ENV, recordLastDevRequest } from './lastRequest';
import { easOpenPlatform, type DevOptions } from './resolveOptions';
import { waitForDetachedReadyAsync } from './waitForDetachedReady';
import {
  appWaitOf,
  waitForDevAppAsync,
  type DevAppReport,
  type DevRun,
  type DevServerGone,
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
  const dropped = new Set(['--detach', '--wait-ready', '--json']);
  return {
    command: process.execPath,
    args: [binPath, 'dev', ...argv.filter((arg) => !dropped.has(arg))],
  };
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
   * The deadline of the dev-server wait: `detachTimeoutMs` after the start or a build. With
   * `--timeout`, the one deadline of every wait.
   */
  readyBy: number;
  print: boolean;
  printLogPath: boolean;
  onSharedBuildWait: () => void;
  onRunning: OnRunning;
  preserveEasRequest: boolean;
  smokePlatform: NativePlatform;
  onSpawn: ((pid: number) => void) | null;
}

type ChildExit = { code: number | null; signal: NodeJS.Signals | null };
type DetachedChild = ReturnType<typeof spawnDetachedChild>;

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
  // The one lock read of a detached run, before anything this run could spend.
  const running = await readDevServerLockAsync(projectRoot);
  if (running && !followsRunning(onRunning, options, running)) {
    throw await devServerRunningStopAsync(projectRoot, running, options);
  }
  const smokePlatform =
    statedSmokePlatform(options.platform) ?? (await defaultSmokePlatformAsync(projectRoot));
  let reportedSharedWait = false;
  function onSharedBuildWait() {
    if (!printLogPath || reportedSharedWait) return;
    reportedSharedWait = true;
    Log.progress(SHARED_BUILD_WAIT_LINE);
  }
  const context = {
    onSharedBuildWait,
    projectRoot,
    options,
    startedAt,
    readyBy: startedAt + (options.timeoutMs ?? options.detachTimeoutMs),
    smokePlatform,
    print,
    printLogPath,
    onRunning,
    preserveEasRequest,
    onSpawn,
  };
  const heartbeat =
    options.timeoutMs == null ? undefined : reportWaitEachMinute(startedAt, options.timeoutMs);
  try {
    if (!running) return await startDetachedAsync(context);
    if (printLogPath && running.phase === 'building' && logNamesRun(projectRoot, running.pid)) {
      printDetachedLogPath(projectRoot);
    }
    return await followRunningAsync(context, running);
  } catch (error) {
    // A child can enter and leave the wait between lock polls. Its own
    // timeout verdict still confirms the wait for this invocation.
    if (error instanceof CommandError && error.code === SHARED_BUILD_TIMEOUT_CODE) {
      onSharedBuildWait();
    }
    throw error;
  } finally {
    clearInterval(heartbeat);
  }
}

/** Whether the detached log is the one the run with `pid` writes; a foreground run writes none. */
function logNamesRun(projectRoot: string, pid: number): boolean {
  const log = readDetachedLogSync(projectRoot, WHOLE_LOG);
  return log != null && parseDetachedChildPid(log.lines) === pid;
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
  if (lock.phase !== 'building') return await reuseRunningAsync(context, lock);
  const wait = await waitForDetachedStartupAsync(projectRoot, options, {
    startedAt,
    readyBy: context.readyBy,
    hasExited: () => !isProcessAlive(lock.pid),
    onSharedBuildWait: context.onSharedBuildWait,
    // A run that took the lock after this one is another run, with its own flags. A busy-port
    // retry can move this run off the port the follower named.
    follows: {
      pid: lock.pid,
      port: context.onRunning === 'follow-build' ? options.port : null,
    },
  });
  if (wait.kind === 'not-followed')
    throw await devServerRunningStopAsync(projectRoot, wait.lock, options);
  if (wait.kind === 'building') return await reportBuildingRunAsync(context, wait.lock, true);
  if (wait.kind === 'build-ended' || wait.kind === 'unobserved') {
    // A foreground run writes no detached log, so an older child's verdict is not this run's.
    const verdict = await waitForChildVerdictAsync(
      detachedLogPath(projectRoot),
      Date.parse(lock.startedAt)
    );
    throw (
      relayedSharedBuildOutcome(verdict) ??
      relayedDeviceError(verdict) ??
      buildEndedError(lock, verdict?.exitCode ?? null)
    );
  }
  return await reuseRunningAsync({ ...context, readyBy: wait.readyBy }, wait.lock);
}

async function reportBuildingRunAsync(
  context: DetachContext,
  lock: DevServerLockInfo,
  alreadyRunning: boolean
): Promise<DetachedRun> {
  const { projectRoot, options, startedAt, print, smokePlatform } = context;
  return reportDetached(projectRoot, options, {
    lock,
    alreadyRunning,
    app: null,
    startedAt,
    print,
    smokePlatform,
    eas: detachEas(projectRoot, options),
    ready: null,
    projectRootMatched: null,
    tunnelUrl: null,
    device: await boundDeviceAsync(projectRoot, options),
  });
}

async function reuseRunningAsync(
  context: DetachContext,
  running: DevServerLockInfo
): Promise<DetachedRun> {
  const { projectRoot, options, startedAt, print, smokePlatform } = context;
  if (running.phase === 'finishing')
    throw await devServerRunningStopAsync(projectRoot, running, options);
  const runningPid = running.pid;
  const hasExited = () => !isProcessAlive(runningPid);

  // Health first: no session is opened next to a server that is dying or not ready.
  if (!options.waitReady) await checkReuseFailureAsync(context, hasExited, running);
  const checked = options.waitReady
    ? await waitForDetachedReadyAsync(projectRoot, running, {
        timeoutMs: remainingMs(context),
        hasExited,
      })
    : null;
  if (checked?.lock.phase === 'finishing') {
    throw lostDevServerError(checked.lock, detachedLogPath(projectRoot));
  }
  if (checked && (!checked.result.ready || checked.result.projectRootMatched === false)) {
    await checkReuseFailureAsync(context, hasExited, checked.lock);
    throw notReadyInTimeError(projectRoot, options, checked.lock, checked.result);
  }
  const lock = checked?.lock ?? running;
  // Reuse only reads the current tunnel; it does not wait for a new one to appear.
  const tunnelUrl = await currentTunnelUrlAsync(projectRoot, lock.url);
  // @ref llp/0035-one-device-per-worktree.rfc.md §Preserved sessions
  // A reopen beside a child still starting its session would start a second one, or exit 1 on a
  // queued one.
  const session = await sessionForExistingRunAsync(context, lock, tunnelUrl, hasExited);
  const easSessionId = session.kind === 'none' ? null : session.sessionId;
  const device = await boundDeviceAsync(projectRoot, options);
  const statusAnswering =
    checked?.result.ready === true ? await isOwnBundlerAnsweringAsync(projectRoot, lock.url) : null;
  // Read the verdict and PID after all probes: any can outlast the running server.
  await checkReuseFailureAsync(context, hasExited, lock, statusAnswering);
  if (session.kind === 'reopened') {
    recordLastDevRequest(projectRoot, options, { easOpened: easOpenPlatform(options) != null });
  }
  const app = await appWaitAsync(context, lock, {
    run:
      context.onRunning === 'follow-build'
        ? {
            kind: 'child-opens',
            easPlatform: null,
            boundPlatform: device?.platform ?? null,
            open: options.open,
          }
        : { kind: 'reused', easPlatform: easOpenPlatform(options), session },
    stillWanted: () => !hasExited(),
    serverGoneAsync: async (gone) => {
      await checkReuseFailureAsync(
        context,
        hasExited,
        lock,
        gone === 'not-answering' ? false : null
      );
      return reuseGoneError(context, lock);
    },
  });
  return reportDetached(projectRoot, options, {
    lock,
    alreadyRunning: true,
    app,
    eas: easOpenPlatform(options) ? { sessionId: easSessionId } : null,
    ready: checked?.result.ready ?? null,
    projectRootMatched: checked?.result.projectRootMatched ?? null,
    startedAt,
    print,
    tunnelUrl,
    device,
    smokePlatform,
  });
}

async function checkReuseFailureAsync(
  context: DetachContext,
  hasExited: () => boolean,
  lock: DevServerLockInfo,
  statusAnswering: boolean | null = null
): Promise<void> {
  const { projectRoot, options } = context;
  const stopped = await waitFailureAsync(
    detachedLogPath(projectRoot),
    hasExited(),
    Date.parse(lock.startedAt)
  );
  if (stopped || statusAnswering === false) {
    throw detachFailureError(stopped?.failure ?? 'not-answering', {
      lock,
      logFile: detachedLogPath(projectRoot),
      verdict: stopped?.verdict ?? null,
      childExit: null,
      platform: options.platform,
      eas: detachEas(projectRoot, options),
    });
  }
}

async function sessionForExistingRunAsync(
  context: DetachContext,
  lock: DevServerLockInfo,
  tunnelUrl: string | null,
  hasExited: () => boolean
): Promise<ReuseSession> {
  const { projectRoot, options } = context;
  if (context.onRunning !== 'reopen-eas') return { kind: 'none' };
  const sessionPlatform = easOpenPlatform(options);
  if (sessionPlatform != null && childStartsSessionSync(projectRoot, lock, sessionPlatform)) {
    if (!options.waitReady) return { kind: 'followed', sessionId: null };
    const sessionId = await waitForEasSessionAsync(projectRoot, {
      platform: sessionPlatform,
      lock,
      tunnelUrl,
      since: Date.parse(lock.startedAt),
      knownId: knownSessionIdSync(projectRoot, sessionPlatform),
      hasExited,
      callerArgv: options.callerArgv,
      timeoutMs: waitBudgetMs(context, env.AGENT_CLI_EAS_SESSION_WAIT_MS),
    });
    await assertSessionAppAsync(projectRoot, options, { expoGo: null, lock });
    return { kind: 'followed', sessionId };
  }
  const reopen = await reopenForRunningAsync(context, lock, tunnelUrl);
  return {
    kind: 'reopened',
    sessionId: reopen?.sessionId ?? null,
    staleTargetIds: reopen?.staleTargetIds ?? [],
  };
}

/**
 * `--timeout` ends waits, not a session start. This process owns the start until the session is
 * bound, and only a bound session is one that `dev:stop --eas` and the next run can find.
 *
 * @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization
 */
async function reopenForRunningAsync(
  context: DetachContext,
  lock: DevServerLockInfo,
  tunnelUrl: string | null
) {
  const { projectRoot, options } = context;
  const late = reportLateReturn(context);
  try {
    return await reopenEasAsync(projectRoot, options, lock, tunnelUrl);
  } finally {
    clearTimeout(late);
  }
}

function spawnDetachedChild({ projectRoot, options, preserveEasRequest }: DetachContext) {
  const { logFile, fd, env: logEnv } = openDetachedLogSync(projectRoot);
  const { command, args } = buildDetachSpawn(resolveBinPath(), options.detachArgv);

  event('detach_spawn', { logFile, argv: args });
  const child = spawn(command, args, {
    cwd: projectRoot,
    detached: true,
    // An inherited stdin would keep this shell attached to the detached process.
    stdio: ['ignore', fd, fd],
    // The parent owns usage telemetry. `__EXPO_AGENT_CLI_DETACHED` makes the child's failures
    // write their code row, which this process reads back from the log.
    env: {
      ...detachedEventLogEnv(process.env),
      __EXPO_AGENT_CLI_INTERNAL_INVOCATION: '1',
      __EXPO_AGENT_CLI_DETACHED: '1',
      [PRESERVE_EAS_REQUEST_ENV]: preserveEasRequest ? '1' : '0',
      [CALLER_ARGV_ENV]: JSON.stringify(options.callerArgv),
      // The child's wait beside a run that plans is a part of this run's budget, which a caller
      // can raise (`smoke`, for a build).
      AGENT_CLI_DETACH_TIMEOUT_MS: String(options.detachTimeoutMs),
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

  let state: { status: 'running' } | { status: 'exited'; exit: ChildExit } = { status: 'running' };
  const childGone = new AbortController();
  child.once('exit', (code, signal) => {
    state = { status: 'exited', exit: { code, signal } };
    childGone.abort();
  });
  child.once('error', () => {
    state = { status: 'exited', exit: { code: null, signal: null } };
    childGone.abort();
  });
  return {
    /**
     * The child's own log: one path for its whole life, and the one log this run reads for it. A
     * report names it only for a child that never named its run; then it stays for the reader.
     */
    logFile,
    /** For a child that named its run: the project's log holds the file, so this name can go. */
    releaseLog: () => releaseOwnLogSync(projectRoot, logFile),
    /** For a child that stopped on another run: its log has no reader after its verdict. */
    discardLog: () => fs.rmSync(logFile, { force: true }),
    pid: child.pid ?? null,
    signal: childGone.signal,
    hasExited: () => state.status === 'exited',
    get exit(): ChildExit | null {
      return state.status === 'exited' ? state.exit : null;
    },
  };
}

/** The time left until {@link DetachContext.readyBy}. */
function remainingMs({ readyBy }: DetachContext): number {
  return Math.max(0, readyBy - Date.now());
}

function reportLateReturn(context: DetachContext) {
  return context.options.timeoutMs == null ? undefined : reportPastDeadline(remainingMs(context));
}

const APP_READ_MIN_MS = 2000;

/** The time that a wait after the dev-server wait gets: its own budget, or the rest of `--timeout`. */
function waitBudgetMs(context: DetachContext, ownBudgetMs: number, minMs = 0): number {
  return context.options.timeoutMs == null ? ownBudgetMs : Math.max(minMs, remainingMs(context));
}

async function startDetachedAsync(beforeLock: DetachContext): Promise<DetachedRun> {
  const { projectRoot, options, startedAt, readyBy, printLogPath } = beforeLock;
  // @ref llp/0035-one-device-per-worktree.rfc.md §One session per worktree
  // Reusing a running server gets the same refusal from reopenEasAsync.
  const easPlatform = easOpenPlatform(options);
  const other = easPlatform ? await otherPlatformSessionAsync(projectRoot, easPlatform) : null;
  if (easPlatform && other)
    throw otherPlatformSessionError(other.platform, {
      wanted: easPlatform,
      sessionId: other.sessionId,
      devServerRunning: false,
    });
  // The session bound before the spawn, expired or not, is the one the child reuses and renews.
  const keptSessionId = easPlatform ? knownSessionIdSync(projectRoot, easPlatform) : null;

  const child = spawnDetachedChild(beforeLock);
  if (child.pid != null) beforeLock.onSpawn?.(child.pid);
  const { hasExited } = child;
  if (printLogPath) printDetachedLogPath(projectRoot);
  const stopRelay = printLogPath ? relayChildWait(child.logFile) : () => {};
  const late = reportLateReturn(beforeLock);
  const wait = await waitForDetachedStartupAsync(projectRoot, options, {
    startedAt,
    readyBy,
    nameBy: startedAt + options.detachTimeoutMs,
    hasExited,
    onSharedBuildWait: beforeLock.onSharedBuildWait,
    // Another run's lock ends the wait at once, before its build budget can run out here.
    follows: child.pid == null ? null : { pid: child.pid, port: null },
  })
    .catch((error: unknown) => {
      child.releaseLog();
      throw error;
    })
    .finally(() => {
      clearTimeout(late);
      stopRelay();
    });
  // A build moved the deadline of the waits after it.
  const context = { ...beforeLock, readyBy: wait.readyBy };
  if ('lock' in wait && wait.lock.pid !== child.pid) {
    return await followForeignLockAsync(context, child, wait.lock);
  }
  if (!('lock' in wait)) throw await neverServedErrorAsync(context, child, null);
  // The child named its run, and its run made the project's log its own before that. So the
  // reports from here name the project's log, and the own log's second name goes at the end.
  try {
    return await reportNamedChildAsync(context, child, wait, easPlatform, keptSessionId);
  } finally {
    child.releaseLog();
  }
}

/** The report of a spawned child whose lock this run saw. */
async function reportNamedChildAsync(
  context: DetachContext,
  child: DetachedChild,
  wait: Extract<Awaited<ReturnType<typeof waitForDetachedStartupAsync>>, { lock: unknown }>,
  easPlatform: 'ios' | 'android' | null,
  keptSessionId: string | null
): Promise<DetachedRun> {
  const { projectRoot, options, startedAt, print, smokePlatform } = context;
  const { hasExited } = child;
  if (wait.kind === 'building') return await reportBuildingRunAsync(context, wait.lock, false);
  // A run that ended in its build holds no lock any more, and its log says why.
  if (wait.kind === 'finishing') throw lostDevServerError(wait.lock, detachedLogPath(projectRoot));
  if (wait.kind !== 'serving') throw await neverServedErrorAsync(context, child, wait.lock);

  let lock = wait.lock;
  const childPid = lock.pid;
  const childIsGone = () => hasExited() || !isProcessAlive(childPid);

  const readiness = await checkSpawnedReadinessAsync(context, lock, child, childIsGone);
  lock = readiness.lock;
  const ready = readiness.status === 'ready' ? true : null;
  const projectRootMatched = readiness.status === 'ready' ? readiness.projectRootMatched : null;

  const tunnelUrl = await waitForTunnelUrlAsync(
    projectRoot,
    options,
    childIsGone,
    Math.min(TUNNEL_URL_WAIT_MS, waitBudgetMs(context, TUNNEL_URL_WAIT_MS))
  );
  const device = await boundDeviceAsync(projectRoot, options);

  const log = await checkSpawnedHealthAsync(context, lock, child, childIsGone, ready);

  // @ref llp/0035-one-device-per-worktree.rfc.md §Preserved sessions
  let eas = detachEas(projectRoot, options);
  if (easPlatform && ready === true) {
    const sessionId = await waitForEasSessionAsync(projectRoot, {
      platform: easPlatform,
      lock,
      tunnelUrl,
      since: startedAt,
      knownId: keptSessionId,
      hasExited: childIsGone,
      callerArgv: options.callerArgv,
      timeoutMs: waitBudgetMs(context, env.AGENT_CLI_EAS_SESSION_WAIT_MS),
    });
    if (sessionId == null) throw await childGoneErrorAsync(context, lock, child, eas, 'exited');
    eas = { sessionId };
  }

  const app = await appWaitAsync(context, lock, {
    run: {
      kind: 'child-opens',
      easPlatform,
      boundPlatform: device?.platform ?? null,
      open: options.open,
    },
    stillWanted: () => !childIsGone(),
    serverGoneAsync: async (gone) => childGoneErrorAsync(context, lock, child, eas, gone),
  });

  return reportDetached(projectRoot, options, {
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
    log,
    smokePlatform,
  });
}

/**
 * The failure of a spawned child that never served: its own refusal or handoff, else how it ended.
 * `building` is the last lock that said so, or null for a child that published no lock.
 */
async function neverServedErrorAsync(
  context: DetachContext,
  child: DetachedChild,
  building: DevServerLockInfo | null
): Promise<CommandError> {
  const { projectRoot, options, startedAt } = context;
  const verdict = child.exit
    ? await waitForChildVerdictAsync(child.logFile)
    : readChildVerdictSync(child.logFile);
  // A named build releases the private link when the parent returns.
  const logFile =
    building && logNamesRun(projectRoot, building.pid)
      ? detachedLogPath(projectRoot)
      : child.logFile;
  const relayed =
    relayedSharedBuildOutcome(verdict) ?? relayedSpawnRefusal(verdict, options.port, logFile);
  if (relayed) {
    // A port refusal can follow a serving attempt. Keep the subprocess output for diagnosis.
    if (relayed.code !== 'PORT_IN_USE') child.discardLog();
    return relayed;
  }
  if (building == null) {
    return notStartedError(
      child.logFile,
      child.exit,
      child.pid,
      Date.now() - startedAt,
      options.platform
    );
  }
  // @ref llp/0021-honest-reports.rfc.md §The rules
  // The dev server can die before the lock says `serving`. The handoff still wins. Build output
  // can hold a whole handoff block, so the child's own exit code must say that it handed off.
  if (verdict?.scenario != null && child.exit?.code === EXIT_NEEDS_HUMAN) {
    return detachFailureError('needs-human', {
      lock: building,
      logFile: detachedLogPath(projectRoot),
      verdict,
      childExit: child.exit,
      platform: options.platform,
      eas: detachEas(projectRoot, options),
    });
  }
  return buildEndedError(building, child.exit?.code ?? verdict?.exitCode ?? null);
}

/**
 * A lock another run took after this run's read: the child refuses on it with `DEV_SERVER_RUNNING`,
 * and this run applies its {@link OnRunning} to that lock.
 */
async function followForeignLockAsync(
  context: DetachContext,
  child: DetachedChild,
  lock: DevServerLockInfo
): Promise<DetachedRun> {
  const { options, startedAt } = context;
  const verdict = await waitForChildVerdictAsync(child.logFile, startedAt);
  const refusal = relayedSpawnRefusal(verdict, options.port, child.logFile);
  // Exit 20 also covers failures such as PORT_IN_USE. Only the child's code identifies a lock refusal.
  if (refusal == null) {
    throw notStartedError(
      child.logFile,
      child.exit,
      child.pid,
      Date.now() - startedAt,
      options.platform
    );
  }
  if (refusal.code !== 'DEV_SERVER_RUNNING') throw refusal;
  child.discardLog();
  if (!followsRunning(context.onRunning, options, lock)) {
    throw refusal;
  }
  return await followRunningAsync(context, lock);
}

/**
 * The app wait of `--wait-ready`, after the bundler and the session binding. Throws when it ends
 * with no loaded app; the dev server keeps running. A dev server that dies during the wait ends it
 * with `serverGoneAsync`.
 *
 * @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization
 */
async function appWaitAsync(
  context: DetachContext,
  lock: DevServerLockInfo,
  {
    run,
    stillWanted,
    serverGoneAsync,
  }: {
    run: DevRun;
    stillWanted: () => boolean;
    serverGoneAsync: (gone: DevServerGone['gone']) => Promise<CommandError>;
  }
): Promise<DevAppReport | null> {
  const opened = appWaitOf(context.options.waitReady, run);
  if (opened == null) return null;
  const result = await waitForDevAppAsync(context.projectRoot, {
    lock,
    opened,
    // A spent budget still gets one fair read, or a busy Metro looks dead.
    budgetMs: waitBudgetMs(context, env.AGENT_CLI_DEV_APP_WAIT_MS, APP_READ_MIN_MS),
    stillWanted,
  });
  if ('gone' in result) throw await serverGoneAsync(result.gone);
  return result;
}

/** The failure of a spawned child whose dev server is gone: its verdict, else the way it went. */
async function childGoneErrorAsync(
  context: DetachContext,
  lock: DevServerLockInfo,
  child: DetachedChild,
  eas: DetachEas | null,
  gone: DevServerGone['gone']
): Promise<CommandError> {
  const { options } = context;
  const stopped = await waitFailureAsync(child.logFile, gone === 'exited');
  return detachFailureError(
    stopped?.failure ?? (gone === 'exited' ? 'child-exited' : 'not-answering'),
    {
      lock,
      logFile: detachedLogPath(context.projectRoot),
      verdict: stopped?.verdict ?? null,
      childExit: child.exit,
      platform: options.platform,
      eas,
    }
  );
}

/** The failure of a reused dev server that is gone and left no verdict. */
function reuseGoneError(context: DetachContext, lock: DevServerLockInfo): CommandError {
  const { projectRoot, options } = context;
  return detachFailureError('child-exited', {
    lock,
    logFile: detachedLogPath(projectRoot),
    verdict: null,
    childExit: null,
    platform: options.platform,
    eas: detachEas(projectRoot, options),
  });
}

async function checkSpawnedReadinessAsync(
  context: DetachContext,
  lock: DevServerLockInfo,
  child: DetachedChild,
  childIsGone: () => boolean
): Promise<
  | { status: 'unchecked'; lock: DevServerLockInfo }
  | { status: 'ready'; lock: DevServerLockInfo; projectRootMatched: true | null }
> {
  const { projectRoot, options } = context;
  if (!options.waitReady) return { status: 'unchecked', lock };
  const checked = await waitForDetachedReadyAsync(projectRoot, lock, {
    timeoutMs: remainingMs(context),
    hasExited: childIsGone,
    // Abort readiness when the child exits, even before a PID probe notices.
    signal: child.signal,
  });
  lock = checked.lock;
  // @ref llp/0004-smart-start-and-project-state.rfc.md §Dev-server lock
  // Metro exited and the child still binds its session: there is no dev server to call not ready.
  const logFile = detachedLogPath(projectRoot);
  if (lock.phase === 'finishing') throw lostDevServerError(lock, logFile);
  const { result } = checked;
  if (!result.ready || result.projectRootMatched === false) {
    // Prefer the child's failure to the readiness timeout.
    const stopped = await waitFailureAsync(child.logFile, childIsGone());
    if (stopped) {
      throw detachFailureError(stopped.failure, {
        lock,
        logFile,
        verdict: stopped.verdict,
        childExit: child.exit,
        platform: options.platform,
        eas: detachEas(projectRoot, options),
      });
    }
    throw notReadyInTimeError(projectRoot, options, lock, result);
  }
  return { status: 'ready', lock, projectRootMatched: result.projectRootMatched };
}

async function checkSpawnedHealthAsync(
  context: DetachContext,
  lock: DevServerLockInfo,
  child: DetachedChild,
  childIsGone: () => boolean,
  ready: boolean | null
): Promise<DetachedLogRead | null> {
  const { projectRoot, options } = context;
  // @ref llp/0021-honest-reports.rfc.md §The rules
  // The probe can outlast the child. Read its state and log only after that await, so a handoff
  // written while the probe was pending outranks the probe's generic "not answering" result.
  const statusAnswering =
    ready === true ? await isOwnBundlerAnsweringAsync(projectRoot, lock.url) : null;
  // One read of the whole log, for the phase, the verdict and the report's port move.
  const log = readLogFileSync(child.logFile, WHOLE_LOG);
  const opensPlatform = log != null && childOpensPlatform(log.lines);
  let verdict = log == null ? null : parseDetachedChildVerdict(log.lines.slice(-VERDICT_LOG_LINES));
  let failure = resolveDetachFailure({
    exited: childIsGone(),
    verdict,
    statusAnswering,
  });

  if (failure == null && needsOpenPlatformGrace({ ready, opensPlatform })) {
    const grace = await watchOpenPlatformGraceAsync(projectRoot, lock.url, {
      logFile: child.logFile,
      hasExited: childIsGone,
      budgetMs: Math.min(
        OPEN_PLATFORM_GRACE_MS,
        // A `--wait-ready` that already spent its timeout must not spend a second one here.
        remainingMs(context)
      ),
      // Only a run that waited for the bundler may be failed on the bundler.
      watchStatus: ready === true,
    });
    failure = grace.failure;
    verdict = grace.verdict ?? verdict;
  }

  if (failure) {
    // Both the final probe and the grace window can observe an exit before the handoff is
    // readable. Give either path the same bounded wait, once, and prefer the child's own verdict.
    if (verdict?.scenario == null && childIsGone()) {
      verdict = await waitForChildVerdictAsync(child.logFile);
      failure = verdict?.scenario != null ? 'needs-human' : 'child-exited';
    }
    throw detachFailureError(failure, {
      lock,
      logFile: detachedLogPath(projectRoot),
      verdict,
      childExit: child.exit,
      platform: options.platform,
      eas: detachEas(projectRoot, options),
    });
  }

  // The report names the project's log, not the path this run read it at.
  return log && { ...log, logFile: detachedLogPath(projectRoot) };
}

const CHILD_WAIT_POLL_MS = 250;

/**
 * Say on this run's stderr that the child waits beside a run that plans. Only the child's own log
 * says so, and the wait can last half of this run's budget.
 *
 * @returns the stop of the watch.
 */
function relayChildWait(logFile: string): () => void {
  let relayedPlanning = false;
  const timer = setInterval(() => {
    const log = readLogFileSync(logFile, WHOLE_LOG);
    const lines = log?.lines ?? [];
    if (!relayedPlanning && lines.includes(WAITS_BESIDE_PLANNING_RUN)) {
      Log.progress(WAITS_BESIDE_PLANNING_RUN);
      relayedPlanning = true;
    }
    if (lines.some((line) => line.includes('Smart start plan'))) {
      clearInterval(timer);
    }
  }, CHILD_WAIT_POLL_MS);
  timer.unref();
  return () => clearInterval(timer);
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
