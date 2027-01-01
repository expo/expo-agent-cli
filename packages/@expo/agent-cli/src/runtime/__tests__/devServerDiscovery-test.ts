import { vol } from 'memfs';
import path from 'node:path';

import { discoverDevServerAsync } from '../discoverDevServer';

const target = { webSocketDebuggerUrl: 'ws://x' } as any;

/** Answer /json/list per port: a targets array, [] for running-but-empty, or refuse. */
function mockFetchByPort(answers: { [port: string]: any[] | 'refuse' }) {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = new URL(String(input));
    const answer = answers[url.port];
    if (answer === 'refuse' || answer === undefined) {
      throw new Error('ECONNREFUSED');
    }
    if (url.pathname === '/status') {
      return new Response('packager-status:running');
    }
    return { ok: true, json: async () => answer } as Response;
  });
}

afterEach(() => vi.restoreAllMocks());

describe(discoverDevServerAsync, () => {
  it(`probes only the explicit URL and never scans`, async () => {
    mockFetchByPort({ '9999': [target] });
    const result = await discoverDevServerAsync('http://127.0.0.1:9999');
    expect(result).toMatchObject({
      reachable: true,
      devServerUrl: 'http://127.0.0.1:9999',
      source: 'flag',
    });
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1);
  });

  it(`short-circuits on the default port without scanning`, async () => {
    mockFetchByPort({ '8081': [target] });
    const result = await discoverDevServerAsync();
    expect(result).toMatchObject({
      devServerUrl: 'http://127.0.0.1:8081',
      source: 'default',
    });
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1);
  });

  it(`scans the expo start fallback ports when 8081 does not answer`, async () => {
    mockFetchByPort({ '8083': [target] });
    const result = await discoverDevServerAsync();
    expect(result).toMatchObject({
      reachable: true,
      devServerUrl: 'http://127.0.0.1:8083',
      source: 'scan',
    });
  });

  it.each([
    ['a server with a connected app', { '8082': [], '8084': [target] }, '8084'],
    ['the first port of two servers with an app', { '8082': [target], '8084': [target] }, '8082'],
    ['the first port of two empty servers', { '8082': [], '8084': [] }, '8082'],
  ])(`takes %s from the scan`, async (_case, servers, port) => {
    mockFetchByPort(servers);
    expect((await discoverDevServerAsync()).devServerUrl).toBe(`http://127.0.0.1:${port}`);
  });

  it(`cancels the requests it gave up waiting for`, async () => {
    // A budget that only ends the *wait* leaves the connection attempt running to undici's own
    // ceiling, and the process cannot exit while it does. Every candidate here hangs, so what is
    // under test is that each one is aborted rather than abandoned.
    const aborted: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      (input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            aborted.push(new URL(String(input)).port);
            reject(new Error('This operation was aborted'));
          });
        })
    );

    const result = await discoverDevServerAsync(undefined, { timeoutMs: 20 });

    expect(result).toMatchObject({ reachable: false, source: 'default' });
    expect(aborted.sort()).toEqual(['8081', '8082', '8083', '8084', '8085']);
  });

  it(`cancels the named URL's request when the caller gives up on it`, async () => {
    // An explicit URL gets no timeout of its own — a dev server on another host may legitimately be
    // slow, and cutting it off would report a running server as unreachable. So the deadline is the
    // caller's, and this is how the caller's deadline reaches the socket.
    let aborted = false;
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            aborted = true;
            reject(new Error('This operation was aborted'));
          });
        })
    );

    const giveUp = new AbortController();
    const discovery = discoverDevServerAsync('http://10.0.0.9:8081', { signal: giveUp.signal });
    await new Promise((resolve) => setImmediate(resolve));
    giveUp.abort();

    expect(await discovery).toMatchObject({ reachable: false, source: 'flag' });
    expect(aborted).toBe(true);
  });

  it(`reports the default port unreachable when nothing answers anywhere`, async () => {
    mockFetchByPort({});
    const result = await discoverDevServerAsync(undefined, { timeoutMs: 50 });
    expect(result).toMatchObject({
      reachable: false,
      devServerUrl: 'http://127.0.0.1:8081',
      source: 'default',
    });
  });
});

