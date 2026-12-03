// @ref llp/0004-smart-start-and-project-state.rfc.md §Dev-server lock
// Reading the dev-server lock.
//
// The read is a connection, not a file read, and that is the whole point: a record of a dev
// server can be out of date, but a connection to one cannot. Nothing answers unless a process is
// alive right now and holding the address open, so "connect refused" and "no dev server" are the
// same sentence.

import net from 'net';

import { lockAddressFor } from './address';
import { debugEvent } from './events';
import type { DevServerLockInfo } from './types';

/**
 * How long a reader waits for the lock to answer.
 *
 * The lock writes one line the moment a connection lands, over a local socket, so this is a
 * ceiling on a slow answer rather than a cost anybody pays for a fast one.
 *
 * **It is only ever paid when a lock exists and its holder is busy.** The two ordinary outcomes
 * both settle on an event, not on this timer: no dev server means no socket file and no listener,
 * which is an `error` on connect and immediate, and a responsive dev server writes its line on
 * `connect` and is immediate too. The timer is reached in exactly one state — something accepted
 * the connection and has not answered yet — and that state is a *running* dev server whose process
 * has not got round to its socket handler.
 *
 * It was 250 ms, which is a plausible stall for a Node event loop under load and therefore the
 * wrong budget. The cost of expiring is not a slow answer, it is a **wrong** one: the reader falls
 * through to the default port, finds nothing, and reports `NO_DEV_SERVER` with a `How:` line
 * telling the caller to start a dev server they are already running — so the recovery on offer is
 * to start a second one [observed — reproduced 3/3 under CPU load, 2026-09-06, as a flake in
 * `e2e/__tests__/runtime-reload-test.ts`; 3/3 pass at this value under the same load].
 *
 * Still bounded, because a holder that never answers must not hang the command.
 */
export const DEV_LOCK_CONNECT_TIMEOUT_MS = 2000;

/** Cap on what a reader will buffer, so a socket that streams forever cannot grow this process. */
const MAX_ANSWER_BYTES = 64 * 1024;

export interface DevLockProbe {
  /**
   * The address accepted a connection, so a live process owns it. True even when the answer was
   * unusable: liveness is the connection, not the payload.
   */
  connected: boolean;
  /** The lock line it answered with, when that line was well formed. */
  info: DevServerLockInfo | null;
}

/**
 * Where this project's dev server says it listens, or null when no lock answers.
 *
 * Never throws: a project with no dev server is the ordinary case, not a failure.
 */
export async function readDevServerLockAsync(
  projectRoot: string,
  { timeoutMs = DEV_LOCK_CONNECT_TIMEOUT_MS }: { timeoutMs?: number } = {}
): Promise<DevServerLockInfo | null> {
  const { address } = lockAddressFor(projectRoot);
  const probe = await probeAnswerAsync(address, timeoutMs);
  if (probe.info == null && probe.answer.trim()) {
    // Someone is holding this project's address and answering with something else. Worth a debug
    // line, because it is the one case where a live lock cannot be used. A run that plans answers
    // nothing, which is no dev server and not a wrong answer.
    debugEvent('dev_lock_unreadable', { address });
  }
  return probe.info;
}

/**
 * Wait for the holder of this project's lock address to say which run it is.
 *
 * @ref llp/0004-smart-start-and-project-state.rfc.md §Dev-server lock — a run that plans.
 * @returns `named` with its answer, `gone` once nothing holds the address, or `silent` when it
 *   still holds the address and answers nothing at `deadline`.
 */
export async function waitForLockHolderAsync(
  projectRoot: string,
  { deadline, intervalMs }: { deadline: number; intervalMs: number }
): Promise<{ status: 'named'; info: DevServerLockInfo } | { status: 'gone' | 'silent' }> {
  const { address } = lockAddressFor(projectRoot);
  for (;;) {
    const probe = await probeDevServerLockAsync(address);
    if (probe.info) return { status: 'named', info: probe.info };
    if (!probe.connected) return { status: 'gone' };
    if (Date.now() >= deadline) return { status: 'silent' };
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

/**
 * Connect to a lock address and read what it answers.
 *
 * Split out from {@link readDevServerLockAsync} because acquisition needs the two halves apart:
 * whether anything is alive there decides if the address may be taken, while what it said only
 * decides what gets reported.
 */
export async function probeDevServerLockAsync(
  address: string,
  { timeoutMs = DEV_LOCK_CONNECT_TIMEOUT_MS }: { timeoutMs?: number } = {}
): Promise<DevLockProbe> {
  const { connected, info } = await probeAnswerAsync(address, timeoutMs);
  return { connected, info };
}

/** The probe, with the raw text the holder wrote before the connection ended. */
async function probeAnswerAsync(
  address: string,
  timeoutMs: number
): Promise<DevLockProbe & { answer: string }> {
  return await new Promise((resolve) => {
    let connected = false;
    let answer = '';
    let settled = false;

    const socket = net.connect(address);

    const finish = ({ failed = false } = {}) => {
      if (settled) {
        return;
      }
      settled = true;
      socket.destroy();
      resolve({ connected, info: failed ? null : parseLockLine(answer), answer });
    };

    socket.setEncoding('utf8');
    socket.setTimeout(timeoutMs, () => finish());

    socket.on('connect', () => {
      connected = true;
    });
    socket.on('data', (chunk: string) => {
      answer += chunk;
      // The lock writes exactly one line and ends, so the first newline is the whole answer and
      // there is no reason to wait for the close.
      if (answer.includes('\n') || answer.length >= MAX_ANSWER_BYTES) {
        finish();
      }
    });
    // A refused connection, a socket file with no listener, a missing pipe: all "no dev server".
    socket.on('error', () => finish({ failed: true }));
    socket.on('close', () => finish());
  });
}

/**
 * Parse one lock line into the info it names, or null.
 *
 * Every field but `portReported`, `easPlatform`, `localOpenPlatform`, `easOpenFinished` and `phase`
 * is required. A partial answer is treated as no answer, because the point of the lock is that what
 * a reader gets is complete and current — half of it is neither.
 */
function parseLockLine(answer: string): DevServerLockInfo | null {
  const line = answer.split('\n', 1)[0]?.trim();
  if (!line) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (parsed == null || typeof parsed !== 'object') {
    return null;
  }

  const {
    url,
    port,
    portReported,
    pid,
    startedAt,
    projectRoot,
    easPlatform,
    localOpenPlatform,
    easOpenFinished,
    phase,
  } = parsed as Record<string, unknown>;
  if (
    typeof url !== 'string' ||
    typeof port !== 'number' ||
    !Number.isInteger(port) ||
    typeof pid !== 'number' ||
    typeof startedAt !== 'string' ||
    typeof projectRoot !== 'string'
  ) {
    return null;
  }
  // Optional on the wire: a lock held by an older CLI names no reported port, no EAS platform, no
  // finished open and no phase, and an older CLI took its lock only while it served.
  return {
    url,
    port,
    portReported: portReported === true,
    pid,
    startedAt,
    projectRoot,
    easPlatform: easPlatform === 'ios' || easPlatform === 'android' ? easPlatform : null,
    localOpenPlatform:
      localOpenPlatform === 'ios' || localOpenPlatform === 'android' ? localOpenPlatform : null,
    easOpenFinished: easOpenFinished === true,
    phase: phase === 'building' || phase === 'finishing' ? phase : 'serving',
  };
}
