// @ref llp/0004-smart-start-and-project-state.rfc.md §Dev-server lock
// Holding the dev-server lock.
//
// The lock is a listening socket, not a file, so holding it *is* being alive. A reader learns
// where this project's dev server listens by connecting to it, and there is no state anywhere
// that can survive the process and mislead the next reader. The one file beside it (`./runRecord`)
// is read only as proof that its holder died.

import fs from 'fs';
import net from 'net';
import path from 'path';

import { ensureDotExpoProjectDirectoryInitialized } from '../utils/dotExpo';
import { lockAddressFor } from './address';
import { namedHolder, probeDevServerLockAsync } from './client';
import { debugEvent } from './events';
import { clearDevRunRecord, writeDevRunRecord } from './runRecord';
import type { DevServerLockHandle, DevServerLockInfo, DevServerLockReservation } from './types';

type TakeResult<Lock> =
  /** The address is ours. */
  | { status: 'acquired'; lock: Lock }
  /** Another live process already owns this project's address. `holder` is what it answered. */
  | { status: 'in-use'; address: string; holder: DevServerLockInfo | null }
  /** The address could not be taken at all, e.g. a path the kernel refuses. */
  | { status: 'failed'; address: string; error: NodeJS.ErrnoException };

/** `acquired` answers with the info it was acquired with. */
export type DevServerLockResult = TakeResult<DevServerLockHandle>;

/** `acquired` answers nothing until its `publish`. */
export type DevServerLockReservationResult = TakeResult<DevServerLockReservation>;

/**
 * Take this project's lock address and answer every connection with `info`.
 *
 * Never throws. Every way this can go wrong is one of the three results, because the caller runs
 * a dev server and a lock it could not take must not change that.
 */
export async function acquireDevServerLockAsync(
  info: DevServerLockInfo
): Promise<DevServerLockResult> {
  const take = await takeAddressAsync(info.projectRoot, info);
  return take.status === 'acquired' ? { ...take, lock: createHandle(take.lock, info) } : take;
}

/**
 * Take this project's lock address and answer nothing, until the reservation's `publish`. A reader
 * reads no dev server meanwhile, and another take is `in-use` with no holder to name.
 *
 * @ref llp/0004-smart-start-and-project-state.rfc.md §Dev-server lock — a run that plans.
 */
export async function reserveDevServerLockAsync(
  projectRoot: string
): Promise<DevServerLockReservationResult> {
  const take = await takeAddressAsync(projectRoot, null);
  if (take.status !== 'acquired') return take;
  const bound = take.lock;
  return {
    ...take,
    lock: {
      address: bound.address,
      replacedStale: bound.replacedStale,
      release: bound.close,
      publish: (info) => {
        bound.answer(info);
        return createHandle(bound, info);
      },
    },
  };
}

/** Bind this project's lock address, and answer each connection with `info`, or with nothing. */
async function takeAddressAsync(
  projectRoot: string,
  info: DevServerLockInfo | null
): Promise<TakeResult<BoundAddress>> {
  const { kind, address } = lockAddressFor(projectRoot);
  // One line, then the end of the connection: a reader needs no protocol beyond "read until
  // close". Serialized once per info, so every answer between two updates is byte-identical.
  let answer = info ? `${JSON.stringify(info)}\n` : '';

  if (kind === 'unix') {
    try {
      // Through the shared helper, so the project's `.expo` carries the README that explains the
      // socket file. The socket's own directory is ensured separately, because a project path too
      // long for the kernel puts it outside `.expo` (see `lockAddressFor`).
      ensureDotExpoProjectDirectoryInitialized(projectRoot);
      fs.mkdirSync(path.dirname(address), { recursive: true });
    } catch (error: unknown) {
      return { status: 'failed', address, error: error as NodeJS.ErrnoException };
    }
  }

  const server = net.createServer((socket) => {
    // A reader that hangs up mid-write is normal (it may have timed out), and must not throw
    // inside the dev server's process.
    socket.on('error', () => {});
    socket.end(answer);
  });
  // The lock never keeps the CLI alive on its own: it lives exactly as long as the dev server the
  // caller is already waiting on.
  server.unref();

  let error = await listenAsync(server, address);
  let replacedStale = false;

  if (error?.code === 'EEXIST') return await lostBindRaceAsync(server, address);
  if (error?.code === 'EADDRINUSE') {
    if (kind === 'pipe') {
      // A Windows named pipe exists only while the process that created it does, so an address
      // that is taken has a live owner by definition. There is nothing stale to clean up.
      const holder = namedHolder(await probeDevServerLockAsync(address));
      closeQuietly(server);
      return { status: 'in-use', address, holder };
    }

    // A posix socket *file* outlives its process, so "taken" has two meanings and only a
    // connection can tell them apart.
    const probe = await probeDevServerLockAsync(address);
    if (probe.status !== 'gone') {
      closeQuietly(server);
      return { status: 'in-use', address, holder: namedHolder(probe) };
    }

    // Nothing accepted the connection, so the file is an orphan of a dead dev server. Removing it
    // can only lose an orphan: a socket file carries no state, and connecting to it is the only
    // way to reach whatever created it. What it says is never read — it was already ignored.
    // One take at a time removes it: a second removal would take the first take's live socket.
    const guard = takeReplaceGuard(address);
    if (guard === 'held') return await lostBindRaceAsync(server, address);
    if (guard instanceof Error) {
      closeQuietly(server);
      return { status: 'failed', address, error: guard };
    }
    try {
      // Another take may have replaced the orphan since the probe above.
      if ((await probeDevServerLockAsync(address)).status !== 'gone') {
        return await lostBindRaceAsync(server, address);
      }
      try {
        fs.unlinkSync(address);
      } catch {
        // Already gone; the listen below decides who owns the address.
      }
      error = await listenAsync(server, address);
    } finally {
      guard.release();
    }
    // A take that bound the freed address in between owns it.
    if (error?.code === 'EADDRINUSE' || error?.code === 'EEXIST') {
      return await lostBindRaceAsync(server, address);
    }
    replacedStale = error == null;
  }

  if (error != null) {
    closeQuietly(server);
    return { status: 'failed', address, error };
  }

  server.on('error', (serverError: NodeJS.ErrnoException) => {
    debugEvent('dev_lock_server_error', { address, error: debugEvent.error(serverError) });
  });

  return {
    status: 'acquired',
    lock: holdAddress(server, kind, address, replacedStale, (next) => {
      answer = `${JSON.stringify(next)}\n`;
    }),
  };
}

