import { routePendingReason } from './app';
import { stopWithPicture } from './capture';
import { routeRow } from './screen';
import type { SmokeErrorsResult, SmokeEvaluateResult } from '../contract';
import { isFailingRecord, noReload } from '../results';
import {
  RELOAD_TIMEOUT_MS,
  RUNTIME_READY_POLL_MS,
  RUNTIME_READY_TIMEOUT_MS,
  RUNTIME_UNSUPPORTED_GRACE_MS,
} from '../timeouts';
import type { PhaseWalk, Step } from './walk';

// @ref llp/0005-runtime-loop-tools.rfc.md §The app under test is the code on disk
// An app already attached runs the bundle from before the edit; `runtime`, `errors` and `screenshot` read it.
export async function reloadStep(walk: PhaseWalk): Promise<void> {
  const { deps, options, phases, remaining } = walk;
  const { devServerUrl } = walk.report;
  const reloadJson = noReload();
  walk.report.reload = reloadJson;

  if (walk.app.opened != null) {
    phases.push({
      id: 'reload',
      status: 'skipped',
      ms: 0,
      reason: 'this run opened the app, so it has no older bundle to replace',
    });
  } else if (!options.reload) {
    // The verdict is left alone: "is the app throwing where I left it" is the caller's question.
    reloadJson.disposition = 'declined';
    phases.push({
      id: 'reload',
      status: 'skipped',
      ms: 0,
      reason:
        '--no-reload was given, so the app was read on the bundle it already had, which may predate the code on disk',
    });
  } else {
    const { value: reloaded } = await walk.record(
      'reload',
      async () => {
        const result = await deps.reloadApp(devServerUrl, Math.min(RELOAD_TIMEOUT_MS, remaining()));
        reloadJson.knownTargetIds = result.knownTargetIds;
        reloadJson.freshTargets = result.freshTargets;
        reloadJson.commandSocketReconnected = result.commandSocketReconnected;
        reloadJson.targetOutcomes = result.targetOutcomes;
        reloadJson.bundleServed = result.bundleServed;
        reloadJson.reachedOtherPlatforms = result.reachedOtherPlatforms;
        if (result.ok) {
          reloadJson.disposition = 'reloaded';
          reloadJson.verifiedBy = result.verifiedBy;
          return {
            status: 'ok' as const,
            reason: `the app fetched the served bundle again (${result.verifiedBy})`,
            value: result,
          };
        }
        // @ref llp/0021-honest-reports.rfc.md §The rules band. Not `failed`: only the session is unknown.
        reloadJson.disposition = 'unproved';
        return {
          status: 'inconclusive' as const,
          reason: `${result.reason ?? 'nothing was observed to come of the reload'}, so what the phases below read may be the session from before the code on disk`,
          value: result,
        };
      },
      { budgetMs: Math.min(RELOAD_TIMEOUT_MS, remaining()) }
    );
    if (reloaded.ok) {
      // Owes the waits of a fresh open; an unproved reload does not.
      walk.app.noteReloaded();
    }
  }
}

export async function routeStep(walk: PhaseWalk): Promise<Step<null>> {
  const { deps, options, phases } = walk;
  if (options.route == null) {
    phases.push({
      id: 'route',
      status: 'skipped',
      ms: 0,
      reason: 'no --route was given',
    });
    return { next: null };
  }
  const { route } = options;
  if (walk.app.opened?.routeSent) {
    phases.push({ id: 'route', ms: 0, ...routeRow(route, walk.app.opened.shown) });
    return { next: null };
  }
  const { value: opened } = await walk.record('route', async () => {
    // A reload empties the target list for a moment, and an app that is not listed gets loaded again.
    await walk.app.settleAsync();
    // The listed app can still load its bundle, and a link that comes then is lost.
    if (walk.app.movedByThisRun) await evaluateUntilReadableAsync(walk, walk.attachBudget());
    const result = await deps.openRoute(route, walk.report.devServerUrl, walk.attachBudget());
    walk.app.noteOpened(result);
    if (result.exitCode !== 0) {
      return {
        status: 'failed' as const,
        reason: `the device refused the deep link ("${result.command}" exited ${result.exitCode ?? 'on a signal'})`,
        value: result,
      };
    }
    return result.routeSent
      ? { ...routeRow(route, result.shown), value: result }
      : { status: 'inconclusive' as const, reason: routePendingReason(result), value: result };
  });
  if (opened.routeSent) {
    return { next: null };
  }
  walk.skipRest(
    'runtime',
    'the route was not opened, so the app is not on the screen under test',
    'screenshot'
  );
  return {
    stop: await stopWithPicture(
      walk,
      opened.exitCode === 0 ? 'inconclusive' : 'failed',
      'route-pending'
    ),
  };
}

