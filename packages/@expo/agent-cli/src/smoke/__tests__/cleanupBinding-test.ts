import fs from 'fs';
import { vol } from 'memfs';

import { bindingFor, fakeTools, writeBinding } from '../../deviceBinding/__tests__/fakeTools';
import type { ReleasedDevice } from '../../deviceBinding';
import type { OutcomeExitCode } from '../../exitCodes';
import { bindingPathFor, readBindingFile } from '../../deviceBinding/registry';
import * as deviceTools from '../../deviceBinding/tools';
import { devDetachAsync } from '../../dev/detachAsync';
import { devStopAsync } from '../../dev/stopAsync';
import { readDevServerLockAsync } from '../../devLock';
import { lockInfo } from '../../devLock/__tests__/fakeLock';
import { resolveNativeSmokeOptions as resolveSmokeOptions } from './nativeOptions';
import { buildSmokeDeps } from '../smokeAsync';

const { spawn } = await vi.importActual<typeof import('child_process')>('child_process');

vi.mock('../../log');
vi.mock('../../dev/stopAsync', () => ({ devStopAsync: vi.fn(async () => 0) }));
vi.mock('../../devLock', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../devLock')>()),
  readDevServerLockAsync: vi.fn(async () => null),
}));
vi.mock('../../deviceBinding', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../deviceBinding')>()),
  hostBindsPlatform: vi.fn(() => true),
}));
vi.mock('../../project/probe', () => ({
  probeProjectStateAsync: vi.fn(async () => {
    throw new Error('no project');
  }),
}));
vi.mock('../../dev/detachAsync', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../dev/detachAsync')>()),
  devDetachAsync: vi.fn(
    async (_root: string, _options: unknown, hooks?: { onSpawn?: (pid: number) => void }) => {
      hooks?.onSpawn?.(4242);
      return { code: 0, run: 'started', pid: 4242 };
    }
  ),
}));
vi.mock('../../runtime/discoverDevServer', () => ({
  discoverDevServerAsync: vi.fn(async () => ({
    reachable: true,
    devServerUrl: 'http://127.0.0.1:8081',
    reason: null,
  })),
}));
const root = '/work/app';
beforeEach(() => {
  vol.reset();
  fs.mkdirSync(root, { recursive: true });
  delete process.env.AGENT_CLI_NO_DEVICE;
});
afterEach(() => vi.restoreAllMocks());

async function startedDeps(argv: string[]) {
  const deps = buildSmokeDeps(root, resolveSmokeOptions(argv));
  await deps.startDevServer();
  return deps;
}

it('an older smoke cleanup leaves a replacement binding untouched, and says it released nothing', async () => {
  const tools = fakeTools({ simulators: [{ udid: 'B', name: 'Personal', state: 'Booted' }] });
  vi.spyOn(deviceTools, 'defaultTools').mockReturnValue(tools);
  const deps = buildSmokeDeps(root, resolveSmokeOptions(['--ios']));
  expect((await deps.bootDevice()).ok).toBe(true);
  const file = bindingPathFor(root, 'ios', 'local-ios');
  writeBinding(file, bindingFor(root, 'B'));
  const replacement = readBindingFile(file);
  expect(await deps.releaseDevice()).toMatchObject({
    ok: false,
    reason: expect.stringContaining('released nothing'),
  });
  expect(readBindingFile(file)).toEqual(replacement);
  expect(tools.calls.filter(([command]) => command === 'shutdown')).toEqual([]);
});

it('a start whose device check did not answer keeps the bound device on cleanup', async () => {
  writeBinding(bindingPathFor(root, 'ios', 'local-ios'), bindingFor(root, 'A'));
  vi.spyOn(deviceTools, 'defaultTools').mockReturnValue(
    fakeTools({
      simulators: [{ udid: 'A', name: 'agent-cli 0000', state: 'Booted' }],
      listTimesOut: true,
    })
  );
  const deps = buildSmokeDeps(root, resolveSmokeOptions(['--ios']));
  const start = await deps.startDevServer();
  await deps.stopDevServer();
  expect(start.bound).toMatchObject({ id: 'A', action: 'existing' });
  expect(devStopAsync).toHaveBeenCalledWith(
    root,
    expect.objectContaining({ release: false }),
    expect.anything()
  );
});

