// @ref llp/0004-smart-start-and-project-state.rfc.md §Dev-server lock
// Step 0 of dev-server discovery: the project's own lock. Against a real lock server, because the
// property under test is that the lock answers only while it is held.

import fs from 'fs';

import { lockAddressFor } from '../../devLock';
import { cleanupTempProjects, makeTempProject } from '../../devLock/__tests__/tempProject';
import { acquireDevServerLockAsync } from '../../devLock/server';
import type { DevServerLockHandle, DevServerLockInfo } from '../../devLock/types';
import { discoverDevServerAsync } from '../discoverDevServer';
import { lockInfo } from '../../devLock/__tests__/fakeLock';

// The suite-wide `fs` mock is memfs, which the kernel cannot bind a socket inside.
vi.unmock('fs');
vi.unmock('node:fs');

const target = { webSocketDebuggerUrl: 'ws://x' } as any;

/**
 * Answer `/json/list` per port: a targets array, or refuse the connection. `/status` answers as a
 * running Metro, for the project root `roots` names for the port, or for none.
 */
function mockFetchByPort(
  answers: { [port: string]: any[] },
  roots: { [port: string]: string } = {}
) {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = new URL(String(input));
    const answer = answers[url.port];
    if (answer === undefined) {
      throw new Error('ECONNREFUSED');
    }
    if (url.pathname === '/status') {
      const root = roots[url.port];
      return new Response('packager-status:running', {
        headers: root ? { 'X-React-Native-Project-Root': root } : {},
      });
    }
    return { ok: true, json: async () => answer } as Response;
  });
}

/** Make the server that {@link mockFetchByPort} set up answer `path` only after 150 ms. */
function delayAnswer(path: string) {
  const answer = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation(async (input, init) => {
    if (new URL(String(input)).pathname === path) {
      await new Promise((resolve) => setTimeout(resolve, 150));
      init?.signal?.throwIfAborted();
    }
    return await answer(input, init);
  });
}

const held: DevServerLockHandle[] = [];

/** Hold a lock naming `port` for the duration of the test. */
async function holdLockAsync(
  projectRoot: string,
  port: number,
  phase: DevServerLockInfo['phase'] = 'serving'
): Promise<void> {
  const result = await acquireDevServerLockAsync(
    lockInfo({
      phase,
      url: `http://127.0.0.1:${port}`,
      port,
      pid: process.pid,
      startedAt: new Date().toISOString(),
      projectRoot,
    })
  );
  if (result.status !== 'acquired') {
    throw new Error(`expected the lock to be acquired, got ${result.status}`);
  }
  held.push(result.lock);
}

afterEach(() => {
  for (const lock of held.splice(0)) {
    lock.release();
  }
  cleanupTempProjects();
  vi.restoreAllMocks();
});

