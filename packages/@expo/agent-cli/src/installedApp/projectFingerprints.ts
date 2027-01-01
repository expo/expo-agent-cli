import { generateFingerprintAsync } from '../project/fingerprint';
import { readConfiguredAppId } from '../runtime/appId';
import { readFingerprintEmbedSupport } from './embedSupport';
import type { InstalledAppPlatform } from './options';

/**
 * Measure the project fingerprints that `checkInstalledAppAsync` compares with the devices.
 *
 * @ref llp/0004-smart-start-and-project-state.rfc.md §Reported by status
 * The check joins these runs. A caller that gives the check a time limit awaits this function first:
 * the limit is for the devices, and a slow machine would spend it on the fingerprint in each run.
 */
export async function measureComparedFingerprintsAsync(
  projectRoot: string,
  platforms: InstalledAppPlatform[],
  { cache }: { cache?: boolean } = {}
): Promise<void> {
  // The check answers for the other platforms without a fingerprint.
  const compared = readFingerprintEmbedSupport(projectRoot).supported
    ? platforms.filter((platform) => readConfiguredAppId(projectRoot, platform) != null)
    : [];
  await Promise.all(
    compared.map((platform) => generateFingerprintAsync(projectRoot, { platform, cache }))
  );
}
