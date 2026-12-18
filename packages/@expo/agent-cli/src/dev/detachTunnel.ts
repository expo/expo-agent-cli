import { readDevServerLockAsync } from '../devLock';
import { requestsTunnel } from '../start/followUps';
import {
  fetchAdvertisedUrlAsync,
  readDevServerLogSync,
  MANIFEST_TIMEOUT_MS,
} from './advertisedUrl';
import type { DevOptions } from './resolveOptions';

/**
 * How long a `--tunnel` run waits for its tunnel URL. The tunnel comes up after `/status` answers,
 * so without this wait a `navigate --print-url` gets this machine's address. Bounded, so a tunnel
 * that fails does not hold a dev server that came up: the run reports `tunnelUrl: null`.
 */
export const TUNNEL_URL_WAIT_MS = 20_000;

const TUNNEL_URL_POLL_MS = 250;

/** The tunnel this project's dev server currently advertises, or null. */
function currentTunnelUrlSync(projectRoot: string): string | null {
  const captured = readDevServerLogSync(projectRoot);
  return captured?.advertised?.hostType === 'tunnel' ? captured.advertised.url : null;
}

/**
 * The tunnel host, from the log or else from the dev server's manifest. The log costs nothing, but
 * it can hold no host while the tunnel is up.
 */
export async function currentTunnelUrlAsync(
  projectRoot: string,
  devServerUrl: string,
  remainingMs?: number
): Promise<string | null> {
  const fromLog = currentTunnelUrlSync(projectRoot);
  if (fromLog != null) {
    return fromLog;
  }
  if (remainingMs !== undefined && remainingMs < 1) return null;
  const advertised =
    remainingMs === undefined
      ? await fetchAdvertisedUrlAsync(devServerUrl)
      : await fetchAdvertisedUrlAsync(devServerUrl, {
          timeoutMs: Math.min(MANIFEST_TIMEOUT_MS, Math.floor(remainingMs)),
        });
  return advertised?.hostType === 'tunnel' ? advertised.url : null;
}

/**
 * Wait for the tunnel URL, only for a run that asked for one. `hasExited` ends the wait early: a
 * tunnel cannot arrive from a process that is gone.
 */
export async function waitForTunnelUrlAsync(
  projectRoot: string,
  options: DevOptions,
  hasExited: () => boolean,
  readyBy: number
): Promise<string | null> {
  if (!requestsTunnel(options.expoArgs)) {
    return null;
  }
  const lock = await readDevServerLockAsync(projectRoot);
  const deadline = options.sharedDetachDeadline ? readyBy : Date.now() + TUNNEL_URL_WAIT_MS;
  for (;;) {
    const url =
      lock == null
        ? currentTunnelUrlSync(projectRoot)
        : await currentTunnelUrlAsync(
            projectRoot,
            lock.url,
            options.sharedDetachDeadline ? deadline - Date.now() : undefined
          );
    if (url != null || hasExited() || Date.now() >= deadline) {
      return url;
    }
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(TUNNEL_URL_POLL_MS, Math.max(0, deadline - Date.now())))
    );
  }
}
