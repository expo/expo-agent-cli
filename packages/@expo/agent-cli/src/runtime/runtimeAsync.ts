// @ref llp/0005-runtime-loop-tools.rfc.md
// The runtime loop: connect to the app through the dev server, evaluate an expression or listen
// for errors, and print the answer. This is the step that turns "I think the fix works" into
// "I read the value out of the running app".

import { readLastDevRequest } from '../dev/lastRequest';
import type { DevServerLogEntry } from '../dev/logErrors';
import { event } from '../events';
import { EXIT_OK, EXIT_OUTCOME_FAILED, EXIT_OUTCOME_TIMEOUT } from '../exitCodes';
import { buildRuntimeErrorsFollowUps, followUpsEnabled, reportFollowUps } from '../followups';
import * as Log from '../log';
import type { NavigatePlatform } from '../navigate/device';
import type { NativePlatform } from '../plan/types';
import { PROGRAM_PREFIX } from '../programName';
import { resolveLaunchTargetAsync } from '../plan/launchTarget';
import { smokeCommand } from '../smoke/suggest';
import { CommandError } from '../utils/errors';
import {
  CdpClient,
  CdpPromisePendingError,
  isMethodNotFoundError,
  type CdpEvaluateResult,
  type RuntimeAppObservation,
} from './cdpClient';
import {
  deviceFlags,
  NO_BUNDLE_WHY,
  noBundleRemedy,
  REFUSED_QUESTION_REMEDY,
  REFUSED_QUESTION_WHY,
} from './appLoadedText';
import { APP_RECONNECT_GRACE_MS } from './devServer';
import {
  evaluateResultToJson,
  formatEvaluateResult,
  formatRuntimeErrors,
  runtimeErrorsToJson,
  NO_DEV_SERVER_LOG,
  type ErrorWindowReport,
  type RuntimeErrorsLogJson,
} from './format';
import { formatNativeCrashCheck, readNativeCrashesAsync } from './nativeCrashes';
import {
  preflightRuntimeAsync,
  type RuntimeContext,
  type RuntimePreflightOptions,
} from './preflight';
import type { RuntimeEvalOptions, RuntimeErrorsOptions } from './resolveOptions';
import { EXPO_GO_APP_ID, isValidAppId } from './appId';
import {
  CdpRuntimeErrorCollector,
  whyNotObserved,
  type RuntimeErrorRecord,
  type RuntimeErrorWindow,
} from './runtimeErrorCollector';
import { symbolicateRuntimeErrorsAsync } from './symbolicate';
import { classifyTargets, scopeJson } from './targetSelection';
import type { OutcomeExitCode } from '../exitCodes';

// The family's shared type, re-exported from where it was first defined so that the commands and
// the modules that call them keep importing it from one place (`./preflight` owns it now, because
// the preflight is what reads it).
export type { RuntimeContext };

/**
 * Evaluate an expression in the running app and print the value it returned.
 *
 * @returns the exit code: `20` when the expression threw inside the app. The tool worked and the
 * exception is the answer, so the report stays on stdout (llp/0010 §Exit codes).
 */
