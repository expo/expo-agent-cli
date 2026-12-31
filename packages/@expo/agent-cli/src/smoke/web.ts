// @ref llp/0041-web-smoke.rfc.md
import { devDetachAsync } from '../dev/detachAsync';
import { resolveDevOptions } from '../dev/resolveOptions';
import type { OutcomeExitCode } from '../exitCodes';
import { followUpsEnabled, reportFollowUps, type FollowUp } from '../followups';
import * as Log from '../log';
import { checkRoute, routeNotFoundError } from '../navigate/routeCheck';
import { PROGRAM_PREFIX } from '../programName';
import { readProjectRoutesAsync } from '../project/routes';
import { discoverDevServerAsync } from '../runtime/discoverDevServer';
import { wrapUntrustedAppOutput } from '../runtime/untrusted';
import { startPortArgs } from './deps/startArgs';
import { smokeExitCode } from './phases';
import type { WebSmokeOptions } from './resolveOptions';
import { checkBrowserPageAsync, resolveChrome, type WebPageReport } from './webBrowser';

/** `failed` with no page: no dev server answered, so no browser opened. */
type Verdict =
  | { outcome: 'passed'; page: WebPageReport; errors: [] }
  | { outcome: 'failed'; page: WebPageReport | null; errors: string[] }
  | { outcome: 'inconclusive'; page: null; errors: [string] };

interface WebServer {
  devServerUrl: string;
  started: boolean;
}

export async function smokeWebAsync(
  projectRoot: string,
  options: WebSmokeOptions
): Promise<OutcomeExitCode> {
  await assertWebRouteAsync(projectRoot, options);
  const chrome = resolveChrome();
  const server = await findServerAsync(projectRoot, options);
  const verdict: Verdict =
    server.missing == null
      ? await checkPageAsync(chrome, server.devServerUrl, options)
      : { outcome: 'failed', page: null, errors: [server.missing] };
  report(server, verdict, options);
  return smokeExitCode(verdict.outcome);
}

/** A server that this run starts stays up: another run can use it by the time this one ends. */
async function findServerAsync(
  projectRoot: string,
  options: WebSmokeOptions
): Promise<WebServer & { missing: string | null }> {
  const discover = () =>
    discoverDevServerAsync(options.devServerUrl ?? undefined, {
      projectRoot,
      signal: AbortSignal.timeout(options.timeoutMs),
    });
  let found = await discover();
  let started = false;
  const portArgs = startPortArgs(options.devServerUrl);
  const startable =
    options.devServerUrl == null || (options.devServerUrl.startsWith('http:') && portArgs.length);
  if (!found.reachable && options.bootstrap && startable) {
    // The checked browser is headless, so Expo CLI must not open the user's browser.
    process.env.BROWSER = 'none';
    const run = await devDetachAsync(
      projectRoot,
      resolveDevOptions(['--web', '--detach', '--wait-ready', ...portArgs]),
      { print: false, reuseRunning: true, preserveEasRequest: true }
    );
    started = run.run === 'started';
    found = await discover();
  }
  const { devServerUrl } = found;
  return {
    devServerUrl,
    started,
    missing: found.reachable
      ? null
      : `No dev server of this project answered at ${devServerUrl} (${found.reason ?? 'no answer'}). Run "${PROGRAM_PREFIX} dev --web --detach --wait-ready", or pass the URL of the running server.`,
  };
}

async function checkPageAsync(
  chrome: string,
  devServerUrl: string,
  options: WebSmokeOptions
): Promise<Verdict> {
  const interrupted = new AbortController();
  const interrupt = () => interrupted.abort(new Error('Web smoke was interrupted.'));
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  const timeout = AbortSignal.timeout(options.timeoutMs);
  try {
    const { page, errors } = await checkBrowserPageAsync(
      chrome,
      new URL(options.route, devServerUrl),
      options,
      AbortSignal.any([interrupted.signal, timeout])
    );
    return errors.length
      ? { outcome: 'failed', page, errors }
      : { outcome: 'passed', page, errors: [] };
  } catch (error) {
    const reason =
      error === timeout.reason
        ? `The page did not finish loading within ${options.timeoutMs}ms.`
        : error instanceof Error
          ? error.message
          : String(error);
    return { outcome: 'inconclusive', page: null, errors: [reason] };
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
  }
}

function report(
  { devServerUrl, started }: WebServer,
  { outcome, page, errors }: Verdict,
  options: WebSmokeOptions
) {
  const followups: FollowUp[] =
    started && followUpsEnabled(options.followups)
      ? [
          {
            id: 'dev-stop',
            command: `${PROGRAM_PREFIX} dev:stop`,
            why: `Web smoke started the dev server at ${devServerUrl} and left it running. This stops it.`,
          },
        ]
      : [];
  Log.log(
    options.json
      ? JSON.stringify(
          {
            ok: outcome === 'passed',
            outcome,
            platform: options.platform,
            devServerUrl,
            route: options.route,
            started,
            page,
            errors,
            untrusted: ['errors', 'page.url'],
            followups,
          },
          null,
          2
        )
      : [
          `Web smoke ${outcome}: ${devServerUrl}${options.route}`,
          ...(page ? [`  HTTP ${page.status}, ${page.scripts} scripts loaded`] : []),
          ...(errors.length ? [wrapUntrustedAppOutput(errors.join('\n'))] : []),
        ].join('\n')
  );
  reportFollowUps('smoke', followups, { json: options.json });
}

async function assertWebRouteAsync(projectRoot: string, options: WebSmokeOptions) {
  if (!options.routeCheck) return;
  const table = await readProjectRoutesAsync(projectRoot);
  const route = new URL(options.route, 'http://localhost').pathname;
  const result = checkRoute({ route, table, enabled: true, isFullUrl: false });
  if (result.ok === false) {
    throw routeNotFoundError(route, table, { command: 'smoke', platform: 'web' });
  }
}
