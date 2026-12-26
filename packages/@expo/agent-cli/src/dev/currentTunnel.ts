import { fetchAdvertisedUrlAsync, readDevServerLogSync } from './advertisedUrl';

/** The tunnel this project's dev server currently advertises, or null. */
export function currentTunnelUrlSync(projectRoot: string): string | null {
  const captured = readDevServerLogSync(projectRoot);
  return captured?.advertised?.hostType === 'tunnel' ? captured.advertised.url : null;
}

/**
 * The tunnel host, from the log or else from the dev server's manifest. The log costs nothing, but
 * it can hold no host while the tunnel is up.
 */
export async function currentTunnelUrlAsync(
  projectRoot: string,
  devServerUrl: string
): Promise<string | null> {
  const fromLog = currentTunnelUrlSync(projectRoot);
  if (fromLog != null) {
    return fromLog;
  }
  const advertised = await fetchAdvertisedUrlAsync(devServerUrl);
  return advertised?.hostType === 'tunnel' ? advertised.url : null;
}