export async function runtimeEvalAsync(
  options: RuntimeEvalOptions,
  context: RuntimeContext = {}
): Promise<OutcomeExitCode> {
  const { expression, timeoutMs, awaitPromise, json } = options;
  const startedAt = Date.now();
  // One preflight, one read of the target list (`./preflight`): the dev server, the app and the
  // device facts come back together, so the platform this command was told about is the platform
  // of the app it reads and the two steps cannot disagree about which app that is (F51).
  const { devServerUrl, targetSelection, deviceInventory } = await preflightRuntimeAsync(
    {
      need: 'debugger-target',
      devServerUrl: options.devServerUrl,
      platform: options.platform,
      readsEmptyRuntime: true,
      waitOutReload: true,
    },
    context
  );

  const client = new CdpClient({
    metroUrl: devServerUrl,
    targetSelection,
    deviceInventory,
    silentRetryMs: timeoutMs - (Date.now() - startedAt),
  });
  let result: CdpEvaluateResult;
  try {
    result = await client.evaluateAsync(expression, {
      awaitPromise,
      timeoutMs,
    });
  } catch (error: unknown) {
    if (isMethodNotFoundError(error)) {
      throw evaluateUnsupportedError(devServerUrl, client);
    }
    if (error instanceof CdpPromisePendingError) {
      throw promisePendingError(devServerUrl, expression, timeoutMs, error, options.platform);
    }
    if (error instanceof CommandError) {
      throw error;
    }
    throw new CommandError(
      'RUNTIME_EVALUATE_FAILED',
      [
        `Could not evaluate the expression in the app (dev server ${devServerUrl}).`,
        `Why: ${error instanceof Error ? error.message : String(error)}`,
        `How: make sure the app is open and connected to the dev server, then run this command again. Raise --timeout when the app is busy.`,
      ].join('\n')
    );
  }

  event('runtime_eval', {
    devServerUrl,
    threw: result.exceptionText !== undefined,
    type: result.type ?? 'undefined',
    promise: result.promise?.state ?? null,
  });

  if (json) {
    Log.log(JSON.stringify(evaluateResultToJson(devServerUrl, expression, result), null, 2));
  } else {
    Log.log(formatEvaluateResult(devServerUrl, result));
  }

  // A rejected promise is the asynchronous form of a throw, so it exits the same way: an agent
  // gating on `runtime:eval` must not read a failed `fetch` as a pass. The two are still told apart
  // in the report itself — `threw` for one, `promise.state` for the other.
  return result.exceptionText !== undefined || result.promise?.state === 'rejected'
    ? EXIT_OUTCOME_FAILED
    : EXIT_OK;
}

/**
 * A promise the expression returned outlived the wait.
 *
 * Its own error rather than a report, because the command was asked for a settled value and has
 * none: reporting "pending" with exit 0 would let a caller act on a value that never arrived.
 * `--no-await-promise` is the way to ask for the pending answer on purpose, and it exits 0.
 */
function promisePendingError(
  devServerUrl: string,
  expression: string,
  timeoutMs: number,
  cause: CdpPromisePendingError,
  platform: NativePlatform | null | undefined
): CommandError {
  const smokePlatform = platform ?? (process.platform === 'darwin' ? 'ios' : 'android');
  const error = new CommandError(
    'RUNTIME_PROMISE_PENDING',
    cause.lost
      ? [
          `The promise the expression returned was lost before it settled (dev server ${devServerUrl}).`,
          `Why: the app reloaded during the wait, which clears the globals this command parks the outcome on, so the value it resolved to — if it ever did — cannot be read any more.`,
          `How: run the expression again once the app has finished reloading ("${smokeCommand(smokePlatform)}" waits for the bundle and the app together).`,
        ].join('\n')
      : [
          `The promise the expression returned had not settled after ${timeoutMs}ms (dev server ${devServerUrl}).`,
          `Why: the app is answering — it reported the promise and was polled until the wait ran out — so this is the promise taking longer than the budget, not a runtime that cannot be reached. A request to a slow host, or one waiting on something that never happens, both look like this.`,
          `How: give it longer with --timeout (for example --timeout 30s), or pass --no-await-promise to be told that a promise came back without waiting for it.`,
        ].join('\n')
  );
  error.suggestedCommand = `${PROGRAM_PREFIX} runtime:eval ${JSON.stringify(expression)} --timeout 30s`;
  return error;
}

/**
 * The app answered `-32601`, also after the preflight waited out a reload (llp/0005 §A reloading
 * runtime answers like one with no debugger). Kept apart from `RUNTIME_EVALUATE_FAILED`, which names
 * a longer `--timeout`: more time does not help here.
 *
 * Shared with `runtime:tree`, `runtime:tap` and `runtime:type` (`./interact/`), which meet the same
 * runtime and must not describe it in a second set of words.
 */
export function evaluateUnsupportedError(
  devServerUrl: string,
  client: Pick<CdpClient, 'selectedApp'>
): CommandError {
  const platform = client.selectedApp?.scope.platform?.value;
  const readErrors = `${PROGRAM_PREFIX} runtime:errors${platform ? ` --${platform}` : ''}`;
  const error = new CommandError(
    'RUNTIME_EVALUATE_UNSUPPORTED',
    [
      `The app connected to ${devServerUrl} cannot evaluate JavaScript.`,
      `Why: it answered Runtime.evaluate with "method not found". ${REFUSED_QUESTION_WHY}`,
      `How: ${REFUSED_QUESTION_REMEDY} ${buildRemedy(platform)} "${readErrors}" reads the app's errors from the dev server's own log.`,
    ].join('\n')
  );
  // The platform is on it, so the command a driving agent runs next reads the same app (F54).
  error.suggestedCommand = readErrors;
  return error;
}

