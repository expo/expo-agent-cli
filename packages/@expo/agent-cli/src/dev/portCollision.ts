// @ref llp/0010-agent-conventions.rfc.md §Needs-human protocol
// @ref llp/0004-smart-start-and-project-state.rfc.md §Plan contract

import { freePortAsync, testPortAsync } from '../utils/freeport';

export interface PortCollision {
  requestedPort: number | null;
  /** The port the CLI offered instead, when its question named one. */
  offeredPort: number | null;
}

/**
 * From `@expo/cli` `utils/port.ts`, then Metro:
 *
 * - `Use port 8181 instead?`: the question, quoted back under `Required input:`.
 * - `Port 8180 is running node …` / `is being used …`: printed above the question, and kept when
 *   the question is not.
 * - `Port 8180 is unavailable and …`: thrown instead of the question for an explicit port.
 * - `› Skipping dev server` is not read. On a busy port `expo run:*` prints a `Port N is` line
 *   above it and exits 0, so the check runs on any exit code. A skip with no such line is the Expo
 *   CLI reusing this project's own dev server, not a collision.
 * - `Port "8081" became busy …`: `expo run:*` exits 1 when its port was taken during the build.
 * - `listen EADDRINUSE …`: the picked port was taken after the bind test and before Metro bound it.
 */
const COLLISION_PATTERNS: RegExp[] = [
  /Use port (?<offered>\d+) instead\?/i,
  /Port\s+(?<requested>\d+)\s+is\s+(?:running\b|being used\b)/i,
  /Port\s+(?<requested>\d+)\s+is unavailable and/i,
  /Port "?(?<requested>\d+)"? became busy/,
  /listen EADDRINUSE: address already in use \S*?:(?<requested>\d+)\b/,
];

/** @param output everything the step printed, stderr and stdout together. */
export function detectPortCollision(output: string): PortCollision | null {
  let requestedPort: number | null = null;
  let offeredPort: number | null = null;
  let matched = false;

  for (const pattern of COLLISION_PATTERNS) {
    const match = pattern.exec(output);
    if (!match) {
      continue;
    }
    matched = true;
    requestedPort ??= toPort(match.groups?.requested);
    offeredPort ??= toPort(match.groups?.offered);
  }

  return matched ? { requestedPort, offeredPort } : null;
}

export function defaultMetroPort(): number {
  return toPort(process.env.RCT_METRO_PORT) ?? 8081;
}

function toPort(value: string | undefined): number | null {
  const port = Number(value);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

/** `busy` is null when the Expo CLI did not name the port it wanted. */
export function formatPortMove({
  busy,
  to,
  when,
}: {
  busy: number | null;
  to: number;
  when: 'plan' | 'retry';
}): string {
  if (busy == null) {
    return `The port the dev server wanted is busy; it uses ${to}.`;
  }
  return when === 'plan'
    ? `Port ${busy} is busy; the dev server uses ${to}.`
    : `Port ${busy} was taken before the dev server bound it; the dev server uses ${to}.`;
}

/**
 * Picked before any step runs and passed as `--port`, so `expo run:*` never asks the port question:
 * it would skip its dev server and exit 0 with the busy port baked into the app.
 *
 * @ref llp/0004-smart-start-and-project-state.rfc.md §A busy port
 * @param requested the `--port` the caller passed, used as is whether or not it is free.
 */
export async function resolvePlannedPortAsync(
  requested: number | null,
  { preferred = defaultMetroPort() }: { preferred?: number } = {}
): Promise<{
  port: number;
  /** The busy port that was wanted, or null when `port` is that port. */
  movedFrom: number | null;
  /** False for a taken `--port`, or a full scan. */
  bindable: boolean;
}> {
  if (requested != null) {
    return { port: requested, movedFrom: null, bindable: await isPortBindableAsync(requested) };
  }
  const free = await findFreePortAsync(preferred);
  if (free == null) {
    return { port: preferred, movedFrom: null, bindable: false };
  }
  return { port: free, movedFrom: free === preferred ? null : preferred, bindable: true };
}

/**
 * On macOS, `127.0.0.1` does not see a dual-stack listener on `::`, which is how Metro binds, and
 * only the same address sees a listener bound to `0.0.0.0` or to `127.0.0.1` alone.
 */
const PROBE_HOSTS = [null, '0.0.0.0', '127.0.0.1'];

/**
 * Bound and released, not probed with a connection: a port that refuses a connection can still be
 * unbindable (a listener on another interface, a socket in `TIME_WAIT`).
 *
 * @returns null when every port up to 65535 was busy.
 */
export async function findFreePortAsync(from: number): Promise<number | null> {
  return await freePortAsync(from, PROBE_HOSTS);
}

export async function isPortBindableAsync(port: number): Promise<boolean> {
  return await testPortAsync(port, PROBE_HOSTS);
}
