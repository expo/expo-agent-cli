// @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization — how a detached start fails.
// A run that ended with an error gives its own (`./runError`). The errors here are for a run that
// left none: it was killed, it crashed, or it still runs.

import type { DevRunInfo, DevServerLockInfo } from '../devLock';
import { EXIT_OUTCOME_FAILED, EXIT_OUTCOME_TIMEOUT } from '../exitCodes';
import { foregroundDevCommand, rerunDevCommand } from '../plan/rerun';
import type { PlanPlatform } from '../plan/types';
import { PROGRAM_PREFIX } from '../programName';
import { probeBundlerAsync } from '../runtime/bundlerStatus';
import { wrapUntrustedAppOutput } from '../runtime/untrusted';
import type { BundlerReadyResult } from '../runtime/waitReady';
import { CommandError } from '../utils/errors';
import { detachEas, easKeptSentence, easStopSentence, type DetachEas } from './detachReport';
import { detachedLogPath, readLogFileSync, runLogFileSync } from './logFile';
import type { DevOptions } from './resolveOptions';
import { readRunErrorSync } from './runError';
import { RUN_PHASE } from './runPhase';

export type ChildExit = { code: number | null; signal: NodeJS.Signals | null };

/** The run that a detached start waits on: its own child, or a run that was there. */
export interface WatchedRun {
  /** Null for a child that did not spawn. */
  pid: number | null;
  /** A time at which the run existed: an error that is older belongs to another process. */
  since: number;
  hasExited(): boolean;
  /** Aborts when an own child exits, before a pid probe notices. */
  signal?: AbortSignal;
  /** Null while the run lives, and for a run that is no child of this process. */
  readonly exit: ChildExit | null;
  /** The file an own child writes to, before its run makes that file the project's log. */
  ownLog: string | null;
}

export async function isOwnBundlerAnsweringAsync(
  projectRoot: string,
  url: string
): Promise<boolean> {
  const probe = await probeBundlerAsync(url, { projectRoot });
  return probe.answering && probe.projectRootMatched !== false;
}

/** A dev server stops answering before its run ends, and the run leaves its error at its end. */
const RUN_END_WAIT_MS = 2_000;

/** @returns whether the run ended within `timeoutMs`. */
export async function waitForRunEndAsync(run: WatchedRun, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!run.hasExited() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return run.hasExited();
}

/**
 * The error of a run that has no dev server to report: the one that the run ended with, else how
 * the run went. `last` is its last answer on the lock, or null for a run that never answered.
 * `answered`: its bundler answered this command. A lock that says `serving` is no proof of that.
 */
export async function runGoneErrorAsync(
  projectRoot: string,
  options: DevOptions,
  run: WatchedRun,
  { last, answered, startedAt }: { last: DevRunInfo | null; answered: boolean; startedAt: number }
): Promise<CommandError> {
  const ended = await waitForRunEndAsync(run, RUN_END_WAIT_MS);
  // The project's log can be the log of another run as soon as this run ends.
  const logFile =
    ended && run.ownLog ? run.ownLog : (runLogFileSync(projectRoot, run.pid) ?? run.ownLog);
  const eas = detachEas(projectRoot, options);
  const own =
    ended && run.pid != null
      ? readRunErrorSync(projectRoot, { pid: run.pid, since: run.since })
      : null;
  if (own) {
    if (eas?.sessionId && !own.message.includes(eas.sessionId)) {
      own.message += `\n${easKeptSentence(eas)}`;
    }
    if (logFile) own.message += `\nLog: ${logFile}${readBy(projectRoot, logFile)}`;
    return own;
  }
  if (last?.phase === 'finishing') return lostDevServerError(last, detachedLogPath(projectRoot));
  if (last?.phase === 'building' && ended) return buildEndedError(last, run.exit, logFile);
  if (last?.phase === 'serving' && (answered || run.ownLog == null)) {
    return serverGoneError(ended ? 'exited' : 'not-answering', last, {
      logFile,
      exit: run.exit,
      platform: options.platform,
      eas,
    });
  }
  return notStartedError(run, { ended, waitedMs: Date.now() - startedAt, options, logFile, eas });
}

