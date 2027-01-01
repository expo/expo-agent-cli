import { vol } from 'memfs';
import path from 'path';

import { cloudSessionEnvPath } from '../../device/cloudSimulator';
import { writeCloudBinding } from '../../deviceBinding/__tests__/fakeCloudBinding';
import type { SessionApp } from '../../deviceBinding/types';
import type { LastDevRequest } from '../lastRequest';

export interface FakeEasSession {
  /** The app that the live iOS binding of `session-1` records. Left out, it records none. */
  app?: SessionApp;
  /** What the last `dev --ios --eas` asked for and opened. Left out, no `dev` opened the session. */
  last?: Pick<LastDevRequest, 'runTarget' | 'easApp'>;
  /** The session that the project drives now. */
  driven?: string;
}

/** An EAS session of `projectRoot`, as `dev --ios --eas` leaves it on disk. */
export function writeEasSession(
  projectRoot: string,
  { app, last, driven = 'session-1' }: FakeEasSession
): void {
  writeCloudBinding(projectRoot, 'ios', 'session-1', {
    app,
    expiresAt: '2999-01-01T00:00:00.000Z',
  });
  const request = { version: 1, platform: 'ios', port: null, buildBackend: null };
  vol.fromJSON({
    [cloudSessionEnvPath(projectRoot)]: `EAS_SIMULATOR_SESSION_ID=${driven}\n`,
    ...(last && {
      [path.join(projectRoot, '.expo', 'agent-cli-last-dev.json')]: JSON.stringify({
        ...request,
        ...last,
        deviceBackend: 'eas',
      }),
    }),
  });
}