/**
 * @ref ../timeouts §RUNTIME_READY_TIMEOUT_MS. Polls only an app this run moved; asks the
 * runtime whether a bundle ran, since stable target ids do not prove it (llp/0005 §A loaded app).
 */
async function evaluateUntilReadableAsync(
  walk: PhaseWalk,
  budgetMs = Infinity
): Promise<SmokeEvaluateResult> {
  const { deps } = walk;
  const { devServerUrl } = walk.report;
  const limitMs = walk.app.movedByThisRun ? RUNTIME_READY_TIMEOUT_MS : 0;
  const deadline = deps.now() + Math.min(limitMs, budgetMs);
  let unsupportedSince: number | null = null;
  for (;;) {
    const result = await deps.evaluate(devServerUrl);
    const now = deps.now();
    // A reloading runtime answers like one with no debugger (llp/0005 §Android) until it is back.
    const unsupportedFor = result.unsupported ? now - (unsupportedSince ??= now) : 0;
    if (result.ok || now >= deadline || unsupportedFor >= RUNTIME_UNSUPPORTED_GRACE_MS) {
      return result;
    }
    await new Promise((resolve) => setTimeout(resolve, RUNTIME_READY_POLL_MS));
  }
}

export async function runtimeAndErrorsStep(walk: PhaseWalk): Promise<{
  runtime: SmokeEvaluateResult;
  collected: SmokeErrorsResult;
}> {
  const { deps, options } = walk;
  const { devServerUrl } = walk.report;
  // @ref ../timeouts §APP_SETTLE_MS
  await walk.app.settleAsync();

  const { value: runtime } = await walk.record('runtime', async () => {
    const result = await evaluateUntilReadableAsync(walk);
    if (result.ok) {
      return { status: 'ok' as const, value: result };
    }
    return {
      status: 'inconclusive' as const,
      reason: result.unsupported
        ? 'this runtime has no debugger, so an error window from it would be empty whatever the app is doing'
        : (result.reason ?? 'the runtime did not answer'),
      value: result,
    };
  });

  // Opened even for an unreadable runtime, but its empty window is silence, not health
  // (llp/0005-runtime-loop-tools.rfc.md §Android).
  const { value: collected } = await walk.record(
    'errors',
    async () => {
      const result = await deps.collectErrors(devServerUrl, options.windowMs);
      if (!result.ok) {
        return {
          status: 'inconclusive' as const,
          reason: result.reason ?? 'the error window could not be opened',
          value: result,
        };
      }
      const failing = result.records.filter(isFailingRecord);
      if (failing.length > 0) {
        return {
          status: 'failed' as const,
          reason: `${failing.length} ${failing.length === 1 ? 'error' : 'errors'} reported by the app: ${failing[0]!.message}`,
          value: result,
        };
      }
      if (!runtime.ok) {
        return {
          status: 'inconclusive' as const,
          reason: 'the window was empty, and this runtime reports nothing whatever the app does',
          value: result,
        };
      }
      return {
        status: 'ok' as const,
        reason:
          result.records.length > 0
            ? `${result.records.length} console.error ${result.records.length === 1 ? 'line' : 'lines'}, none of them an error the app reported`
            : null,
        value: result,
      };
    },
    { budgetMs: null }
  );
  return { runtime, collected };
}
