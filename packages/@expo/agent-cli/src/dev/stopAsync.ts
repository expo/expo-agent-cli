// @ref llp/0004-smart-start-and-project-state.rfc.md §Dev-server lock
// @ref llp/0010-agent-conventions.rfc.md §Exit codes
// Stop this project's dev server. Signal the pid the lock names: both spawn paths forward
// SIGINT/SIGTERM to the `expo start` child, so the wrapper takes Metro with it and releases the lock.
// A port with no lock has no ownership proof, so report its listener and leave it running.
// The pid decides whether the stop worked; the port only corroborates (llp/0005 §Stopping the app).

import { stopCloudSessionsAsync } from './stopCloudSessions';
import chalk from 'chalk';

import type { CloudPlatform } from '../device/cloudSimulator';
import { devicesDisabled, type ReleasedDevice } from '../deviceBinding';
import {
  lockAddressFor,
  probeDevServerLockAsync,
  readDevRunAsync,
  type DevRunInfo,
  type DevServerLockInfo,
} from '../devLock';
import { event as cliEvent } from '../events';
import { EXIT_OK, EXIT_OUTCOME_FAILED, EXIT_OUTCOME_TIMEOUT } from '../exitCodes';
import { followUpsEnabled, reportFollowUps, type FollowUp } from '../followups';
import { easStopFollowUp } from '../followups/start';
import * as Log from '../log';
import type { PlanPlatform } from '../plan/types';
import { PROGRAM_PREFIX } from '../programName';
import { devCommand, hostPlatform } from '../smoke/suggest';
import { PACKAGER_STATUS_READY } from '../runtime/waitReady';
import { env } from '../utils/env';
import { EAS_TUNNEL_WAIT_MS } from './easSession';
import { EAS_SESSION_START_TIMEOUT_MS } from './easSessionStart';
import { debugEvent, event } from './events';
import { readLastDevRequest, type LastDevRequest } from './lastRequest';
import { findPortListenerAsync, isPortInUseAsync, type PortListener } from './portListener';
import { isProcessAlive } from './processLiveness';
import { stopDevicesAsync, type StoppedDevices } from './stopDevices';
import { simulatorLines } from './stopSimulatorsText';
import { reportSimulatorsAsync, type SimulatorReport } from '../deviceBinding/simulatorVerdicts';
import {
  isPortFreeAsync,
  POLL_INTERVAL_MS,
  signalAndWaitAsync,
  signalProcessAsync,
} from './processStop';
import { clearDevRunRecord } from '../devLock/runRecord';
import {
  claimEndedRunAsync,
  servesPortOf,
  stopUntrackedDevServerAsync,
} from './untrackedDevServer';
import type { DevStopOptions } from './resolveStopOptions';
import type { OutcomeExitCode } from '../exitCodes';

/**
 * Which of `--force`'s two proofs did not hold (llp/0005 §Stopping the app). The missing proof
 * decides the next action, and the caller already passed `--force`, so the How never names it.
 */
export type DevStopForceRefusal =
  /** The port answered, but not with `packager-status:running`, so no Metro is proved to be there. */
  | 'not-a-dev-server'
  /** Something is listening and this machine would not name the process holding the port. */
  | 'unnamed-process'
  /** The process on the port runs a program that does not run a dev server. */
  | 'foreign-process';

/**
 * Machine shape of `@expo/agent-cli dev:stop --json`.
 *
 * @ref llp/0006-agent-native-cli-surface.rfc.md §Output contract — one JSON object on stdout,
 * every key always present, and a fact the run does not have is null.
 */
