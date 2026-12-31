// @ref llp/0028-command-telemetry.rfc.md §Version notice
import fs from 'node:fs';
import path from 'node:path';
import semver from 'semver';

import { PROGRAM_NAME } from './programName';
import { writeFileAtomicAsync } from './utils/atomicWrite';
import { getAgentCliHomeDirectory } from './utils/expoHome';
import { claimOncePerSession } from './utils/oncePerSession';

function latestVersionFile(): string {
  return path.join(getAgentCliHomeDirectory(), 'latest-version');
}

/** Save the version that npm marks as `latest`. Runs only in the detached telemetry worker. */
export async function saveLatestVersionAsync(): Promise<void> {
  try {
    // The path that `npm dist-tag ls` reads: 46 bytes, against 246 kB for the package document.
    const response = await fetch(`https://registry.npmjs.org/-/package/${PROGRAM_NAME}/dist-tags`);
    const { latest } = (await response.json()) as { latest?: string };
    if (latest && semver.valid(latest)) {
      const file = latestVersionFile();
      await fs.promises.mkdir(path.dirname(file), { recursive: true });
      await writeFileAtomicAsync(file, latest);
    }
  } catch {
    // No network or no writable home: the last saved version stays.
  }
}

/**
 * The line that says a newer version is out, or null. A session gets it once, unless `always`.
 *
 * It must not say that `min-release-age` caused this: npm does not export that setting.
 */
export function versionNotice(running: string, { always }: { always: boolean }): string | null {
  try {
    const latest = fs.readFileSync(latestVersionFile(), 'utf8');
    if (!semver.lt(running, latest)) {
      return null;
    }
    const notice = `${'Version'.padEnd(16)}${PROGRAM_NAME} ${latest} is out, and this run is ${running}. Use ${PROGRAM_NAME}@latest, or update the installed package. A setting such as npm min-release-age can hold a new release back.`;
    return always || isNewInSession(notice) ? notice : null;
  } catch {
    return null;
  }
}

function isNewInSession(notice: string): boolean {
  try {
    return claimOncePerSession('version-notices.json', notice);
  } catch {
    // A sandbox can make the home read-only. A repeated line is better than none.
    return true;
  }
}
