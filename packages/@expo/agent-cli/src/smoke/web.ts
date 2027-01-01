// @ref llp/0041-web-smoke.rfc.md
import { devDetachAsync } from '../dev/detachAsync';
import { readDetachedLogSync } from '../dev/logFile';
import { resolveDevOptions } from '../dev/resolveOptions';
import { EXIT_OUTCOME_TIMEOUT, type OutcomeExitCode } from '../exitCodes';
import { followUpsEnabled, reportFollowUps, type FollowUp } from '../followups';
import * as Log from '../log';
import { checkRoute, routeNotFoundError } from '../navigate/routeCheck';
import { PROGRAM_PREFIX } from '../programName';
import { readProjectRoutesAsync } from '../project/routes';
import { discoverDevServerAsync } from '../runtime/discoverDevServer';
import { matchProjectRoot, readReportedProjectRootAsync } from '../runtime/projectRootHeader';
import { wrapUntrustedAppOutput } from '../runtime/untrusted';
import { CommandError } from '../utils/errors';
import { START_DEV_SERVER_ARGV, startPortArgs } from './deps/startArgs';
import { smokeExitCode } from './phases';
import type { WebSmokeOptions } from './resolveOptions';
import { devCommand } from './suggest';
import { BROWSER_START_MIN_MS } from './timeouts';
import {
  checkBrowserPageAsync,
  PageTimeoutError,
  resolveChrome,
  type WebPageReport,
} from './webBrowser';

type Verdict =
  | { outcome: 'passed'; page: WebPageReport; errors: [] }
  | { outcome: 'failed'; page: WebPageReport; errors: string[] }
  | { outcome: 'inconclusive'; page: null; errors: [string]; slowPage: boolean }
  /** No dev server of this project answered, so no browser opened. */
  | NoServer;

interface NoServer {
  outcome: 'failed' | 'inconclusive';
  page: null;
  errors: [string];
  next: FollowUp;
}

interface WebServer {
  devServerUrl: string;
  started: boolean;
  problem: NoServer | null;
}

export async function smokeWebAsync(
  projectRoot: string,
  options: WebSmokeOptions
): Promise<OutcomeExitCode> {
  await assertWebRouteAsync(projectRoot, options);
  const chrome = resolveChrome();
  const server = await findServerAsync(projectRoot, options);
  const verdict = server.problem ?? (await checkPageAsync(chrome, server.devServerUrl, options));
  report(projectRoot, server, verdict, options);
  return smokeExitCode(verdict.outcome);
}

/** A server that this run starts stays up: another run can use it by the time this one ends. */
async function findServerAsync(projectRoot: string, options: WebSmokeOptions): Promise<WebServer> {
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
    try {
      const run = await devDetachAsync(
        projectRoot,
        resolveDevOptions(['--web', ...START_DEV_SERVER_ARGV, ...portArgs]),
        { print: false, reuseRunning: true, preserveEasRequest: true }
      );
      started = run.run === 'started';
    } catch (error) {
      if (!(error instanceof CommandError)) throw error;
      return { devServerUrl: found.devServerUrl, started, problem: startProblem(error, portArgs) };
    }
    found = await discover();
  }
  const { devServerUrl } = found;
  const problem = found.reachable
    ? await foreignProblemAsync(projectRoot, devServerUrl, options)
    : noServer(
        `No dev server of this project answered at ${devServerUrl} (${found.reason ?? 'no answer'}).`,
        portArgs
      );
  return { devServerUrl, started, problem };
}

function noServer(reason: string, portArgs: string[] = []): NoServer {
  return {
    outcome: 'failed',
    page: null,
    errors: [reason],
    next: {
      id: 'dev-web',
      command: devCommand('web', ['--detach --wait-ready', ...portArgs].join(' ')),
      why: 'Web smoke needs a dev server of this project. This starts one.',
    },
  };
}

/** The message of the error has the reason, and the output of the server between its own marks. */
function startProblem(error: CommandError, portArgs: string[]): NoServer {
  const problem = noServer(error.message, portArgs);
  if (error.exitCode === EXIT_OUTCOME_TIMEOUT) problem.outcome = 'inconclusive';
  if (error.suggestedCommand) {
    const why = 'The dev server did not start. This is the next step for that error.';
    problem.next = { id: 'dev-start', command: error.suggestedCommand, why };
  }
  return problem;
}

/** Discovery trusts the URL that the user names, so its project is checked here. */
async function foreignProblemAsync(
  projectRoot: string,
  devServerUrl: string,
  options: WebSmokeOptions
): Promise<NoServer | null> {
  if (options.devServerUrl == null) return null;
  const reported = await readReportedProjectRootAsync(devServerUrl, options.timeoutMs);
  return reported.kind === 'header' && matchProjectRoot(reported.root, projectRoot) === false
    ? noServer(`The dev server at ${devServerUrl} serves ${reported.root}, not this project.`)
    : null;
}

async function checkPageAsync(
  chrome: string,
  devServerUrl: string,
  options: WebSmokeOptions
): Promise<Verdict> {
  const interrupted = new AbortController();
  const interrupt = () => interrupted.abort(new Error('Web smoke was interrupted.'));
  // Chrome has its own process group, so a signal to this process does not stop it.
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
  for (const signal of signals) process.on(signal, interrupt);
  const { timeoutMs, windowMs } = options;
  try {
    const { page, errors } = await checkBrowserPageAsync(
      chrome,
      new URL(options.route, devServerUrl),
      { minStartMs: BROWSER_START_MIN_MS, pageMs: timeoutMs + windowMs, windowMs },
      interrupted.signal
    );
    return errors.length
      ? { outcome: 'failed', page, errors }
      : { outcome: 'passed', page, errors: [] };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const slowPage = error instanceof PageTimeoutError;
    return { outcome: 'inconclusive', page: null, errors: [reason], slowPage };
  } finally {
    for (const signal of signals) process.off(signal, interrupt);
  }
}

function webFollowUps(
  projectRoot: string,
  { devServerUrl, started }: WebServer,
  verdict: Verdict
): FollowUp[] {
  const followups: FollowUp[] = [];
  // A browser that does not start, or that stops, has no cause in the log of the dev server.
  const serverCanBeTheCause =
    verdict.outcome === 'failed' || ('slowPage' in verdict && verdict.slowPage);
  if ('next' in verdict) {
    followups.push(verdict.next);
  } else if (serverCanBeTheCause && readDetachedLogSync(projectRoot, 1)) {
    followups.push({
      id: 'dev-logs',
      command: `${PROGRAM_PREFIX} dev:logs`,
      why: 'A failed bundle or server render reaches the browser as an HTTP error only. The log of a detached dev server names the file and the cause.',
    });
  }
  if (started) {
    followups.push({
      id: 'dev-stop',
      command: `${PROGRAM_PREFIX} dev:stop`,
      why: `Web smoke started the dev server at ${devServerUrl} and left it running. This stops it.`,
    });
  }
  return followups;
}

function report(
  projectRoot: string,
  server: WebServer,
  verdict: Verdict,
  options: WebSmokeOptions
) {
  const { devServerUrl, started } = server;
  const { outcome, page, errors } = verdict;
  const followups = followUpsEnabled(options.followups)
    ? webFollowUps(projectRoot, server, verdict)
    : [];
  const errorText = errors.join('\n');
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
          ...(errors.length
            ? ['next' in verdict ? errorText : wrapUntrustedAppOutput(errorText)]
            : []),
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
