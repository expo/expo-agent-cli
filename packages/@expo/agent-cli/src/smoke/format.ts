// @ref llp/0006-agent-native-cli-surface.rfc.md §Output contract

import chalk from 'chalk';

import type { FollowUp } from '../followups';
import type { RouteCheckJson } from '../navigate/routeCheck';
import { bundleToJson } from '../runtime/bundleCheck';
import { coverWords, UNTRUSTED_COVER_FIELDS } from '../runtime/interact/screenCover';
import { formatNativeCrashCheck } from '../runtime/nativeCrashes';
import { wrapUntrustedAppOutput } from '../runtime/untrusted';
import type { SmokeRun } from './contract';
import { isFailingRecord } from './results';
import type { SmokeOptions } from './resolveOptions';
import type { SmokeBoundDeviceJson, SmokePhase, SmokeResource, SmokeResultJson } from './types';

// Matches `status` and `deploy`.
const LABEL_WIDTH = 12;

const SEPARATOR = ' · ';

function uncheckedRoute(reason: string): RouteCheckJson {
  return { checked: false, ok: null, matched: null, routeCount: 0, reason };
}

export function smokeResultToJson(
  run: SmokeRun,
  options: SmokeOptions,
  followups: FollowUp[]
): SmokeResultJson {
  const failing = run.errors.filter(isFailingRecord).length;
  const readErrors = run.windowMs != null || run.errors.length > 0;
  const untrusted = ['errors.records', 'focusedScreen', 'screen', ...UNTRUSTED_COVER_FIELDS];
  const routeRow = run.phases.findIndex((phase) => phase.id === 'route');
  if (run.shown?.screen != null && routeRow !== -1) untrusted.push(`phases[${routeRow}].reason`);
  const failedBundlePhase = run.phases.findIndex(isFailedBundlePhase);
  if (failedBundlePhase !== -1) {
    untrusted.push('bundle.error', `phases[${failedBundlePhase}].reason`);
  }
  return {
    ok: run.outcome === 'passed',
    outcome: run.outcome,
    phases: run.phases,
    devServerUrl: run.devServerUrl,
    source: run.discovery?.source ?? 'default',
    projectRootMatched: run.projectRootMatched,
    started: run.started,
    environment: run.environment,
    appsConnected: run.appsConnected,
    skippedApps: run.skippedApps,
    // One shape for every caller (llp/0010 §Other gates, in brief).
    bundle: bundleToJson(run.bundle),
    route: run.route,
    routeCheck:
      run.routeCheck ??
      uncheckedRoute(
        run.route == null
          ? 'no --route was given, so no route was checked'
          : 'the run ended before the route was opened'
      ),
    platform: options.platform,
    deviceId: run.deviceId,
    deviceBackend: run.deviceBackend,
    runtimeSupported: run.runtimeSupported,
    focusedScreen: run.focusedScreen,
    routeShown: run.shown?.shown ?? null,
    screen: run.shown?.screen ?? null,
    coveredBy: run.coveredBy,
    reload: run.reload,
    appMismatch: run.appMismatch,
    appMismatchKind: run.appMismatchKind,
    errors: {
      windowMs: run.windowMs,
      nativeCrashCheck: run.nativeCrashCheck ?? null,
      // Null, not 0, for a window that never opened: zero errors is evidence, no window is not.
      count: readErrors ? run.errors.length : null,
      failing: readErrors ? failing : null,
      logs: readErrors ? run.errors.length - failing : null,
      records: run.errors,
    },
    screenshot: run.screenshot,
    durationMs: run.durationMs,
    untrusted,
    followups,
  };
}

function row(label: string, value: string): string {
  return `${chalk.dim(label.padEnd(LABEL_WIDTH))}${value}`;
}

