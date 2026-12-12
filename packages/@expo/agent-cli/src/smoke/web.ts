// @ref llp/0040-web-smoke.rfc.md
import { devDetachAsync, type DevDetachOptions } from '../dev/detachAsync';
import { resolveDevOptions } from '../dev/resolveOptions';
import { EXIT_OK, EXIT_OUTCOME_FAILED, EXIT_OUTCOME_TIMEOUT } from '../exitCodes';
import * as Log from '../log';
import { checkRoute, routeNotFoundError } from '../navigate/routeCheck';
import { readProjectRoutesAsync } from '../project/routes';
import { PROGRAM_PREFIX } from '../programName';
import { discoverDevServerAsync } from '../runtime/discoverDevServer';
import { wrapUntrustedAppOutput } from '../runtime/untrusted';
import { startPortArgs } from './deps/startArgs';
import type { WebSmokeOptions } from './resolveOptions';
import { checkBrowserPageAsync, resolveChrome } from './webBrowser';

export async function smokeWebAsync(projectRoot: string, options: WebSmokeOptions) {
  await assertWebRouteAsync(projectRoot, options);
  const chrome = resolveChrome();
  const controller = new AbortController();
  const interrupt = () => controller.abort(new Error('Web smoke was interrupted.'));
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  const deadline = Date.now() + options.timeoutMs;
  const timeout = AbortSignal.timeout(options.timeoutMs);
  const signal = AbortSignal.any([controller.signal, timeout]);
  const explicitUrl = options.devServerUrl;
  const portArgs =
    explicitUrl && new URL(explicitUrl).protocol === 'http:' ? startPortArgs(explicitUrl) : [];
  const child: { stopAsync?: () => Promise<boolean> } = {};
  let started = false;
  let devServerUrl: string | null = null;
  let page: Awaited<ReturnType<typeof checkBrowserPageAsync>> | null = null;
  let errors: string[] = [];
  let inconclusive = false;
  try {
    const found = await discoverDevServerAsync(options.devServerUrl ?? undefined, {
      projectRoot,
      signal:
        options.devServerUrl == null
          ? AbortSignal.any([signal, AbortSignal.timeout(3000)])
          : signal,
    });
    signal.throwIfAborted();
    if (found.reachable) {
      devServerUrl = found.devServerUrl;
    } else if (options.bootstrap && (options.devServerUrl == null || portArgs.length > 0)) {
      const run = await startWebServerAsync(
        projectRoot,
        portArgs,
        deadline,
        signal,
        (_pid, stopAsync) => {
          child.stopAsync = stopAsync;
        }
      );
      started = run.run === 'started';
      if (portArgs.length && new URL(run.url).port !== portArgs[1]) {
        throw new Error(
          `The dev server resolved to ${run.url}, outside the requested port ${portArgs[1]}.`
        );
      }
      devServerUrl = explicitUrl ?? run.url;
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
    inconclusive =
      signal.aborted || (error instanceof DOMException && error.name === 'TimeoutError');
    errors = [error instanceof Error ? error.message : String(error)];
  } finally {
    if (child.stopAsync && !(await child.stopAsync())) {
      errors.push('The dev server started by web smoke did not stop.');
    }
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
  }
  const outcome = !errors.length ? 'passed' : inconclusive ? 'inconclusive' : 'failed';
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
          ...(page?.scripts === 0 && !errors.length
            ? ['  HTML loaded. No script transfers completed.']
            : []),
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
  deadline: number,
  signal: AbortSignal,
  onSpawn: NonNullable<DevDetachOptions['onSpawn']>
) {
  const options = resolveDevOptions([
    '--web',
    '--detach',
    '--wait-ready',
    '--no-followups',
    ...portArgs,
  ]);
  signal.throwIfAborted();
  options.detachTimeoutMs = Math.min(options.detachTimeoutMs, Math.max(1, deadline - Date.now()));
  return await devDetachAsync(projectRoot, options, {
    print: false,
    reuseRunning: true,
    preserveEasRequest: true,
    headlessWeb: true,
    signal,
    onSpawn,
  });
}

async function assertWebRouteAsync(projectRoot: string, options: WebSmokeOptions) {
  if (!options.routeCheck) return;
  const table = await readProjectRoutesAsync(projectRoot);
  const route = new URL(options.route, 'http://localhost').pathname;
  const result = checkRoute({ route, table, enabled: true, isFullUrl: false });
  if (result.ok === false)
    throw routeNotFoundError(route, table, { command: 'smoke', platform: 'web' });
}