/**
 * Another process holds the address, or takes it now: macOS answers a bind that lost a
 * simultaneous bind with EEXIST. The winner may not listen yet, so the connection gets a few tries.
 */
async function lostBindRaceAsync(server: net.Server, address: string): Promise<TakeResult<never>> {
  closeQuietly(server);
  for (let tries = 0; ; tries++) {
    const probe = await probeDevServerLockAsync(address);
    if (probe.status !== 'gone' || tries === 5) {
      return { status: 'in-use', address, holder: namedHolder(probe) };
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** A guard older than this belongs to a take that died while it held it. */
const REPLACE_GUARD_STALE_MS = 10_000;

/** The right to replace an orphan socket file: a directory that only one process can create. */
function takeReplaceGuard(address: string): { release(): void } | 'held' | NodeJS.ErrnoException {
  const guard = `${address}.replace`;
  for (let tries = 0; ; tries++) {
    try {
      fs.mkdirSync(guard);
      return { release: () => fs.rmSync(guard, { recursive: true, force: true }) };
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return error as NodeJS.ErrnoException;
      if (tries > 0 || !isOlderThan(guard, REPLACE_GUARD_STALE_MS)) return 'held';
      fs.rmSync(guard, { recursive: true, force: true });
    }
  }
}

function isOlderThan(file: string, ms: number): boolean {
  try {
    return Date.now() - fs.statSync(file).mtimeMs > ms;
  } catch {
    return false;
  }
}

/** An address this process listens on, until its one `close`. */
interface BoundAddress {
  address: string;
  replacedStale: boolean;
  readonly closed: boolean;
  /** Answer every later connection with `info`. Nothing after the close. */
  answer(info: DevServerLockInfo): void;
  /** Stop answering and clean up the address. Safe to call more than once. */
  close(): void;
  /** Run `work` in the close, after the last answer and before the address is removed. */
  onClose(work: () => void): void;
}

function holdAddress(
  server: net.Server,
  kind: 'unix' | 'pipe',
  address: string,
  replacedStale: boolean,
  answer: (info: DevServerLockInfo) => void
): BoundAddress {
  let closed = false;
  let closeWork = () => {};

  const close = () => {
    if (closed) {
      return;
    }
    closed = true;
    process.removeListener('exit', close);
    closeQuietly(server);
    closeWork();
    if (kind === 'unix') {
      try {
        fs.unlinkSync(address);
      } catch {
        // Already gone, or never ours to remove. A leftover file is inert (it answers no
        // connection) and the next acquisition removes it.
      }
    }
    debugEvent('dev_lock_released', { address });
  };

  // Every ordinary end of this process reaches the caller's own cleanup, because the dev-server
  // wrapper forwards terminal signals to the subprocess instead of dying on them
  // (`utils/expoCli.ts`). `exit` covers the rest: an uncaught error, an explicit `process.exit`,
  // or a signal nobody forwarded. It runs synchronously, which is all the cleanup needs.
  process.once('exit', close);

  return {
    address,
    replacedStale,
    get closed() {
      return closed;
    },
    answer: (info) => {
      if (!closed) answer(info);
    },
    close,
    onClose: (work) => {
      closeWork = work;
    },
  };
}

/** Wrap an address that answers with `initial` in the handle its holder releases. */
function createHandle(bound: BoundAddress, initial: DevServerLockInfo): DevServerLockHandle {
  let current = initial;
  bound.onClose(() => clearDevRunRecord(current.projectRoot, current.pid));

  return {
    address: bound.address,
    replacedStale: bound.replacedStale,
    release: bound.close,
    get info() {
      return current;
    },
    update: (info: DevServerLockInfo) => {
      if (bound.closed) return;
      current = info;
      bound.answer(info);
    },
    // @ref ./runRecord — the trace a SIGKILL leaves, cleared by `release`.
    noteServerPid: (port: number, serverPid: number) => {
      const { projectRoot, pid } = current;
      if (!bound.closed && port === current.port)
        writeDevRunRecord(projectRoot, { pid, port, serverPid });
    },
  };
}

/** Listen, and resolve with the error instead of throwing it. */
function listenAsync(server: net.Server, address: string): Promise<NodeJS.ErrnoException | null> {
  return new Promise((resolve) => {
    const onError = (error: NodeJS.ErrnoException) => {
      server.removeListener('listening', onListening);
      resolve(error);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolve(null);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(address);
  });
}

/** Close a server that may never have started listening, without an error either way. */
function closeQuietly(server: net.Server): void {
  try {
    server.close(() => {});
  } catch {
    // Nothing to close; the address is free.
  }
}