export function formatSmokeResult(run: SmokeRun, options: SmokeOptions): string {
  const lines = [
    row('smoke', outcomeValue(run)),
    row(
      'dev server',
      `${run.devServerUrl}${SEPARATOR}${chalk.dim(`via ${run.discovery?.source ?? 'default'}${run.started ? ', started by this run' : ''}`)}`
    ),
    ...run.phases.map((phase) => row('', phaseLine(phase, displayPhaseReason(phase)))),
  ];

  const screen = run.shown?.screen ?? run.focusedScreen;
  if (screen != null) {
    // The app chose this name. The quotes keep it on one line.
    lines.push(row('screen', JSON.stringify(screen)));
  }
  if (run.runtimeSupported) {
    lines.push(row('covered by', `${run.coveredBy.kind}${SEPARATOR}${run.coveredBy.reason}`));
  }
  const words = coverWords(run.coveredBy);
  if (words != null) {
    lines.push(wrapUntrustedAppOutput(words));
  }
  if (run.screenshot.ok) {
    lines.push(row('screenshot', run.screenshot.path));
  }

  const environment = environmentLine(run);
  if (environment) {
    lines.push(row('environment', environment));
  }
  if (run.environment.boundDevice) {
    lines.push(row('device', boundDeviceLine(run.environment.boundDevice, options.platform)));
  }
  for (const cleanup of run.environment.cleanup) {
    if (!cleanup.ok) {
      lines.push(
        row(
          '',
          chalk.yellow(
            `left behind${SEPARATOR}the ${cleanupName(cleanup.resource)}${
              cleanup.target ? ` ${cleanup.target}` : ''
            } this run started did not stop: ${cleanup.reason}`
          )
        )
      );
    }
  }

  if (run.nativeCrashCheck) {
    lines.push(row('', formatNativeCrashCheck(run.nativeCrashCheck)));
  }
  // The records last and fenced, because everything in them is a string the app produced.
  if (run.errors.length > 0) {
    lines.push(
      wrapUntrustedAppOutput(
        run.errors
          .map((error, index) =>
            [
              `[${index + 1}] ${error.source === 'native-crash' ? 'native crash' : isFailingRecord(error) ? 'error reported by the app' : 'console.error'}`,
              `message: ${error.message}`,
              ...(error.stack ? ['stack:', error.stack] : []),
            ].join('\n')
          )
          .join('\n\n')
      )
    );
  }

  lines.push(
    row(
      'took',
      `${formatDuration(run.durationMs)}${options.route ? `${SEPARATOR}${chalk.dim(`route ${options.route}`)}` : ''}`
    )
  );
  return lines.join('\n');
}

// Only runs that acted get a line (llp/0005 §The run brings its own environment).
function environmentLine(run: SmokeRun): string | null {
  const acts: string[] = [];
  if (run.environment.devServer === 'started') {
    acts.push(`started the dev server${stoppedSuffix(run, 'dev-server')}`);
  }
  if (run.environment.device === 'booted' && run.environment.boundDevice == null) {
    // llp/0005 §The device that can open the app
    acts.push(
      `booted ${run.deviceId ?? 'a device'}${
        run.environment.deviceChoice ? chalk.dim(` — ${run.environment.deviceChoice}`) : ''
      }${stoppedSuffix(run, run.deviceBackend === 'cloud' ? 'session' : 'device')}`
    );
  }
  return acts.length > 0 ? acts.join(SEPARATOR) : null;
}

const ACQUIRED: Record<SmokeBoundDeviceJson['action'], string> = {
  created: 'created for this run',
  spawned: 'started for this run',
  reused: 'reused from this worktree',
  explicit: 'bound with --device',
  existing: 'already bound',
};

/** @ref llp/0035-one-device-per-worktree.rfc.md §Lifecycle smoke */
function boundDeviceLine(device: SmokeBoundDeviceJson, platform: SmokeOptions['platform']): string {
  const release =
    device.released == null
      ? 'kept'
      : !device.released
        ? chalk.yellow('NOT released')
        : `released (${device.shutDown ? (platform === 'ios' ? 'parked' : 'shut down') : 'left running'})`;
  return [`${device.name} (${device.id})`, ACQUIRED[device.action], release].join(SEPARATOR);
}

function stoppedSuffix(run: SmokeRun, resource: SmokeResource): string {
  const cleanup = run.environment.cleanup.find((entry) => entry.resource === resource);
  if (cleanup == null) {
    return chalk.dim(' · still running');
  }
  return cleanup.ok ? chalk.dim(' · stopped again') : chalk.yellow(' · NOT stopped');
}

function cleanupName(resource: SmokeResource): string {
  return resource === 'dev-server'
    ? 'dev server'
    : resource === 'session'
      ? 'EAS Simulator session'
      : 'device';
}

function outcomeValue(run: SmokeRun): string {
  switch (run.outcome) {
    case 'passed':
      return chalk.green('passed');
    case 'failed':
      return chalk.red('failed');
    default:
      return chalk.yellow('inconclusive');
  }
}

function isFailedBundlePhase(phase: SmokePhase): boolean {
  return phase.id === 'bundle' && phase.status === 'failed';
}

export function displayPhaseReason(phase: SmokePhase): string | null {
  return isFailedBundlePhase(phase) && phase.reason
    ? '\n' + wrapUntrustedAppOutput(phase.reason)
    : phase.reason;
}

function phaseLine(phase: SmokePhase, reason: string | null): string {
  const mark =
    phase.status === 'ok'
      ? chalk.green('ok')
      : phase.status === 'failed'
        ? chalk.red('failed')
        : phase.status === 'inconclusive'
          ? chalk.yellow('unknown')
          : chalk.dim('skipped');
  const timing = phase.ms > 0 ? chalk.dim(` ${formatDuration(phase.ms)}`) : '';
  return `${mark.padEnd(18)}${phase.id}${timing}${reason ? chalk.dim(`${SEPARATOR}${reason}`) : ''}`;
}

export function formatDuration(ms: number): string {
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}
