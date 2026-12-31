import type { RegisteredCleanup, SmokeAppFit } from '../contract';
import { noScreenshot } from '../results';
import type { PhaseWalk, Step, WalkRun } from './walk';

// The first look is not a phase of its own; its time is counted in `dev-server`.
export async function devServerStep(walk: PhaseWalk): Promise<Step<null>> {
  const { deps, options, environment, cleanups, phases, report } = walk;
  let started = false;
  // @ref llp/0005-runtime-loop-tools.rfc.md §It builds what the app needs, and says so first
  let buildAttempted = false;
  let devServerMs = 0;
  // @ref llp/0005-runtime-loop-tools.rfc.md §The gate says what it is doing while it does it
  // Said by hand: this row is pushed by hand, not through `record`.
  deps.progress('dev-server', null);
  const lookAt = deps.now();
  let discovery = await deps.discoverDevServer(options.devServerUrl);
  devServerMs += deps.now() - lookAt;

  if (discovery.reachable) {
    environment.devServer = 'reused';
  } else if (options.bootstrap) {
    // @ref llp/0015-backend-selection-and-config.rfc.md §The device backend
    if (options.configuredEas && deps.cloudRoute.current === 'fallback') {
      deps.cloudRoute.current = 'required';
    }
    // Registered before the start, so a start that got halfway is still put back.
    const cleanup: RegisteredCleanup = {
      resource: 'dev-server',
      target: null,
      release: () => deps.stopDevServer(),
    };
    cleanups.push(cleanup);
    const { value: start } = await walk.record(
      'start-dev-server',
      async () => {
        const result = await deps.startDevServer();
        buildAttempted = result.built === true;
        return result.ok && result.devServerUrl != null
          ? {
              status: 'ok' as const,
              reason: result.started
                ? `started for this run at ${result.devServerUrl}, and stopped again afterwards`
                : `another run of this project was starting it; this run used it at ${result.devServerUrl} and leaves it running`,
              value: result,
            }
          : {
              status: result.appFit ? ('inconclusive' as const) : ('failed' as const),
              reason: result.reason,
              value: result,
            };
      },
      { bootstrap: true }
    );
    // Another run's dev server, and no child of ours: not ours to stop.
    const at = cleanups.indexOf(cleanup);
    if (!start.started && !start.spawned && at >= 0) cleanups.splice(at, 1);
    if (start.appFit) {
      Object.assign(report, { devServerUrl: discovery.devServerUrl, discovery });
      return { stop: staleSessionExit(walk, start.appFit) };
    }
    if (start.ok && start.devServerUrl != null) {
      started = start.started;
      environment.devServer = start.started ? 'started' : 'reused';
      environment.boundDevice = start.bound
        ? {
            ...start.bound,
            released: start.bound.action === 'existing' || !start.started ? null : false,
            shutDown: false,
          }
        : null;
      // Discovered, not named, so `source` never says `flag` without one (llp/0005 §One preflight for the runtime family).
      const againAt = deps.now();
      discovery = await deps.discoverDevServer(options.devServerUrl);
      devServerMs += deps.now() - againAt;
    } else {
      environment.devServer = 'failed';
    }
  }

  phases.push({
    id: 'dev-server',
    status: discovery.reachable ? 'ok' : 'failed',
    ms: devServerMs,
    reason: discovery.reachable
      ? started
        ? 'the dev server started above answered'
        : null
      : started
        ? `a dev server was started and nothing answered at ${discovery.devServerUrl} afterwards`
        : environment.devServer === 'failed'
          ? `nothing answered at ${discovery.devServerUrl}, and the start above did not produce one`
          : `nothing answered at ${discovery.devServerUrl} (${discovery.reason ?? 'no answer'})`,
  });

  Object.assign(report, {
    devServerUrl: discovery.devServerUrl,
    discovery,
    started,
    buildAttempted,
  });
  if (!discovery.reachable) {
    walk.skipRest('bundler-ready', 'no dev server answered, so nothing could be read');
    return {
      stop: walk.done('failed', {
        screenshot: noScreenshot('no dev server answered, so nothing was opened to photograph'),
      }),
    };
  }
  return { next: null };
}

function staleSessionExit(walk: PhaseWalk, { mismatch, kind, onSession }: SmokeAppFit): WalkRun {
  walk.skipRest('dev-server', 'no dev server was started, so nothing could be read');
  return walk.done('inconclusive', {
    appMismatch: mismatch,
    appMismatchKind: kind,
    mismatchOnSession: onSession,
    screenshot: noScreenshot('no dev server was started, so nothing was opened'),
  });
}
