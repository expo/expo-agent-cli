// @ref llp/0029-feedback.rfc.md §Feedback offers
// The cap for a stderr line that an agent must read once and not on every command.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { readJsonFileSync } from '../project/nodeModules';
import { getAgentTelemetryContext } from './agent';
import { writeFileAtomicSync } from './atomicWrite';
import { getAgentCliHomeDirectory } from './expoHome';

const KEEP_MS = 7 * 24 * 60 * 60 * 1000;

type SessionEntry = { at: number; marks: string[] };

/**
 * Record `mark` for this session in `fileName`. Returns false when the session already has it, or
 * when nobody can read the line. Synchronous, so the crash handler can call it. Throws when the
 * agent CLI home is not writable.
 */
export function claimOncePerSession(fileName: string, mark: string): boolean {
  if (isStderrDiscarded()) {
    return false;
  }
  const file = path.join(getAgentCliHomeDirectory(), fileName);
  const key = createHash('sha256').update(sessionScope()).digest('hex').slice(0, 32);
  const now = Date.now();

  // The cache keeps hashed scope keys and prunes entries older than seven days.
  const state = readState(file, now);
  const entry = state[key];
  if (entry?.marks.includes(mark)) {
    return false;
  }

  state[key] = { at: now, marks: [...(entry?.marks ?? []), mark] };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileAtomicSync(file, JSON.stringify(state));
  return true;
}

/** The agent session, or the working directory for one day when there is no session ID. */
function sessionScope(): string {
  const agent = getAgentTelemetryContext();
  return agent?.sessionId
    ? `agent:${agent.id}:${agent.sessionId}`
    : `dir:${process.cwd()}:${new Date().toISOString().slice(0, 10)}`;
}

/** Agents often run `<command> --json 2>/dev/null`. */
function isStderrDiscarded(): boolean {
  if (process.platform === 'win32') {
    return false;
  }
  const stderr = fs.fstatSync(2);
  return stderr.isCharacterDevice() && stderr.rdev === fs.statSync('/dev/null').rdev;
}

function readState(file: string, now: number): Record<string, SessionEntry> {
  const raw = readJsonFileSync<unknown>(file);
  const state: Record<string, SessionEntry> = {};
  if (raw != null && typeof raw === 'object') {
    const entries: [string, unknown][] = Object.entries(raw);
    for (const [key, value] of entries) {
      if (/^[0-9a-f]{32}$/.test(key) && isSessionEntry(value) && now - value.at < KEEP_MS) {
        state[key] = value;
      }
    }
  }
  return state;
}

function isSessionEntry(value: unknown): value is SessionEntry {
  return (
    value != null &&
    typeof value === 'object' &&
    'at' in value &&
    typeof value.at === 'number' &&
    Number.isFinite(value.at) &&
    'marks' in value &&
    Array.isArray(value.marks) &&
    value.marks.every((mark) => typeof mark === 'string')
  );
}