/** The platforms, other than the requested one, that have an app on the dev server. */
function otherPlatformsOf(
  targets: Parameters<typeof classifyTargets>[0],
  targetSelection: Parameters<typeof classifyTargets>[1],
  deviceInventory: Parameters<typeof classifyTargets>[2]
): NativePlatform[] {
  const { otherPlatform } = classifyTargets(targets, targetSelection, deviceInventory);
  return [...new Set(otherPlatform.map((entry) => entry.platform))].sort();
}

/** The error for a debugger window that could not be read. */
function runtimeErrorsFailedError(devServerUrl: string, error: unknown): CommandError {
  if (error instanceof CommandError) {
    return error;
  }
  const failure = new CommandError(
    'RUNTIME_ERRORS_FAILED',
    [
      `Could not read runtime errors from the app (dev server ${devServerUrl}).`,
      `Why: ${error instanceof Error ? error.message : String(error)}`,
      `How: run "${PROGRAM_PREFIX} dev:logs" to check for bundling errors that can prevent the runtime from opening. If the app was reloading, "${PROGRAM_PREFIX} runtime:reload" waits for it to come back and exits 0 only when it has.`,
    ].join('\n')
  );
  failure.suggestedCommand = `${PROGRAM_PREFIX} dev:logs`;
  return failure;
}

/** Listen for runtime errors from the running app over a window and print what arrived. */
export async function runtimeErrorsAsync(
  options: RuntimeErrorsOptions,
  context: RuntimeContext = {}
): Promise<OutcomeExitCode> {
  const { durationMs, json, failOnError } = options;

  const report = await readErrorWindowAsync(options, context);
  const { devServerUrl, platform, window, log, check } = report;
  const { errors, answer, endedBy, endEvidence, observedMs } = window;
  const unobserved = endedBy == null ? null : whyNotObserved(window);

  event('runtime_errors', {
    devServerUrl,
    durationMs: observedMs,
    endedBy,
    count: errors.length,
    symbolicated: errors.filter((error) => error.symbolicated).length,
  });

  // @ref llp/0009-smart-followups.rfc.md §Examples per command — the two outcomes need opposite
  // next steps: errors mean "fix, then prove the window is clean", an empty window means the
  // failure was probably never reproduced inside it.
  const followups = followUpsEnabled(options.followups)
    ? buildRuntimeErrorsFollowUps({
        count: errors.length,
        durationMs,
        endedEarly: endEvidence != null,
        refused: answer === 'refused',
        failOnError,
        platform,
        nativeCrash: errors.some((error) => error.source === 'native-crash'),
      })
    : [];

  const caveat = [
    unobserved ? unobservedCaveat(unobserved, errors.length, log) : null,
    check ? formatNativeCrashCheck(check) : null,
  ]
    .filter(Boolean)
    .join('\n');

  if (json) {
    Log.log(
      JSON.stringify(
        {
          ...runtimeErrorsToJson(devServerUrl, window, log, check),
          followups,
        },
        null,
        2
      )
    );
  } else {
    Log.log(formatRuntimeErrors(devServerUrl, observedMs, errors, caveat));
  }
  reportFollowUps('runtime:errors', followups, { json });

  // Collected errors are a report, not a failure of the command: the app was reached and answered,
  // and a window that catches nothing is the common case. `--fail-on-error` is the opt-in for a
  // caller using this as a gate, which is what `smoke` is by default — the two differ because
  // an empty window here means "nothing happened while I watched", not "the app is healthy".
  if (failOnError && errors.length > 0) {
    return EXIT_OUTCOME_FAILED;
  }
  // ...and an empty window that did not observe the app to its end is not even that, so a gate must
  // not read it as a pass. `22` is llp/0010's code for "nothing was shown to be wrong and nothing
  // was proved right". The dev server's log can show an error, but not that the app ran.
  if (failOnError && unobserved) {
    Log.error(unobservedError(unobserved, report));
    return EXIT_OUTCOME_TIMEOUT;
  }
  return 0;
}