/** `dev:logs` reads the project's log only. */
function readBy(projectRoot: string, logFile: string): string {
  return logFile === detachedLogPath(projectRoot)
    ? ` (read it with "${PROGRAM_PREFIX} dev:logs")`
    : '';
}

function readOutput(logFile: string | null): string {
  return logFile
    ? `read what it printed with "${PROGRAM_PREFIX} dev:logs" (the file is ${logFile})`
    : 'read what it printed in the terminal it ran in';
}

function howItExited(exit: ChildExit | null): string {
  if (exit?.signal) return ` on ${exit.signal}`;
  return exit?.code != null ? ` with code ${exit.code}` : '';
}

/** For a run that left no error of its own. */
const WHY_RUN_GONE =
  'Why: this command reports a dev server only while its process runs, and that process is gone with no error of its own. It was stopped, or it crashed.';

function serverGoneError(
  gone: 'exited' | 'not-answering',
  lock: DevServerLockInfo,
  {
    logFile,
    exit,
    platform,
    eas,
  }: {
    logFile: string | null;
    exit: ChildExit | null;
    platform: PlanPlatform;
    eas: DetachEas | null;
  }
): CommandError {
  const dev = `${PROGRAM_PREFIX} dev --${platform}${eas ? ' --eas' : ''}`;
  const error = new CommandError(
    gone === 'exited' ? 'DEV_DETACH_DIED' : 'DEV_DETACH_NOT_ANSWERING',
    [
      gone === 'exited'
        ? `The dev server is not running any more: the process holding its lock (pid ${lock.pid}) exited${howItExited(exit)} before this command could report it.`
        : `The dev server on ${lock.url} stopped answering before this command could report it.`,
      gone === 'exited'
        ? WHY_RUN_GONE
        : `Why: a detached run is two processes, and only this one is being read. The bundler answered while the other one was starting, and it is not there now — so "ready" would be a claim about a moment that has passed.`,
      `How: ${readOutput(logFile)}, fix what it names, and start it again with "${dev} --detach --wait-ready". Running "${dev}" in this terminal shows the same start in the foreground, which is the quickest way to watch it fail.${eas ? ` ${easKeptSentence(eas)}` : ''}${logTail(logFile)}`,
    ].join('\n')
  );
  error.exitCode = EXIT_OUTCOME_FAILED;
  error.suggestedCommand = `${PROGRAM_PREFIX} dev:logs`;
  return error;
}

const FAILURE_LOG_LINES = 20;

/**
 * Fence output from Metro, Expo CLI, and the app.
 *
 * @ref llp/0008-guardrails.rfc.md §Untrusted-content marking
 */
function logTail(logFile: string | null): string {
  const read = logFile ? readLogFileSync(logFile, FAILURE_LOG_LINES) : null;
  return read?.lines.length
    ? `\n\nWhat the dev server printed:\n${wrapUntrustedAppOutput(read.lines.join('\n'))}`
    : '';
}

