import { releaseWorktreeDevicesAsync, type ReleasedDevice } from '../../deviceBinding';
import { keptDevices, unreadableBindingFiles } from '../../deviceBinding/records';
import { reapDevicesAsync } from '../../deviceBinding/reap';
import { readDevServerLockAsync } from '../../devLock';
import { PROGRAM_PREFIX } from '../../programName';
import { isPortInUseAsync } from '../portListener';
import { resolveDevStopOptions } from '../resolveStopOptions';
import { devStopAsync } from '../stopAsync';
import { lockInfo } from '../../devLock/__tests__/fakeLock';
import { canonicalizeExistingPath } from '../../utils/dir';
import { mockPlatform } from '../../utils/__tests__/mockPlatform';

vi.mock('../../deviceBinding', () => ({
  devicesDisabled: () => false,
  releaseWorktreeDevicesAsync: vi.fn(async () => []),
}));
vi.mock('../../deviceBinding/records', () => ({
  keptDevices: vi.fn(() => []),
  unreadableBindingFiles: vi.fn(() => []),
}));
vi.mock('../../deviceBinding/reap', () => ({
  reapDevicesAsync: vi.fn(async () => ({ reports: [], error: null })),
}));
vi.mock('../../devLock', () => {
  const readDevServerLockAsync = vi.fn(async (_projectRoot: string): Promise<unknown> => null);
  return {
    readDevServerLockAsync,
    lockAddressFor: (projectRoot: string) => ({ address: projectRoot }),
    probeDevServerLockAsync: vi.fn(async (address: string) => {
      const info = await readDevServerLockAsync(address);
      return info ? { status: 'named', info } : { status: 'gone' };
    }),
  };
});
vi.mock('../portListener', () => ({
  isPortInUseAsync: vi.fn(async () => false),
  findPortListenerAsync: vi.fn(async () => null),
}));

const root = '/work/app';
const lock = lockInfo({
  pid: 4141,
  port: 8081,
  url: 'http://127.0.0.1:8081',
  projectRoot: root,
  startedAt: '2026-10-08T10:00:00Z',
});

function makeDevice(overrides: Partial<ReleasedDevice> = {}): ReleasedDevice {
  return {
    backend: 'local-ios',
    platform: 'ios',
    id: 'SIM',
    name: 'sim',
    released: null,
    shutDown: false,
    reason: null,
    ...overrides,
  };
}
const device = makeDevice();
const android = makeDevice({
  backend: 'local-android',
  platform: 'android',
  id: 'emulator-5554',
  name: 'emulator-5554',
});

function releaseOn(platform: 'ios' | 'android', result: Partial<ReleasedDevice>) {
  vi.mocked(releaseWorktreeDevicesAsync).mockImplementation(async (_root, options) =>
    options?.platform === platform ? [{ ...device, ...result }] : []
  );
}

async function stopAsync(argv: string[], print = false) {
  const onReport = vi.fn();
  const code = await devStopAsync(root, resolveDevStopOptions([...argv, '--no-followups']), {
    print,
    onReport,
  });
  expect(onReport).toHaveBeenCalledTimes(1);
  return { code, report: onReport.mock.calls[0]![0] };
}

let originalFetch: typeof fetch;
beforeEach(() => {
  originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error('connect ECONNREFUSED');
  }) as unknown as typeof fetch;
  vi.mocked(readDevServerLockAsync).mockResolvedValue(null);
  vi.mocked(keptDevices).mockReturnValue([device]);
  vi.mocked(releaseWorktreeDevicesAsync).mockResolvedValue([]);
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