export interface DevStopResultJson extends Partial<StoppedDevices> {
  /** A dev server, or a dev run that had none yet, was running and is not running now. */
  stopped: boolean;
  /** PID that was signalled, or the listener's PID when one was found but not signalled. */
  pid: number | null;
  /** Port the dev server was on, from the lock or from `--port`. */
  port: number | null;
  /** Origin the dev server listened on, when a lock named one. */
  url: string | null;
  /**
   * The EAS Simulator session `--eas` asked to end, or null when it did not ask.
   * @ref llp/0027-everything-on-eas.rfc.md §dev:stop
   */
  session?: {
    id: string | null;
    stopped: boolean;
    reason: string | null;
    platform: CloudPlatform | null;
  } | null;
  /**
   * The simulator report of a `--release`, or null when the run makes none.
   * @ref llp/0035-one-device-per-worktree.rfc.md §Simulator report
   */
  simulators: SimulatorReport | null;
  /** A lock answered for the target port; false for this project's lock on another port than `--port`. */
  lockHeld: boolean;
  /** Signal that was sent, or null when nothing was signalled. */
  signal: string | null;
  /** The dev server was killed after `--force`, rather than asked to stop. */
  forced: boolean;
  /** Which of `--force`'s two proofs did not hold; non-null exactly when `--force` was declined. */
  forceRefusedBy: DevStopForceRefusal | null;
  /** Whether the reported pid is alive, also on a refusal; null when no pid or free port was found. */
  processStillRunning: boolean | null;
  /**
   * The EAS platform the stopped run's lock named, or null.
   * @ref llp/0035-one-device-per-worktree.rfc.md §Preserved sessions — keeps `--eas` on the next `dev`.
   */
  easPlatform: CloudPlatform | null;
  /** Something still answered on the port; true beside `stopped: true` is another listener. */
  portStillAnswering: boolean | null;
  /** Why nothing was stopped; each value needs a different next action. Null exactly when {@link stopped} is true. */
  reason:
    /** No lock answered and nothing listens on the port. */
    | 'not-running'
    /** Something listens, but no lock proves this project's ownership of it. */
    | 'foreign-dev-server'
    /** The dev server was still there when the wait ran out. */
    | 'still-running'
    | null;
  /** One sentence of detail for {@link reason}. Null exactly when {@link stopped} is true. */
  detail: string | null;
  /** No lock answered, and the target is the dev server a killed run of this project left. */
  untracked: boolean;
  /** How long the whole stop took, in milliseconds. */
  waitedMs: number;
  followups: FollowUp[];
}

/**
 * Stop this project's dev server.
 *
 * @returns the exit code: `0` stopped, or nothing was running; `20` something is still there.
 */
export async function devStopAsync(
  projectRoot: string,
  options: DevStopOptions,
  {
    print = true,
    onReport,
  }: {
    /**
     * False for a caller whose own report is the answer (`smoke`): a second report on its `--json`
     * stdout would make it unparseable. The `cli:dev_stop` event is emitted either way.
     */
    print?: boolean;
    /** Handed the report, for a caller that says what happened in words of its own. */
    onReport?: (report: DevStopResultJson) => void;
  } = {}
): Promise<OutcomeExitCode> {
  const startedAt = Date.now();
  const lock = await readDevRunAsync(projectRoot);

  // `--port` names the target, and a lock is only evidence about the port it holds. When they
  // disagree, the lock is set aside, so the stop never signals a dev server on another port.
  // @ref llp/0021-honest-reports.rfc.md §How they show up
  const lockOwnsTarget =
    lock != null &&
    (options.port == null ||
      options.port === (lock.phase === 'planning' ? lock.namedPort : lock.port));
  debugEvent('stop_lock_read', {
    held: lock != null,
    pid: lock?.pid ?? null,
    ownsTarget: lockOwnsTarget,
  });

  const { report, finishing } =
    lock != null && lockOwnsTarget
      ? await stopRunAsync(projectRoot, lock, options, startedAt)
      : {
          report: await stopUnlockedDevServerAsync(projectRoot, options, startedAt, lock),
          finishing: false,
        };

  // @ref llp/0027-everything-on-eas.rfc.md §dev:stop — a session that will not stop is reported
  // beside the dev server's result, not instead of it.
  // @ref llp/0035-one-device-per-worktree.rfc.md §Preserved sessions
  let sessionPending = false;
  let runFinishing = finishing;
  if (options.eas && finishing && lock != null && lock.phase !== 'planning') {
    sessionPending = !(await waitForEasOpenAsync(lock));
    runFinishing = sessionPending;
    if (sessionPending) {
      report.session = {
        id: null,
        stopped: false,
        reason: `pid ${lock.pid} is still starting its EAS Simulator session`,
        platform: lock.easPlatform,
      };
    }
  }
  const cloud = options.eas && !sessionPending ? await stopCloudSessionsAsync(projectRoot) : null;
  if (cloud) report.session = cloud.session;
  const devServerOk = report.stopped || report.reason === 'not-running';
  Object.assign(report, await stopDevicesAsync(projectRoot, options, report, cloud));
  // A caller that prints its own report (`smoke`) does not pay for the simulator list.
  report.simulators =
    print && options.release && process.platform === 'darwin' && !devicesDisabled()
      ? await reportSimulatorsAsync()
      : null;
  const request = readLastDevRequest(projectRoot);
  report.followups = followUpsEnabled(options.followups)
    ? buildFollowUps(
        report,
        runFinishing,
        request?.platform,
        report.lockHeld && wasAskedForExpoGo(lock, request)
      )
    : [];

  event('stop_done', {
    stopped: report.stopped,
    pid: report.pid,
    reason: report.reason,
  });
  cliEvent('dev_stop', {
    stopped: report.stopped,
    pid: report.pid,
    port: report.port,
    lockHeld: report.lockHeld,
    reason: report.reason,
  });

  const sessionOk = report.session == null || report.session.stopped || report.session.id == null;
  const exitCode = sessionPending
    ? EXIT_OUTCOME_TIMEOUT
    : devServerOk && sessionOk && !report.deviceError
      ? EXIT_OK
      : EXIT_OUTCOME_FAILED;
  onReport?.(report);

  if (print) {
    if (options.json) {
      Log.log(JSON.stringify(report, null, 2));
    } else {
      printHumanReport(report, finishing);
    }
    if (sessionPending) {
      Log.error(sessionPendingExplanation(report));
    } else if (exitCode !== EXIT_OK) {
      // A failed stop drops the device How line, so the stop's How is the one next action.
      Log.error(
        devServerOk && report.deviceError
          ? report.deviceError
          : [report.deviceError?.split('\n')[0], explainFailure(report, options)]
              .filter(Boolean)
              .join('\n')
      );
    }
    reportFollowUps('dev:stop', report.followups, { json: options.json });
  }
  return exitCode;
}

