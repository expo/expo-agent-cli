// @ref llp/0004-smart-start-and-project-state.rfc.md §Dev-server lock
// Reading the dev-server lock.
//
// The read is a connection, not a file read, and that is the whole point: a record of a dev
// server can be out of date, but a connection to one cannot. Nothing answers unless a process is
// alive right now and holding the address open, so "connect refused" and "no dev server" are the
// same sentence.

import net from 'net';

import type { StartPlan } from '../project/types';
import type { RunTarget } from '../settings/types';
import { lockAddressFor } from './address';
import { debugEvent } from './events';
import { localPortOf } from './port';
import type {
  DevAppOpenResult,
  DevBuildStep,
  DevRunApp,
  DevRunInfo,
  DevServerLockInfo,
  PlanningRunInfo,
} from './types';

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
export const MAX_ANSWER_BYTES = 64 * 1024;

/**
 * What a connection to a lock address found. Liveness is the connection, not the payload: each
 * status but `gone` has a live holder.
 */
export type DevLockProbe =
  /** Nothing accepted the connection: a refused connection, a socket file with no listener, no pipe. */
  | { status: 'gone' }
  /** A live holder that wrote nothing: one that did not answer in time, or an older CLI that plans. */
  | { status: 'silent' }
  /** A live holder that wrote something that is no lock line. */
  | { status: 'unreadable' }
  /** A run that plans: it has no dev server to name. */
  | { status: 'planning'; info: PlanningRunInfo }
  /** A run that names its dev server. */
  | { status: 'named'; info: DevServerLockInfo };

/** The run that the holder answered with, in any phase, or null. */
export function holderOf(probe: DevLockProbe): DevRunInfo | null {
  return probe.status === 'named' || probe.status === 'planning' ? probe.info : null;
}

/** The run that holds this project's lock, in any phase, or null when no holder answers. */
export async function readDevRunAsync(
  projectRoot: string,
  { timeoutMs = DEV_LOCK_CONNECT_TIMEOUT_MS }: { timeoutMs?: number } = {}
): Promise<DevRunInfo | null> {
  const { address } = lockAddressFor(projectRoot);
  const probe = await probeDevServerLockAsync(address, { timeoutMs });
  if (probe.status === 'unreadable') {
    // Someone is holding this project's address and answering with something else. Worth a debug
    // line, because it is the one case where a live lock cannot be used.
    debugEvent('dev_lock_unreadable', { address });
  }
  return holderOf(probe);
}

/** Whether `run` holds the dev server at `url`, and that dev server started with `--go`. */
export function lockServesExpoGo(run: DevRunInfo | null, url: string): boolean {
  return run != null && run.phase !== 'planning' && run.expoGo && run.port === localPortOf(url);
}

/**
 * The app that the dev server of `lock` is for, as `expo start` decides it: by the flag, then by the
 * `expo-dev-client` dependency. Null when neither names one.
 */
export function servedTarget(lock: DevServerLockInfo, usesDevClient: boolean): RunTarget | null {
  return lock.expoGo ? 'expo-go' : usesDevClient ? 'dev-build' : null;
}

/**
 * Where this project's dev server says it listens, or null when no lock answers or its run plans.
 *
 * Never throws: a project with no dev server is the ordinary case, not a failure.
 */
export async function readDevServerLockAsync(
  projectRoot: string,
  options: { timeoutMs?: number } = {}
): Promise<DevServerLockInfo | null> {
  const run = await readDevRunAsync(projectRoot, options);
  return run?.phase === 'planning' ? null : run;
}

type ProbeState =
  | { kind: 'connecting' }
  | { kind: 'reading'; answer: string }
  | { kind: 'settled' };

/**
 * Connect to a lock address and read what it answers.
 *
 * Whether anything is alive there decides if the address may be taken, while what it said only
 * decides what gets reported.
 */