describe('discoverDevServerAsync — what it leaves behind', () => {
  // @ref llp/0004-smart-start-and-project-state.rfc.md §Discovery ladder
  // The cost of the scan was never the probes; it was the timers that outlived them. A probe that
  // answers in a millisecond used to leave its whole timeout budget pending, and a Node process
  // exits when the event loop empties — so a `status` whose report was complete at 263 ms exited at
  // 1584 ms [observed — friction/run7/tapapp, 2026-08-27]. These assert the count directly, because
  // the wall clock only shows it on a real process exit and nothing else in the result does.
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it(`leaves no timer pending when every port refuses`, async () => {
    mockFetchByPort({});
    await discoverDevServerAsync(undefined, { timeoutMs: 1500 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it(`leaves no timer pending when the default port answers`, async () => {
    mockFetchByPort({ '8081': [target] });
    await discoverDevServerAsync(undefined, { timeoutMs: 1500 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it(`leaves no timer pending when a scanned port answers`, async () => {
    // The winner's timer is the easy one. The four ports that lost still had theirs running.
    mockFetchByPort({ '8084': [target] });
    await discoverDevServerAsync(undefined, { timeoutMs: 1500 });
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('readLastLoggedDevServerPort via discovery', () => {
  const { vol } = require('memfs');
  const projectRoot = '/proj';
  afterEach(() => vol.reset());

  it(`falls back to the scan when the logged port is stale`, async () => {
    vol.fromJSON(
      { '.expo/dev/logs/start.log': JSON.stringify({ _e: 'metro:instantiate', port: 8090 }) },
      projectRoot
    );
    mockFetchByPort({ '8083': [target] });
    const result = await discoverDevServerAsync(undefined, { projectRoot, timeoutMs: 50 });
    expect(result.devServerUrl).toBe('http://127.0.0.1:8083');
  });
});

describe('discoverDevServerAsync — project root of a scanned server', () => {
  // @ref llp/0004-smart-start-and-project-state.rfc.md §Discovery ladder
  const projectRoot = path.resolve('/work/app');
  const link = path.resolve('/work/link-to-app');
  const spaced = path.join(projectRoot, 'my app');
  beforeEach(() => {
    vol.reset();
    vol.fromJSON({ [path.join(spaced, 'package.json')]: '{}' });
    vol.symlinkSync(projectRoot, link);
  });

  /** Answer /json/list and /status per port; an undefined `root` sends no header. */
  function mockServers(servers: { [port: string]: { root?: string } }) {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      const server = servers[url.port];
      if (server === undefined) {
        throw new Error('ECONNREFUSED');
      }
      if (url.pathname === '/status') {
        const headers = new Headers();
        if (server.root !== undefined) {
          headers.set('X-React-Native-Project-Root', server.root);
        }
        return new Response('packager-status:running', { headers });
      }
      return { ok: true, json: async () => [target] } as Response;
    });
  }

  it(`accepts a server whose header names this project`, async () => {
    mockServers({ '8081': { root: encodeURI(projectRoot) } });
    expect(await discoverDevServerAsync(undefined, { projectRoot })).toMatchObject({
      reachable: true,
      devServerUrl: 'http://127.0.0.1:8081',
    });
  });

  it(`skips a foreign server on 8081 and takes the matching one on 8082`, async () => {
    mockServers({ '8081': { root: '/somewhere/else' }, '8082': { root: projectRoot } });
    const result = await discoverDevServerAsync(undefined, { projectRoot });
    expect(result).toMatchObject({
      reachable: true,
      devServerUrl: 'http://127.0.0.1:8082',
      source: 'scan',
    });
    expect(result.foreignServers).toBeUndefined();
  });

  it(`reports the foreign servers when none matches`, async () => {
    mockServers({ '8081': { root: '/a/one' }, '8083': { root: '/b/two' } });
    const result = await discoverDevServerAsync(undefined, { projectRoot });
    expect(result).toMatchObject({
      reachable: false,
      foreignServers: [
        { port: 8081, projectRoot: '/a/one' },
        { port: 8083, projectRoot: '/b/two' },
      ],
    });
    expect(result.reason).toContain('8081 (/a/one)');
    expect(result.reason).toContain('8083 (/b/two)');
  });

  it(`accepts a server that sends no header, and says it is unverified`, async () => {
    mockServers({ '8082': {} });
    expect(await discoverDevServerAsync(undefined, { projectRoot })).toMatchObject({
      reachable: true,
      devServerUrl: 'http://127.0.0.1:8082',
    });
  });

  it(`decodes a URI-encoded project root with spaces`, async () => {
    expect(encodeURI(spaced)).toContain('%20');
    mockServers({ '8081': { root: encodeURI(spaced) } });
    expect(await discoverDevServerAsync(undefined, { projectRoot: spaced })).toMatchObject({
      reachable: true,
    });
  });

  it(`matches a project root reached through a symlink`, async () => {
    mockServers({ '8081': { root: encodeURI(link) } });
    expect(await discoverDevServerAsync(undefined, { projectRoot })).toMatchObject({
      reachable: true,
    });
  });

  it(`trusts an explicit URL without reading its project root`, async () => {
    mockServers({ '9999': { root: '/somewhere/else' } });
    const result = await discoverDevServerAsync('http://127.0.0.1:9999', { projectRoot });
    expect(result).toMatchObject({ reachable: true, source: 'flag' });
  });

  it(`does not accept a server whose /status times out, and says so`, async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.port !== '8082') {
        throw new Error('ECONNREFUSED');
      }
      if (url.pathname === '/status') {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        });
      }
      return { ok: true, json: async () => [target] } as Response;
    });
    const result = await discoverDevServerAsync(undefined, {
      projectRoot,
      timeoutMs: 20,
      statusTimeoutMs: 20,
    });
    expect(result).toMatchObject({ reachable: false, source: 'default', unprovedPorts: [8082] });
    expect(result.reason).toContain('port 8082');
    expect(result.reason).toContain('/status did not answer');
    const statusCalls = vi
      .mocked(fetch)
      .mock.calls.filter(([input]) => String(input) === 'http://127.0.0.1:8082/status');
    expect(statusCalls).toHaveLength(1);
  });

  it(`accepts a server whose /status fails once and then answers`, async () => {
    let statusCalls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.port !== '8082') {
        throw new Error('ECONNREFUSED');
      }
      if (url.pathname === '/status') {
        if (++statusCalls === 1) {
          throw new Error('socket hang up');
        }
        return new Response('', { headers: { 'X-React-Native-Project-Root': projectRoot } });
      }
      return { ok: true, json: async () => [target] } as Response;
    });
    expect(await discoverDevServerAsync(undefined, { projectRoot })).toMatchObject({
      reachable: true,
      devServerUrl: 'http://127.0.0.1:8082',
    });
  });

  // A bundler that is busy answers late. The caller knows the other servers before that.
  const expectedUrl = 'http://127.0.0.1:8090';
  const other = { port: 8081, projectRoot: '/somewhere/else' };
  it.each([
    ['this project answers /json/list late', '/json/list', projectRoot, { reachable: true }],
    ['this project answers /status late', '/status', projectRoot, { reachable: true }],
    [
      'another project answers late',
      '/json/list',
      '/late',
      { reachable: false, foreignServers: [other, { port: 8090, projectRoot: '/late' }] },
    ],
    ['nothing answers /json/list', '/json/list', null, { foreignServers: [other] }],
    [
      'nothing answers /status',
      '/status',
      null,
      { reachable: false, foreignServers: [other], unprovedPorts: [8090] },
    ],
  ])('waits for the last requested port when %s', async (_case, slowPath, root, found) => {
    const request = {
      version: 1,
      platform: 'ios',
      port: 8090,
      buildBackend: null,
      runTarget: null,
    };
    vol.fromJSON({
      [path.join(projectRoot, '.expo/agent-cli-last-dev.json')]: JSON.stringify(request),
    });
    mockServers({ '8090': { root: root ?? projectRoot }, '8081': { root: '/somewhere/else' } });
    const answer = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation((input, init) => {
      const url = new URL(String(input));
      if (url.port !== '8090' || url.pathname !== slowPath) return answer(input, init);
      return new Promise((resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        if (root != null) setTimeout(() => resolve(answer(input, init)), 80);
      });
    });
    const result = await discoverDevServerAsync(undefined, {
      projectRoot,
      timeoutMs: 20,
      statusTimeoutMs: root == null ? 40 : 2000,
    });

    const isForeign = root === '/late';
    expect(result).toMatchObject({
      devServerUrl: isForeign ? 'http://127.0.0.1:8081' : expectedUrl,
      source: isForeign ? 'default' : 'last-request',
      ...found,
    });
  });

  // A port that this project used is a candidate, not an answer: another project can hold it now.
  describe.each([
    [
      'log',
      '.expo/dev/logs/start.log',
      // The last port counts.
      [
        { _e: 'metro:instantiate', port: 8082 },
        { _e: 'metro:instantiate', port: 8090 },
      ],
    ],
    [
      'last-request',
      '.expo/agent-cli-last-dev.json',
      [{ version: 1, platform: 'ios', port: 8090, buildBackend: null, runTarget: null }],
    ],
  ])('the port of the %s', (source, file, records) => {
    const elsewhere = { root: '/somewhere/else' };
    const contents = records.map((record) => JSON.stringify(record)).join('\n');
    beforeEach(() => vol.fromJSON({ [path.join(projectRoot, file)]: contents }));

    it.each([
      [{ '8090': { root: projectRoot } }, { devServerUrl: 'http://127.0.0.1:8090', source }],
      [
        { '8090': elsewhere, '8083': { root: projectRoot } },
        { devServerUrl: 'http://127.0.0.1:8083', source: 'scan' },
      ],
    ])(`takes this project's server from %j`, async (servers, found) => {
      mockServers(servers);

      expect(await discoverDevServerAsync(undefined, { projectRoot })).toMatchObject({
        reachable: true,
        ...found,
      });
    });

    it('cancels its request when another port has the server', async () => {
      mockServers({ '8081': { root: projectRoot } });
      const answer = vi.mocked(fetch).getMockImplementation()!;
      let cancelled = false;
      vi.mocked(fetch).mockImplementation((input, init) => {
        if (new URL(String(input)).port !== '8090') return answer(input, init);
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            cancelled = true;
            reject(new Error('aborted'));
          });
        });
      });

      const result = await discoverDevServerAsync(undefined, { projectRoot, timeoutMs: 20 });

      expect(result.devServerUrl).toBe('http://127.0.0.1:8081');
      expect(cancelled).toBe(true);
    });

    it('names a foreign server there, and not as the URL of this project', async () => {
      mockServers({ '8090': elsewhere });

      expect(await discoverDevServerAsync(undefined, { projectRoot })).toMatchObject({
        reachable: false,
        devServerUrl: 'http://127.0.0.1:8081',
        source: 'default',
        foreignServers: [{ port: 8090, projectRoot: '/somewhere/else' }],
      });
    });
  });
});
