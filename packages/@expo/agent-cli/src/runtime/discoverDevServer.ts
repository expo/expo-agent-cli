// @ref llp/0005-runtime-loop-tools.rfc.md
// Find the dev server a runtime command talks to: the discovery ladder over `./devServer.ts`'s probe.

import { readLastDevRequest } from '../dev/lastRequest';
import {
  readDevServerLockAsync,
  readLastLoggedDevServerPort,
  type DevServerLockInfo,
} from '../devLock';
import { raceWithTimeoutAsync } from '../utils/raceWithTimeout';
import { matchProjectRoot, readReportedProjectRootAsync } from './projectRootHeader';
import { rejectedServersMiss } from './rejectedServers';
import {
  DEFAULT_DEV_SERVER_URL,
  DEV_SERVER_SCAN_PORTS,
  normalizeDevServerUrl,
  probeDevServerAsync,
  type DevServerDiscovery,
  type DevServerProbe,
} from './devServer';

type Step = Pick<DevServerDiscovery, 'devServerUrl' | 'source'>;

const DEFAULT_STEP: Step = { devServerUrl: DEFAULT_DEV_SERVER_URL, source: 'default' };

/**
 * The servers that this project recorded, best first. Each is only a candidate until its `/status`
 * names this project: the lock names its port before Metro binds it, and the log and the last
 * request outlive their server. The log finds a server that `expo start` started with no lock.
 */
function recordedSteps(projectRoot: string, lock: DevServerLockInfo | null): Step[] {
  const ports = [
    { port: readLastLoggedDevServerPort(projectRoot), source: 'log' as const },
    { port: readLastDevRequest(projectRoot)?.port, source: 'last-request' as const },
  ];
  return [
    ...(lock ? [{ devServerUrl: normalizeDevServerUrl(lock.url), source: 'lock' as const }] : []),
    ...ports.flatMap(({ port, source }) =>
      port == null ? [] : [{ devServerUrl: localUrl(port), source }]
    ),
  ];
}

function localUrl(port: number): string {
  return `http://127.0.0.1:${port}`;
}

/**
 * How long a server that answered the probe gets to name its project root on `GET /status`. Longer
 * than the probe's budget, so a `/status` that is slow but answers inside it is accepted; one that
 * stalls past it is unproved, which callers show as not running. `status` passes its own, shorter
 * budget, because it is a report with a deadline where `navigate` is an action.
 */
const STATUS_READ_TIMEOUT_MS = 3000;

// @ref llp/0004-smart-start-and-project-state.rfc.md §Discovery ladder — the steps, what
// each one proves, and why none may be skipped on the strength of a faster one.
/**
 * Probe for a dev server. An explicit URL is probed alone (the user named it, so no guessing);
 * without one, the project's lock and the ports it used before are tried, then 8081, and, only when
 * none of them answers, the next few ports `expo start` falls back to are scanned in parallel with a
 * short timeout each.
 *
 * A server found on a port must prove it is this project's: when `projectRoot` is given, the
 * `X-React-Native-Project-Root` header of its `GET /status` is compared with it. A mismatch is a
 * foreign server and the search goes on; when nothing else matches, the result is unreachable and
 * names the foreign servers in {@link DevServerProbe.foreignServers}. A server that sends no header
 * (an older dev server) is accepted. A server whose `/status` does not answer within
 * `statusTimeoutMs` proves nothing and is not accepted; the reason names it. A socket error on that
 * read gets one retry.
 *
 * @param signal the caller's own deadline, for a caller that has one. When it aborts, the search
 *   ends at once and answers with what it knows. An **explicit** URL gets no timeout from this
 *   function on purpose — a dev server on another host or behind a tunnel may legitimately be slow,
 *   and cutting it off would report a running server as unreachable — so this is the only thing that
 *   can stop that probe. The scan's own budget applies as well as it, never instead of it.
 */