// The walk can set the route after the deps are built.
it.each([
  ['--eas', ['--ios', '--eas'], false],
  ['the walk', ['--ios'], true],
] as const)(
  'cloud smoke stops its server without releasing local devices (route from %s)',
  async (_, argv, setByWalk) => {
    const deps = await startedDeps([...argv]);
    if (setByWalk) deps.cloudRoute.current = 'required';
    await deps.stopDevServer();
    expect(devStopAsync).toHaveBeenCalledWith(
      root,
      expect.objectContaining({ release: false }),
      expect.anything()
    );
  }
);

function device(overrides: Partial<ReleasedDevice> = {}): ReleasedDevice {
  return {
    backend: 'local-ios',
    platform: 'ios',
    id: 'A',
    name: 'agent-cli 0000',
    released: null,
    shutDown: false,
    reason: null,
    ...overrides,
  };
}

it.each<
  [string, string[], ReleasedDevice, string | null, OutcomeExitCode, ReleasedDevice[] | undefined]
>([
  [
    'the devices it released',
    ['--ios'],
    device({ released: true, shutDown: true }),
    null,
    0,
    [device({ released: true, shutDown: true })],
  ],
  [
    'a device it could not release, and the dev server as stopped',
    ['--ios'],
    device({ released: false, reason: 'simctl shutdown failed' }),
    'Some devices could not be released; see devices for details.',
    20,
    [device({ released: false, reason: 'simctl shutdown failed' })],
  ],
  [
    "the refusal's reason on each device it kept",
    ['--ios'],
    device(),
    'Devices were kept because the dev server is still running.\nHow: run dev:stop --release.',
    0,
    [
      device({
        reason:
          'Devices were kept because the dev server is still running. How: run dev:stop --release.',
      }),
    ],
  ],
  [
    'no device rows on EAS, for the local devices it kept',
    ['--ios', '--eas'],
    device(),
    null,
    0,
    undefined,
  ],
])('the dev server cleanup reports %s', async (_, argv, reported, deviceError, code, devices) => {
  const deps = await startedDeps(argv);
  vi.mocked(devStopAsync).mockImplementationOnce(async (_root, _options, { onReport } = {}) => {
    onReport?.({
      stopped: true,
      reason: null,
      url: 'http://127.0.0.1:8081',
      devices: [reported],
      deviceError,
    } as any);
    return code;
  });
  const result = await deps.stopDevServer();
  expect(result.ok).toBe(true);
  expect(result.devices).toEqual(devices);
  // Never 'delete': the next smoke uses the simulator again.
  expect(vi.mocked(devStopAsync).mock.lastCall?.[1].release).toBe(devices ? 'park' : false);
});

// POSIX only: on Windows, signalProcessAsync stops the child with taskkill through the mocked
// child_process, and the child does not exit on SIGTERM.
it.skipIf(process.platform === 'win32')(
  'a child this run spawned that lost the lock to another run is stopped at cleanup',
  async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
    });
    onTestFinished(() => {
      child.kill('SIGKILL');
    });
    const exited = new Promise((resolve) => child.once('exit', (_code, signal) => resolve(signal)));
    vi.mocked(devDetachAsync).mockImplementationOnce(async (_root, _options, hooks) => {
      hooks?.onSpawn?.(child.pid!);
      throw new Error('another run holds the lock');
    });
    vi.mocked(readDevServerLockAsync).mockResolvedValue(lockInfo({ pid: process.pid }));
    const deps = buildSmokeDeps(root, resolveSmokeOptions(['--ios']));
    expect(await deps.startDevServer()).toMatchObject({ started: false, spawned: true });
    expect(await deps.stopDevServer()).toEqual({
      ok: true,
      target: `dev child ${child.pid}`,
      reason: null,
    });
    expect(await exited).toBe('SIGTERM');
    expect(devStopAsync).not.toHaveBeenCalled();
  }
);

it('a start that followed another run and spawned nothing signals nothing at cleanup', async () => {
  const kill = vi.spyOn(process, 'kill');
  vi.mocked(devDetachAsync).mockResolvedValueOnce({ code: 0, run: 'followed', pid: process.pid });
  vi.mocked(readDevServerLockAsync).mockResolvedValue(lockInfo({ pid: process.pid }));
  const deps = buildSmokeDeps(root, resolveSmokeOptions(['--ios']));
  expect(await deps.startDevServer()).toMatchObject({ started: false, spawned: false });
  expect(await deps.stopDevServer()).toEqual({ ok: true, target: null, reason: null });
  expect(kill).not.toHaveBeenCalled();
  expect(devStopAsync).not.toHaveBeenCalled();
});