/**
 * Stop the run that holds the lock. A run that plans has no dev server, and a killed run before it
 * can have left one: the plan would have replaced that one, so this stop ends it too.
 */
async function stopRunAsync(
  projectRoot: string,
  lock: DevRunInfo,
  options: DevStopOptions,
  startedAt: number
): Promise<{ report: DevStopResultJson; finishing: boolean }> {
  const stopped = await stopLockedDevServerAsync(lock, options, startedAt);
  if (lock.phase !== 'planning' || !stopped.report.stopped) return stopped;
  const orphan = await stopEndedRunServerAsync(projectRoot, options, startedAt);
  if (orphan == null) return stopped;
  Log.progress(`Stopped the dev run that was starting (pid ${lock.pid}).`);
  return { report: orphan, finishing: false };
}

/** The ordinary path: a lock answers, so the pid to signal is known and so is what it owns. */
async function stopLockedDevServerAsync(
  lock: DevRunInfo,
  options: DevStopOptions,
  startedAt: number
): Promise<{ report: DevStopResultJson; finishing: boolean }> {
  const base: DevStopResultJson = {
    stopped: false,
    pid: lock.pid,
    port: lock.port,
    url: lock.url,
    lockHeld: true,
    signal: null,
    forced: false,
    forceRefusedBy: null,
    processStillRunning: false,
    portStillAnswering: false,
    easPlatform: lock.easPlatform,
    reason: null,
    detail: null,
    untracked: false,
    waitedMs: 0,
    followups: [],
    simulators: null,
  };

  // @ref llp/0035-one-device-per-worktree.rfc.md §Preserved sessions — nothing is signalled.
  if (lock.phase === 'finishing') {
    base.stopped = true;
    base.processStillRunning = isProcessAlive(lock.pid);
    base.portStillAnswering = !(await isLockPortFreeAsync(lock));
    base.waitedMs = Date.now() - startedAt;
    return { report: base, finishing: true };
  }

  // An undelivered signal is not a failure to stop: `ESRCH` means the process is already gone.
  // The wait below decides.
  const sent = await signalProcessAsync(lock.pid, options.signal);
  base.signal = sent.delivered ? options.signal : null;
  debugEvent('stop_signalled', {
    pid: lock.pid,
    signal: options.signal,
    ok: sent.delivered,
    error: sent.error ?? null,
  });

  const outcome = await waitForStopAsync(lock, options.timeoutMs);
  base.waitedMs = Date.now() - startedAt;
  base.processStillRunning = !outcome.processGone;
  base.portStillAnswering = !outcome.portFree;
  debugEvent('stop_outcome', outcome);

  // The port does not decide: it is not the process that was signalled.
  if (outcome.processGone && outcome.lockGone) {
    base.stopped = true;
    // @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization — a Windows stop skips the holder's cleanup.
    clearDevRunRecord(lock.projectRoot, lock.pid);
    return { report: base, finishing: false };
  }
  // @ref llp/0035-one-device-per-worktree.rfc.md §Preserved sessions
  if (outcome.finishing) {
    base.stopped = true;
    return { report: base, finishing: true };
  }

  base.reason = 'still-running';
  base.detail = !outcome.processGone
    ? sent.delivered
      ? `${options.signal} was sent to ${lock.pid}, and that process was still running ${options.timeoutMs}ms later`
      : `${options.signal} could not be delivered to ${lock.pid} (${sent.error ?? 'no reason given'}), and that process is still running`
    : `pid ${lock.pid} is gone, but this project's dev-server lock is still answering, so something else is holding it`;
  return { report: base, finishing: false };
}

