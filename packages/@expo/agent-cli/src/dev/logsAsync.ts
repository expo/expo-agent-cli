// @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization
// @ref llp/0010-agent-conventions.rfc.md §Exit codes
// @ref llp/0008-guardrails.rfc.md §Untrusted-content marking

import chalk from 'chalk';

import { holderOf, lockAddressFor, probeDevServerLockAsync } from '../devLock';
import type { DevBuildStep, DevPlanningStep } from '../devLock/types';
import { event as cliEvent } from '../events';
import { followUpsEnabled, reportFollowUps, type FollowUp } from '../followups';
import * as Log from '../log';
import type { NativePlatform, PlanPlatform } from '../plan/types';
import { PROGRAM_PREFIX } from '../programName';
import { defaultSmokePlatformAsync, devCommand, smokeCommand } from '../smoke/suggest';
import { wrapUntrustedAppOutput } from '../runtime/untrusted';
import { CommandError } from '../utils/errors';
import {
  readDevServerLogSync,
  resolveDevServerReach,
  type DevServerHostType,
} from './advertisedUrl';
import { readLastDevRequest } from './lastRequest';
import { detachedLogPath, readDetachedLogSync } from './logFile';
import type { DevLogsOptions } from './resolveLogsOptions';
import type { OutcomeExitCode } from '../exitCodes';

/** @ref llp/0006-agent-native-cli-surface.rfc.md §Output contract */
export interface DevLogsResultJson {
  logFile: string;
  /** ANSI stripped, oldest first. */
  lines: string[];
  totalLines: number;
  /** Whether older lines were left out. */
  truncated: boolean;
  /** The current dev run while it prepares to serve or finishes an EAS session start. */
  devRun:
    /** `pid` and `step` are null for a holder that does not say what it does. */
    | { phase: 'preparing'; pid: number | null; step: DevPlanningStep | null }
    | { phase: 'building'; pid: number; step: DevBuildStep | null }
    | { phase: 'finishing'; pid: number }
    | null;
  /** The current dev server once its serving step starts. */
  devServer: { url: string; port: number; pid: number } | null;
  /** Null when the log never carried one. A `tunnel` URL is nowhere in `devServer.url`. */
  advertised: { url: string; hostType: DevServerHostType } | null;
  followups: FollowUp[];
}

/**
 * @returns `0`. A log that exists is the answer, whatever is in it.
 * @throws {CommandError} `NO_DEV_LOG` when this project has no detached dev server log.
 */
export async function devLogsAsync(
  projectRoot: string,
  options: DevLogsOptions
): Promise<OutcomeExitCode> {
  const probe = await probeDevServerLockAsync(lockAddressFor(projectRoot).address);
  const lock = holderOf(probe);
  const smokePlatform =
    lock?.easPlatform ??
    lock?.localOpenPlatform ??
    readLastDevRequest(projectRoot)?.platform ??
    (await defaultSmokePlatformAsync(projectRoot));
  const read = readDetachedLogSync(projectRoot, options.tail);
  let devRun: DevLogsResultJson['devRun'] = null;
  if (lock?.phase === 'building') {
    devRun = { phase: 'building', pid: lock.pid, step: lock.step ?? null };
  } else if (lock?.phase === 'finishing') {
    devRun = { phase: 'finishing', pid: lock.pid };
  } else if (lock?.phase === 'planning') {
    devRun = { phase: 'preparing', pid: lock.pid, step: lock.planningStep };
  } else if (probe.status === 'silent' || probe.status === 'unreadable') {
    devRun = { phase: 'preparing', pid: null, step: null };
  }

  if (!read) {
    if (devRun) {
      throw new CommandError(
        'NO_DEV_LOG',
        'This project has a dev run in progress, but no detached log is available. If it was started in a terminal, read its output there.'
      );
    }
    throw noLogError(projectRoot, lock != null, smokePlatform);
  }

  // Not the `--tail` read: the `Waiting on` line is near the top of the log.
  const reach = resolveDevServerReach(
    readDevServerLogSync(projectRoot),
    lock != null && lock.phase !== 'planning'
  );

  const report: DevLogsResultJson = {
    logFile: read.logFile,
    lines: read.lines,
    totalLines: read.totalLines,
    truncated: read.truncated,
    devRun,
    devServer: lock?.phase === 'serving' ? { url: lock.url, port: lock.port, pid: lock.pid } : null,
    advertised:
      !devRun && reach.advertised
        ? { url: reach.advertised.url, hostType: reach.advertised.hostType }
        : null,
    followups: [],
  };
  report.followups = followUpsEnabled(options.followups)
    ? buildFollowUps(report, smokePlatform, lock?.localOpenPlatform)
    : [];

  cliEvent('dev_logs', {
    logFile: report.logFile,
    lines: report.lines.length,
    totalLines: report.totalLines,
  });

  if (options.json) {
    Log.log(JSON.stringify(report, null, 2));
  } else {
    printHumanReport(report);
  }
  reportFollowUps('dev:logs', report.followups, { json: options.json });
  return 0;
}

