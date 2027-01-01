import fs from 'fs';

import type { DevServerLockInfo } from '../devLock';
import { EXIT_OUTCOME_FAILED, EXIT_OUTCOME_TIMEOUT } from '../exitCodes';
import { needsHumanErrorFrom, needsHumanOf } from '../needsHuman/error';
import { findNeedsHumanScenario } from '../needsHuman/registry';
import { rerunDevCommand } from '../plan/rerun';
import type { PlanPlatform } from '../plan/types';
import { PROGRAM_PREFIX } from '../programName';
import { probeBundlerAsync } from '../runtime/bundlerStatus';
import { wrapUntrustedAppOutput } from '../runtime/untrusted';
import type { BundlerReadyResult } from '../runtime/waitReady';
import { CommandError } from '../utils/errors';
import {
  isRelayedDeviceCode,
  isSharedBuildOutcome,
  parseDetachedChildVerdict,
  VERDICT_LOG_LINES,
  type DetachedChildVerdict,
} from './childVerdict';
import { easKeptSentence, easStopSentence, type DetachEas } from './detachReport';
import { detachedLogPath, readLogFileSync } from './logFile';
import type { DevOptions } from './resolveOptions';
import { RUN_PHASE } from './runPhase';

/**
 * Time to catch an app-open failure after the bundler starts answering. Expo CLI has no
 * app-open success signal, so a later failure can still land after the deadline.
 *
 * @ref llp/0021-honest-reports.rfc.md §The rules
 */
export const OPEN_PLATFORM_GRACE_MS = 1500;

const OPEN_PLATFORM_POLL_MS = 100;

export async function isOwnBundlerAnsweringAsync(
  projectRoot: string,
  url: string
): Promise<boolean> {
  const probe = await probeBundlerAsync(url, { projectRoot });
  return probe.answering && probe.projectRootMatched !== false;
}

/**
 * The app open can fail after the dev server starts, even without `--wait-ready`.
 * An explicit readiness failure needs no grace.
 *
 * @ref llp/0021-honest-reports.rfc.md §The rules
 */
export function needsOpenPlatformGrace({
  ready,
  opensPlatform,
}: {
  ready: boolean | null;
  opensPlatform: boolean;
}): boolean {
  return ready !== false && opensPlatform;
}

type GraceState =
  | { status: 'watching'; failure: null; verdict: DetachedChildVerdict | null }
  | {
      status: 'failed';
      failure: Exclude<DetachFailureKind, 'needs-human'>;
      verdict: DetachedChildVerdict | null;
    }
  | { status: 'handoff'; failure: 'needs-human'; verdict: DetachedChildVerdict };

/** A failure stays failed; only the child's handoff can supersede the first failure. */
function observeGrace(state: GraceState, check: DetachCheck): GraceState {
  if (state.status === 'handoff') return state;
  if (check.verdict?.scenario != null) {
    return { status: 'handoff', failure: 'needs-human', verdict: check.verdict };
  }
  if (state.status === 'failed') return { ...state, verdict: check.verdict };
  if (check.exited || check.statusAnswering === false) {
    return {
      status: 'failed',
      failure: check.exited ? 'child-exited' : 'not-answering',
      verdict: check.verdict,
    };
  }
  return { status: 'watching', failure: null, verdict: check.verdict };
}

/**
 * Keep the first failure, but keep polling for a needs-human verdict. The bundler can stop
 * answering before its wrapper finishes writing the handoff.
 */