describe('discoverDevServerAsync — the project lock', () => {
  it(`uses the port the lock names, without scanning`, async () => {
    const projectRoot = makeTempProject();
    await holdLockAsync(projectRoot, 8090);
    mockFetchByPort({ '8090': [target] });

    const result = await discoverDevServerAsync(undefined, { projectRoot, timeoutMs: 200 });

    expect(result).toMatchObject({
      reachable: true,
      devServerUrl: 'http://127.0.0.1:8090',
      source: 'lock',
    });
    // The lock answered and the URL it named answered, `/json/list` and `/status`: nothing else
    // was tried.
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(2);
  });

  // The lock names its port at the spawn, before Metro binds it, so another project's Metro can
  // be what answers there.
  it(`does not accept the lock's URL when /status names another project root`, async () => {
    const projectRoot = makeTempProject();
    await holdLockAsync(projectRoot, 8090);
    mockFetchByPort({ '8090': [target], '8083': [target] }, { '8090': '/other-project' });

    const result = await discoverDevServerAsync(undefined, { projectRoot, timeoutMs: 200 });

    expect(result.source).not.toBe('lock');
    expect(result.devServerUrl).toBe('http://127.0.0.1:8083');
  });

  it(`accepts the lock's URL when /status names this project root`, async () => {
    const projectRoot = makeTempProject();
    await holdLockAsync(projectRoot, 8090);
    mockFetchByPort({ '8090': [target] }, { '8090': projectRoot });

    const result = await discoverDevServerAsync(undefined, { projectRoot, timeoutMs: 200 });

    expect(result).toMatchObject({ devServerUrl: 'http://127.0.0.1:8090', source: 'lock' });
  });

  it(`falls through when the URL the lock names does not answer`, async () => {
    // The lock proves the wrapper is alive, not that its dev server is, so the URL is probed.
    const projectRoot = makeTempProject();
    await holdLockAsync(projectRoot, 8090);
    mockFetchByPort({ '8083': [target] });

    const result = await discoverDevServerAsync(undefined, { projectRoot, timeoutMs: 200 });

    expect(result.devServerUrl).toBe('http://127.0.0.1:8083');
  });

  it(`names the silent URL of the lock when nothing else answers, and asks it once`, async () => {
    const projectRoot = makeTempProject();
    await holdLockAsync(projectRoot, 8090);
    mockFetchByPort({});

    const result = await discoverDevServerAsync(undefined, { projectRoot, timeoutMs: 200 });

    expect(result).toMatchObject({
      reachable: false,
      devServerUrl: 'http://127.0.0.1:8090',
      source: 'lock',
      reason:
        "the project's dev-server lock named http://127.0.0.1:8090, which did not answer (ECONNREFUSED)",
    });
    const asked = vi.mocked(fetch).mock.calls.filter(([input]) => String(input).includes(':8090'));
    expect(asked).toHaveLength(1);
  });

  // A busy Metro. The lock proves that it is this project's, so it gets no less time than a port
  // that the project only used before, and a `/status` that is silent rejects nothing. Right after
  // a build the lock still says `building`, and there the late `/status` must name this project.
  it.each([
    { late: '/json/list', phase: 'serving', namesRoot: false },
    { late: '/status', phase: 'serving', namesRoot: false },
    { late: '/status', phase: 'building', namesRoot: true },
  ] as const)('takes the URL of a $phase lock when $late is late', async (row) => {
    const projectRoot = makeTempProject();
    await holdLockAsync(projectRoot, 8090, row.phase);
    mockFetchByPort({ '8090': [target] }, row.namesRoot ? { '8090': projectRoot } : {});
    delayAnswer(row.late);

    const result = await discoverDevServerAsync(undefined, {
      projectRoot,
      timeoutMs: 100,
      statusTimeoutMs: 100,
    });

    expect(result).toMatchObject({
      reachable: true,
      devServerUrl: 'http://127.0.0.1:8090',
      source: 'lock',
    });
  });

  // A run that builds has no server yet. So a silent server on its port can be another project's,
  // and `runtime:reload` would reload the app of that project.
  it(`takes no silent server on the port of a run that builds`, async () => {
    const projectRoot = makeTempProject();
    await holdLockAsync(projectRoot, 8090, 'building');
    mockFetchByPort({ '8090': [target] }, { '8090': '/other-project' });
    delayAnswer('/status');

    const result = await discoverDevServerAsync(undefined, {
      projectRoot,
      timeoutMs: 50,
      statusTimeoutMs: 50,
    });

    expect(result).toMatchObject({
      reachable: false,
      devServerUrl: 'http://127.0.0.1:8090',
      reason: `a dev server answered on port 8090, but its /status did not answer within 50ms, so it is not shown to serve ${projectRoot}`,
    });
  });

  it(`does not consult the lock when an explicit URL was given`, async () => {
    const projectRoot = makeTempProject();
    await holdLockAsync(projectRoot, 8090);
    mockFetchByPort({ '9999': [target] });

    const result = await discoverDevServerAsync('http://127.0.0.1:9999', { projectRoot });

    expect(result).toMatchObject({
      devServerUrl: 'http://127.0.0.1:9999',
      source: 'flag',
    });
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1);
  });

  it(`ignores a released lock`, async () => {
    const projectRoot = makeTempProject();
    await holdLockAsync(projectRoot, 8090);
    held.splice(0).forEach((lock) => lock.release());
    mockFetchByPort({ '8090': [target], '8081': [target] });

    const result = await discoverDevServerAsync(undefined, { projectRoot, timeoutMs: 200 });

    // 8090 answers, but nothing pointed discovery at it, so the ordinary steps ran.
    expect(result).toMatchObject({
      devServerUrl: 'http://127.0.0.1:8081',
      source: 'default',
    });
  });

  it(`ignores a socket file with no process behind it`, async () => {
    const projectRoot = makeTempProject();
    const { kind, address } = lockAddressFor(projectRoot);
    if (kind !== 'unix') {
      // Windows named pipes cannot be left behind: the kernel destroys one with its owner.
      return;
    }
    fs.writeFileSync(
      address,
      `${JSON.stringify(
        lockInfo({
          url: 'http://127.0.0.1:8090',
          port: 8090,
          pid: 1,
          startedAt: new Date().toISOString(),
          projectRoot,
        })
      )}\n`
    );
    mockFetchByPort({ '8090': [target], '8081': [target] });

    const result = await discoverDevServerAsync(undefined, { projectRoot, timeoutMs: 200 });

    // The file says 8090 and 8090 answers, and discovery still went to 8081: a file is not a
    // lock, so nothing was read out of it.
    expect(result).toMatchObject({ devServerUrl: 'http://127.0.0.1:8081' });
  });
});
