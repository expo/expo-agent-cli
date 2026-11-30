// @ref llp/0004-smart-start-and-project-state.rfc.md §A busy port

import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';

import type { DevServerLockInfo } from '../../devLock';
import {
  devServerRunningError,
  devServerRunningReason,
  runningDevServerAsync,
  type RunningDevServer,
} from '../runningDevServer';
import { lockInfo } from '../../devLock/__tests__/fakeLock';
import type { RebuildNeed } from '../../plan/types';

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

  /** A dev server whose `/status` answers ready, naming this project root. */
  async function serveStatusAsync(root: string): Promise<number> {
    return listenAsync((_request, response) => {
      response.writeHead(200, { 'X-React-Native-Project-Root': root });
      response.end('packager-status:running');
    });
  }

  afterEach(async () => {
    await new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined)));
    server = null;
  });

  it(`is serving when /status answers for this project`, async () => {
    const lock = lockOn(await serveStatusAsync(projectRoot));

    expect(await runningDevServerAsync(projectRoot, lock)).toEqual({
      lock,
      phase: 'serving',
      rebuild: 'none',
    });
  });

  // llp/0004 §A busy port: no project-root header is this project's server, as for every consumer
  // of the probe. An implementation that demanded a matching header would call this one starting.
  it(`is serving when /status answers with no project-root header`, async () => {
    const port = await listenAsync((_request, response) => {
      response.writeHead(200);
      response.end('packager-status:running');
    });
    const lock = lockOn(port);

    expect(await runningDevServerAsync(projectRoot, lock)).toEqual({
      lock,
      phase: 'serving',
      rebuild: 'none',
    });
  });

  // @ref llp/0004-smart-start-and-project-state.rfc.md §A native change beside a running dev server
  it.each<[string, Partial<DevServerLockInfo>, () => Promise<RebuildNeed>, RebuildNeed]>([
    ['a server that serves', {}, async () => 'proven', 'proven'],
    ['a server with an EAS session', { easPlatform: 'ios' }, async () => 'proven', 'none'],
    ['a read that fails', {}, () => Promise.reject(new Error('no fingerprint')), 'none'],
  ])(`asks whether the plan must build beside %s`, async (_name, overrides, read, rebuild) => {
    const lock = { ...lockOn(await serveStatusAsync(projectRoot)), ...overrides };

    expect(await runningDevServerAsync(projectRoot, lock, read)).toMatchObject({
      phase: 'serving',
      rebuild,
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

describe(devServerRunningError, () => {
  const serving: RunningDevServer = { lock: lockOn(8081), phase: 'serving', rebuild: 'none' };
  const starting: RunningDevServer = { lock: lockOn(8082), phase: 'starting', rebuild: 'none' };

  it(`is an outcome with the facts it was made on`, () => {
    expect(devServerRunningError(serving, 'ios')).toMatchObject({
      code: 'DEV_SERVER_RUNNING',
      exitCode: 20,
      data: { port: 8081, pid: 4242, phase: 'serving' },
      suggestedCommand: 'npx @expo/agent-cli smoke --ios',
    });
    expect(devServerRunningError(starting, 'android')).toMatchObject({
      code: 'DEV_SERVER_RUNNING',
      exitCode: 20,
      data: { port: 8082, pid: 4242, phase: 'starting' },
      suggestedCommand: 'npx @expo/agent-cli status',
    });
  });

  // @ref llp/0004-smart-start-and-project-state.rfc.md §A native change beside a running dev server
  it.each(['likely', 'proven'] as const)(
    `names the stop and the caller's dev, not smoke, when the plan must build (%s)`,
    (rebuild) => {
      const devCommand = 'npx @expo/agent-cli dev --android --local --detach --wait-ready';
      const error = devServerRunningError({ ...serving, rebuild }, 'android', { devCommand });

      expect(error.suggestedCommand).toBe(`npx @expo/agent-cli dev:stop && ${devCommand}`);
      expect(error.message).toContain(`How: run "${error.suggestedCommand}".`);
      expect(error.message).not.toContain('smoke --android');
      expect(error.data).toMatchObject({ rebuild });
      expect(devServerRunningReason({ ...serving, rebuild })).toMatch(/The plan must build/);
    }
  );

  // @ref llp/0015-backend-selection-and-config.rfc.md §The device backend
  it(`points a run whose device is on EAS at the session`, () => {
    const error = devServerRunningError(serving, 'ios', { eas: true });
    expect(error.suggestedCommand).toBe('npx @expo/agent-cli smoke --ios --eas');
    expect(error.message).toContain('"npx @expo/agent-cli navigate / --eas" opens a route');
  });
});

// @ref llp/0004-smart-start-and-project-state.rfc.md §Dev-server lock — one row per phase, read by
// the refusal, the plan's reason, its follow-up and `status` alike.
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
