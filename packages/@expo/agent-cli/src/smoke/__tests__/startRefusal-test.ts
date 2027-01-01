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
