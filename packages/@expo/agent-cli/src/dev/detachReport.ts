import type { DevServerLockInfo } from '../devLock';
import { liveCloudBindings } from '../deviceBinding/cloud';
import type { BindingSummary } from '../deviceBinding/summary';
import { event as cliEvent } from '../events';
import { followUpsEnabled, reportFollowUps, type FollowUp } from '../followups';
import * as Log from '../log';
import type { PlanPlatform } from '../plan/types';
import { PROGRAM_PREFIX } from '../programName';
import { smokeCommand } from '../smoke/suggest';
import { parseDetachedChildPort } from './childVerdict';
import type { DevAppReport } from './waitForDevApp';
import { readDetachedLogSync, type DetachedLogRead } from './logFile';
import { otherOwnerAsync } from './devPorts';
import { keptForText } from './portCollision';
import { easOpenPlatform, type DevOptions } from './resolveOptions';
import type { OutcomeExitCode } from '../exitCodes';

/** A dev server that is not on the port the caller expected. */
export interface PortMove {
  /** The port the plan moved from, or else the planned port. */
  from: number;
  /** The port the lock names. */
  to: number;
  /** The other worktree that has the port `from`, or null. */
  keptFor: string | null;
}

/**
 * Machine shape of `@expo/agent-cli dev --detach --json`.
 *
 * @ref llp/0006-agent-native-cli-surface.rfc.md §Output contract
 * Every key is always present. Optional facts are null, except an absent log path is empty.
 */
export interface DevDetachResultJson {
  /** Origin the dev server listens on. */
  url: string;
  port: number;
  /** PID of the detached `@expo/agent-cli` process, which `dev:stop` signals. */
  pid: number;
  /** The log path, or an empty string when no log exists. */
  logFile: string;
  /** Whether the bundler answered `/status`, or null when `--wait-ready` was not asked for. */
  ready: boolean | null;
  /** Whether the dev server serves this project, when readiness was checked. */
  projectRootMatched: boolean | null;
  /** Reused an existing run, including a build. Device or session work may still run. */
  alreadyRunning: boolean;
  /**
   * While `building`, {@link url} is where the dev server will listen, not one that answers.
   *
   * @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization
   */
  phase: 'building' | 'serving';
  /** The port the child planned or retried away from, and the port its lock names. */
  portMoved: PortMove | null;
  /**
   * The advertised tunnel origin for a `--tunnel` run, or null. It can come up after the bundler.
   *
   * @see llp/0005-runtime-loop-tools.rfc.md §Where a device reaches the dev server
   */
  tunnelUrl: string | null;
  /** This worktree's device for the platform, or null when the run binds none. */
  device: BindingSummary | null;
  /** The EAS session of a run that opens the app on EAS; `sessionId` is null until bound. */
  eas: { sessionId: string | null } | null;
  /**
   * The app that `--wait-ready` waited for, or null for a run with no app wait.
   *
   * @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization
   */
  app: DevAppReport | null;
  /** How long the whole thing took, in milliseconds. */
  waitedMs: number;
  followups: FollowUp[];
}

/**
 * Whose run a detached `dev` reported. A caller that stops what it started, such as `smoke`, stops
 * only a `started` run: a `followed` one belongs to the command that started it.
 */
export interface DetachedRun {
  code: OutcomeExitCode;
  /** `started`: this call's own child serves. `followed`: a run that already held the lock. */
  run: 'started' | 'followed';
  /** The pid that holds this project's lock. */
  pid: number;
}

/** The plan is printed before the build output, so a tail can miss it. */
export const WHOLE_LOG = Number.MAX_SAFE_INTEGER;