export async function watchOpenPlatformGraceAsync(
  projectRoot: string,
  url: string,
  {
    logFile,
    hasExited,
    budgetMs,
    watchStatus,
  }: {
    /** The log the child writes its verdict in. */
    logFile: string;
    hasExited: () => boolean;
    budgetMs: number;
    /** Only probe status when the run already established readiness. */
    watchStatus: boolean;
  }
): Promise<{ failure: DetachFailureKind | null; verdict: DetachedChildVerdict | null }> {
  const deadline = Date.now() + budgetMs;
  let state: GraceState = {
    status: 'watching',
    failure: null,
    verdict: readChildVerdictSync(logFile),
  };
  while (Date.now() < deadline) {
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(OPEN_PLATFORM_POLL_MS, deadline - Date.now()))
    );
    const statusAnswering = watchStatus ? await isOwnBundlerAnsweringAsync(projectRoot, url) : null;
    const verdict = readChildVerdictSync(logFile);
    state = observeGrace(state, {
      exited: hasExited(),
      verdict,
      statusAnswering,
    });
    if (state.status === 'handoff') return state;
  }

  return state;
}

const VERDICT_WAIT_MS = 2_000;

/**
 * A failure line can reach disk before its handoff or exit code. Wait for either of those
 * or the deadline, then return the last readable verdict.
 */
export async function waitForChildVerdictAsync(
  logFile: string,
  since?: number
): Promise<DetachedChildVerdict | null> {
  let verdict = readChildVerdictSync(logFile, since);
  const deadline = Date.now() + VERDICT_WAIT_MS;
  // The code row is the last line `reportCmdError` writes, so a verdict with one is complete.
  while (verdict?.scenario == null && verdict?.code == null && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, OPEN_PLATFORM_POLL_MS));
    verdict = readChildVerdictSync(logFile, since) ?? verdict;
  }
  return verdict;
}

/**
 * A device refusal the child raised, rebuilt as the child raised it: code, exit and How line.
 *
 * @ref llp/0035-one-device-per-worktree.rfc.md §Output and errors
 */
export function relayedDeviceError(verdict: DetachedChildVerdict | null): CommandError | null {
  return verdict != null && isRelayedDeviceCode(verdict.code)
    ? rebuiltChildError(verdict, verdict.code)
    : null;
}

export function relayedSharedBuildOutcome(
  verdict: DetachedChildVerdict | null
): CommandError | null {
  return verdict && isSharedBuildOutcome(verdict.code) && verdict.exitCode === EXIT_OUTCOME_TIMEOUT
    ? rebuiltChildError(verdict, verdict.code)
    : null;
}

/**
 * A spawned child's device, named-port or lock refusal. Only a spawn reads it, so an earlier
 * run's log never names this one.
 */
export function relayedSpawnRefusal(
  verdict: DetachedChildVerdict | null,
  namedPort: number | null,
  logFile: string
): CommandError | null {
  if (
    namedPort != null &&
    verdict?.code === 'PORT_IN_USE' &&
    verdict.exitCode === EXIT_OUTCOME_FAILED
  ) {
    const error = rebuiltChildError(verdict, verdict.code);
    error.message += `\nLog: ${logFile}`;
    return error;
  }
  return verdict?.code === 'DEV_SERVER_RUNNING' || verdict?.code === 'DEV_LOCK_HELD'
    ? rebuiltChildError(verdict, verdict.code)
    : relayedDeviceError(verdict);
}

function rebuiltChildError(verdict: DetachedChildVerdict, code: string): CommandError {
  const error = new CommandError(code, verdict.message.replace(/^[A-Za-z]*Error: /, ''));
  error.exitCode = verdict.exitCode ?? EXIT_OUTCOME_FAILED;
  if (verdict.data) {
    error.data = verdict.data;
  }
  if (verdict.suggestedCommand) {
    error.suggestedCommand = verdict.suggestedCommand;
  }
  return error;
}

/**
 * Let the child's handoff or exit explain a failed readiness wait. Missing status alone
 * can mean a cold build is still in progress.
 *
 * @ref llp/0021-honest-reports.rfc.md §The rules
 */
export async function waitFailureAsync(
  logFile: string,
  exited: boolean,
  since?: number
): Promise<{ failure: DetachFailureKind; verdict: DetachedChildVerdict | null } | null> {
  const verdict = exited
    ? await waitForChildVerdictAsync(logFile, since)
    : readChildVerdictSync(logFile, since);
  const failure = resolveDetachFailure({ exited, verdict, statusAnswering: null });
  return failure ? { failure, verdict } : null;
}

