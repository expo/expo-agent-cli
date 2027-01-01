import { vol } from 'memfs';

import { writeEasSession } from '../../dev/__tests__/fakeEasSession';
import { devDetachAsync } from '../../dev/detachAsync';
import { devStopAsync } from '../../dev/stopAsync';
import { resolveStartPlanAsync } from '../../plan/resolveAsync';
import { NATIVE_BUILD_TIMEOUT_MS } from '../../utils/nativeBuild';
import { resolveNativeSmokeOptions as resolveSmokeOptions } from './nativeOptions';
import { buildSmokeDeps } from '../smokeAsync';

vi.mock('../../log');
vi.mock('../../dev/stopAsync', () => ({ devStopAsync: vi.fn(async () => 0) }));
vi.mock('../../dev/detachAsync', () => ({
  devDetachAsync: vi.fn(async () => ({ code: 0, run: 'started', pid: 4242 })),
}));
vi.mock('../../runtime/discoverDevServer', () => ({
  discoverDevServerAsync: vi.fn(async () => ({
    reachable: true,
    devServerUrl: 'http://127.0.0.1:8081',
    reason: null,
  })),
}));
vi.mock('../../project/probe', () => ({
  probeProjectStateAsync: vi.fn(async () => ({ app: 'ready' })),
}));
vi.mock('../../plan/resolveAsync', () => ({
  resolveStartPlanAsync: vi.fn(async () => ({
    plan: {
      rule: 'dev-client-stale',
      buildLocation: { runsOn: 'eas', selection: { implicit: true, because: 'no Xcode' } },
    },
  })),
}));

it('a start refused before its spawn owns nothing, so its cleanup stops nothing', async () => {
  const deps = buildSmokeDeps('/work/app', resolveSmokeOptions(['--ios']));
  const start = await deps.startDevServer();
  expect(start).toMatchObject({ started: false, reason: expect.stringContaining('EAS credits') });
  expect(await deps.stopDevServer()).toMatchObject({ ok: true });
  expect(devStopAsync).not.toHaveBeenCalled();
});

it('a start whose plan builds gives the detached run the build budget from the spawn', async () => {
  vi.mocked(resolveStartPlanAsync).mockResolvedValueOnce({
    plan: { rule: 'dev-client-stale', buildLocation: { runsOn: 'local', selection: null } },
  } as never);
  const deps = buildSmokeDeps('/work/app', resolveSmokeOptions(['--ios']));
  expect(await deps.startDevServer()).toMatchObject({ ok: true, built: true });
  expect(devDetachAsync).toHaveBeenCalledWith(
    '/work/app',
    expect.objectContaining({ detachTimeoutMs: NATIVE_BUILD_TIMEOUT_MS }),
    expect.anything()
  );
});

// The child asks the project again, so a request that it does not get gives it the other app.
it.each([
  ['expo-go', 'expo-go', 'expo-go'],
  ['dev-build', 'dev-client-stale', 'dev-build'],
  // Expo Go is ruled out now, and `expo start` refuses `--go` beside `--dev-client`.
  ['expo-go', 'dev-client-stale', null],
] as const)(
  'after a dev --eas that asked for %s, a %s plan starts dev --eas with the target %s',
  async (runTarget, rule, repeated) => {
    vol.fromJSON({ '/work/app/package.json': '{}' });
    writeEasSession('/work/app', { last: { runTarget, easApp: runTarget } });
    vi.mocked(resolveStartPlanAsync).mockResolvedValueOnce({
      plan: { rule, buildLocation: null },
    } as never);

    await buildSmokeDeps('/work/app', resolveSmokeOptions(['--ios', '--eas'])).startDevServer();

    expect(vi.mocked(resolveStartPlanAsync).mock.lastCall?.[2]).toMatchObject({
      requestedTarget: runTarget,
    });
    expect(vi.mocked(devDetachAsync).mock.lastCall?.[1]).toMatchObject({
      deviceBackend: 'eas',
      runTarget: repeated,
    });
  }
);
