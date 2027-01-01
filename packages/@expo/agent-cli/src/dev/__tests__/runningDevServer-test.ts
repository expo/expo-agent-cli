// @ref llp/0004-smart-start-and-project-state.rfc.md §A busy port

import { createServer, type Server } from 'http';
import { vol } from 'memfs';
import type { AddressInfo } from 'net';

import type { DevServerLockInfo } from '../../devLock';
import {
  devServerRunningError,
  devServerRunningReason,
  readServerNeedAsync,
  runningDevServerAsync,
  type RunningDevServer,
} from '../runningDevServer';
import { lockInfo } from '../../devLock/__tests__/fakeLock';
import { resolveLaunchTargetAsync, type LaunchTarget } from '../../plan/launchTarget';
import type { RebuildNeed } from '../../plan/types';
import type { StartPlan } from '../../project/types';
import { resolveDevOptions } from '../resolveOptions';

vi.mock('../../plan/launchTarget', () => ({ resolveLaunchTargetAsync: vi.fn() }));

const projectRoot = '/workspace/apps/my-app';

function lockOn(port: number): DevServerLockInfo {
  return lockInfo({
    url: `http://127.0.0.1:${port}`,
    port,
    pid: 4242,
    startedAt: '2026-10-07T00:00:00.000Z',
    projectRoot,
  });
}

describe(runningDevServerAsync, () => {
  let server: Server | null = null;

  async function listenAsync(handler: Parameters<typeof createServer>[1]): Promise<number> {
    server = createServer(handler);
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    return (server.address() as AddressInfo).port;
  }

  async function serveStatusAsync(root: string | null): Promise<number> {
    return listenAsync((_request, response) => {
      response.writeHead(200, root ? { 'X-React-Native-Project-Root': root } : {});
      response.end('packager-status:running');
    });
  }

  afterEach(async () => {
    await new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined)));
    server = null;
  });

  // A /status with no project-root header is this project's server, as for every consumer of the
  // probe.
  it.each([
    ['serving', 'when /status answers for this project', () => serveStatusAsync(projectRoot)],
    ['serving', 'when /status answers with no project-root header', () => serveStatusAsync(null)],
    [
      'starting',
      "when another project's Metro answers on the lock's port",
      () => serveStatusAsync('/workspace/apps/other-app'),
    ],
    [
      'starting',
      "when nothing answers on the lock's port",
      async () => {
        const port = await listenAsync(() => {});
        await new Promise((resolve) => server!.close(resolve));
        server = null;
        return port;
      },
    ],
  ] as const)(`is %s %s`, async (phase, _when, portAsync) => {
    const lock = lockOn(await portAsync());

    expect(await runningDevServerAsync(projectRoot, lock)).toEqual({
      lock,
      phase,
      rebuild: 'none',
    });
  });

  // @ref llp/0004-smart-start-and-project-state.rfc.md §A native change beside a running dev server
  it.each<
    [
      string,
      Partial<DevServerLockInfo>,
      () => Promise<RebuildNeed>,
      Pick<RunningDevServer, 'rebuild' | 'unread'>,
    ]
  >([
    ['a server that serves', {}, async () => 'proven', { rebuild: 'proven' }],
    [
      'a server with an EAS session',
      { easPlatform: 'ios' },
      async () => 'proven',
      { rebuild: 'none' },
    ],
    [
      'a read that fails',
      {},
      () => Promise.reject(new Error('no fingerprint')),
      { rebuild: 'none', unread: 'no fingerprint' },
    ],
  ])(`asks whether the plan must build beside %s`, async (_name, overrides, read, answer) => {
    const lock = { ...lockOn(await serveStatusAsync(projectRoot)), ...overrides };

    expect(await runningDevServerAsync(projectRoot, lock, { readRebuildNeed: read })).toEqual({
      lock,
      phase: 'serving',
      ...answer,
    });
  });

  it(`is starting when another project's Metro answers on the lock's port`, async () => {
    const lock = lockOn(await serveStatusAsync('/workspace/apps/other-app'));

    expect(await runningDevServerAsync(projectRoot, lock)).toEqual({
      lock,
      phase: 'starting',
      rebuild: 'none',
    });
  });

  it(`is starting when nothing answers on the lock's port`, async () => {
    const port = await listenAsync(() => {});
    await new Promise((resolve) => server!.close(resolve));
    server = null;
    const lock = lockOn(port);

    expect(await runningDevServerAsync(projectRoot, lock)).toEqual({
      lock,
      phase: 'starting',
      rebuild: 'none',
    });
  });
});

