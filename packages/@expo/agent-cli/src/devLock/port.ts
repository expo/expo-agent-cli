// @ref llp/0004-smart-start-and-project-state.rfc.md §Dev-server lock
// Which port the dev server actually listens on.
//
// The wrapper cannot know: `expo start` walks past a taken port, and `expo run:ios` starts a dev
// server the wrapper passed no port to at all. What it can do is read Metro's `metro:instantiate`
// event, which the Expo CLI sends to this process's `2g` event log, and only trust events the
// current run sent.

import path from 'path';

import { matchProjectRoot, readReportedProjectRootAsync } from '../runtime/projectRootHeader';
import { EVENT_FILE_POLL_MS, followEvents, readEventFile } from '../utils/eventLog';

/** Where `npx expo start` listens when nothing says otherwise. */
export const DEFAULT_DEV_SERVER_PORT = 8081;

/** How long the dev server gets to report its port before the fallbacks are used. */
export const PORT_WATCH_TIMEOUT_MS = 20_000;

/** Metro's report of the port it listens on. */
const METRO_EVENT = 'metro:instantiate';

/** Structured log `expo start` writes its `metro:instantiate` event into, relative to a project. */
const START_LOG_SEGMENTS = ['.expo', 'dev', 'logs', 'start.log'];

/**
 * Last `metro:instantiate` port in `projectRoot/.expo/dev/logs/start.log`, or null.
 *
 * Only `@expo/cli` 57 writes this file. The dev-server lock does not read it; discovery and the
 * port-collision check still do.
 *
 * The log outlives the dev server that wrote it, so an entry alone proves nothing: without
 * `since` the port is a candidate a caller still has to probe, and with `since` an entry from an
 * earlier run is dropped outright. `2g` timestamps every line in the `_t` field, in epoch
 * milliseconds, which is what makes the cutoff possible.
 *
 * @param since Epoch milliseconds; entries written before this are ignored, as is an entry with
 * no timestamp at all — a line that cannot prove it belongs to this run does not get to.
 */
export function readLastLoggedDevServerPort(
  projectRoot: string,
  { since }: { since?: number } = {}
): number | null {
  const events = readEventFile(path.join(projectRoot, ...START_LOG_SEGMENTS), {
    name: METRO_EVENT,
    since,
  });
  return events.map(({ port }) => port).findLast((port) => typeof port === 'number') ?? null;
}

/** Whether the flags of an `expo start` ask for Expo Go. It refuses `--go` with `--dev-client`. */
export function hasGoFlag(args: string[]): boolean {
  return args.includes('--go') || args.includes('-g');
}

/** The port of a URL on this machine, or null for a remote URL or one that names no port. */
export function localPortOf(url: string): number | null {
  try {
    const parsed = new URL(url);
    return ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname) && parsed.port
      ? Number(parsed.port)
      : null;
  } catch {
    return null;
  }
}

/**
 * The `--port` (or `-p`) value of an `expo` invocation, or null when it names none.
 *
 * Scanning stops at `--`: `expo start` forwards everything after the separator, so a `--port`
 * there belongs to something else.
 */
export function readPortArg(args: string[]): number | null {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === '--') {
      return null;
    }
    const value =
      arg === '--port' || arg === '-p'
        ? args[index + 1]
        : /^(--port|-p)=/.test(arg)
          ? arg.slice(arg.indexOf('=') + 1)
          : undefined;
    if (value == null) {
      continue;
    }
    const port = Number(value);
    if (Number.isInteger(port) && port > 0) {
      return port;
    }
  }
  return null;
}

export interface ResolvedDevServerPort {
  port: number;
  /** `reported`: Metro reported it in its event log. `arg`: the command line asked for it. `default`: neither. */
  source: 'reported' | 'arg' | 'default';
}

export interface ResolveDevServerPortOptions {
  /** Epoch milliseconds of the spawn; log entries older than this belong to an earlier run. */
  since: number;
  /**
   * Whether the dev server is still running. Waiting stops as soon as it is not. Required: the
   * watch that follows a foreign fallback port has no deadline but this one.
   */
  isRunning: () => boolean;
  /**
   * Settles when the dev server has stopped, which cuts the wait between two reads short.
   *
   * Without it a dev server that fails immediately would still cost a full `intervalMs` before
   * `isRunning` is consulted again, and that delay is added to every failed start.
   */
  stopped?: Promise<unknown>;
  intervalMs?: number;
  timeoutMs?: number;
  /**
   * Called with the answer as soon as there is one, before the lock does anything with it.
   *
   * For a caller that has to say something about the dev server it started — where to open it, in
   * the follow-ups — and must not say it about a port nothing reported. `source` is the whole
   * point: `default` means neither the dev server nor the command line named a port, so there is
   * nothing to vouch for.
   */
  onResolved?: (resolved: ResolvedDevServerPort) => void;
  /** Whether a dev server of another project answers on this port. Read off `/status` by default. */
  servesAnotherProject?: (port: number) => Promise<boolean>;
}

