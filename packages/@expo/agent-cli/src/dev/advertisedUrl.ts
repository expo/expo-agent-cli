// @ref llp/0005-runtime-loop-tools.rfc.md §Where a device reaches the dev server
// The structured `devserver:url` event is in no released SDK yet, so this reads the printed
// `Waiting on <url>` line. Tunnel health is the Expo CLI's to report, not this file's.

import fs from 'fs';
import { stripVTControlCharacters } from 'util';

import { readDevServerLockAsync } from '../devLock';
import { readDetachedLogSync } from './logFile';

/** In the vocabulary of `expo start --host`. */
export type DevServerHostType = 'localhost' | 'lan' | 'tunnel';

export interface AdvertisedDevServerUrl {
  /** The origin, e.g. `http://znakdiwe5j2n5o0.boltexpo.dev`. */
  url: string;
  /** Host and port of {@link url}, which is what an `exp://` link carries. */
  host: string;
  hostType: DevServerHostType;
}

export interface DevServerLogReading {
  /** The last URL the dev server advertised. */
  advertised: AdvertisedDevServerUrl | null;
}

const WAITING_ON = /Waiting on\s+(?<url>\S+)/;

const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1', '0.0.0.0', '[::1]']);

const IPV4_LITERAL = /^\d{1,3}(?:\.\d{1,3}){3}$/;

/** @see llp/0005-runtime-loop-tools.rfc.md §Where a device reaches the dev server */
export function classifyDevServerHost(hostname: string): DevServerHostType {
  const host = hostname.toLowerCase();
  if (LOCAL_HOSTNAMES.has(host)) {
    return 'localhost';
  }
  if (IPV4_LITERAL.test(host) || host.includes(':')) {
    return 'lan';
  }
  return 'tunnel';
}

export function expoGoUrlForHost(host: string): string {
  return `exp://${host}`;
}

/** @param lines the log, ANSI stripped or not, oldest first. */
export function readDevServerLog(lines: string[]): DevServerLogReading {
  let advertised: AdvertisedDevServerUrl | null = null;

  for (const raw of lines) {
    const parsed = parseWaitingOn(raw);
    if (parsed) {
      advertised = parsed;
    }
  }

  return { advertised };
}

/** Null when the project has no detached log, as for a dev server started in a terminal. */
export function readDevServerLogSync(
  projectRoot: string,
  { tail = ADVERTISED_LOG_LINES }: { tail?: number } = {}
): CapturedDevServerLog | null {
  const read = readDetachedLogSync(projectRoot, tail);
  if (read == null) {
    return null;
  }
  return { ...readDevServerLog(read.lines), modifiedAt: modifiedAtSync(read.logFile) };
}

export interface CapturedDevServerLog extends DevServerLogReading {
  /** Epoch milliseconds of the log's last write. */
  modifiedAt: number | null;
}

function modifiedAtSync(logFile: string): number | null {
  try {
    return fs.statSync(logFile).mtimeMs;
  } catch {
    return null;
  }
}

export interface DevServerReach {
  /** Null when nothing captured one, or when the log belongs to an earlier run. */
  advertised: AdvertisedDevServerUrl | null;
  /** Per the lock. */
  running: boolean;
  /** Why {@link advertised} is null. */
  reason: string | null;
  /** The log names a tunnel that no lock or manifest confirms, so the tunnel is unknown. */
  tunnelUnconfirmed?: true;
}

/** Whether a device may be given the advertised tunnel. Its transport health is not asked. */
export function isTunnelCurrent(reach: DevServerReach): boolean {
  return reach.running && reach.advertised?.hostType === 'tunnel';
}

/**
 * A log older than the lock is an earlier run's: a dev server started attached leaves the old
 * detached log in place, and its tunnel host would point a device at a stopped dev server.
 */
export function resolveDevServerReach(
  captured: CapturedDevServerLog | null,
  lock: { startedAt: string } | null
): DevServerReach {
  const running = lock != null;

  if (captured == null) {
    return {
      advertised: null,
      running,
      reason: running
        ? 'this dev server was started attached, so nothing captured the URL it printed'
        : 'this project has no detached dev server log',
    };
  }

  const lockStartedAt = lock ? Date.parse(lock.startedAt) : NaN;
  if (
    Number.isFinite(lockStartedAt) &&
    captured.modifiedAt != null &&
    captured.modifiedAt < lockStartedAt
  ) {
    return {
      advertised: null,
      running,
      reason:
        'the captured log was last written before the dev server that is running started, so it belongs to an earlier run',
    };
  }

  return {
    advertised: captured.advertised,
    running,
    reason: captured.advertised ? null : 'the captured log never named a dev server URL',
  };
}

