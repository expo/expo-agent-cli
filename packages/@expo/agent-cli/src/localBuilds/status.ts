import type { FreshnessStatus } from '../status/types';
import { buildKey, findBuildAsync, readStore } from './store';

export async function readLocalBuildStatusAsync(
  freshness: FreshnessStatus,
  findBuild: typeof findBuildAsync
): Promise<NonNullable<FreshnessStatus['localBuilds']>> {
  const { bytes, limitBytes } = readStore();
  const platforms = await Promise.all(
    (['ios', 'android'] as const).map(async (platform) => {
      const key = buildKey(platform, freshness.hash);
      const local = freshness.platforms.find(
        (entry) => entry.backend === 'local' && entry.platform === platform
      );
      const state: NonNullable<FreshnessStatus['localBuilds']>['platforms'][number]['state'] =
        local?.state === 'fresh'
          ? 'recorded'
          : !key
            ? 'unknown'
            : (await findBuild(key))
              ? 'stored'
              : 'build-needed';
      return { platform, state };
    })
  );
  return { bytes, limitBytes, platforms };
}