function unlockedReport(port: number | null, startedAt: number): DevStopResultJson {
  return {
    stopped: false,
    pid: null,
    port,
    url: null,
    lockHeld: false,
    signal: null,
    forced: false,
    forceRefusedBy: null,
    processStillRunning: null,
    easPlatform: null,
    portStillAnswering: null,
    reason: 'not-running',
    detail: 'no dev-server lock answered for this project, and nothing was listening for it',
    untracked: false,
    waitedMs: Date.now() - startedAt,
    followups: [],
    simulators: null,
  };
}

/**
 * Stop the dev server that a killed run of this project left on the target port; null for none.
 *
 * @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization
 */
async function stopEndedRunServerAsync(
  projectRoot: string,
  options: DevStopOptions,
  startedAt: number
): Promise<DevStopResultJson | null> {
  const untracked = await claimEndedRunAsync(projectRoot);
  if (untracked == null || !servesPortOf(untracked, options.port ?? null)) return null;
  return {
    ...unlockedReport(untracked.port, startedAt),
    pid: untracked.listener.pid,
    url: untracked.url,
    untracked: true,
    ...(await stopUntrackedDevServerAsync(projectRoot, untracked, options, startedAt)),
  };
}

/**
 * No lock answered for the target. A dev server a killed run of this project left is stopped; any
 * other listener is only reported, unless `--force` proves it.
 *
 * @param elsewhereLock this project's lock on another port than `--port`. Reported, never signalled.
 */