const WHY_PROCESS_GONE =
  'Why: this command reports a dev server only while its process runs, and that process is gone.';

/** Why this command may not report success for a detached run that had come up. */
export type DetachFailureKind =
  /** The child stopped at a step only a person can complete. */
  | 'needs-human'
  /** The child is gone, and its log holds no handoff. */
  | 'child-exited'
  /** The child is alive and its bundler no longer answers `/status`. */
  | 'not-answering';

/** What the checks said just before the report. */
export interface DetachCheck {
  exited: boolean;
  verdict: DetachedChildVerdict | null;
  /**
   * Whether `/status` still answered. Null when readiness was never established: a run without
   * `--wait-ready` claims nothing about the bundler, so a busy bundler is not a failure.
   */
  statusAnswering: boolean | null;
}

export function resolveDetachFailure({
  exited,
  verdict,
  statusAnswering,
}: DetachCheck): DetachFailureKind | null {
  // Only a process on its way out writes the handoff, so it is conclusive before the exit is seen.
  if (verdict?.scenario != null) {
    return 'needs-human';
  }
  if (exited) {
    return 'child-exited';
  }
  if (statusAnswering === false) {
    return 'not-answering';
  }
  return null;
}

/** The verdict in `logFile`: a spawned child's own log, or the project's log for a run it follows. */
export function readChildVerdictSync(logFile: string, since?: number): DetachedChildVerdict | null {
  // A reused foreground server can have an earlier detached run's log beside it. Keep this
  // freshness rule the same as resolveDevServerReach's, and recheck it on each read.
  if (since != null) {
    try {
      if (fs.statSync(logFile).mtimeMs < since) return null;
    } catch {
      return null;
    }
  }
  const read = readLogFileSync(logFile, VERDICT_LOG_LINES);
  return read == null ? null : parseDetachedChildVerdict(read.lines);
}

/** The child stopped at a step that only a person can complete, and said so in its log. */
export function handoffError(
  verdict: DetachedChildVerdict,
  scenarioId: string,
  logFile: string
): CommandError {
  const scenario = findNeedsHumanScenario(scenarioId);
  const message = [
    `The detached dev server stopped at a step only a person can complete, so there is no dev server.`,
    `Why: the run was started in a process of its own, and that process ran its plan and stopped. This is its own report of why, from ${logFile}:`,
    wrapUntrustedAppOutput(verdict.message),
  ].join('\n');
  return scenario
    ? needsHumanErrorFrom(needsHumanOf(scenario, { detectedBy: 'detached-child-log' }), {
        message,
        code: 'DEV_DETACH_NEEDS_HUMAN',
      })
    : new CommandError('DEV_DETACH_NEEDS_HUMAN', message);
}

export function detachFailureError(
  kind: DetachFailureKind,
  {
    lock,
    logFile,
    verdict,
    childExit,
    platform,
    eas,
  }: {
    lock: DevServerLockInfo;
    logFile: string;
    verdict: DetachedChildVerdict | null;
    childExit: ChildExit | null;
    platform: PlanPlatform;
    eas: DetachEas | null;
  }
): CommandError {
  const relayed = relayedDeviceError(verdict);
  if (relayed) {
    return relayed;
  }
  if (kind === 'needs-human' && verdict?.scenario != null) {
    return handoffError(verdict, verdict.scenario, logFile);
  }

  const easFlag = eas ? ' --eas' : '';
  const error = new CommandError(
    kind === 'child-exited' ? 'DEV_DETACH_DIED' : 'DEV_DETACH_NOT_ANSWERING',
    [
      kind === 'child-exited'
        ? `The dev server is not running any more: the process holding its lock (pid ${lock.pid}) exited${exitText(childExit)} before this command could report it.`
        : `The dev server on ${lock.url} stopped answering before this command could report it.`,
      kind === 'child-exited'
        ? WHY_PROCESS_GONE
        : `Why: a detached run is two processes, and only this one is being read. The bundler answered while the other one was starting, and it is not there now — so "ready" would be a claim about a moment that has passed.`,
      `How: read what it printed with "${PROGRAM_PREFIX} dev:logs" (the file is ${logFile}), fix what it names, and start it again with "${PROGRAM_PREFIX} dev --${platform}${easFlag} --detach --wait-ready". Running "${PROGRAM_PREFIX} dev --${platform}${easFlag}" in this terminal shows the same start in the foreground, which is the quickest way to watch it fail.${eas ? ` ${easKeptSentence(eas)}` : ''}${logTail(logFile)}`,
    ].join('\n')
  );
  error.exitCode = EXIT_OUTCOME_FAILED;
  error.suggestedCommand = `${PROGRAM_PREFIX} dev:logs`;
  return error;
}