export async function probeDevServerLockAsync(
  address: string,
  { timeoutMs = DEV_LOCK_CONNECT_TIMEOUT_MS }: { timeoutMs?: number } = {}
): Promise<DevLockProbe> {
  return await new Promise((resolve) => {
    let state: ProbeState = { kind: 'connecting' };

    const socket = net.connect(address);

    const finish = ({ failed = false } = {}) => {
      if (state.kind === 'settled') {
        return;
      }
      const pending = state;
      state = { kind: 'settled' };
      socket.destroy();
      if (pending.kind === 'connecting') {
        resolve({ status: 'gone' });
        return;
      }
      const info = failed ? null : parseLockLine(pending.answer);
      if (info?.phase === 'planning') resolve({ status: 'planning', info });
      else if (info) resolve({ status: 'named', info });
      else resolve({ status: pending.answer.trim() ? 'unreadable' : 'silent' });
    };

    socket.setEncoding('utf8');
    socket.setTimeout(timeoutMs, () => finish());

    socket.on('connect', () => {
      if (state.kind === 'connecting') state = { kind: 'reading', answer: '' };
    });
    socket.on('data', (chunk: string) => {
      if (state.kind !== 'reading') return;
      state.answer += chunk;
      // The lock writes exactly one line and ends, so the first newline is the whole answer and
      // there is no reason to wait for the close.
      if (state.answer.includes('\n') || state.answer.length >= MAX_ANSWER_BYTES) {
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
 * The fields that say which run holds the lock, and where it serves, are required. An answer
 * without them is no answer: a reader acts on what the lock says.
 */
function parseLockLine(answer: string): DevRunInfo | null {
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
    expoGo,
    sharedBuildWaiting,
    phase,
    step,
    namedPort,
    planningStep,
    plan,
    app,
  } = parsed as Record<string, unknown>;
  if (typeof pid !== 'number' || typeof startedAt !== 'string' || typeof projectRoot !== 'string') {
    return null;
  }
  // Optional on the wire: a lock held by an older CLI names no reported port, no EAS platform, no
  // finished open, no plan, no app, no Expo Go and no phase, and an older CLI took its lock only while it served.
  const run = {
    pid,
    startedAt,
    projectRoot,
    easPlatform: isPlatform(easPlatform) ? easPlatform : null,
    localOpenPlatform: isPlatform(localOpenPlatform) ? localOpenPlatform : null,
    easOpenFinished: easOpenFinished === true,
    app: parseApp(app),
    ...(isPlan(plan) ? { plan } : {}),
  };
  if (phase === 'planning') {
    return {
      ...run,
      phase,
      port: null,
      url: null,
      namedPort: typeof namedPort === 'number' ? namedPort : null,
      planningStep: planningStep === 'device' ? 'device' : 'project',
    };
  }
  if (typeof url !== 'string' || typeof port !== 'number' || !Number.isInteger(port)) {
    return null;
  }
  const currentStep = parseBuildStep(step);
  return {
    ...run,
    url,
    port,
    portReported: portReported === true,
    expoGo: expoGo === true,
    phase: phase === 'building' || phase === 'finishing' ? phase : 'serving',
    ...(phase === 'building' && currentStep ? { step: currentStep } : {}),
    ...(phase === 'building' && sharedBuildWaiting === true ? { sharedBuildWaiting } : {}),
  };
}

function isPlatform(value: unknown): value is DevRunApp['platform'] {
  return value === 'ios' || value === 'android';
}

/** Whether `value` has the parts of the plan that a reader uses. */
function isPlan(value: unknown): value is StartPlan {
  const plan = value as Partial<StartPlan> | null | undefined;
  return (
    Array.isArray(plan?.steps) &&
    plan.steps.every((step) => Array.isArray(step?.argv)) &&
    Array.isArray(plan.reasons)
  );
}

function parseApp(value: unknown): DevRunApp | null {
  const app = value as Partial<DevRunApp> | null;
  if (!isPlatform(app?.platform)) return null;
  return { platform: app.platform, device: app.device ?? null, open: parseOpen(app.open) };
}

function parseOpen(value: unknown): DevAppOpenResult | null {
  const open = value as { opened?: unknown; sessionId?: unknown; reason?: unknown } | null;
  if (typeof open?.opened !== 'boolean') return null;
  if (open.opened) return { opened: true };
  const sessionId = typeof open.sessionId === 'string' ? open.sessionId : null;
  return { opened: false, sessionId, reason: String(open.reason ?? 'no reason was given') };
}

function parseBuildStep(value: unknown): DevBuildStep | null {
  if (
    !value ||
    typeof value !== 'object' ||
    !('name' in value) ||
    !('index' in value) ||
    !('total' in value)
  ) {
    return null;
  }
  const { name, index, total } = value;
  return typeof name === 'string' &&
    typeof index === 'number' &&
    typeof total === 'number' &&
    Number.isInteger(index) &&
    Number.isInteger(total) &&
    index > 0 &&
    index <= total
    ? { name, index, total }
    : null;
}
