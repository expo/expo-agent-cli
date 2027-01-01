// @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization
// Who listens on a TCP port. Best effort: `lsof` is not installed everywhere and `netstat` output
// differs across Windows versions, so a lookup that cannot run answers none, and never throws.

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

import { spawnCaptureAsync } from '../utils/spawnCapture';
import { isPortBindableAsync } from './portCollision';

const LOOKUP_TIMEOUT_MS = 2000;
const CONNECT_TIMEOUT_MS = 500;

export interface PortListener {
  pid: number;
  /** The process's command, as the platform tool reported it. Empty when it reported none. */
  command: string;
}

/** The first process listening on a TCP port, or null when it cannot be established. */
export async function findPortListenerAsync(port: number): Promise<PortListener | null> {
  return (await findPortListenersAsync(port))[0] ?? null;
}

/**
 * Every process listening on a TCP port, each once; empty when none or unknown. A server on `[::1]`
 * and another on `127.0.0.1` can hold one port, so a proof about one process asks for all of them.
 */
export async function findPortListenersAsync(port: number): Promise<PortListener[]> {
  try {
    return process.platform === 'win32'
      ? await findWindowsListenersAsync(port)
      : await findPosixListenersAsync(port);
  } catch {
    return [];
  }
}

/**
 * Whether something holds this loopback port, by a bind: a null listener can also be a busy port
 * whose holder this machine would not name.
 * @ref llp/0021-honest-reports.rfc.md §How they show up
 */
export async function isPortInUseAsync(port: number): Promise<boolean> {
  return !(await isPortBindableAsync(port));
}

/**
 * Whether something accepts a connection on 127.0.0.1. For a command that only reads: a bind test
 * takes the port for a moment, also from a `dev` that starts at that time.
 */
export async function acceptsConnectionAsync(port: number): Promise<boolean> {
  return await new Promise((resolve) => {
    const socket = net.connect({ port, host: '127.0.0.1', timeout: CONNECT_TIMEOUT_MS });
    const settle = (accepts: boolean) => {
      socket.destroy();
      resolve(accepts);
    };
    socket.once('connect', () => settle(true));
    socket.once('error', () => settle(false));
    socket.once('timeout', () => settle(false));
  });
}

async function findPosixListenersAsync(port: number): Promise<PortListener[]> {
  const { stdout, exitCode, spawnError } = await spawnCaptureAsync(
    'lsof',
    ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fpc'],
    { timeoutMs: LOOKUP_TIMEOUT_MS }
  );
  if (spawnError || exitCode !== 0) {
    return [];
  }
  const listeners = parseLsofFields(stdout);
  return process.platform === 'linux' ? listeners.map(withExecutableName) : listeners;
}

/**
 * Linux `lsof` names a process by its main thread, which Node 24 names `MainThread`. The executable
 * in `/proc/<pid>/cmdline` names the process, so a dev server reads as `node` again.
 */
function withExecutableName(listener: PortListener): PortListener {
  try {
    const executable = fs.readFileSync(`/proc/${listener.pid}/cmdline`, 'utf8').split('\0')[0];
    return executable ? { ...listener, command: path.posix.basename(executable) } : listener;
  } catch {
    return listener;
  }
}

/**
 * Read `lsof -F` output: the first character of a line names the field. The columns form would
 * shift every column after a command name that has a space.
 */
export function parseLsofFields(stdout: string): PortListener[] {
  const listeners = new Map<number, PortListener>();
  let current: PortListener | undefined;
  for (const line of stdout.split('\n')) {
    const field = line[0];
    const value = line.slice(1).trim();
    if (field === 'p') {
      // A pid listed again is the same listener.
      const pid = Number(value);
      current = undefined;
      if (Number.isInteger(pid) && pid > 0) {
        current = listeners.get(pid) ?? { pid, command: '' };
        listeners.set(pid, current);
      }
    } else if (field === 'c' && current) {
      current.command = value;
    }
  }
  return [...listeners.values()];
}

async function findWindowsListenersAsync(port: number): Promise<PortListener[]> {
  const netstat = await spawnCaptureAsync('netstat', ['-ano'], { timeoutMs: LOOKUP_TIMEOUT_MS });
  if (netstat.spawnError || netstat.exitCode !== 0) {
    return [];
  }
  return await Promise.all(
    parseNetstatListeners(netstat.stdout, port).map(async (pid) => {
      const tasklist = await spawnCaptureAsync(
        'tasklist',
        ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'],
        { timeoutMs: LOOKUP_TIMEOUT_MS }
      );
      const command = tasklist.spawnError
        ? ''
        : (tasklist.stdout.split(',')[0] ?? '').replace(/"/g, '');
      return { pid, command: command.trim() };
    })
  );
}

/** Read the PIDs of the LISTENING rows for a port out of `netstat -ano`, each once. */
export function parseNetstatListeners(stdout: string, port: number): number[] {
  const pids: number[] = [];
  for (const line of stdout.split('\n')) {
    const columns = line.trim().split(/\s+/);
    if (columns.length < 5 || !/^LISTENING$/i.test(columns[3] ?? '')) {
      continue;
    }
    // `127.0.0.1:8081` and `[::]:8081` both end in `:<port>`, and nothing else in the row does.
    if (!(columns[1] ?? '').endsWith(`:${port}`)) {
      continue;
    }
    const pid = Number(columns[4]);
    if (Number.isInteger(pid) && pid > 0 && !pids.includes(pid)) {
      pids.push(pid);
    }
  }
  return pids;
}