/** The window of a run that could not open one, and that has a native crash to report. */
const NO_ERROR_WINDOW: ErrorWindowReport = {
  errors: [],
  observedMs: 0,
  endedBy: null,
  endEvidence: null,
  answer: null,
};

interface ErrorWindowObservation {
  scope?: Parameters<NonNullable<RuntimePreflightOptions['onScopeResolved']>>[0];
  app?: RuntimeAppObservation;
}

async function readErrorWindowAsync(options: RuntimeErrorsOptions, context: RuntimeContext) {
  const since = Date.now();
  const observed: ErrorWindowObservation = {};
  const runtime = await readJavascriptErrorsAsync(options, context, observed).catch(
    (error: unknown) => {
      if (
        !(error instanceof CommandError) ||
        ![
          'NO_APP_CONNECTED',
          'APP_NOT_LOADED',
          'APP_NOT_ANSWERING',
          'RUNTIME_ERRORS_FAILED',
        ].includes(error.code) ||
        typeof error.data?.devServerUrl !== 'string'
      ) {
        throw error;
      }
      return { devServerUrl: error.data.devServerUrl, error };
    }
  );
  const { devServerUrl } = runtime;
  const selection = observed.app?.scope ?? observed.scope?.targetSelection;
  const scope = selection && scopeJson(selection);
  const root = context.projectRoot;
  const boundAt = selection?.boundAt;
  const native =
    root &&
    boundAt &&
    scope?.bound &&
    scope.platform &&
    scope.device?.id &&
    scope.device.backend !== 'cloud'
      ? await readNativeCrashesAsync({
          projectRoot: root,
          platform: scope.platform,
          deviceId: scope.device.id,
          boundAt,
          appId:
            observed.app?.appId ??
            (await crashAppIdAsync(
              root,
              scope.platform,
              observed.scope?.classifiedTargets.read ?? []
            )),
          devServerUrl,
          since,
          runtimeAnsweredAt: observed.app?.answeredAt,
        })
      : { check: null, records: [] };
  if ('error' in runtime && native.records.length === 0) {
    if (native.check) {
      runtime.error.message += `\n${formatNativeCrashCheck(native.check)}`;
      runtime.error.data = { ...runtime.error.data, nativeCrashCheck: native.check };
    }
    throw runtime.error;
  }
  const window = 'error' in runtime ? NO_ERROR_WINDOW : runtime.window;
  const log =
    'error' in runtime
      ? { ...NO_DEV_SERVER_LOG, reason: 'the JavaScript error window could not open' }
      : runtime.log;
  return {
    devServerUrl,
    platform: scope?.platform ?? options.platform,
    window: { ...window, errors: [...window.errors, ...native.records] },
    log,
    check: native.check,
  };
}

async function crashAppIdAsync(
  root: string,
  platform: NativePlatform,
  targets: Parameters<typeof classifyTargets>[0]
): Promise<string | null> {
  const oppositeExpoGo = EXPO_GO_APP_ID[platform === 'ios' ? 'android' : 'ios'];
  const ids = new Set(
    targets.map(({ appId }) => appId).filter((id) => id !== oppositeExpoGo && isValidAppId(id))
  );
  if (ids.size > 0) return ids.size === 1 ? ([...ids][0] ?? null) : null;
  const last = readLastDevRequest(root);
  return (
    await resolveLaunchTargetAsync(
      root,
      platform,
      'fallback',
      last?.platform === platform ? last.runTarget : null
    )
  ).appId;
}

