// @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization
import { requestsTunnel } from '../start/followUps';
import { currentTunnelUrlAsync } from './advertisedUrl';
import type { DevOptions } from './resolveOptions';

/**
 * How long a `--tunnel` run waits for its tunnel URL. The tunnel comes up after `/status` answers,
 * so without this wait a `navigate --print-url` gets this machine's address. Bounded, so a tunnel
 * that fails does not hold a dev server that came up: the run reports `tunnelUrl: null`.
 */
export const TUNNEL_URL_WAIT_MS = 20_000;

const TUNNEL_URL_POLL_MS = 250;

/**
 * Wait for the tunnel URL, only for a run that asked for one. `hasExited` ends the wait early: a
 * tunnel cannot arrive from a process that is gone.
 */
export async function waitForTunnelUrlAsync(
  projectRoot: string,
  options: DevOptions,
  hasExited: () => boolean,
  timeoutMs: number
): Promise<string | null> {
  if (!requestsTunnel(options.expoArgs)) {
    return null;
  }
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const url = await currentTunnelUrlAsync(projectRoot);
    if (url != null || hasExited() || Date.now() >= deadline) {
      return url;
    }
    await new Promise((resolve) => setTimeout(resolve, TUNNEL_URL_POLL_MS));
  }
}
