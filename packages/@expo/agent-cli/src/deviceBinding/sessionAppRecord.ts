// @ref llp/0005-runtime-loop-tools.rfc.md §The app of an EAS session
// The apps that an open proved to be on an EAS session, for a target list that cannot tell. One file
// per session holds one debugger id per line, so two commands can add to it without a lock.
import fs from 'node:fs';
import path from 'node:path';

import { getAgentCliHomeDirectory } from '../utils/expoHome';

export interface RecordedSessionApp {
  sessionId: string;
  /** The dev server's `logicalDeviceId`, which stays the same when the app starts again. */
  debuggerId: string;
}

/** A record that is removed too early costs one more learn step. */
const KEEP_MS = 7 * 24 * 60 * 60 * 1000;

const recordDirectory = () => path.join(getAgentCliHomeDirectory(), 'session-apps');

/** Empty when the directory cannot be read: a command works without the record. */
export function recordedSessionApps(): RecordedSessionApp[] {
  try {
    return fs.readdirSync(recordDirectory()).flatMap((sessionId) =>
      fs
        .readFileSync(path.join(recordDirectory(), sessionId), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((debuggerId) => ({ sessionId, debuggerId }))
    );
  } catch {
    return [];
  }
}

/** @throws when the directory cannot be written. */
export function recordSessionApp({ sessionId, debuggerId }: RecordedSessionApp): void {
  const directory = recordDirectory();
  fs.mkdirSync(directory, { recursive: true });
  for (const name of fs.readdirSync(directory)) {
    const file = path.join(directory, name);
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (stat && Date.now() - stat.mtimeMs > KEEP_MS) fs.rmSync(file, { force: true });
  }
  fs.appendFileSync(path.join(directory, sessionId), `${debuggerId}\n`);
}