async function stopUnlockedDevServerAsync(
  projectRoot: string,
  options: DevStopOptions,
  startedAt: number,
  elsewhereLock: DevRunInfo | null = null
): Promise<DevStopResultJson> {
  const port = options.port ?? null;
  const orphan = await stopEndedRunServerAsync(projectRoot, options, startedAt);
  if (orphan) return orphan;
  const base = unlockedReport(port, startedAt);
  if (port == null) {
    base.detail =
      'no dev-server lock answered for this project, and no dev server a killed run of this project left was found. Pass --port to inspect a specific port';
    return base;
  }

  const listener = await findPortListenerAsync(port);
  const isDevServer = await isExpoDevServerAsync(port);
  base.pid = listener?.pid ?? null;
  base.url = isDevServer ? `http://127.0.0.1:${port}` : null;

  // A null listener is a quiet port or an unnamed holder; only the bind tells them apart.
  const inUse = isDevServer || listener != null || (await isPortInUseAsync(port));
  base.portStillAnswering = inUse;
  base.processStillRunning = listener ? isProcessAlive(listener.pid) : inUse ? null : false;

  if (!inUse) {
    base.detail = `no dev-server lock answered for this project, and nothing is listening on port ${port}${lockElsewhereClause(elsewhereLock)}`;
    base.waitedMs = Date.now() - startedAt;
    return base;
  }

  // @ref llp/0005 §Stopping the app — both proofs, or nothing is killed.
  if (options.force && isDevServer && listener != null && looksLikeDevServerProcess(listener)) {
    // `forced` follows the pid: a port that still answers after it is gone is a second listener.
    const outcome = await signalAndWaitAsync(listener.pid, port, options, startedAt);
    return { ...base, ...outcome, forced: outcome.stopped };
  }

  base.reason = 'foreign-dev-server';
  // The port proof comes first: a port that is not a dev server settles it whatever the process is.
  base.forceRefusedBy = options.force
    ? !isDevServer
      ? 'not-a-dev-server'
      : listener == null
        ? 'unnamed-process'
        : 'foreign-process'
    : null;
  // A dev server this CLI did not start and a non-dev-server get different sentences: only the
  // first is one `--force` could stop.
  base.detail = isDevServer
    ? [
        `port ${port} is answering as an Expo dev server`,
        listener != null
          ? `run by pid ${listener.pid} (${listener.command})`
          : 'run by a process this machine would not name',
        `and no lock answers for it, so this project's ownership could not be verified`,
      ].join(' ') + lockElsewhereClause(elsewhereLock)
    : `no Expo dev server answered on port ${port}; ` +
      (listener != null
        ? `pid ${listener.pid} (${listener.command}) is listening and is not one`
        : `something is listening and is not one — this machine would not name the process holding the port`) +
      lockElsewhereClause(elsewhereLock);
  base.waitedMs = Date.now() - startedAt;
  return base;
}

/** Names this project's dev run when it is not on the port of `--port`. */
function lockElsewhereClause(lock: DevRunInfo | null): string {
  if (lock == null) return '';
  return lock.phase === 'planning'
    ? `. This project's own dev run (pid ${lock.pid}) is starting and has no port yet — it was not signalled; "${PROGRAM_PREFIX} dev:stop" with no --port stops it`
    : `. This project's own dev-server lock is on port ${lock.port} (pid ${lock.pid}), which is not the port this run named — nothing there was signalled`;
}

/**
 * Poll until the signalled process and the lock have both gone, the lock says `finishing`, or the
 * budget runs out. The port never gates the answer (llp/0005 §Stopping the app). The lock does:
 * while it answers for the run, other commands still point at a dev server here.
 * @ref llp/0035-one-device-per-worktree.rfc.md §Preserved sessions
 */
async function waitForStopAsync(
  lock: DevRunInfo,
  timeoutMs: number
): Promise<{ processGone: boolean; lockGone: boolean; portFree: boolean; finishing: boolean }> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const [probe, portFree] = await Promise.all([
      probeDevServerLockAsync(lockAddressFor(lock.projectRoot).address),
      isLockPortFreeAsync(lock),
    ]);
    const current = probe.status === 'named' ? probe.info : null;
    const processGone = !isProcessAlive(lock.pid);
    // @ref llp/0004-smart-start-and-project-state.rfc.md §Dev-server lock — a run that plans.
    // Once the run that held the lock is gone, a holder that names no dev server is another run.
    const lockGone = probe.status === 'gone' || (processGone && probe.status !== 'named');
    const atDeadline = Date.now() + POLL_INTERVAL_MS >= deadline;
    const finishing = current?.pid === lock.pid && current.phase === 'finishing';
    const outcome = { processGone, lockGone, portFree, finishing };
    if ((processGone && lockGone) || finishing || atDeadline) {
      return outcome;
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
}

/**
 * Wait until the finishing run of `lock` says its EAS open returned, or lets go of its lock.
 * A holder that accepts the connection and stays silent still holds the lock, while that run lives.
 * @ref llp/0035-one-device-per-worktree.rfc.md §Preserved sessions
 *
 * @returns false when the start still runs at the deadline.
 */