export async function reportDetachedAsync(
  projectRoot: string,
  options: DevOptions,
  {
    lock,
    alreadyRunning,
    ready,
    projectRootMatched,
    startedAt,
    print,
    tunnelUrl,
    device,
    log = readDetachedLogSync(projectRoot, WHOLE_LOG),
    smokePlatform,
    eas,
    app,
  }: {
    lock: DevServerLockInfo;
    app: DevAppReport | null;
    alreadyRunning: boolean;
    /** Set when this run opens the app on EAS; `sessionId` when the command reached a session. */
    eas: DetachEas | null;
    ready: boolean | null;
    projectRootMatched: boolean | null;
    startedAt: number;
    print: boolean;
    tunnelUrl: string | null;
    device: BindingSummary | null;
    /** The platform the `smoke` follow-up names. */
    smokePlatform: PlanPlatform;
    /** Reuse the caller’s full log read to avoid reading compiler output twice. */
    log?: DetachedLogRead | null;
  }
): Promise<DetachedRun> {
  const report: DevDetachResultJson = {
    url: lock.url,
    port: lock.port,
    pid: lock.pid,
    // A reused dev server may have been started attached, and then it has no log.
    logFile: log?.logFile ?? '',
    ready,
    projectRootMatched,
    alreadyRunning,
    phase: lock.phase === 'building' ? 'building' : 'serving',
    portMoved: alreadyRunning ? null : await plannedPortMoveAsync(projectRoot, log, lock),
    tunnelUrl,
    device,
    eas,
    app,
    waitedMs: Date.now() - startedAt,
    followups: [],
  };
  report.followups = followUpsEnabled(options.followups)
    ? detachFollowUps(report, smokePlatform, eas)
    : [];

  cliEvent('dev_detach', {
    url: report.url,
    port: report.port,
    pid: report.pid,
    ready: report.ready,
    alreadyRunning: report.alreadyRunning,
    phase: report.phase,

    portMovedFrom: report.portMoved?.from ?? null,
    tunnelUrl: report.tunnelUrl,
  });

  // Emit the event even without a report: the caller still starts a dev server, and watchers see
  // it only on the event stream.
  if (print) {
    if (options.json) {
      Log.log(JSON.stringify(report, null, 2));
    } else {
      printHumanReport(report, options.platform);
    }
    reportFollowUps('dev', report.followups, { json: options.json });
  }
  return { code: 0, run: alreadyRunning ? 'followed' : 'started', pid: lock.pid };
}

/**
 * The move between the port the caller expected and the port the lock names. A retry after the
 * plan moves the lock again, and the comparison still starts from what the caller expected.
 */
async function plannedPortMoveAsync(
  projectRoot: string,
  log: DetachedLogRead | null,
  lock: DevServerLockInfo
): Promise<PortMove | null> {
  const planned = log == null ? null : parseDetachedChildPort(log.lines);
  if (planned == null) {
    return null;
  }
  const from = planned.movedFrom ?? planned.port;
  if (lock.port === from) return null;
  return { from, to: lock.port, keptFor: await otherOwnerAsync(projectRoot, from) };
}

function printHumanReport(report: DevDetachResultJson, platform: PlanPlatform): void {
  const label = (name: string) => name.padEnd(13);
  // @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization
  const where =
    report.phase === 'building'
      ? ' · not listening yet — the plan is still building'
      : report.alreadyRunning
        ? ' · already running'
        : ' · detached';
  const lines = [`${label('Dev server')}${report.url}${where}`, `${label('Process')}${report.pid}`];
  if (report.portMoved) {
    const { from, to, keptFor } = report.portMoved;
    lines.push(
      `${label('Port')}moved · ${from} ${keptFor == null ? 'was busy' : `is ${keptForText(keptFor)}`}, so it took ${to}`
    );
  }
  if (report.logFile) {
    lines.push(`${label('Log')}${report.logFile}`);
  }
  if (report.ready != null) {
    lines.push(`${label('Bundler')}${report.ready ? 'ready' : 'not ready'}`);
  }
  if (report.app) {
    lines.push(
      `${label('App')}attached · ${report.app.loaded ? 'loaded' : 'load unknown'} · ${report.app.waitedMs}ms`
    );
  }
  if (report.tunnelUrl) {
    lines.push(`${label('Tunnel')}${report.tunnelUrl}`);
  }
  if (report.device) {
    const { name, id, origin } = report.device;
    lines.push(`${label('Device')}${name} (${id}) · ${origin}`);
  }
  if (report.eas) {
    lines.push(
      `${label('Session')}${
        report.eas.sessionId
          ? `${report.eas.sessionId} · bound to this worktree`
          : `not bound yet · "${PROGRAM_PREFIX} dev --${platform} --eas --detach --wait-ready" waits for it`
      }`
    );
  }
  lines.push(`${label('Took')}${report.waitedMs}ms`);
  if (report.alreadyRunning) {
    const lead = report.eas?.sessionId
      ? `This project already had a dev server; this run bound EAS Simulator session ${report.eas.sessionId}.`
      : 'This project already had a dev server, so nothing was started.';
    lines.push(
      ` ${lead} One detached dev server per project: a second one could not hold the lock, and nothing would be able to find or stop it.`
    );
  }
  Log.log(lines.join('\n'));
}