it.each([
  [
    'release-keeps-devices-when-own-server-runs-on-another-port',
    '8082',
    lock,
    'free',
    'not-running',
    [],
    expect.stringContaining('dev server is already running on port 8081'),
  ],
  [
    'releases when no own lock is held and the listener is not a dev server',
    '8081',
    null,
    'busy',
    'foreign-dev-server',
    [
      [root, { platform: 'ios', createdSimulator: 'delete' }],
      [root, { platform: 'android', createdSimulator: 'delete' }],
    ],
    null,
  ],
  [
    "keeps devices while this worktree's lock is on another port",
    '8082',
    lock,
    'busy',
    'foreign-dev-server',
    [],
    expect.stringContaining('dev server is already running on port 8081'),
  ],
  [
    'keeps devices when the listener answers as an Expo dev server',
    '8081',
    null,
    'expo',
    'foreign-dev-server',
    [],
    expect.stringContaining('a dev server this worktree did not lock answers on port 8081'),
  ],
] as const)(
  'release beside a listener on --port: %s',
  async (_case, port, ownLock, listener, reason, releases, deviceError) => {
    vi.mocked(readDevServerLockAsync).mockResolvedValue(ownLock);
    if (listener === 'expo') {
      globalThis.fetch = (async () =>
        new Response('packager-status:running')) as unknown as typeof fetch;
    } else if (listener === 'busy') {
      vi.mocked(isPortInUseAsync).mockResolvedValueOnce(true);
    }
    releaseOn('ios', { released: true, shutDown: true });

    const { code, report } = await stopAsync(['--port', port, '--release']);

    expect(code).toBe(20);
    expect(vi.mocked(releaseWorktreeDevicesAsync).mock.calls).toEqual(releases);
    expect(report).toMatchObject({ reason, deviceError });
    if (releases.length === 0) expect(report.devices).toEqual([device]);
    expect(reapDevicesAsync).toHaveBeenCalledTimes(1);
  }
);

it('release-keeps-devices-when-server-is-replaced after a successful stop', async () => {
  vi.mocked(readDevServerLockAsync)
    .mockResolvedValueOnce(lock)
    .mockResolvedValueOnce(null)
    .mockResolvedValue({ ...lock, pid: 4242 });
  // `deviceError` says what to do. The command of a plain stop would be refused again.
  vi.mocked(keptDevices).mockReturnValue([{ ...device, reason: 'use dev:stop --release' }]);
  // The fixture mocks process.kill, so exercise the Unix signalling branch on every CI host.
  mockPlatform('darwin');
  vi.spyOn(process, 'kill').mockImplementation(() => {
    throw Object.assign(new Error('gone'), { code: 'ESRCH' });
  });

  const { code, report } = await stopAsync(['--release']);

  expect(code).toBe(20);
  expect(report).toMatchObject({ stopped: true, devices: [device] });
  expect(releaseWorktreeDevicesAsync).not.toHaveBeenCalled();
});

it('dev-stop-keeps-without-release and dev-stop-reaps-once', async () => {
  const { code, report } = await stopAsync([]);

  expect(code).toBe(0);
  expect(report.devices).toEqual([device]);
  expect(releaseWorktreeDevicesAsync).not.toHaveBeenCalled();
  expect(reapDevicesAsync).toHaveBeenCalledTimes(1);
});

it('releases only the requested platform, and says what it kept', async () => {
  const session = makeDevice({ backend: 'cloud', platform: 'android', id: 'S', reason: 'stop it' });
  vi.mocked(keptDevices).mockReturnValue([device, { ...android, reason: 'end it' }, session]);
  releaseOn('ios', { released: false, reason: 'simctl delete failed' });
  const { report } = await stopAsync(['--release', '--ios']);
  expect(report.devices).toEqual([
    expect.objectContaining({ id: 'SIM', released: false }),
    expect.objectContaining({ id: 'emulator-5554', released: null, reason: 'end it' }),
    session,
  ]);
  expect(releaseWorktreeDevicesAsync).toHaveBeenCalledTimes(1);
});

it('release reports an unreadable binding file instead of succeeding', async () => {
  vi.mocked(unreadableBindingFiles).mockReturnValueOnce([
    { platform: 'ios', backend: 'local-ios', file: '/expo-home/agent-cli/bindings/x.json' },
  ]);

  const { code, report } = await stopAsync(['--release']);

  expect(code).toBe(20);
  expect(report.deviceError).toContain('/expo-home/agent-cli/bindings/x.json does not parse');
});