async function readJavascriptErrorsAsync(
  options: RuntimeErrorsOptions,
  context: RuntimeContext,
  observed: ErrorWindowObservation
) {
  const { durationMs } = options;
  // @ref llp/0005-runtime-loop-tools.rfc.md §What proves a reload — friction run 4, F39.
  // This is the command the CLI's own follow-ups name straight after a reload, so it is the one
  // that lands inside the app's reconnect window: for a second or so the dev server lists the
  // runtime that is being replaced, which cannot be connected to, and lists nothing at all in
  // between. Both were reported as "there is no app", one run in three. The grace period is what
  // makes the printed chain deterministic — including for a reload nothing here performed, such as
  // pressing "r" in the dev server's terminal.
  const connection = await preflightRuntimeAsync(
    {
      need: 'debugger-target',
      devServerUrl: options.devServerUrl,
      platform: options.platform,
      retryMs: APP_RECONNECT_GRACE_MS,
      onScopeResolved: (scope) => {
        observed.scope = scope;
      },
    },
    context
  );
  const { devServerUrl, targetSelection, deviceInventory } = connection;

  // @ref ../dev/logErrors — F105. Which *other* platforms have an app on this dev server, because
  // the log fallback below cannot tell their lines from this one's and a caveat that does not say so
  // is the overclaim. Computed from the read the preflight already made, so it costs nothing.
  const otherPlatformsConnected = otherPlatformsOf(
    connection.targets,
    targetSelection,
    deviceInventory
  );

  // Marked before the window opens, so the log read below is bounded the same way the debugger
  // window is: a log is cumulative, and reporting all of it as "what happened while I watched"
  // would be the same overclaim the empty window was, pointed the other way.
  const logMark = markDevServerLog(context.projectRoot ?? null);

  let window: RuntimeErrorWindow;
  const collector = new CdpRuntimeErrorCollector({
    metroUrl: devServerUrl,
    durationMs,
    targetRetryMs: APP_RECONNECT_GRACE_MS,
    targetSelection,
    deviceInventory,
  });
  try {
    window = await collector.collectAsync();
  } catch (error: unknown) {
    const failure = runtimeErrorsFailedError(devServerUrl, error);
    failure.data = { ...failure.data, devServerUrl };
    throw failure;
  } finally {
    observed.app = collector.observation;
  }

  const errors = await symbolicateRuntimeErrorsAsync(
    window.errors,
    devServerUrl,
    context.projectRoot ?? null
  );

  // @ref llp/0005-runtime-loop-tools.rfc.md §runtime:errors — friction run 6, F52. The dev server's
  // own log has the errors that an app with no debugger, or a bundle that failed in the window, did
  // not report. Read only then: else the log adds a second copy of what the window reported.
  const logRead =
    errors.length === 0 && whyNotObserved(window) != null
      ? readDevServerLogWindow(
          context.projectRoot ?? null,
          logMark,
          scopeJson(targetSelection).platform ?? options.platform
        )
      : {
          json:
            errors.length > 0
              ? { ...NO_DEV_SERVER_LOG, reason: 'the debugger already reported an error' }
              : NO_DEV_SERVER_LOG,
          entries: [],
        };
  const log: RuntimeErrorsLogJson = logRead.json.read
    ? { ...logRead.json, otherPlatformsConnected }
    : logRead.json;
  return {
    devServerUrl,
    window: { ...window, errors: [...errors, ...logRecordsOf(logRead.entries)] },
    log,
  };
}

/** The line above a window that is no proof of a healthy app. */
function unobservedCaveat(why: string, count: number, log: RuntimeErrorsLogJson): string {
  const result =
    count === 0
      ? 'an empty window means nothing about the app'
      : 'the app can have more errors than these';
  return [`CAVEAT: ${why}, so ${result}.`, logClause(log)].join(' ');
}

/** What the dev server's own log added to a window that is no proof. */
function logClause(log: RuntimeErrorsLogJson): string {
  if (!log.read) return `The dev server's log was not read: ${log.reason}.`;
  const older = log.older > 0 ? `, and ${log.older} from before this window` : '';
  if (log.count === 0) return `The dev server's log (${log.logFile}) has no new error${older}.`;
  // F105: the log is not a per-app channel — Expo's logger prefixes a platform only for an app that is
  // not bridgeless, and every modern app is — so this names the other app.
  const ambiguity =
    log.otherPlatformsConnected.length > 0
      ? ` That log does not say which app wrote a line, and the ${log.otherPlatformsConnected.join(' and ')} app on this same dev server writes to it too — so a record below may be from ${log.otherPlatformsConnected.length === 1 ? 'that app' : 'one of those apps'} rather than this one.`
      : '';
  return `The dev server's log (${log.logFile}) has the errors below that are marked "dev server log"${older}.${ambiguity}`;
}