export type ChildExit = { code: number | null; signal: NodeJS.Signals | null };

/** ` with code 1`, ` on SIGKILL`, or nothing when only the end of the process is known. */
function exitText(exit: ChildExit | null): string {
  if (exit?.signal) return ` on ${exit.signal}`;
  return exit?.code != null ? ` with code ${exit.code}` : '';
}

const FAILURE_LOG_LINES = 20;

/**
 * Fence output from Metro, Expo CLI, and the app.
 *
 * @ref llp/0008-guardrails.rfc.md §Untrusted-content marking
 */
function logTail(logFile: string): string {
  const read = readLogFileSync(logFile, FAILURE_LOG_LINES);
  return read?.lines.length
    ? `\n\nWhat the dev server printed:\n${wrapUntrustedAppOutput(read.lines.join('\n'))}`
    : '';
}

export function lostDevServerError(lock: DevServerLockInfo, logFile: string): CommandError {
  const row = RUN_PHASE.finishing;
  const error = new CommandError(
    'DEV_DETACH_FAILED',
    [
      `The detached dev server exited, and its run (pid ${lock.pid}) is finishing its EAS session start.`,
      `Why: ${row.why(lock)}`,
      `How: run "${row.command}". ${row.does} What the run printed is in ${logFile}.`,
    ].join('\n')
  );
  error.suggestedCommand = row.command;
  return error;
}

/**
 * The error for a detached run whose lock still says `building` when the wait ends.
 *
 * @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization
 */
export function stillBuildingOnLockError(
  lock: DevServerLockInfo,
  options: DevOptions,
  waitedMs: number,
  rerunFollows: boolean
): CommandError {
  const logFile = detachedLogPath(lock.projectRoot);
  const rerun = rerunDevCommand(options.platform, options.callerArgv);
  const logs = `${PROGRAM_PREFIX} dev:logs`;
  const how = rerunFollows
    ? `How: run "${rerun}" again. While this run builds, that command follows it and starts no second one. "${logs}" shows the build of a detached run. "${PROGRAM_PREFIX} dev:stop" stops the run.`
    : `How: "${logs}" shows the build of a detached run. "${PROGRAM_PREFIX} dev:stop" stops the run.`;
  const error = new CommandError(
    'DEV_DETACH_STILL_BUILDING',
    [
      `This project's dev run (pid ${lock.pid}) is still building after ${Math.round(waitedMs / 1000)} s, so its dev server is not up yet.`,
      `Why: its plan builds before it serves, and its lock says that it builds. The run keeps going and starts the dev server on ${lock.url} when the build ends. The --timeout of "dev --detach --wait-ready" sets how long that command waits for a build.`,
      how,
    ].join('\n')
  );
  error.exitCode = EXIT_OUTCOME_TIMEOUT;
  error.data = { pid: lock.pid, url: lock.url, logFile, waitedMs };
  error.suggestedCommand = rerunFollows ? rerun : logs;
  return error;
}

/**
 * The error for a detached run that held a `building` lock and ended before it served.
 *
 * @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization
 */
