// @ref llp/0040-web-smoke.rfc.md
import { devDetachAsync } from '../dev/detachAsync';
import { signalAndWaitAsync } from '../dev/processStop';
import { resolveDevOptions } from '../dev/resolveOptions';
import { EXIT_OK, EXIT_OUTCOME_FAILED, EXIT_OUTCOME_TIMEOUT } from '../exitCodes';
import * as Log from '../log';
import { checkRoute, routeNotFoundError } from '../navigate/routeCheck';
import { readProjectRoutesAsync } from '../project/routes';
import { PROGRAM_PREFIX } from '../programName';
import { discoverDevServerAsync } from '../runtime/discoverDevServer';
import { resolveDevServerTarget } from '../runtime/devServer';
import { wrapUntrustedAppOutput } from '../runtime/untrusted';
import { resolveDuration, strayArgumentError } from '../utils/args';
import { CommandError } from '../utils/errors';
import {
  DEFAULT_SMOKE_START_TIMEOUT_MS,
  DEFAULT_SMOKE_TIMEOUT_MS,
  DEFAULT_SMOKE_WINDOW_MS,
  type parseSmokeArgs,
} from './resolveOptions';
import { startPortArgs } from './deps/startArgs';
import { checkBrowserPageAsync, resolveChrome } from './webBrowser';

export function resolveWebSmokeOptions(args: ReturnType<typeof parseSmokeArgs>) {
  if (args._.length) {
    throw strayArgumentError('smoke', args._, {
      hint: `Pass the route as a flag: ${PROGRAM_PREFIX} smoke --web --route ${args._[0]}`,
    });
  }
  if (args['--ios'] || args['--android'] || (args['--platform'] && args['--platform'] !== 'web')) {
    throw new CommandError(
      'BAD_ARGS',
      'Web smoke checks one platform. Pass --web or --platform web on its own.'
    );
  }
  for (const flag of ['--eas', '--screenshot', '--reload', '--no-reload'] as const) {
    if (args[flag])
      throw new CommandError('BAD_ARGS', `${flag} is only supported for native smoke checks.`);
  }
  if (args['--start'] && args['--no-start']) {
    throw new CommandError('BAD_ARGS', 'Pass one of --start and --no-start.');
  }

  const route = args['--route'] ?? '/';
  // URLs normalize control characters, including those between two slashes.
  const unsafe = Array.from(route).some((char) => char.charCodeAt(0) <= 32 || char === '\\');
  if (!route.startsWith('/') || route.startsWith('//') || unsafe) {
    throw new CommandError('BAD_ARGS', 'Pass a project-relative route beginning with /.');
  }
  const bootstrap = !args['--no-start'];
  return {
    route,
    checkRoute: args['--route'] != null && !args['--no-route-check'],
    bootstrap,
    json: !!args['--json'],
    windowMs: resolveDuration(args['--window'], '--window', DEFAULT_SMOKE_WINDOW_MS, {
      allowZero: false,
    }),
    timeoutMs: resolveDuration(
      args['--timeout'],
      '--timeout',
      bootstrap ? DEFAULT_SMOKE_START_TIMEOUT_MS : DEFAULT_SMOKE_TIMEOUT_MS,
      { allowZero: false }
    ),
    devServerUrl: resolveDevServerTarget(args['--dev-server-url'], args['--port'], 'smoke'),
  };
}

export async function smokeWebAsync(
  projectRoot: string,
  options: ReturnType<typeof resolveWebSmokeOptions>
) {
  await assertWebRouteAsync(projectRoot, options);
  const chrome = resolveChrome();
  const controller = new AbortController();
  const interrupt = () => controller.abort(new Error('Web smoke was interrupted.'));
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  const timeout = AbortSignal.timeout(options.timeoutMs);
  const signal = AbortSignal.any([controller.signal, timeout]);
  const portArgs = startPortArgs(options.devServerUrl);
  let pid: number | undefined;
  let started = false;
  let devServerUrl: string | null = null;
  let page: Awaited<ReturnType<typeof checkBrowserPageAsync>> | null = null;
  let errors: string[] = [];
  try {
    const found = await discoverDevServerAsync(options.devServerUrl ?? undefined, {
      projectRoot,
      signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
    });
    signal.throwIfAborted();
    if (found.reachable) {
      devServerUrl = found.devServerUrl;
    } else if (options.bootstrap && (options.devServerUrl == null || portArgs.length > 0)) {
      const run = await startWebServerAsync(projectRoot, portArgs, options.timeoutMs, (spawned) => {
        pid = spawned;
      });
      started = run.run === 'started';
      const serving = await discoverDevServerAsync(options.devServerUrl ?? undefined, {
        projectRoot,
        signal,
      });
      if (!serving.reachable) throw new Error('The dev server started but did not answer.');
      devServerUrl = serving.devServerUrl;
    } else {
      throw new Error(
        `No Expo dev server answered at ${found.devServerUrl}. Run "${PROGRAM_PREFIX} dev --web --detach" or pass the running server's URL.`
      );
    }
    signal.throwIfAborted();
    const url = new URL(options.route, devServerUrl);
    page = await checkBrowserPageAsync(chrome, url, options.windowMs, signal);
    errors = page.errors;
  } catch (error) {
    errors = [error instanceof Error ? error.message : String(error)];
  } finally {
    if (pid != null) {
      const stopped = await signalAndWaitAsync(
        pid,
        devServerUrl ? Number(new URL(devServerUrl).port) : 0,
        {
          signal: 'SIGTERM',
          timeoutMs: 10000,
        },
        Date.now()
      );
      if (!stopped.stopped) errors.push(stopped.detail ?? `Could not stop dev process ${pid}.`);
    }
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
  }
  const outcome = !errors.length ? 'passed' : signal.aborted ? 'inconclusive' : 'failed';
  const report = {
    ok: outcome === 'passed',
    outcome,
    platform: 'web',
    devServerUrl,
    route: options.route,
    started,
    page,
    errors,
    untrusted: ['errors', 'page.errors', 'page.url'],
  };
  Log.log(
    options.json
      ? JSON.stringify(report, null, 2)
      : [
          `Web smoke ${outcome}: ${devServerUrl ?? ''}${options.route}`,
          ...(errors.length ? [wrapUntrustedAppOutput(errors.join('\n'))] : []),
        ].join('\n')
  );
  return outcome === 'passed'
    ? EXIT_OK
    : outcome === 'inconclusive'
      ? EXIT_OUTCOME_TIMEOUT
      : EXIT_OUTCOME_FAILED;
}

async function startWebServerAsync(
  projectRoot: string,
  portArgs: string[],
  timeoutMs: number,
  onSpawn: (pid: number) => void
) {
  const options = resolveDevOptions([
    '--web',
    '--detach',
    '--wait-ready',
    '--no-followups',
    ...portArgs,
  ]);
  options.detachTimeoutMs = Math.min(options.detachTimeoutMs, timeoutMs);
  return await devDetachAsync(projectRoot, options, {
    print: false,
    reuseRunning: true,
    preserveEasRequest: true,
    headlessWeb: true,
    onSpawn,
  });
}

async function assertWebRouteAsync(
  projectRoot: string,
  options: ReturnType<typeof resolveWebSmokeOptions>
) {
  if (!options.checkRoute) return;
  const table = await readProjectRoutesAsync(projectRoot);
  const route = new URL(options.route, 'http://localhost').pathname;
  const result = checkRoute({ route, table, enabled: true, isFullUrl: false });
  if (result.ok === false)
    throw routeNotFoundError(route, table, { command: 'smoke', platform: 'web' });
}
