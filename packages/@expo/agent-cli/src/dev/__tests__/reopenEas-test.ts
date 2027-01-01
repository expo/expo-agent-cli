// @ref llp/0035-one-device-per-worktree.rfc.md §Preserved sessions
import { lockInfo } from '../../devLock/__tests__/fakeLock';
import { otherPlatformSessionError } from '../../device/cloudErrors';
import { resolveStartPlanAsync } from '../../plan/resolveAsync';
import { openAppOnEasAsync } from '../openAppEas';
import { reopenEasAsync } from '../reopenEas';
import { resolveDevOptions } from '../resolveOptions';

vi.mock('../../project/probe', () => ({ probeReadyProjectAsync: vi.fn(async () => ({})) }));
vi.mock('../../plan/lastBuild', () => ({ readLastBuildRecord: vi.fn(() => ({})) }));
vi.mock('../../plan/resolveAsync', () => ({ resolveStartPlanAsync: vi.fn() }));
vi.mock('../openAppEas', () => ({
  openAppOnEasAsync: vi.fn(),
  otherPlatformRefusalAsync: vi.fn(),
}));

const projectRoot = '/project';
const DEV_SERVER = 'http://127.0.0.1:8081';
const lock = lockInfo({ url: DEV_SERVER, phase: 'serving' });
const TUNNEL = 'https://abc.tunnel.example';
const options = resolveDevOptions(['--ios', '--eas', '--detach']);
const opened = {
  opened: true,
  sessionId: 'sess-1',
  started: false,
  tunnelHost: 'abc.tunnel.example',
  sessionUrl: null,
  reason: null,
  targetsBeforeOpen: ['old'],
};

beforeEach(() => {
  vi.mocked(resolveStartPlanAsync).mockResolvedValue({
    plan: { target: 'dev-build' },
  } as any);
  vi.mocked(openAppOnEasAsync).mockResolvedValue(opened);
});

afterEach(() => {
  vi.resetAllMocks();
});

it(`refuses at once next to a Metro with no tunnel`, async () => {
  const error = await reopenEasAsync(projectRoot, options, lock, null).catch((e) => e);

  expect(error.code).toBe('DEVICE_UNAVAILABLE');
  expect(error.message).toContain('has no tunnel');
  expect(error.message).toContain('dev:stop", then "npx @expo/agent-cli dev --ios --eas --detach"');
  expect(resolveStartPlanAsync).not.toHaveBeenCalled();
  expect(openAppOnEasAsync).not.toHaveBeenCalled();
});

it.each([
  ['dev-build', true],
  ['expo-go', false],
] as const)(
  `names the app that it opened: %s, which the open reloads: %s`,
  async (target, reloadsApp) => {
    vi.mocked(resolveStartPlanAsync).mockResolvedValue({ plan: { target } } as any);

    await expect(reopenEasAsync(projectRoot, options, lock, TUNNEL)).resolves.toEqual({
      app: target,
      sessionId: 'sess-1',
      staleTargetIds: reloadsApp ? ['old'] : [],
    });
  }
);

it.each([
  [[], false],
  [['--wait-ready'], true],
] as const)(
  `hands the plan's build to the open, and reads the stale targets only for --wait-ready: %j`,
  async (flags, readStaleTargets) => {
    await reopenEasAsync(
      projectRoot,
      resolveDevOptions(['--ios', '--eas', '--detach', ...flags]),
      lock,
      TUNNEL
    );

    expect(openAppOnEasAsync).toHaveBeenCalledWith(projectRoot, {
      platform: 'ios',
      expoGo: false,
      devServerUrl: DEV_SERVER,
      buildId: null,
      fingerprintCache: true,
      keepSession: true,
      readStaleTargets,
    });
  }
);

it(`throws the one-session refusal unchanged`, async () => {
  const refusal = otherPlatformSessionError('android', {
    wanted: 'ios',
    sessionId: 'sess-a',
    devServerRunning: true,
    drivable: true,
  });
  vi.mocked(openAppOnEasAsync).mockResolvedValue({
    ...opened,
    opened: false,
    sessionId: null,
    reason: 'refused',
    refusal,
  });

  await expect(reopenEasAsync(projectRoot, options, lock, TUNNEL)).rejects.toBe(refusal);
});

it(`fails a plain failed open with DEVICE_UNAVAILABLE`, async () => {
  vi.mocked(openAppOnEasAsync).mockResolvedValue({ ...opened, opened: false, reason: 'no luck' });

  const error = await reopenEasAsync(projectRoot, options, lock, TUNNEL).catch((e) => e);

  expect(error.code).toBe('DEVICE_UNAVAILABLE');
  expect(error.message).toMatch(
    /^The app was not opened on EAS Simulator session sess-1: no luck\./
  );
  expect(error.message).toContain(
    'How: run "npx @expo/agent-cli dev --ios --eas --detach" again. If it fails again, read "npx @expo/agent-cli dev:logs".'
  );
});

it(`opens nothing for --no-open, with or without a tunnel`, async () => {
  const noOpen = resolveDevOptions(['--ios', '--eas', '--detach', '--no-open']);

  await expect(reopenEasAsync(projectRoot, noOpen, lock, null)).resolves.toBeNull();
  expect(openAppOnEasAsync).not.toHaveBeenCalled();
});
