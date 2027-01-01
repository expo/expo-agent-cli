// Helpers for the e2e tests of a detached dev server (`dev --detach`, `dev:logs`).
import path from 'node:path';

import { runtimeTarget } from './runtimeTargetFixtures';
import { executeAgentCliAsync, stubExpoEnv } from './utils';

/** Where a detached dev server writes, per `src/dev/logFile.ts`. Spelled out, as a wire contract. */
export const DETACHED_LOG_PATH = path.join('.expo', 'dev', 'logs', 'dev-detached.log');

/** Long enough for a test to do its work against a running dev server, short enough to end. */
export const STUB_ALIVE_MS = '20000';

/** Environment for a detached run whose stub dev server stays up and reports `port`. */
export function detachEnv(projectRoot: string, port: number): Record<string, string> {
  return {
    ...stubExpoEnv(projectRoot),
    STUB_EXPO_DELAY_MS: STUB_ALIVE_MS,
    STUB_EXPO_DEV_SERVER_PORT: String(port),
  };
}

export const EAS_TUNNEL_HOST = 'abc.tunnel.example';

/**
 * Environment for a run on EAS: a stub dev server that serves, advertises a tunnel and stays up, and
 * a stub `eas` with no session. One app attaches after the stub `eas` opened it.
 */
export function easRunEnv(projectRoot: string, port: number): Record<string, string> {
  return {
    ...detachEnv(projectRoot, port),
    STUB_EXPO_LISTEN: '1',
    STUB_EXPO_TUNNEL_HOST: EAS_TUNNEL_HOST,
    STUB_EXPO_TUNNEL_DELAY_MS: '200',
    STUB_SIM_SESSIONS: '0',
    STUB_EXPO_TARGETS: JSON.stringify([
      runtimeTarget('cloud-app', { appId: 'host.exp.Exponent', deviceName: 'iPhone 17 Pro' }),
    ]),
    STUB_EXPO_TARGETS_AFTER_EAS_OPEN: '1',
    // The app attaches only after the dev server answered an empty list again and again.
    STUB_EXPO_EMPTY_POLLS_AFTER_OPEN: '3',
  };
}

/** Stop whatever a detached test started, so a failed assertion never leaves a process behind. */
export async function cleanUpDetachedAsync(
  projectRoot: string,
  args: string[] = []
): Promise<void> {
  await executeAgentCliAsync(projectRoot, ['dev:stop', ...args, '--json'], {
    env: stubExpoEnv(projectRoot),
    reject: false,
  });
}