/** @ref llp/0009-smart-followups.rfc.md §Examples per command */
export function detachFollowUps(
  report: DevDetachResultJson,
  smokePlatform: PlanPlatform,
  eas: DetachEas | null = null
): FollowUp[] {
  // On an EAS device run, the gate drives the session and the stop ends it (llp/0027 §Stop hints).
  const onEas = eas ? ' --eas' : '';
  const followups: FollowUp[] = [];
  if (report.ready == null) {
    followups.push({
      id: 'smoke',
      command: `${smokeCommand(smokePlatform)}${onEas}`,
      why: 'The dev server is up, but nothing has said whether its bundler finished, whether this project compiles, or whether the app comes up on it.',
    });
  } else if (report.ready && smokePlatform === 'web') {
    followups.push({
      id: 'smoke',
      command: smokeCommand(smokePlatform),
      why: 'The dev server answers, but that does not show that the web app loads. This opens it in a headless browser.',
    });
  }
  if (report.logFile) {
    followups.push({
      id: 'dev-logs',
      command: `${PROGRAM_PREFIX} dev:logs`,
      why: 'The dev server writes to a file now rather than to this terminal, and this is what reads it back.',
    });
  }
  // @ref llp/0035-one-device-per-worktree.rfc.md §Preserved sessions
  followups.push(
    eas
      ? {
          id: 'dev-stop',
          command: `${PROGRAM_PREFIX} dev:stop --eas`,
          why: eas.sessionId
            ? `A detached dev server outlives this shell, and EAS Simulator session ${eas.sessionId} stays bound to this worktree after a plain dev:stop; this ends both.`
            : `A detached dev server outlives this shell, and the EAS Simulator session it opens stays bound to this worktree after a plain dev:stop; this ends both. "${PROGRAM_PREFIX} dev:logs" names the session.`,
        }
      : {
          id: 'dev-stop',
          command: `${PROGRAM_PREFIX} dev:stop`,
          why: 'A detached dev server outlives this shell, so this is what ends it.',
        }
  );
  return followups;
}

export type DetachEas = { sessionId: string | null };

/** The EAS session a detached `dev --eas` keeps bound, read from this worktree's bindings. */
export function detachEas(projectRoot: string, options: DevOptions): DetachEas | null {
  if (!easOpenPlatform(options)) {
    return null;
  }
  const bound = liveCloudBindings(projectRoot).find(
    ({ device }) => device.platform === options.platform
  );
  return { sessionId: bound?.device.id ?? null };
}

function easSessionName(eas: DetachEas): string {
  return eas.sessionId
    ? `EAS Simulator session ${eas.sessionId}`
    : 'the EAS Simulator session it may have started';
}

/** The How sentence for a failed detached `dev --eas`: plain `dev:stop` keeps its session. */
export function easStopSentence(eas: DetachEas): string {
  return `Stop it with "${PROGRAM_PREFIX} dev:stop --eas", which also ends ${easSessionName(eas)}; a plain dev:stop keeps that session bound and billing.`;
}

/** The How sentence for a detached `dev --eas` whose dev server failed: the bound session stays. */
export function easKeptSentence(eas: DetachEas): string {
  return `To end ${easSessionName(eas)}, run "${PROGRAM_PREFIX} dev:stop --eas"; a plain dev:stop keeps that session bound and billing.`;
}