/** @param devServerUrl the dev server that answered, for a caller that found one with no lock. */
export async function resolveDevServerReachAsync(
  projectRoot: string,
  devServerUrl?: string
): Promise<DevServerReach> {
  const [lock, captured] = await Promise.all([
    readDevServerLockAsync(projectRoot),
    Promise.resolve(readDevServerLogSync(projectRoot)),
  ]);
  const fromLog = resolveDevServerReach(captured, lock);
  // @ref llp/0004-smart-start-and-project-state.rfc.md §Status
  if (lock == null && devServerUrl != null) {
    const fromServer = await fetchAdvertisedUrlAsync(devServerUrl);
    if (fromServer?.hostType === 'tunnel') {
      return { advertised: fromServer, running: false, reason: null };
    }
    if (fromLog.advertised?.hostType === 'tunnel') {
      return {
        ...fromLog,
        reason:
          'no lock ties the captured log to the dev server that answered, and its manifest named no tunnel',
        tunnelUnconfirmed: true,
      };
    }
  }
  // A run that builds has no server yet, so what answers on its port can be another project's.
  if (lock == null || lock.phase === 'building' || fromLog.advertised?.hostType === 'tunnel') {
    return fromLog;
  }
  // A detached `--tunnel` log can lack the tunnel host, and a proxied dev server prints
  // `localhost` but advertises its public origin in the manifest. The manifest replaces a log host
  // only when it names a tunnel: a LAN address swapped for `localhost` would fail on a phone.
  // @ref llp/0021-honest-reports.rfc.md §The rules
  const fromManifest = await fetchAdvertisedUrlAsync(lock.url);
  if (fromManifest == null) {
    return fromLog;
  }
  return fromLog.advertised == null || fromManifest.hostType === 'tunnel'
    ? { advertised: fromManifest, running: true, reason: null }
    : fromLog;
}

/** The tunnel of the dev server that holds this project's lock, or null. */
export async function currentTunnelUrlAsync(projectRoot: string): Promise<string | null> {
  const reach = await resolveDevServerReachAsync(projectRoot);
  return isTunnelCurrent(reach) ? (reach.advertised?.url ?? null) : null;
}

const MANIFEST_TIMEOUT_MS = 2500;

/**
 * Never throws: null when the dev server is starting, gone, or not an Expo dev server.
 * `accept: application/json` avoids the `multipart/mixed` form served to an Expo Updates client.
 */
export async function fetchAdvertisedUrlAsync(
  devServerOrigin: string,
  {
    platform = 'ios',
    timeoutMs = MANIFEST_TIMEOUT_MS,
  }: { platform?: string; timeoutMs?: number } = {}
): Promise<AdvertisedDevServerUrl | null> {
  const manifestUrl = `${devServerOrigin.replace(/\/+$/, '')}/`;
  let payload: unknown;
  try {
    const response = await fetch(manifestUrl, {
      headers: { 'expo-platform': platform, accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      return null;
    }
    payload = await response.json();
  } catch {
    return null;
  }

  const launchAsset = (payload as { launchAsset?: { url?: unknown } } | null)?.launchAsset;
  if (typeof launchAsset?.url !== 'string' || !launchAsset.url) {
    return null;
  }
  try {
    // The dev server answers with a path-relative URL when the request had a `Forwarded` header.
    const parsed = new URL(launchAsset.url, manifestUrl);
    return {
      url: parsed.origin,
      host: parsed.host,
      hostType: classifyDevServerHost(parsed.hostname),
    };
  } catch {
    return null;
  }
}

/** Generous: the URL prints near the top of the log, and callers read the tail. */
export const ADVERTISED_LOG_LINES = 5000;

/**
 * With the v2 tunnel the line can carry the app's deep-link scheme (`exp+sampleapp://<host>`), and
 * `URL.origin` of such a URL is the string `"null"`. So keep the host and rebuild the origin: a
 * tunnel terminates TLS (`https`) and a LAN address does not (`http`), as in `devClientConnectUrl`.
 * @see llp/0010-agent-conventions.rfc.md §Upstream asks
 */
function parseWaitingOn(rawLine: string): AdvertisedDevServerUrl | null {
  const match = WAITING_ON.exec(stripVTControlCharacters(rawLine));
  if (!match?.groups?.url) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(match.groups.url);
  } catch {
    return null;
  }
  if (!parsed.host) {
    // `exp+app:///--/route` is a route link, not a dev server.
    return null;
  }

  const hostType = classifyDevServerHost(parsed.hostname);
  const scheme =
    parsed.protocol === 'http:' || parsed.protocol === 'https:'
      ? parsed.protocol.slice(0, -1)
      : hostType === 'tunnel'
        ? 'https'
        : 'http';
  return { url: `${scheme}://${parsed.host}`, host: parsed.host, hostType };
}