it('release keeps an earlier platform released when a later one throws', async () => {
  vi.mocked(keptDevices).mockReturnValue([device, android]);
  vi.mocked(releaseWorktreeDevicesAsync).mockImplementation(async (_root, options) => {
    if (options?.platform === 'android') throw new Error('the registry lock stayed busy');
    return [{ ...device, released: true, shutDown: true }];
  });

  const { report } = await stopAsync(['--release']);

  expect(report.devices).toEqual([
    expect.objectContaining({ id: 'SIM', released: true, shutDown: true }),
    expect.objectContaining({ id: 'emulator-5554', released: null }),
  ]);
  expect(report.deviceError).toBe('the registry lock stayed busy');
});

it('tells a device it could not release from one it kept, in JSON and on the human line', async () => {
  vi.mocked(keptDevices).mockReturnValue([device, android]);
  releaseOn('ios', { released: false, reason: 'shutdown failed' });
  const out = vi.spyOn(console, 'log').mockImplementation(() => {});
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  vi.spyOn(console, 'error').mockImplementation(() => {});

  const { report } = await stopAsync(['--release'], true);

  expect(report.devices).toEqual([
    expect.objectContaining({ id: 'SIM', released: false, reason: 'shutdown failed' }),
    expect.objectContaining({ id: 'emulator-5554', released: null }),
  ]);
  const lines = [
    ...out.mock.calls.map((call) => call.join(' ')),
    ...stdout.mock.calls.map((call) => String(call[0]).trimEnd()),
  ];
  expect(lines).toContain('Could not release sim: shutdown failed');
  expect(lines).toContain('Kept emulator-5554.');
});

it.each([
  [
    "the stop's when the stop failed",
    () => vi.mocked(readDevServerLockAsync).mockResolvedValue(lock),
    'How: run this command again with a longer --timeout',
    'Devices were kept',
  ],
  [
    "the release's when only the release failed",
    () => releaseOn('ios', { released: false, reason: 'shutdown failed' }),
    `How: run "${PROGRAM_PREFIX} dev:stop --release" again.`,
    'Some devices could not be released',
  ],
  [
    'the kill step when an Android release kill failed',
    () => releaseOn('android', { released: false, reason: 'kill EPERM\nHow: run "kill 77".' }),
    'How: run "kill 77".',
    'Some devices could not be released',
  ],
])(
  'dev:stop --release ends stderr with one How line, %s',
  async (_case, arrange, expectedHow, sentence) => {
    arrange();
    mockPlatform('darwin');
    vi.spyOn(process, 'kill').mockImplementation(() => true);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

    const code = await devStopAsync(root, {
      ...resolveDevStopOptions(['--release', '--no-followups']),
      timeoutMs: 200,
    });

    expect(code).toBe(20);
    const stderr = errors.mock.calls.map((call) => call.join(' ')).join('\n');
    const how = stderr.split('\n').filter((line) => line.startsWith('How:'));
    expect(how).toEqual([expect.stringContaining(expectedHow)]);
    expect(stderr).toContain(sentence);
  }
);

it.each(['cleanup', 'registry'])(
  'reports a %s reap failure and preserves its device results',
  async (failure) => {
    const error = 'reap failed';
    const reaped = [
      {
        ...device,
        released: failure === 'registry',
        shutDown: failure === 'registry',
        projectRoot: canonicalizeExistingPath(root),
        ...(failure === 'cleanup' ? { error } : {}),
      },
    ];
    vi.mocked(reapDevicesAsync).mockResolvedValueOnce({
      reports: reaped,
      error: failure === 'registry' ? error : null,
    });

    const { code, report } = await stopAsync([]);

    expect(code).toBe(20);
    expect(report.reaped).toEqual(reaped);
    expect(report.deviceError).toBe(error);
  }
);

// Each later reap tries the delete again, so the stop of this worktree did not fail.
it('a simulator of another worktree that the reap could not delete does not fail the stop', async () => {
  const reaped = [{ ...device, released: false, error: 'delete failed', projectRoot: '/work/b' }];
  vi.mocked(reapDevicesAsync).mockResolvedValueOnce({ reports: reaped, error: null });

  const { code, report } = await stopAsync([]);

  expect(code).toBe(0);
  expect(report).toMatchObject({ reaped, deviceError: null });
});