/** How long the fallback port's `/status` may take to name its project. */
const FOREIGN_CHECK_TIMEOUT_MS = 1000;

/**
 * Wait for the dev server to report its port, then fall back to what the command line asked for.
 *
 * A reported port whose `/status` names another project is never the answer: it is another run's
 * report in a shared `LOG_EVENTS` file. Neither is such a fallback port [observed — live suite,
 * 2026-10-05: a lock on 8081 pointed at another project's Metro]; the report is then waited for
 * for as long as the dev server runs.
 *
 * @returns the port, or null when the dev server stopped and the only port left to name serves
 * another project.
 */
export async function resolveDevServerPortAsync(
  projectRoot: string,
  args: string[],
  {
    since,
    isRunning,
    stopped,
    intervalMs = EVENT_FILE_POLL_MS,
    timeoutMs = PORT_WATCH_TIMEOUT_MS,
    onResolved,
    servesAnotherProject = (port) => servesAnotherProjectAsync(projectRoot, port),
  }: ResolveDevServerPortOptions
): Promise<ResolvedDevServerPort | null> {
  const answer = (resolved: ResolvedDevServerPort): ResolvedDevServerPort => {
    onResolved?.(resolved);
    return resolved;
  };
  const done = new AbortController();
  const untilStopped = (deadline: number) =>
    whileRunningAsync({ deadline, isRunning, stopped, intervalMs, signal: done.signal });

  try {
    // Another run can write to a shared `LOG_EVENTS` file, so each port is a candidate to check.
    const reports = followEvents(METRO_EVENT, { since, signal: done.signal, intervalMs });
    // Settles only on a report: a log that this process cannot read back is no answer, and the
    // deadline and the dev server decide.
    const ownReport = (async () => {
      for await (const { port } of reports) {
        if (typeof port === 'number' && !(await servesAnotherProject(port))) {
          return port;
        }
      }
      return new Promise<never>(() => {});
    })();

    const reported = await Promise.race([ownReport, untilStopped(Date.now() + timeoutMs)]);
    if (reported != null) {
      return answer({ port: reported, source: 'reported' });
    }

    const requested = readPortArg(args);
    const fallback: ResolvedDevServerPort =
      requested != null
        ? { port: requested, source: 'arg' }
        : { port: DEFAULT_DEV_SERVER_PORT, source: 'default' };
    if (!(await servesAnotherProject(fallback.port))) {
      return answer(fallback);
    }
    const late = await Promise.race([ownReport, untilStopped(Infinity)]);
    return late != null ? answer({ port: late, source: 'reported' }) : null;
  } finally {
    done.abort();
  }
}

/** Whether another project's dev server answers on `port`, per the `/status` header; the default check. */
export async function servesAnotherProjectAsync(
  projectRoot: string,
  port: number
): Promise<boolean> {
  const reported = await readReportedProjectRootAsync(
    `http://127.0.0.1:${port}`,
    FOREIGN_CHECK_TIMEOUT_MS
  );
  return reported.kind === 'header' && matchProjectRoot(reported.root, projectRoot) === false;
}

/**
 * Resolves null once the dev server stops, `deadline` passes, or `signal` aborts. `isRunning` is
 * asked every `intervalMs`; `stopped` cuts that wait short.
 */
async function whileRunningAsync({
  deadline,
  isRunning,
  stopped,
  intervalMs,
  signal,
}: {
  deadline: number;
  isRunning: () => boolean;
  stopped?: Promise<unknown>;
  intervalMs: number;
  signal: AbortSignal;
}): Promise<null> {
  let gone = false;
  stopped?.then(
    () => (gone = true),
    () => (gone = true)
  );
  while (!gone && isRunning() && Date.now() < deadline && !signal.aborted) {
    await waitAsync(Math.min(intervalMs, deadline - Date.now()), signal, stopped);
  }
  return null;
}

/**
 * Wait out `ms`, or until `signal` aborts or `stopped` settles.
 *
 * The timer is deliberately not unref'd: the caller is awaiting this, and a process whose only
 * pending work is unref'd exits with the event loop instead of finishing it.
 */
function waitAsync(ms: number, signal: AbortSignal, stopped?: Promise<unknown>): Promise<void> {
  return new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener('abort', finish, { once: true });
    stopped?.then(finish, finish);
  });
}
