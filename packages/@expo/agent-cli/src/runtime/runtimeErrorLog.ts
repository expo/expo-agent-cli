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
  coversWindow: boolean;
}

export function markDevServerLog(projectRoot: string | null): number | null {
  return projectRoot == null ? null : (readDetachedLogSync(projectRoot, 0)?.totalLines ?? null);
}

function logWindow(
  logFile: string,
  errors: LogError[],
  older: number,
  coversWindow: boolean
): LogWindow {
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
    coversWindow,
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
): Promise<{ logFile: string; errors: LogError[]; older: number } | null> {
  const lock = await readDevServerLockAsync(projectRoot);
  if (!lock?.portReported || lock.url !== devServerUrl) return null;

  try {
    // 2g selectors also match substrings. Verify the exact PID before reading any events.
    const session = await resolveSession(String(lock.pid));
    if (!session.alive || session.pid !== lock.pid) return null;

    let older = 0;
    const errors: LogError[] = [];
    for await (const event of tap(session.sessionDir, {
      filter: 'metro:client_log',
      since: new Date(lock.startedAt),
    })) {
      if (event._e !== 'metro:client_log' || event._t > windowEnd) continue;
      if (event.level !== 'error') continue;
      const eventApp = typeof event.app === 'string' && event.app.length > 0 ? event.app : null;
      const eventPlatform =
        typeof event.platform === 'string' && event.platform.length > 0 ? event.platform : null;
      if (event._t < windowStart) {
        if (matchesTarget({ app: eventApp, platform: eventPlatform }, { app, platform })) older++;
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
    return errors.length || older ? { logFile: session.sessionDir, errors, older } : null;
  } catch {
    // Older servers and callers that redirect 2g may have no readable session.
    return null;
  }
}

function matchesTarget(
  source: Pick<LogError, 'app' | 'platform'>,
  target: Pick<ReadLogOptions, 'app' | 'platform'>
): boolean {
  return (
    (!target.app || !source.app || source.app === target.app) &&
    (!target.platform || !source.platform || source.platform === target.platform)
  );
}

function errorKey(message: string, stack: string): string {
  return JSON.stringify([message.trim(), stack.replace(/\r\n/g, '\n').trim()]);
}

export async function readRuntimeErrorLog(options: ReadLogOptions): Promise<LogWindow> {
  const { projectRoot } = options;
  if (projectRoot == null) {
    return {
      json: { ...NO_DEV_SERVER_LOG, reason: 'this command was not run inside a project' },
      errors: [],
      coversWindow: false,
    };
  }

  // Snapshot the text log before any asynchronous read can extend the observation window.
  const read = readDetachedLogSync(projectRoot, Number.MAX_SAFE_INTEGER);
  const structured = await readMetroWindowAsync(projectRoot, options);
  const scopedErrors = structured?.errors.filter((error) => matchesTarget(error, options)) ?? [];

  if (read) {
    // A replay can omit records from this window. Match each terminal copy at most once against
    // an in-window event, including events excluded from the report because of their source.
    const copies = new Map<string, number>();
    for (const error of structured?.errors ?? []) {
      const key = errorKey(error.message, error.stack ?? '');
      copies.set(key, (copies.get(key) ?? 0) + 1);
    }
    const { errors, older } = readDevServerLogErrors(read.lines, options.logMark ?? 0);
    for (const entry of errors) {
      const key = errorKey(entry.message, entry.details);
      const remaining = copies.get(key) ?? 0;
      if (remaining > 0) {
        copies.set(key, remaining - 1);
        continue;
      }
      scopedErrors.push({
        source: 'dev-server-log',
        app: null,
        platform: null,
        timestamp: Date.now(),
        message: entry.message,
        stack: entry.details || undefined,
        isError: true,
      });
    }
    return logWindow(read.logFile, scopedErrors, structured?.older ?? older, true);
  }
  if (structured) {
    // Retained events can prove a failure. Their absence cannot establish a clean window.
    return logWindow(structured.logFile, scopedErrors, structured.older, false);
  }
  const logFile = detachedLogPath(projectRoot);
  return {
    json: {
      ...NO_DEV_SERVER_LOG,
      logFile,
      reason: `this project has no detached dev server log (${logFile}), so there was nowhere else to read the app's errors from — start the dev server with "${PROGRAM_PREFIX} dev --ios|--android --detach" to get one`,
    },
    errors: [],
    coversWindow: false,
  };
}
