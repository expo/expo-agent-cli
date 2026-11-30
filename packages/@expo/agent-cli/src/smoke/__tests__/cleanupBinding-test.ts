import fs from 'fs';
import { vol } from 'memfs';

import { bindingFor, fakeTools, writeBinding } from '../../deviceBinding/__tests__/fakeTools';
import { bindingPathFor, readBindingFile } from '../../deviceBinding/registry';
import * as deviceTools from '../../deviceBinding/tools';
import { devDetachAsync } from '../../dev/detachAsync';
import { devStopAsync } from '../../dev/stopAsync';
import { readDevServerLockAsync } from '../../devLock';
import { lockInfo } from '../../devLock/__tests__/fakeLock';
import { resolveSmokeOptions } from '../resolveOptions';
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
  // A start that spawned its own child, which holds the lock.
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

/** The deps of a run whose start spawned its own `dev` child: the stop is only for such a run. */
async function startedDeps(argv: string[]) {
  const deps = buildSmokeDeps(root, resolveSmokeOptions(argv));
  await deps.startDevServer();
  return deps;
}

it('an older smoke cleanup leaves a replacement binding untouched', async () => {
  const tools = fakeTools({ simulators: [{ udid: 'B', name: 'Personal', state: 'Booted' }] });
  vi.spyOn(deviceTools, 'defaultTools').mockReturnValue(tools);
  const deps = buildSmokeDeps(root, resolveSmokeOptions(['--ios']));
  expect((await deps.bootDevice()).ok).toBe(true);
  const file = bindingPathFor(root, 'ios', 'local-ios');
  writeBinding(file, bindingFor(root, 'B'));
  const replacement = readBindingFile(file);
  await deps.releaseDevice();
  expect(readBindingFile(file)).toEqual(replacement);
  expect(tools.calls.filter(([command]) => command === 'shutdown')).toEqual([]);
});

it('a smoke cleanup that finds its binding replaced reports its device as not released', async () => {
  vi.spyOn(deviceTools, 'defaultTools').mockReturnValue(
    fakeTools({ simulators: [{ udid: 'B', name: 'Personal', state: 'Booted' }] })
  );
  const deps = buildSmokeDeps(root, resolveSmokeOptions(['--ios']));
  expect((await deps.bootDevice()).ok).toBe(true);
  writeBinding(bindingPathFor(root, 'ios', 'local-ios'), bindingFor(root, 'B'));
  const result = await deps.releaseDevice();
  expect(result).toMatchObject({ ok: false, reason: expect.stringContaining('released nothing') });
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

// The route is read when the server stops, so a route the walk sets after the deps are built
// counts the same as `--eas`.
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

it('cloud smoke reports no device rows for the local devices dev:stop kept', async () => {
  const kept = {
    backend: 'local-ios' as const,
    platform: 'ios' as const,
    id: 'A',
    name: 'agent-cli 0000',
    released: null,
    shutDown: false,
    reason: null,
  };
  const deps = await startedDeps(['--ios', '--eas']);
  vi.mocked(devStopAsync).mockImplementationOnce(async (_root, _options, { onReport } = {}) => {
    onReport?.({
      stopped: true,
      reason: null,
      url: 'http://127.0.0.1:8081',
      devices: [kept],
      deviceError: null,
    } as any);
    return 0;
  });
  const result = await deps.stopDevServer();
  expect(devStopAsync).toHaveBeenCalled();
  expect(result.devices).toBeUndefined();
});

it('a release dev:stop refused gives its reason to each device it kept', async () => {
  const kept = {
    backend: 'local-ios' as const,
    platform: 'ios' as const,
    id: 'A',
    name: 'agent-cli 0000',
    released: null,
    shutDown: false,
    reason: null,
  };
  const deps = await startedDeps(['--ios']);
  vi.mocked(devStopAsync).mockImplementationOnce(async (_root, _options, { onReport } = {}) => {
    onReport?.({
      stopped: true,
      reason: null,
      url: 'http://127.0.0.1:8081',
      devices: [kept],
      deviceError:
        'Devices were kept because this worktree\'s dev server is still running.\nHow: run "npx @expo/agent-cli dev:stop --release" with no --port.',
    } as any);
    return 0;
  });
  const result = await deps.stopDevServer();
  expect(result.devices).toEqual([
    {
      ...kept,
      reason:
        'Devices were kept because this worktree\'s dev server is still running. How: run "npx @expo/agent-cli dev:stop --release" with no --port.',
    },
  ]);
});

it('the dev server cleanup carries the devices dev:stop released', async () => {
  const device = {
    backend: 'local-ios' as const,
    platform: 'ios' as const,
    id: 'A',
    name: 'agent-cli 0000',
    released: true,
    shutDown: true,
    reason: null,
  };
  const deps = await startedDeps(['--ios']);
  vi.mocked(devStopAsync).mockImplementationOnce(async (_root, _options, { onReport } = {}) => {
    onReport?.({ stopped: true, devices: [device], deviceError: null } as any);
    return 0;
  });
  const result = await deps.stopDevServer();
  expect(result.devices).toEqual([device]);
});

it('a device that dev:stop could not release does not mark the dev server as still running', async () => {
  const device = {
    backend: 'local-ios' as const,
    platform: 'ios' as const,
    id: 'A',
    name: 'agent-cli 0000',
    released: false,
    shutDown: false,
    reason: 'simctl shutdown failed',
  };
  const deps = await startedDeps(['--ios']);
  vi.mocked(devStopAsync).mockImplementationOnce(async (_root, _options, { onReport } = {}) => {
    onReport?.({
      stopped: true,
      reason: null,
      url: 'http://127.0.0.1:8081',
      devices: [device],
      deviceError: 'Some devices could not be released; see devices for details.',
    } as any);
    return 20;
  });
  const result = await deps.stopDevServer();
  expect(result.ok).toBe(true);
  expect(result.devices).toEqual([device]);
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
