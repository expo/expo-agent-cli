import { deviceIdOf, deviceNameOf, type Binding } from '../../deviceBinding';
import type { SmokeStartResult } from '../contract';

/**
 * @ref llp/0026-dev-owns-the-open.rfc.md
 * `--no-open`: smoke opens the app itself, because its phases carry the budgets and the verdicts.
 */
export const START_DEV_SERVER_ARGV: readonly string[] = ['--detach', '--wait-ready', '--no-open'];

/**
 * @ref llp/0035-one-device-per-worktree.rfc.md §Lifecycle smoke
 * A device bound, live and up before the start is `existing`: the run keeps it.
 */
export function deviceBoundByStart(
  before: Binding | null,
  after: Binding | null,
  beforeUp: boolean
): SmokeStartResult['bound'] {
  if (after == null) {
    return undefined;
  }
  const id = deviceIdOf(after.device);
  const reused = before != null && deviceIdOf(before.device) === id;
  const fresh = after.device.backend === 'local-android' ? 'spawned' : 'created';
  return {
    id,
    name: deviceNameOf(after.device),
    action: !reused ? fresh : beforeUp ? 'existing' : 'reused',
  };
}

// Only for a loopback URL: smoke cannot start a dev server on another host.
export function startPortArgs(devServerUrl: string | null): string[] {
  if (devServerUrl == null) {
    return [];
  }
  let parsed: URL;
  try {
    parsed = new URL(devServerUrl);
  } catch {
    return [];
  }
  const loopback = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(parsed.hostname);
  return loopback && parsed.port ? ['--port', parsed.port] : [];
}
