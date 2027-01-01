// @ref llp/0028-command-telemetry.rfc.md
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';

import { getExpoHomeDirectory } from '../utils/expoHome';

type TelemetryIdentity = { anonymousId: string; userHash?: string };

/** Read shared Expo identity without rewriting the file containing login credentials. */
export async function getTelemetryIdentityAsync(): Promise<TelemetryIdentity> {
  let userHash: string | undefined;
  let home: string;
  try {
    home = getExpoHomeDirectory();
  } catch {
    return { anonymousId: randomUUID() };
  }

  try {
    const state = JSON.parse(await fs.readFile(path.join(home, 'state.json'), 'utf8'));
    if (!process.env.EXPO_TOKEN && typeof state?.auth?.userId === 'string' && state.auth.userId) {
      userHash = createHash('sha256').update(state.auth.userId).digest('hex');
    }
    if (isUuid(state?.uuid)) {
      return { anonymousId: state.uuid, ...(userHash ? { userHash } : {}) };
    }
  } catch {
    // Missing or unreadable Expo settings must not prevent anonymous telemetry.
  }

  return {
    anonymousId: await getOwnAnonymousIdAsync(home),
    ...(userHash ? { userHash } : {}),
  };
}

async function getOwnAnonymousIdAsync(home: string): Promise<string> {
  const anonymousId = randomUUID();
  try {
    // Never delete or replace a corrupt file: on Windows that can fail a worker that reads it.
    // Use the next name: agent-cli-telemetry-id, agent-cli-telemetry-id-2, and so on.
    for (let index = 1; ; index++) {
      const suffix = index === 1 ? '' : `-${index}`;
      const filename = path.join(home, `agent-cli-telemetry-id${suffix}`);
      let saved = await readAnonymousIdAsync(filename);
      if (saved === undefined) saved = await publishAnonymousIdAsync(filename, anonymousId);
      if (saved) return saved;
    }
  } catch {
    // Unreadable settings and failed writes must not prevent anonymous telemetry.
    return anonymousId;
  }
}

async function publishAnonymousIdAsync(
  filename: string,
  anonymousId: string
): Promise<string | null | undefined> {
  await fs.mkdir(path.dirname(filename), { recursive: true, mode: 0o700 });
  const temporary = `${filename}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, anonymousId, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    // Publish only a complete UUID. Unlike rename, link cannot overwrite another worker's ID.
    // If this worker is terminated during writing, the persistent path remains untouched.
    await fs.link(temporary, filename);
    return anonymousId;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return readAnonymousIdAsync(filename);
    throw error;
  } finally {
    await fs.unlink(temporary).catch(() => {});
  }
}

/** Null means readable but corrupt; undefined means missing. Other read failures propagate. */
async function readAnonymousIdAsync(filename: string): Promise<string | null | undefined> {
  try {
    const value = (await fs.readFile(filename, 'utf8')).trim();
    return isUuid(value) ? value : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function isUuid(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value)
  );
}