/**
 * `run:<platform>` and not `dev --plan` [friction run 6, F55]: for a project Expo Go can still serve,
 * the plan is the Expo Go path.
 */
function buildRemedy(platform: NavigatePlatform | undefined): string {
  const commands = (platform ? [platform] : ['ios', 'android'])
    .map((name) => `"${PROGRAM_PREFIX} run:${name}"`)
    .join(' or ');
  return `${commands} builds and installs one.`;
}

/** The what / why / how for a gate on a window that is no proof of a healthy app. */
function unobservedError(
  why: string,
  {
    devServerUrl,
    platform,
    window: { endEvidence, answer },
    log,
  }: Awaited<ReturnType<typeof readErrorWindowAsync>>
): string {
  const flags = deviceFlags({ platform, cloud: false });
  const [states, how] =
    endEvidence != null
      ? [
          '',
          'run this command again. It waits a few seconds for an app that reloads or starts again, and it says what to do when there is no app.',
        ]
      : answer === 'none'
        ? [
            ` ${NO_BUNDLE_WHY}`,
            `run this command again when the bundle has loaded. "${PROGRAM_PREFIX} navigate /${flags}" waits for the bundle inside --attach-timeout. ${noBundleRemedy(flags)}`,
          ]
        : [
            ` ${REFUSED_QUESTION_WHY}`,
            `if the app was reloading, run this command again. ${REFUSED_QUESTION_REMEDY} ${buildRemedy(platform)}`,
          ];
  return [
    `--fail-on-error has nothing to judge: the app connected to ${devServerUrl} was not seen to run its JavaScript bundle until the end of the window.`,
    `Why: ${why}.${states} ${logClause(log)}`,
    `How: ${how}`,
  ].join('\n');
}

/** How many lines the detached log had before the window opened, or null when there is none. */
function markDevServerLog(projectRoot: string | null): number | null {
  if (projectRoot == null) {
    return null;
  }
  const { readDetachedLogSync } = require('../dev/logFile') as typeof import('../dev/logFile');
  return readDetachedLogSync(projectRoot, 0)?.totalLines ?? null;
}

/** The errors the detached dev server log gained during the window. */
function readDevServerLogWindow(
  projectRoot: string | null,
  mark: number | null,
  platform: NativePlatform | undefined
): { json: RuntimeErrorsLogJson; entries: DevServerLogEntry[] } {
  if (projectRoot == null) {
    return {
      json: { ...NO_DEV_SERVER_LOG, reason: 'this command was not run inside a project' },
      entries: [],
    };
  }
  const { detachedLogPath, readDetachedLogSync } =
    require('../dev/logFile') as typeof import('../dev/logFile');
  const { readDevServerLogErrors } =
    require('../dev/logErrors') as typeof import('../dev/logErrors');

  // The whole file: `tail` is a display cap, and the mark below is what bounds the window.
  const read = readDetachedLogSync(projectRoot, Number.MAX_SAFE_INTEGER);
  if (read == null) {
    return {
      json: {
        ...NO_DEV_SERVER_LOG,
        logFile: detachedLogPath(projectRoot),
        reason: `this project has no detached dev server log (${detachedLogPath(projectRoot)}), so there was nowhere else to read the app's errors from — start the dev server with "${PROGRAM_PREFIX} dev --${platform ?? 'ios|--android'} --detach" to get one`,
      },
      entries: [],
    };
  }

  const { errors, older } = readDevServerLogErrors(
    read.lines,
    mark ?? 0,
    platform ? [platform] : ['ios', 'android']
  );
  return {
    json: {
      read: true,
      logFile: read.logFile,
      count: errors.length,
      older,
      reason: null,
      // Filled in by the caller, which is the only place that knows what else is connected (F105).
      otherPlatformsConnected: [],
    },
    entries: errors,
  };
}

/** The log's entries as error records, labelled for what they are. */
function logRecordsOf(entries: DevServerLogEntry[]): RuntimeErrorRecord[] {
  return entries.map((entry) => ({
    source: 'dev-server-log' as const,
    timestamp: Date.now(),
    message: entry.message,
    stack: entry.details || undefined,
    // The dev server prints these for errors and nothing else, so they are errors — but there is
    // no structured stack behind them, which is why `frames` stays absent.
    isError: true,
  }));
}