function lostDevServerError(lock: DevServerLockInfo, logFile: string): CommandError {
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
 * The error for a run that still plans or builds at the end of the wait. The run goes on.
 *
 * @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization
 */
export function stillStartingError(
  run: Exclude<DevRunInfo, { phase: 'serving' | 'finishing' }>,
  options: DevOptions,
  waitedMs: number,
  rerunFollows: boolean
): CommandError {
  const planning = run.phase === 'planning';
  const logFile = runLogFileSync(run.projectRoot, run.pid);
  const rerun = rerunDevCommand(options.platform, options.callerArgv);
  const look = `${PROGRAM_PREFIX} ${logFile ? 'dev:logs' : 'status'}`;
  const shows = `"${look}" shows ${logFile ? 'its output' : 'what it does'}. "${PROGRAM_PREFIX} dev:stop" stops the run.`;
  const doing = !planning
    ? 'building'
    : run.planningStep === 'device'
      ? 'getting its device ready'
      : 'reading the project';
  const error = new CommandError(
    planning ? 'DEV_DETACH_STILL_PLANNING' : 'DEV_DETACH_STILL_BUILDING',
    [
      `This project's dev run (pid ${run.pid}) is still ${doing} after ${Math.round(waitedMs / 1000)} s, so its dev server is not up yet.`,
      planning
        ? `Why: a run picks the port of its dev server after it has read the project and has a device. The run keeps going.`
        : `Why: its plan builds before it serves, and its lock says that it builds. The run keeps going and starts the dev server on ${run.url} when the build ends. The --timeout of "dev --detach --wait-ready" sets how long that command waits for a build.`,
      rerunFollows
        ? `How: run "${rerun}" again. While this run ${planning ? 'starts' : 'builds'}, that command follows it and starts no second one. ${shows}`
        : `How: ${shows}`,
    ].join('\n')
  );
  error.exitCode = EXIT_OUTCOME_TIMEOUT;
  error.data = { pid: run.pid, url: run.url, logFile, waitedMs };
  error.suggestedCommand = rerunFollows ? rerun : look;
  return error;
}

/** The error for a run that ended in its build, and left no error of its own. */
function buildEndedError(
  last: DevServerLockInfo,
  exit: ChildExit | null,
  logFile: string | null
): CommandError {
  const error = new CommandError(
    'DEV_DETACH_FAILED',
    [
      `The dev run (pid ${last.pid}) ended during its build${howItExited(exit)}, so no dev server started.`,
      `Why: its lock said that it was building, and the run is gone with no error of its own. It was stopped, or it crashed.`,
      `How: ${readOutput(logFile)}, then run the same command again.${logTail(logFile)}`,
    ].join('\n')
  );
  error.data = { pid: last.pid, exitCode: exit?.code ?? null, logFile };
  error.suggestedCommand = `${PROGRAM_PREFIX} dev:logs`;
  return error;
}

/** The error for a child whose bundler never answered this command, and that left no error. */
function notStartedError(
  { pid, exit }: WatchedRun,
  {
    ended,
    waitedMs,
    options,
    logFile,
    eas,
  }: {
    ended: boolean;
    waitedMs: number;
    options: DevOptions;
    logFile: string | null;
    eas: DetachEas | null;
  }
): CommandError {
  const foreground = foregroundDevCommand(options.platform, options.callerArgv);
  const pidText = pid == null ? '' : ` (pid ${pid})`;
  const error = new CommandError(
    'DEV_DETACH_FAILED',
    [
      ...(ended
        ? [
            `The detached dev server ended during its start: its process${pidText} exited${howItExited(exit)}.`,
            WHY_RUN_GONE,
          ]
        : [
            `The detached dev server did not start${pidText}.`,
            `Why: a dev run names its dev server on this project's lock, and this run still goes on ${waitedMs}ms later and names none. Without that lock nothing can find the dev server, so reporting one here would name a server no other command could reach.`,
          ]),
      `How: ${logFile ? `read what it printed in ${logFile}, or ` : ''}run "${foreground}" in this terminal to watch the same start happen in the foreground.${eas ? ` ${easKeptSentence(eas)}` : ''}${logTail(logFile)}`,
    ].join('\n')
  );
  // Not `dev:logs`: it reads the project's log, which can be the log of another run by now.
  error.suggestedCommand = foreground;
  return error;
}

/**
 * An answer from another project means the wait was probing the wrong listener. A longer
 * wait on the same listener cannot help. A spent `--timeout` exits as a timeout.
 */
export function notReadyError(
  options: DevOptions,
  lock: DevServerLockInfo,
  result: BundlerReadyResult
): CommandError {
  const logFile = detachedLogPath(lock.projectRoot);
  const eas = detachEas(lock.projectRoot, options);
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
  if (options.timeoutMs != null && result.timedOut) error.exitCode = EXIT_OUTCOME_TIMEOUT;
  return error;
}
