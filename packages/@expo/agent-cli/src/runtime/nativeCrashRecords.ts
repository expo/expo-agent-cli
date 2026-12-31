import type { RuntimeErrorRecord } from './runtimeErrorCollector';

const FRAME_LIMIT = 12;

interface CrashScope {
  appId: string;
  since: number;
}

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value));
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function record(timestamp: number, message: string, frames: string[]): RuntimeErrorRecord {
  return {
    source: 'native-crash',
    timestamp,
    message,
    isError: true,
    ...(frames.length > 0 ? { stack: frames.slice(0, FRAME_LIMIT).join('\n') } : {}),
  };
}

// A simulator .ips has a one-line metadata object followed by the crash body.
export function parseIosCrash(
  contents: string,
  { appId, udid, since }: CrashScope & { udid: string }
): RuntimeErrorRecord | null {
  const newline = contents.indexOf('\n');
  if (newline < 0) return null;
  let crash;
  try {
    const header = object(JSON.parse(contents.slice(0, newline)));
    if (header.bundleID !== appId || header.bug_type !== '309') return null;
    crash = object(JSON.parse(contents.slice(newline + 1)));
  } catch {
    return null;
  }
  if (
    typeof crash.coalitionName !== 'string' ||
    crash.coalitionName.toLowerCase() !== `com.apple.CoreSimulator.SimDevice.${udid}`.toLowerCase()
  ) {
    return null;
  }
  // @ref llp/0038-native-crash-evidence.rfc.md. Apple documents both keys as "this isn't a crash".
  if (crash.isSimulated || crash.isNonFatal) return null;
  const timestamp = typeof crash.captureTime === 'string' ? Date.parse(crash.captureTime) : NaN;
  if (!Number.isFinite(timestamp) || timestamp < since) return null;
  const exception = object(crash.exception);
  const type = typeof exception.type === 'string' ? exception.type : null;
  const signal = typeof exception.signal === 'string' ? exception.signal : null;
  if (!type && !signal) return null;
  const thread =
    typeof crash.faultingThread === 'number'
      ? object(list(crash.threads)[crash.faultingThread])
      : {};
  const images = list(crash.usedImages);
  const frames = list(thread.frames)
    .slice(0, FRAME_LIMIT)
    .map((value) => {
      const frame = object(value);
      if (typeof frame.symbol === 'string') {
        return typeof frame.sourceFile === 'string' && typeof frame.sourceLine === 'number'
          ? `${frame.symbol} (${frame.sourceFile}:${frame.sourceLine})`
          : frame.symbol;
      }
      const image = typeof frame.imageIndex === 'number' ? object(images[frame.imageIndex]) : {};
      const name = typeof image.name === 'string' ? image.name : 'unknown image';
      const offset =
        typeof frame.imageOffset === 'number' ? ` + 0x${frame.imageOffset.toString(16)}` : '';
      return `${name}${offset} (unresolved)`;
    });
  return record(timestamp, type && signal ? `${type} (${signal})` : (type ?? signal ?? ''), frames);
}

interface AndroidCrash {
  timestamp: number;
  process: string | null;
  message: string | null;
  frames: string[];
}

// logcat -b crash -v epoch. AndroidRuntime identifies Java crashes by its PID;
// debuggerd writes native backtraces under the crash dumper's own PID and names the victim.
export function parseAndroidCrashes(
  contents: string,
  { appId, since }: CrashScope
): RuntimeErrorRecord[] {
  const crashes: RuntimeErrorRecord[] = [];
  const pending = new Map<string, AndroidCrash>();
  function finish(crash: AndroidCrash | undefined) {
    if (crash?.message && crash.timestamp >= since && crash.process?.split(':', 1)[0] === appId) {
      crashes.push(record(crash.timestamp, crash.message, crash.frames));
    }
  }

  for (const line of contents.split('\n')) {
    const match = /^\s*(\d+\.\d+)\s+(\d+)\s+\d+\s+[EF]\s+(AndroidRuntime|DEBUG)\s*:\s*(.*)$/.exec(
      line
    );
    if (!match) continue;
    const [, epoch, pid, tag, body = ''] = match;
    const key = `${tag}:${pid}`;
    const timestamp = Math.round(Number(epoch) * 1000);
    const java = tag === 'AndroidRuntime';
    const process = java
      ? /^Process: (\S+), PID: (\d+)$/.exec(body)
      : /^Cmdline: (\S+)$/.exec(body);
    if ((java && body.startsWith('FATAL EXCEPTION:')) || (!java && process)) {
      finish(pending.get(key));
      pending.set(key, { timestamp, process: process?.[1] ?? null, message: null, frames: [] });
      continue;
    }
    const crash = pending.get(key);
    if (!crash) continue;
    if (java && process?.[2] === pid) {
      crash.process = process?.[1] ?? null;
    } else if (java && crash.process && body.startsWith('Caused by: ')) {
      crash.message = body.slice('Caused by: '.length);
      crash.frames = [];
    } else if (java ? /^at\s/.test(body) : /^#\d+\s+pc\s/.test(body)) {
      if (crash.frames.length < FRAME_LIMIT) {
        const unresolved = !java && !/\([^()]+\+\d+\)/.test(body);
        crash.frames.push(unresolved ? `${body} (unresolved)` : body);
      }
    } else if (
      crash.message == null &&
      (java ? crash.process != null : body.startsWith('signal '))
    ) {
      crash.message = body;
    }
  }
  for (const crash of pending.values()) finish(crash);
  return crashes.sort((a, b) => a.timestamp - b.timestamp);
}
