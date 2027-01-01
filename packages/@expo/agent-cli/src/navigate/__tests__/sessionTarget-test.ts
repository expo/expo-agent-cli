// @ref llp/0005-runtime-loop-tools.rfc.md §Expo Go is only a target for a project that fits in it
import { vol } from 'memfs';

import { writeEasSession, type FakeEasSession } from '../../dev/__tests__/fakeEasSession';
import { readDevServerLockAsync } from '../../devLock';
import { lockInfo } from '../../devLock/__tests__/fakeLock';
import { openUrlOnCloudSimulatorAsync } from '../../device/cloudSimulator';
import { writeCloudBinding } from '../../deviceBinding/__tests__/fakeCloudBinding';
import { mockDevServer } from '../../runtime/__tests__/fakeDevServer';
import { openRouteAfterReloadAsync } from '../../runtime/reload/deviceReload';
import { openUrlOnDeviceAsync } from '../deepLink';
import { resolveDeviceAsync, type NavigateDevice } from '../device';
import { openRouteAsync } from '../openRoute';
import { resolveRouteUrlAsync } from '../routeResolution';

vi.mock('../../devLock', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../devLock')>()),
  readDevServerLockAsync: vi.fn(),
}));
vi.mock('../deepLink', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../deepLink')>()),
  openUrlOnDeviceAsync: vi.fn(async () => ({ command: 'open', exitCode: 0 })),
}));
vi.mock('../device', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../device')>()),
  resolveDeviceAsync: vi.fn(),
}));
vi.mock('../../device/cloudSimulator', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../device/cloudSimulator')>()),
  openUrlOnCloudSimulatorAsync: vi.fn(async () => ({ command: 'open', exitCode: 0 })),
}));

const ROUTE = {
  route: '/',
  devServerUrl: 'http://127.0.0.1:8081',
  tunnelHost: 'tunnel.example',
  routeCheck: false,
} as const;
const BUILD: FakeEasSession = { app: { fingerprint: 'abc' } };
const EXPO_GO: FakeEasSession = { app: 'expo-go' };
const OPENED_BUILD: FakeEasSession = { last: { runTarget: null, easApp: 'dev-build' } };
const OPENED_EXPO_GO: FakeEasSession = { last: { runTarget: null, easApp: 'expo-go' } };

/** A project with `expo-dev-client`, which alone means a development build. */
function setup(session: FakeEasSession, { serverGo }: { serverGo: boolean }) {
  vol.fromJSON({
    '/project/package.json': JSON.stringify({ dependencies: { 'expo-dev-client': '*' } }),
    '/project/node_modules/expo-dev-client/package.json': '{}',
    '/project/app.json': JSON.stringify({ expo: { slug: 'demo', scheme: 'demoapp' } }),
  });
  writeEasSession('/project', session);
  vi.mocked(readDevServerLockAsync).mockResolvedValue(
    lockInfo({ url: ROUTE.devServerUrl, port: 8081, expoGo: serverGo })
  );
  mockDevServer([]);
}

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  vol.reset();
});

it.each<[string, FakeEasSession, boolean, 'demoapp:' | 'exp:']>([
  ['a recorded build, beside --go', BUILD, true, 'demoapp:'],
  ['a recorded Expo Go, beside a build', EXPO_GO, false, 'exp:'],
  ['no record, after a dev --eas that opened a build', OPENED_BUILD, true, 'demoapp:'],
  // `target: "expo-go"` in package.json: nobody typed the flag.
  ['no record, after a dev --eas that opened Expo Go', OPENED_EXPO_GO, false, 'exp:'],
  // `eas simulator:start` by hand: the record is of the session before it.
  ['the record of an ended session', { ...EXPO_GO, driven: 'by-hand' }, false, 'demoapp:'],
  ['a session by hand, beside --go', { ...BUILD, driven: 'by-hand' }, true, 'exp:'],
])(`the link for an EAS session with %s`, async (_name, session, serverGo, protocol) => {
  setup(session, { serverGo });

  const { url } = await resolveRouteUrlAsync('/project', {
    ...ROUTE,
    platform: 'ios',
    cloud: 'required',
  });

  expect(new URL(url).protocol).toBe(protocol);
});

const SESSION = {
  backend: 'cloud',
  platform: 'ios',
  deviceId: 'session-1',
} as unknown as NavigateDevice;

/** The link that `runtime:reload --route` opens. With no device, the reload did not need one. */
async function linkAfterReloadAsync(known: NavigateDevice | null, appIds: string[] = []) {
  const options = { ...ROUTE, platform: 'ios', cloud: false } as never;
  await openRouteAfterReloadAsync('/project', options, ROUTE.devServerUrl, known, appIds);
  return vi.mocked(openUrlOnDeviceAsync).mock.lastCall?.[0].url;
}

it.each<[string, () => Promise<string | undefined>]>([
  [
    'a command with no platform, beside the binding of an ended Android session',
    async () => {
      writeCloudBinding('/project', 'android', 'ended', { app: 'expo-go' });
      return (await resolveRouteUrlAsync('/project', { ...ROUTE, cloud: 'required' })).url;
    },
  ],
  [
    'a command without --eas, after a dev --eas',
    async () => (await resolveRouteUrlAsync('/project', { ...ROUTE, cloud: 'fallback' })).url,
  ],
  [
    'an open',
    async () => {
      await openRouteAsync('/project', { ...ROUTE, device: SESSION });
      return vi.mocked(openUrlOnCloudSimulatorAsync).mock.lastCall?.[0].url;
    },
  ],
  ['an open after a reload', () => linkAfterReloadAsync(SESSION)],
  ['an open after a reload that did not need the device', () => linkAfterReloadAsync(null)],
])(`%s uses the app of the session`, async (_name, linkAsync) => {
  setup({ ...BUILD, ...OPENED_BUILD }, { serverGo: true });
  vi.mocked(resolveDeviceAsync).mockResolvedValue(SESSION);

  expect(await linkAsync()).toMatch(/^demoapp:/);
});

// A build on a session by hand, beside `--go`: only the connected app says what is there.
it(`an open after a reload uses the connected app before the dev server's --go`, async () => {
  setup({ driven: 'by-hand' }, { serverGo: true });

  expect(await linkAfterReloadAsync(SESSION, ['com.example.demo'])).toMatch(/^demoapp:/);
});