export function buildEndedError(
  lock: DevServerLockInfo,
  exitCode: number | null,
  logFile = detachedLogPath(lock.projectRoot)
): CommandError {
  const error = new CommandError(
    'DEV_DETACH_FAILED',
    [
      `The detached dev run (pid ${lock.pid}) ended during its build${exitCode == null ? '' : ` with exit code ${exitCode}`}, so no dev server started.`,
      `Why: its lock said that it was building, and the run is gone. A step before its dev server failed or was stopped.`,
      `How: read what it printed in ${logFile} with "${PROGRAM_PREFIX} dev:logs", fix what stopped it, then run the same command again.${logTail(logFile)}`,
    ].join('\n')
  );
  error.data = { pid: lock.pid, exitCode, logFile };
  error.suggestedCommand = `${PROGRAM_PREFIX} dev:logs`;
  return error;
}

/** A child that ended, or published no lock in time, before its bundler answered this command. */
export function notStartedError({
  logFile,
  exited,
  childExit,
  pid,
  waitedMs,
  foreground,
  eas,
}: {
  logFile: string;
  exited: boolean;
  childExit: ChildExit | null;
  pid: number | null;
  waitedMs: number;
  /** The caller's command in the foreground. */
  foreground: string;
  eas: DetachEas | null;
}): CommandError {
  const pidText = pid == null ? '' : ` (pid ${pid})`;
  const error = new CommandError(
    'DEV_DETACH_FAILED',
    [
      ...(exited
        ? [
            `The detached dev server ended during its start: its process${pidText} exited${exitText(childExit)}.`,
            WHY_PROCESS_GONE,
          ]
        : [
            `The detached dev server did not start${pidText}.`,
            `Why: a dev server this CLI starts publishes its port on the project's lock, and it was still running ${waitedMs}ms later without having published one. Without that lock nothing can find the dev server, so reporting one here would name a server no other command could reach.`,
          ]),
      `How: read what it printed in ${logFile}, or run "${foreground}" in this terminal to watch the same start happen in the foreground.${eas ? ` ${easKeptSentence(eas)}` : ''}${logTail(logFile)}`,
    ].join('\n')
  );
  // Not `dev:logs`: it reads the project's log, which can be the log of another run by now.
  error.suggestedCommand = foreground;
  return error;
}

/**
 * An answer from another project means the wait was probing the wrong listener. A longer
 * wait on the same listener cannot help.
 */
export function notReadyError(
  lock: DevServerLockInfo,
  logFile: string,
  result: BundlerReadyResult,
  platform: PlanPlatform | null = null,
  eas: DetachEas | null = null
): CommandError {
  const strangerAnswered = result.projectRootMatched === false;
  const error = new CommandError(
    'DEV_DETACH_NOT_READY',
    [
      `The dev server started on ${lock.url} (pid ${lock.pid}), but --wait-ready gave up before its bundler answered.`,
      `Why: ${result.reason ?? 'GET /status did not answer'}. ${
        strangerAnswered
          ? `That answer came from a dev server serving ${result.reportedProjectRoot}, which is not this project — so the wait was watching somebody else's bundler and this project's may well be ready.`
          : 'The dev server is still running — this is about the wait, not about the server.'
      }`,
      // @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization
      `Note: this CLI reaches the dev server at ${lock.url}, over IPv4. A port number is not one listener — 127.0.0.1:${lock.port} and [::1]:${lock.port} are different sockets, so another process can be answering this port on the other stack while this project's dev server is fine, and neither will have reported a collision. "lsof -nP -iTCP:${lock.port} -sTCP:LISTEN" lists both.`,
      // @ref llp/0005-runtime-loop-tools.rfc.md §Which platform is the caller's to say
      // The machine-readable follow-up must run without a platform flag.
      `How: read ${logFile} with "${PROGRAM_PREFIX} dev:logs", which says what the bundler is doing. "${PROGRAM_PREFIX} smoke --ios", "--android" or "--web" then reports whether this project compiles and runs there. ${eas ? easStopSentence(eas) : `Stop it with "${PROGRAM_PREFIX} dev:stop".`}`,
    ].join('\n')
  );
  error.suggestedCommand = `${PROGRAM_PREFIX} dev:logs`;
  return error;
}
