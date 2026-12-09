// @ref llp/0005-runtime-loop-tools.rfc.md §runtime:errors
import { resolveSession, tap } from '2g/api';
import { stripVTControlCharacters } from 'node:util';

import { readDevServerLogErrors } from '../dev/logErrors';
import { detachedLogPath, readDetachedLogSync } from '../dev/logFile';
import { readDevServerLockAsync } from '../devLock/client';
import { PROGRAM_PREFIX } from '../programName';
import { stringifyCdpValue } from './cdpFormat';
import { NO_DEV_SERVER_LOG, type RuntimeErrorsLogJson } from './format';
import type { RuntimeErrorRecord } from './runtimeErrorCollector';

type LogError = Extract<RuntimeErrorRecord, { source: 'dev-server-log' }>;

interface LogWindow {
  json: RuntimeErrorsLogJson;
  errors: LogError[];
}

export function markDevServerLog(projectRoot: string | null): number | null {
  return projectRoot == null ? null : (readDetachedLogSync(projectRoot, 0)?.totalLines ?? null);
}

function logWindow(logFile: string, errors: LogError[], older: number): LogWindow {
  return {
    json: {
      read: true,
      logFile,
      count: errors.length,
      older,
      reason: null,
      otherPlatformsConnected: [],
    },
    errors,
  };
}

interface ReadLogOptions {
  projectRoot: string | null;
  devServerUrl: string;
  logMark: number | null;
  windowStart: number;
  windowEnd: number;
  app: string | null;
  platform: string | null;
}

/** Read only the live lock owner's session. A shared LOG_EVENTS file can contain other servers. */
async function readMetroWindowAsync(
  projectRoot: string,
  { devServerUrl, app, platform, windowStart, windowEnd }: ReadLogOptions
): Promise<LogWindow | null> {
  const lock = await readDevServerLockAsync(projectRoot);
  if (!lock?.portReported || lock.url !== devServerUrl) return null;

  try {
    // 2g selectors also match substrings. Verify the exact PID before reading any events.
    const session = await resolveSession(String(lock.pid));
    if (!session.alive || session.pid !== lock.pid) return null;

    let sawClientLog = false;
    let older = 0;
    const errors: LogError[] = [];
    for await (const event of tap(session.sessionDir, {
      filter: 'metro:client_log',
      since: new Date(lock.startedAt),
    })) {
      if (event._e !== 'metro:client_log' || event._t > windowEnd) continue;
      sawClientLog = true;
      if (event.level !== 'error') continue;
      const eventApp = typeof event.app === 'string' && event.app.length > 0 ? event.app : null;
      const eventPlatform =
        typeof event.platform === 'string' && event.platform.length > 0 ? event.platform : null;
      if (
        (app && eventApp && eventApp !== app) ||
        (platform && eventPlatform && eventPlatform !== platform)
      )
        continue;
      if (event._t < windowStart) {
        older++;
        continue;
      }
      const text = Array.isArray(event.data) ? event.data.map(stringifyCdpValue).join(' ') : '';
      const [message, ...details] = stripVTControlCharacters(text).split('\n');
      errors.push({
        source: 'dev-server-log',
        app: eventApp,
        platform: eventPlatform,
        timestamp: event._t,
        message: message || '(no message)',
        stack: details.join('\n') || undefined,
        isError: true,
      });
    }
    return sawClientLog ? logWindow(session.sessionDir, errors, older) : null;
  } catch {
    // Older servers and callers that redirect 2g may have no readable session.
    return null;
  }
}

export async function readRuntimeErrorLog(options: ReadLogOptions): Promise<LogWindow> {
  const { projectRoot } = options;
  if (projectRoot == null) {
    return {
      json: { ...NO_DEV_SERVER_LOG, reason: 'this command was not run inside a project' },
      errors: [],
    };
  }

  // Snapshot the text log before any asynchronous read can extend the observation window.
  const read = readDetachedLogSync(projectRoot, Number.MAX_SAFE_INTEGER);
  const structured = await readMetroWindowAsync(projectRoot, options);
  // Once Metro reports through this channel its text output duplicates the same records,
  // including errors from another platform that the selected window excludes.
  if (structured) return structured;

  // Older Expo CLI versions can print an error without emitting a client_log event.
  if (read) {
    const { errors, older } = readDevServerLogErrors(read.lines, options.logMark ?? 0);
    return logWindow(
      read.logFile,
      errors.map((entry) => ({
        source: 'dev-server-log',
        app: null,
        platform: null,
        timestamp: Date.now(),
        message: entry.message,
        stack: entry.details || undefined,
        isError: true,
      })),
      older
    );
  }
  const logFile = detachedLogPath(projectRoot);
  return {
    json: {
      ...NO_DEV_SERVER_LOG,
      logFile,
      reason: `this project has no detached dev server log (${logFile}), so there was nowhere else to read the app's errors from — start the dev server with "${PROGRAM_PREFIX} dev --ios|--android --detach" to get one`,
    },
    errors: [],
  };
}
