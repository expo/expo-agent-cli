import { devStopAsync } from '../../dev/stopAsync';
import { resolveSmokeOptions } from '../resolveOptions';
import { buildSmokeDeps } from '../smokeAsync';

vi.mock('../../log');
vi.mock('../../dev/stopAsync', () => ({ devStopAsync: vi.fn(async () => 0) }));
vi.mock('../../project/probe', () => ({ probeProjectStateAsync: vi.fn(async () => ({})) }));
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