export async function discoverDevServerAsync(
  explicitUrl?: string,
  {
    timeoutMs = 800,
    statusTimeoutMs = STATUS_READ_TIMEOUT_MS,
    projectRoot,
    signal,
  }: {
    timeoutMs?: number;
    statusTimeoutMs?: number;
    projectRoot?: string;
    signal?: AbortSignal;
  } = {}
): Promise<DevServerDiscovery> {
  if (explicitUrl != null) {
    const probe = await probeDevServerAsync(explicitUrl, { signal });
    return { ...probe, devServerUrl: normalizeDevServerUrl(explicitUrl), source: 'flag' };
  }

  const lock = projectRoot == null ? null : await readDevServerLockAsync(projectRoot);
  /** A run that builds has no server yet, so its port is only a candidate, as each other port. */
  const provedByLock = ({ source }: Step) => source === 'lock' && lock?.phase !== 'building';
  /** The servers that answered and are not accepted: port to project root, null when it named none. */
  const rejected = new Map<number, string | null>();
  /** Why the other ports did not answer. */
  const unanswered = new Map<string, string | undefined>();

  /** The server of one step when it is this project's, else null. */
  const tryAsync = async (
    step: Step,
    listMs = timeoutMs,
    statusMs = statusTimeoutMs,
    stepSignal = signal
  ): Promise<DevServerDiscovery | null> => {
    const url = step.devServerUrl;
    const probe = await probeWithinAsync(url, listMs, stepSignal);
    if (!probe.reachable) {
      unanswered.set(url, probe.reason);
      return null;
    }
    if (projectRoot != null) {
      const reported = await readProjectRootAsync(url, statusMs, stepSignal);
      // Where the lock proves a server of this project, only another root is a no.
      if (reported.kind === 'unreachable' && !provedByLock(step)) {
        rejected.set(portOf(url), null);
        return null;
      }
      if (reported.kind === 'header' && !matchProjectRoot(reported.root, projectRoot)) {
        rejected.set(portOf(url), reported.root);
        return null;
      }
    }
    return { ...probe, ...step };
  };

  const recorded = projectRoot == null ? [] : recordedSteps(projectRoot, lock);
  const tried = new Set<string>();
  // A bundler that is busy answers late. The requests to the recorded ports stay open while the
  // ladder goes on, and end when it returns.
  const late: Promise<DevServerDiscovery | null>[] = [];
  const release = new AbortController();
  const lateSignal = signal == null ? release.signal : AbortSignal.any([signal, release.signal]);
  const lateMs = timeoutMs + statusTimeoutMs;
  try {
    for (const step of recorded) {
      if (tried.has(step.devServerUrl)) continue;
      tried.add(step.devServerUrl);
      // The lock proves a live run, so the other ports wait longer for its server.
      const isLock = step.source === 'lock';
      const attempt = tryAsync(step, lateMs, provedByLock(step) ? timeoutMs : lateMs, lateSignal);
      late.push(attempt);
      const found = await raceWithTimeoutAsync(attempt, isLock ? statusTimeoutMs : timeoutMs);
      if (found) return found;
    }

    if (!tried.has(DEFAULT_DEV_SERVER_URL)) {
      const found = await tryAsync(DEFAULT_STEP);
      if (found) return found;
    }

    const scanned = await Promise.all(
      DEV_SERVER_SCAN_PORTS.slice(1)
        .map(localUrl)
        .filter((url) => !tried.has(url))
        .map((devServerUrl) => tryAsync({ devServerUrl, source: 'scan' }))
    );
    // In port order, and a server with an app before an empty one.
    const hit = scanned.find((found) => found?.targets.length) ?? scanned.find(Boolean);
    if (hit) return hit;

    for (const attempt of late) {
      const found = await attempt;
      if (found) return found;
    }
  } finally {
    release.abort();
  }

  // Where the server of this project is expected: on no recorded port that another project holds.
  const expected =
    recorded.find(
      ({ devServerUrl, source }) => source !== 'log' && rejected.get(portOf(devServerUrl)) == null
    ) ?? DEFAULT_STEP;
  const silence = unanswered.get(expected.devServerUrl);
  const miss = rejectedServersMiss(rejected, { projectRoot, statusTimeoutMs });
  const lockMiss =
    expected.source === 'lock' &&
    silence != null &&
    `the project's dev-server lock named ${expected.devServerUrl}, which did not answer (${silence})`;
  return {
    reachable: false,
    targets: [],
    ...miss,
    reason: [miss?.reason, lockMiss].filter(Boolean).join('; ') || silence,
    ...expected,
  };
}

/** One retry for a socket that hung up at once [observed]; a read that used its budget gets none. */
async function readProjectRootAsync(url: string, budgetMs: number, signal?: AbortSignal) {
  const reported = await readReportedProjectRootAsync(url, budgetMs, signal);
  return reported.kind === 'unreachable' && !reported.timedOut
    ? await readReportedProjectRootAsync(url, budgetMs, signal)
    : reported;
}

/** One probe with a budget. The budget cancels the request, so no socket keeps the process open. */
async function probeWithinAsync(
  url: string,
  budgetMs: number,
  signal?: AbortSignal
): Promise<DevServerProbe> {
  const budget = AbortSignal.timeout(budgetMs);
  const probe = await probeDevServerAsync(url, {
    signal: signal == null ? budget : AbortSignal.any([signal, budget]),
  });
  return probe.reachable || !budget.aborted
    ? probe
    : { ...probe, reason: `no answer within ${budgetMs}ms` };
}

function portOf(url: string): number {
  return Number(new URL(url).port);
}