async function waitForEasOpenAsync(lock: DevServerLockInfo): Promise<boolean> {
  const deadline = Math.min(
    Date.parse(lock.startedAt) + EAS_TUNNEL_WAIT_MS + EAS_SESSION_START_TIMEOUT_MS,
    Date.now() + env.AGENT_CLI_EAS_SESSION_WAIT_MS
  );
  const { address } = lockAddressFor(lock.projectRoot);
  let announced = false;
  for (;;) {
    const probe = await probeDevServerLockAsync(address);
    const done =
      probe.status === 'named'
        ? probe.info.pid !== lock.pid || probe.info.easOpenFinished
        : probe.status === 'gone' || !isProcessAlive(lock.pid);
    if (done) {
      return true;
    }
    if (Date.now() + POLL_INTERVAL_MS >= deadline) return false;
    if (!announced) {
      announced = true;
      Log.progress(
        `Waiting up to ${Math.round((deadline - Date.now()) / 1000)} s for pid ${lock.pid} to finish its EAS Simulator session start, so this stop finds the session.`
      );
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
}

/** A run that plans has no port to answer. */
async function isLockPortFreeAsync({ port }: DevRunInfo): Promise<boolean> {
  return port == null || (await isPortFreeAsync(port));
}

function sessionPendingExplanation(report: DevStopResultJson): string {
  return [
    chalk.red(
      `The EAS Simulator session of pid ${report.pid} is not started yet, so it was not stopped.`
    ),
    `Why: the run's dev server is gone, and the run binds the session its start returns. That start is still running, and the session bills from its start.`,
    `How: run "${PROGRAM_PREFIX} dev:stop --eas" again. It waits for the start again and stops the session.`,
  ].join('\n');
}

/** `--force`'s port proof: the port answers `packager-status:running`. */
export async function isExpoDevServerAsync(port: number): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/status`, {
      signal: AbortSignal.timeout(800),
    });
    return (await response.text()).trim() === PACKAGER_STATUS_READY;
  } catch {
    return false;
  }
}

/**
 * `--force`'s process proof. Both proofs are required: `/status` does not say which pid owns the
 * port, and the pid lookup can race a port that closed and opened again between the two reads.
 */
export function looksLikeDevServerProcess(listener: PortListener): boolean {
  return /\b(node|expo|metro|bun|deno)\b/i.test(listener.command);
}

/** The plan adds `--go` itself, so the saved request says if the user asked for it. */
function wasAskedForExpoGo(run: DevRunInfo | null, request: LastDevRequest | null): boolean {
  const servesExpoGo = run != null && (run.phase === 'planning' || run.expoGo);
  return servesExpoGo && request?.runTarget === 'expo-go';
}

/**
 * @param finishing the stopped `dev --eas` run's lock answers `finishing`: its dev server is gone,
 * and it binds the session its start returns after this report.
 * @param lastPlatform the platform of the last dev run.
 * @param expoGo the run of the stopped dev server asked for `--go`, so the next `dev` keeps it.
 */
export function buildFollowUps(
  report: DevStopResultJson,
  finishing = false,
  lastPlatform: PlanPlatform = hostPlatform(),
  expoGo = false
): FollowUp[] {
  const cloudRows = report.devices?.filter((d) => d.backend === 'cloud') ?? [];
  const kept = keptSessionFollowUp(report, cloudRows, finishing);
  const keptSession = kept ? [kept] : [];
  if (report.stopped) {
    const followups: FollowUp[] = [];
    // First: an agent that reads only "Stopped yes" would start the next dev server into a busy port.
    if (report.portStillAnswering && report.port != null) {
      followups.push({
        id: 'dev-stop-port',
        command: `${PROGRAM_PREFIX} dev:stop --port ${report.port}`,
        why: `Port ${report.port} still answers, and it is not the process that was just stopped. This names what is on it, and stops it without --force only when it is the dev server a killed run of this project left.`,
      });
    }
    // A kept session is reused by the next dev --eas.
    const easPlatform =
      report.easPlatform ??
      report.session?.platform ??
      cloudRows.find((d) => d.platform)?.platform ??
      null;
    followups.push(...keptSession, {
      id: 'dev',
      command: devCommand(
        easPlatform ?? lastPlatform,
        [easPlatform && '--eas', expoGo && '--go'].filter(Boolean).join(' ')
      ),
      why: 'The dev server is stopped, so this is what starts one again when the app is needed.',
    });
    return followups;
  }
  if (report.reason === 'foreign-dev-server') {
    return [
      {
        id: 'status',
        command: `${PROGRAM_PREFIX} status --json`,
        why: 'Reports which dev server this project would talk to, so the one on that port can be told apart from this project’s.',
      },
    ];
  }
  if (report.reason === 'not-running' && report.session?.stopped && report.session.platform) {
    return [
      ...keptSession,
      {
        id: 'dev',
        command: devCommand(report.session.platform, '--eas'),
        why: 'The EAS session is stopped, and no dev-server lock answered for this project. This starts a dev server and a session again when the app is needed.',
      },
    ];
  }
  return keptSession;
}

/** The `dev:stop --eas` follow-up for a session that may still bill, or null. */
function keptSessionFollowUp(
  report: DevStopResultJson,
  cloudRows: ReleasedDevice[],
  finishing: boolean
): FollowUp | null {
  const failedStop =
    report.session?.id && !report.session.stopped
      ? { id: report.session.id, reason: report.session.reason }
      : cloudRows.find((d) => d.released === false);
  if (failedStop)
    return easStopFollowUp(
      `The stop of EAS Simulator session ${failedStop.id} failed${failedStop.reason ? `: ${failedStop.reason.split('\n')[0]}` : ''}. If it still runs, it bills until this ends it.`
    );
  // @ref llp/0035-one-device-per-worktree.rfc.md §Preserved sessions — no binding names the session yet.
  if (finishing && report.session?.id == null)
    return easStopFollowUp(
      `pid ${report.pid} is still starting its EAS Simulator session and binds it to this worktree when the start returns. A session it keeps bills until this ends it.`
    );
  const recorded = cloudRows.find((d) => d.released == null);
  if (recorded)
    return easStopFollowUp(
      recorded.shutDown
        ? `EAS Simulator session ${recorded.id} is stopped, but its record stays. This removes the record when the device registry can be written.`
        : `EAS Simulator session ${recorded.id} is recorded for this worktree and was not checked. If it still runs, it bills until this ends it.`
    );
  return null;
}

function printHumanReport(report: DevStopResultJson, finishing: boolean): void {
  for (const device of report.devices ?? []) {
    Log.log(
      `${device.released ? 'Released' : device.released === false ? 'Could not release' : 'Kept'} ${device.name}${device.reason ? `: ${device.reason}` : '.'}`
    );
  }
  const simulators = simulatorLines(report.simulators);
  if (simulators.length > 0) Log.log(simulators.join('\n'));
  const lines = [
    !report.stopped && report.reason === 'not-running'
      ? // Only a port found quiet shows that nothing runs; with no port, the line says what was checked.
        chalk.dim(
          report.portStillAnswering === false
            ? 'Dev server not running'
            : `No dev-server lock answered, and no dev server a killed run left was found · pass --port to check a port`
        )
      : chalk`{bold Stopped} ${report.stopped ? chalk.green('yes') : chalk.red('no')}${
          report.forced ? chalk.dim(' · forced') : ''
        }`,
  ];
  if (report.session) {
    lines.push(
      report.session.id == null
        ? chalk`{bold Session} ${chalk.dim(report.session.reason ? `none known · ${report.session.reason}` : 'none in progress for this project')}`
        : chalk`{bold Session} ${report.session.id}${
            report.session.stopped
              ? chalk.dim(' · stopped')
              : chalk.red(` · still running — ${report.session.reason ?? 'no reason given'}`)
          }`
    );
  }
  if (report.pid != null) {
    lines.push(
      chalk`{bold Process} ${report.pid}${report.signal ? chalk.dim(` · sent ${report.signal}`) : chalk.dim(' · not signalled')}`
    );
  }
  if (report.url != null || report.port != null) {
    lines.push(
      chalk`{bold Dev server} ${report.url ?? `port ${report.port}`}${chalk.dim(
        report.lockHeld ? ' · via lock' : ' · no lock answered'
      )}`
    );
  }
  if (report.stopped && report.portStillAnswering && report.port != null) {
    lines.push(
      chalk`{bold Port} ${report.port}${chalk.dim(' · still answering, by something else')}`
    );
    lines.push(
      chalk.dim(
        ` The process this command signalled is gone. Another listener has that port number — a second project's dev server, or one on the other IP stack, since this check is over 127.0.0.1 and a listener on ::1 is a different socket.`
      )
    );
  }
  if (report.stopped && report.untracked) {
    lines.push(
      chalk.dim(` This project's dev server had no lock: the run that started it was killed.`)
    );
  }
  if (finishing && report.pid != null) {
    lines.push(
      chalk.dim(
        ` pid ${report.pid} has no dev server any more, and is finishing its EAS session start (it can take minutes). It exits by itself.`
      )
    );
  }
  if (report.detail != null) {
    lines.push(chalk.dim(` ${report.detail}`));
  }
  lines.push(chalk`{bold Took} ${report.waitedMs}ms`);
  Log.log(lines.join('\n'));
}

