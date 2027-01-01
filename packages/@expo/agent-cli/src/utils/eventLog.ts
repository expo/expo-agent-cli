// @ref llp/0004-smart-start-and-project-state.rfc.md §Decision table
// Read back this process's own `2g` event log. The Expo CLI, a child of this process, sends its
// events to that log.
//
// The log is a `2g` session or a `LOG_EVENTS` file. A session holds only this process and its
// children. Other runs can share a file, so an event from a file can be another run's. A log that
// this process cannot read back (a file descriptor, or a parent's IPC socket) reports nothing.

import { flushEventLogger, getEventLoggerInfo } from '2g';
import { tap, type ParsedEvent } from '2g/api';
import fs from 'fs';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'path';

export type { ParsedEvent };

/** How often a `LOG_EVENTS` file is checked for new events. */
export const EVENT_FILE_POLL_MS = 500;

/** How often a session is checked for new events. Short, because a check is one `stat`. */
const SESSION_POLL_MS = 50;

/**
 * The events called `name` that reach the log at or after `since`, until `signal` aborts.
 *
 * Never `tap` with `follow`: it connects to the live socket of the session, and `2g` 1.0.1 writes
 * log lines to the descriptor of a follower that left. By then that descriptor can be the output
 * pipe of a child of this process.
 */
export async function* followEvents(
  name: string,
  {
    since,
    signal,
    intervalMs = EVENT_FILE_POLL_MS,
  }: { since: number; signal: AbortSignal; intervalMs?: number }
): AsyncGenerator<ParsedEvent> {
  const { sessionDir, file } = getEventLoggerInfo() ?? {};
  // `2g` appends to segment 0 of a session, and starts segment 0 again when it rotates.
  const current = sessionDir ? path.join(sessionDir, '0.jsonl') : file;
  if (!current) return;
  const pollMs = sessionDir ? Math.min(intervalMs, SESSION_POLL_MS) : intervalMs;
  let version: string | null = null;
  // By content, not by count: a session drops its oldest events when it rotates.
  const seen = new Set<string>();
  while (!signal.aborted) {
    const next = fileVersion(current);
    if (next !== version) {
      version = next;
      for (const event of await readLogAsync(since, name)) {
        const content = JSON.stringify(event);
        if (seen.has(content)) continue;
        seen.add(content);
        yield event;
      }
    }
    await delay(pollMs, undefined, { signal }).catch(() => {});
  }
}

/** A value that changes when the file grows or starts again. Null for no file. */
function fileVersion(file: string): string | null {
  try {
    const { mtimeMs, size } = fs.statSync(file);
    return `${mtimeMs}:${size}`;
  } catch {
    return null;
  }
}

/** All events in the log from `since` on. None when this process cannot read its log back. */
export async function readEventsAsync(since: number): Promise<ParsedEvent[]> {
  // The one flush of this file: in `2g` 1.0.1, a flush that starts during another one can stay
  // without an end.
  await flushEventLogger();
  return readLogAsync(since);
}

/** The events that are on disk, all or the ones called `name`. */
async function readLogAsync(since: number, name?: string): Promise<ParsedEvent[]> {
  const info = getEventLoggerInfo();
  if (info?.file) return readEventFile(info.file, { name, since });
  if (!info?.sessionDir) return [];
  const events: ParsedEvent[] = [];
  try {
    for await (const event of tap(info.sessionDir, { since, filter: name })) events.push(event);
  } catch {
    // A session that cannot be read reports nothing more; the caller falls back.
  }
  return events;
}

/**
 * The events in a `2g` JSONL file, in order. With `since`, an event with no timestamp is dropped
 * too: it cannot prove that it belongs to this run.
 */
export function readEventFile(
  file: string,
  { name, since }: { name?: string; since?: number } = {}
): ParsedEvent[] {
  let contents: string;
  try {
    contents = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const events: ParsedEvent[] = [];
  for (const line of contents.split('\n')) {
    if (name != null && !line.includes(`"${name}"`)) continue;
    let event: ParsedEvent;
    try {
      event = JSON.parse(line);
    } catch {
      // A torn write is not an answer; keep scanning.
      continue;
    }
    if (typeof event?._e !== 'string' || (name != null && event._e !== name)) continue;
    if (since != null && !(event._t >= since)) continue;
    events.push(event);
  }
  return events;
}
