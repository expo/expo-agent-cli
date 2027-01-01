// @ref llp/0015-backend-selection-and-config.rfc.md §The run target
import { vol } from 'memfs';

import { writeEasSession, type FakeEasSession } from '../../dev/__tests__/fakeEasSession';
import { readDevServerLockAsync, type DevServerLockInfo } from '../../devLock';
import { lockInfo } from '../../devLock/__tests__/fakeLock';
import type { CloudPreference } from '../../navigate/device';
import { resolveLaunchTargetAsync } from '../../plan/launchTarget';
import type { RunTarget } from '../../settings/types';
import { sessionAppMismatchAsync } from '../deps/sessionFit';
import { createSmokeDepsContext } from '../deps/shared';
import { resolveNativeSmokeOptions } from './nativeOptions';

vi.mock('../../devLock', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../devLock')>()),
  readDevServerLockAsync: vi.fn(),
}));
vi.mock('../../plan/launchTarget', () => ({ resolveLaunchTargetAsync: vi.fn(async () => ({})) }));

const OTHER_SERVER = ['--dev-server-url', 'http://127.0.0.1:9000'];

afterEach(() => vol.reset());

it.each([
  ['a server that started with --go', lockInfo({ expoGo: true }), true, [], 'expo-go'],
  ['a server without --go in a project with expo-dev-client', lockInfo(), true, [], 'dev-build'],
  ['a server without --go in a project without it', lockInfo(), false, [], null],
  ['a server that the lock does not name', lockInfo({ expoGo: true }), true, OTHER_SERVER, null],
  ['no server', null, true, [], null],
])(`runs the app of %s`, async (_name, lock, devClient, flags, target) => {
  vol.fromJSON({
    '/project/package.json': JSON.stringify({
      dependencies: devClient ? { 'expo-dev-client': '*' } : {},
    }),
  });
  vi.mocked(readDevServerLockAsync).mockResolvedValue(lock);

  await createSmokeDepsContext(
    '/project',
    resolveNativeSmokeOptions(['--ios', ...flags]),
    {} as never
  ).targetAsync();

  expect(vi.mocked(resolveLaunchTargetAsync).mock.lastCall?.[3]).toBe(target);
});

const BUILD = { fingerprint: 'abc' };
const GO_SERVER = lockInfo({ expoGo: true });
const BUILD_SERVER = lockInfo();
/** A `dev --eas` in which the project decided, and one with `--go`. */
const OPENED_BUILD = { runTarget: null, easApp: 'dev-build' } as const;
const OPENED_EXPO_GO = { runTarget: 'expo-go', easApp: 'expo-go' } as const;

it.each<[string, FakeEasSession, CloudPreference, DevServerLockInfo | null, RunTarget | null]>([
  ['a recorded build, beside --go', { app: BUILD }, 'required', GO_SERVER, 'dev-build'],
  ['a recorded Expo Go, beside --go', { app: 'expo-go' }, 'required', GO_SERVER, 'expo-go'],
  // The app of a project that got expo-dev-client later does not fit it.
  ['a recorded Expo Go, beside a build', { app: 'expo-go' }, 'required', BUILD_SERVER, 'dev-build'],
  [
    'Expo Go that dev --eas --go asked for, beside a build',
    { app: 'expo-go', last: OPENED_EXPO_GO },
    'required',
    BUILD_SERVER,
    'expo-go',
  ],
  [
    'no record, after a dev --eas beside --go',
    { last: OPENED_BUILD },
    'required',
    GO_SERVER,
    'dev-build',
  ],
  // The session can be over, and this run starts `dev --eas`, which asks the project again.
  ['a recorded build, with no server', { app: BUILD, last: OPENED_BUILD }, 'required', null, null],
  [
    'a build that the last dev opened, without --eas',
    { app: BUILD, last: OPENED_BUILD },
    'fallback',
    GO_SERVER,
    'dev-build',
  ],
  ['a build that this run does not use', { app: BUILD }, 'off', GO_SERVER, 'expo-go'],
])(`runs the app of an EAS session with %s`, async (_name, session, current, lock, target) => {
  vol.fromJSON({
    '/project/package.json': JSON.stringify({ dependencies: { 'expo-dev-client': '*' } }),
  });
  writeEasSession('/project', session);
  vi.mocked(readDevServerLockAsync).mockResolvedValue(lock);

  await createSmokeDepsContext('/project', resolveNativeSmokeOptions(['--ios']), {
    current,
  }).targetAsync();

  expect(vi.mocked(resolveLaunchTargetAsync).mock.lastCall?.[3]).toBe(target);
});

// A run with no local device falls back to the session, whatever the last `dev` opened.
it(`judges the app on a session by that session, also without --eas`, async () => {
  vol.fromJSON({ '/project/package.json': '{}' });
  writeEasSession('/project', { app: BUILD });
  vi.mocked(readDevServerLockAsync).mockResolvedValue(lockInfo({ expoGo: true }));

  await sessionAppMismatchAsync(
    createSmokeDepsContext('/project', resolveNativeSmokeOptions(['--ios']), {
      current: 'fallback',
    })
  );

  expect(vi.mocked(resolveLaunchTargetAsync).mock.lastCall?.[3]).toBe('dev-build');
});