function explainFailure(report: DevStopResultJson, options: DevStopOptions): string {
  if (report.reason === 'foreign-dev-server') {
    // `url` is set here exactly when the port answered as a dev server: only then can `--force` help.
    const answeredAsDevServer = report.url != null;
    return [
      chalk.red(
        answeredAsDevServer
          ? `The dev server on port ${report.port} was not stopped.`
          : `Nothing was stopped on port ${report.port}.`
      ),
      answeredAsDevServer
        ? `Why: ${report.detail}. Stopping a process this CLI did not start would be killing something nobody in this command asked about — a second project's dev server on that port is the ordinary case.`
        : `Why: ${report.detail}. This command stops Expo dev servers, so it will not signal a process that has not shown it is one.`,
      report.forceRefusedBy
        ? forceRefusedHow(report, report.forceRefusedBy)
        : answeredAsDevServer
          ? `How: stop it where it was started, or run this command again with --force, which stops it only when the port answers as an Expo dev server ${report.pid != null ? `and pid ${report.pid} looks like one` : 'and its process can be identified'}.`
          : `How: stop whatever holds that port where it was started, or name the port your dev server is really on with --port. --force would be declined here for the same reason, and "${PROGRAM_PREFIX} status --json" reports which dev server this project would talk to.`,
    ].join('\n');
  }
  // The pid is gone, so SIGKILL and a longer wait cannot help.
  if (!report.processStillRunning) {
    return [
      chalk.red(`This project's dev-server lock is still answering.`),
      `Why: ${report.detail}. The signal did its job — pid ${report.pid} is gone — so what is left is a second holder of the lock, which is what happens when this project has two dev servers running and only one of them was this one.`,
      `How: run "${PROGRAM_PREFIX} status --json" to see which dev server this project would now talk to, and stop that one where it was started. Nothing here is waiting on a longer --timeout, and --signal SIGKILL has nothing left to signal.`,
    ].join('\n');
  }
  // No signal reached it (another user's process): a longer wait or SIGKILL would not either.
  if (report.signal == null) {
    return [
      chalk.red(`The dev server is still running.`),
      `Why: ${report.detail}.`,
      `How: stop pid ${report.pid} as the user that owns it, then run this command again.`,
    ].join('\n');
  }
  return [
    chalk.red(`The dev server is still running.`),
    `Why: ${report.detail}.`,
    `How: run this command again with a longer --timeout, or with --signal SIGKILL, which the process cannot decline. A dev server that ignores ${options.signal} is usually mid-shutdown rather than stuck.`,
  ].join('\n');
}

/** The `How:` line for a declined `--force`. It never names `--force`, which the caller passed. */
function forceRefusedHow(report: DevStopResultJson, refusal: DevStopForceRefusal): string {
  const port = report.port;
  switch (refusal) {
    case 'not-a-dev-server':
      return `How: --force was passed and declined, because the first of its two proofs did not hold — port ${port} answered, but not with "${PACKAGER_STATUS_READY}", so nothing has shown a Metro dev server is on it. --force never kills a listener on that evidence. Stop whatever is on the port where it was started, or name the right port with --port.`;
    case 'unnamed-process':
      return `How: --force was passed and declined, because the second of its two proofs did not hold — the port answers as an Expo dev server, and this machine named no process holding it, so there is no pid to signal. Run "lsof -ti tcp:${port}" yourself to see whether your user owns it; a listener owned by another user is not visible here.`;
    case 'foreign-process':
      return `How: --force was passed and declined, because the second of its two proofs did not hold — the program pid ${report.pid} runs, named above, is not one that runs a dev server, so the pid on the port and the dev server answering on it disagree. That usually means something in front of a dev server elsewhere: stop it where it was started, or point this command at the real port with --port.`;
  }
}