describe(readServerNeedAsync, () => {
  const GO = { target: 'expo-go' } as StartPlan;
  const BUILD = { target: 'dev-client' } as StartPlan;
  const NO_ROUTE = {
    target: 'dev-client',
    buildLocation: { runsOn: 'eas', selection: { implicit: true } },
  } as StartPlan;

  afterEach(() => vol.reset());

  // @ref llp/0015-backend-selection-and-config.rfc.md §The run target
  it.each<[string, { expoGo: boolean; devClient: boolean }, StartPlan, string[], RebuildNeed]>([
    ['--go beside a build', { expoGo: false, devClient: true }, GO, ['--ios'], 'other-app'],
    ['a build beside --go', { expoGo: true, devClient: true }, BUILD, ['--ios'], 'other-app'],
    ['--go beside --go', { expoGo: true, devClient: true }, GO, ['--ios'], 'none'],
    ['a build beside a build', { expoGo: false, devClient: true }, BUILD, ['--ios'], 'none'],
    // `dev` refuses this plan, so a restart would only stop the server.
    ['no chosen route beside --go', { expoGo: true, devClient: true }, NO_ROUTE, ['--ios'], 'none'],
    ['web beside --go', { expoGo: true, devClient: true }, BUILD, ['--web'], 'none'],
    ['EAS beside a build', { expoGo: false, devClient: true }, GO, ['--ios', '--eas'], 'none'],
  ])(`compares the app of %s`, async (_name, { expoGo, devClient }, plan, flags, need) => {
    vol.fromJSON({
      [`${projectRoot}/package.json`]: JSON.stringify({
        dependencies: devClient ? { 'expo-dev-client': '*' } : {},
      }),
    });

    await expect(
      readServerNeedAsync(
        projectRoot,
        { ...lockOn(8081), expoGo },
        plan,
        resolveDevOptions([...flags])
      )
    ).resolves.toBe(need);
  });

  // The lock names no app, so the server is for the app that the project runs by itself.
  it.each([
    ['none', 'expo-go'],
    ['other-app', 'native-build'],
    ['none', null],
  ] as const)(`is %s for --go beside a plain start of %s`, async (need, installWithKind) => {
    vol.fromJSON({ [`${projectRoot}/package.json`]: '{}' });
    vi.mocked(resolveLaunchTargetAsync).mockResolvedValue({ installWithKind } as LaunchTarget);

    await expect(
      readServerNeedAsync(projectRoot, lockOn(8081), GO, resolveDevOptions(['--ios']))
    ).resolves.toBe(need);
  });
});

describe(devServerRunningError, () => {
  const serving: RunningDevServer = { lock: lockOn(8081), phase: 'serving', rebuild: 'none' };

  // @ref llp/0004-smart-start-and-project-state.rfc.md §A native change beside a running dev server
  it(`names the stop and the caller's dev, not smoke, when the plan must build`, () => {
    const devCommand = 'npx @expo/agent-cli dev --android --local --detach --wait-ready';
    const stale: RunningDevServer = { ...serving, rebuild: 'proven' };
    const error = devServerRunningError(stale, 'android', { devCommand });

    expect(error.suggestedCommand).toBe(`npx @expo/agent-cli dev:stop && ${devCommand}`);
    expect(error.message).toContain(`How: run "${error.suggestedCommand}".`);
    expect(error.data).toMatchObject({ rebuild: 'proven' });
    expect(devServerRunningReason(stale)).toMatch(/The plan must build/);
  });

  it(`names the stop and the caller's dev when the server opens the other app`, () => {
    const devCommand = 'npx @expo/agent-cli dev --ios --go --detach --wait-ready';
    const other: RunningDevServer = { ...serving, rebuild: 'other-app' };
    const error = devServerRunningError(other, 'ios', { devCommand });

    expect(error.suggestedCommand).toBe(`npx @expo/agent-cli dev:stop && ${devCommand}`);
    expect(error.message).not.toMatch(/build matches|builds the app/);
    expect(devServerRunningReason(other)).toMatch(/opens the other app/);
  });

  // @ref llp/0015-backend-selection-and-config.rfc.md §The device backend
  it(`points a run whose device is on EAS at the session`, () => {
    const error = devServerRunningError(serving, 'ios', { eas: true });
    expect(error.suggestedCommand).toBe('npx @expo/agent-cli smoke --ios --eas');
    expect(error.message).toContain('"npx @expo/agent-cli navigate / --eas" opens a route');
  });
});

// @ref llp/0004-smart-start-and-project-state.rfc.md §Dev-server lock
describe('the phase table', () => {
  it.each([
    [
      'building',
      "This project's dev run (pid 4242) is building before it serves on port 8081",
      'one',
      'npx @expo/agent-cli dev:logs',
    ],
    [
      'serving',
      "This project's dev server is already running on port 8081 (pid 4242)",
      'one',
      'npx @expo/agent-cli smoke --ios',
    ],
    [
      'starting',
      "This project's dev server is starting on port 8081 (pid 4242)",
      'one',
      'npx @expo/agent-cli status',
    ],
    [
      'finishing',
      "This project's last dev run (pid 4242) is finishing its EAS session start",
      'session',
      'npx @expo/agent-cli dev:stop --eas',
    ],
  ] as const)(`names a %s run, and suggests what it needs`, (phase, state, second, command) => {
    const running: RunningDevServer = { lock: lockOn(8081), phase, rebuild: 'none' };
    const error = devServerRunningError(running, 'ios');

    expect(error).toMatchObject({
      code: 'DEV_SERVER_RUNNING',
      exitCode: 20,
      data: { port: 8081, pid: 4242, phase },
    });
    expect(error.message).toMatch(
      new RegExp(`^${escape(state)}, so nothing was started\\.\\nWhy: .*\\nHow: `)
    );
    expect(error.message).not.toContain('dev --');
    expect(error.suggestedCommand).toBe(command);
    expect(devServerRunningReason(running)).toBe(
      `${state}; the run stops instead of starting a second ${second}.`
    );
  });
});

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