function printHumanReport(report: DevLogsResultJson): void {
  const label = (name: string) => chalk.dim(name.padEnd(13));
  const header = [
    `${label('Log')}${report.logFile}`,
    `${label('Lines')}${report.lines.length} of ${report.totalLines}${
      report.truncated ? chalk.dim(' · older lines not shown') : ''
    }`,
  ];
  if (report.devRun) {
    const run = report.devRun;
    let message: string;
    if (run.phase === 'building') {
      const step = run.step
        ? ` · ${run.step.name}, step ${run.step.index} of ${run.step.total}`
        : '';
      message = `build running${step} · pid ${run.pid}`;
    } else if (run.phase === 'finishing') {
      message = `finishing EAS session start · pid ${run.pid}`;
    } else {
      const step =
        run.step == null
          ? 'in progress · waiting for run details'
          : run.step === 'device'
            ? 'getting its device ready'
            : 'reading the project';
      message = run.pid == null ? step : `${step} · pid ${run.pid}`;
    }
    header.push(`${label('Dev run')}${message}`);
  } else if (report.devServer) {
    header.push(
      `${label('Dev server')}${report.devServer.url}${chalk.dim(` · pid ${report.devServer.pid}`)}`
    );
  } else {
    header.push(
      `${label('Dev server')}${chalk.dim('not running · this is what the last detached run printed')}`
    );
  }
  const reach = reachLine(report);
  if (reach) {
    header.push(`${label('Reach')}${reach}`);
  }
  Log.log(header.join('\n'));

  Log.log('');
  Log.log(wrapUntrustedAppOutput(report.lines.join('\n')));
}

function reachLine(report: DevLogsResultJson): string | null {
  if (report.advertised?.hostType === 'tunnel') {
    return `${chalk.green('tunnel')} ${report.advertised.url}`;
  }
  return report.advertised
    ? chalk.dim(`${report.advertised.hostType} · ${report.advertised.url}`)
    : null;
}

/** @ref llp/0009-smart-followups.rfc.md §Examples per command */
function buildFollowUps(
  report: DevLogsResultJson,
  smokePlatform: PlanPlatform,
  localOpenPlatform: NativePlatform | null | undefined
): FollowUp[] {
  // A local --wait-ready can follow only a build that opens its app on that platform.
  if (report.devRun?.phase === 'building' && localOpenPlatform) {
    return [
      {
        id: 'dev-wait-ready',
        command: devCommand(localOpenPlatform, '--local --detach --wait-ready'),
        why: 'Wait for this build and its app to finish starting.',
      },
    ];
  }
  if (report.devRun) return [];
  if (!report.devServer) {
    return [
      {
        id: 'dev-detach',
        command: devCommand(smokePlatform, '--detach --wait-ready'),
        why: 'These lines are from a dev server that is no longer running, so nothing is serving this project now.',
      },
    ];
  }
  return [
    {
      id: 'smoke',
      command: smokeCommand(smokePlatform),
      why: 'The log says what the bundler printed; this says whether it finished, whether this project still compiles, and whether the app comes up on it.',
    },
  ];
}

function noLogError(
  projectRoot: string,
  serverRunning: boolean,
  smokePlatform: PlanPlatform
): CommandError {
  const logFile = detachedLogPath(projectRoot);
  const error = new CommandError(
    'NO_DEV_LOG',
    serverRunning
      ? [
          `This project has a dev server running, but no log to read: it was started attached.`,
          `Why: only "${PROGRAM_PREFIX} dev --detach" writes to ${logFile}. A dev server started in a terminal writes to that terminal, and nothing captured it — so its output is there and nowhere else.`,
          `How: read it in the terminal it is running in. To get a log next time, stop it with "${PROGRAM_PREFIX} dev:stop" and start it again with "${PROGRAM_PREFIX} dev --detach". For what the bundler is doing right now, "${smokeCommand(smokePlatform)}" answers without a log.`,
        ].join('\n')
      : [
          `This project has no detached dev server log, so there is nothing to read.`,
          `Why: only "${PROGRAM_PREFIX} dev --detach" writes to ${logFile}, and the last dev server of this project, if it had one, did not start that way. What that dev server printed is in the terminal that ran it.`,
          `How: start one with "${devCommand(smokePlatform, '--detach --wait-ready')}", then run this command again.`,
        ].join('\n')
  );
  error.suggestedCommand = serverRunning
    ? smokeCommand(smokePlatform)
    : devCommand(smokePlatform, '--detach --wait-ready');
  return error;
}
