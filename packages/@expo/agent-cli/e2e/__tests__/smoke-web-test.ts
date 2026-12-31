// @ref llp/0041-web-smoke.rfc.md
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { cleanUpDetachedAsync } from '../detachUtils';
import {
  executeAgentCliAsync,
  readStubExpoInvocations,
  setupFixtureAsync,
  stubExpoEnv,
} from '../utils';
import { startedDevServerEnv, writeRoutesAsync } from './smokeFixtures';

// The job that sets this has Chrome or Chromium.
const browserIt = process.env.AGENT_CLI_LIVE_WEB === '1' ? it.concurrent : it.skip;

type Answer = string | ((response: ServerResponse) => void);

/** Serve `routes` as an Expo dev server with no app attached. Every other path is a 404. */
async function serveAsync(routes: Record<string, Answer>) {
  const server = createServer((request, response) => {
    const path = request.url!.split('?')[0]!;
    const answer = path === '/json/list' ? '[]' : routes[path];
    if (typeof answer === 'function') return answer(response);
    const type = path.endsWith('.js') ? 'text/javascript' : 'text/html';
    response
      .writeHead(answer == null ? 404 : 200, { 'Content-Type': type })
      .end(answer?.replace('PORT', `${request.socket.localPort}`));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}

async function freePortAsync(): Promise<number> {
  const server = await serveAsync({});
  server.close();
  return server.port;
}

const SCRIPT_PAGE = '<!doctype html><script src="/entry.js"></script>';

function status(code: number): Answer {
  return (response) => response.writeHead(code, { 'Content-Type': 'text/html' }).end('broken');
}

function redirectAfter(ms: number, to: string): string {
  return `<!doctype html><script>setTimeout(() => location.replace('${to}'), ${ms})</script>`;
}

browserIt.each<{ name: string; routes: Record<string, Answer>; page: object; error?: string }>([
  {
    name: 'a page and its script load',
    routes: { '/': SCRIPT_PAGE, '/entry.js': 'document.title = "Loaded"' },
    page: { status: 200, scripts: 1 },
  },
  {
    name: 'the text of a React warning is logged as an error',
    routes: { '/': SCRIPT_PAGE, '/entry.js': 'console.error("Each child needs a key")' },
    page: { status: 200, scripts: 1 },
  },
  {
    name: 'the page redirects before its slow script loads',
    routes: {
      '/': `${redirectAfter(50, '/home')}<script async src="/slow.js"></script>`,
      '/slow.js': () => {},
      '/home': '<!doctype html><p>Home</p>',
    },
    page: { status: 200, url: expect.stringMatching(/\/home$/) },
  },
  {
    name: 'the server cannot render the route',
    routes: { '/': status(500) },
    page: { status: 500 },
    error: 'HTTP 500',
  },
  {
    name: 'the bundle does not compile',
    routes: { '/': SCRIPT_PAGE, '/entry.js': status(500) },
    page: { status: 200, scripts: 0 },
    error: 'HTTP 500',
  },
  {
    name: 'a script transfer stops halfway',
    routes: {
      '/': SCRIPT_PAGE,
      '/entry.js': (response) =>
        response.writeHead(200, { 'Content-Length': 999, Connection: 'close' }).end('1;'),
    },
    page: { scripts: 0 },
    error: 'net::ERR_CONTENT_LENGTH_MISMATCH',
  },
  {
    name: 'the bundle throws',
    routes: { '/': SCRIPT_PAGE, '/entry.js': 'throw new Error("no storage")' },
    page: { status: 200 },
    error: 'no storage',
  },
  {
    name: 'an error boundary logs an Error',
    routes: { '/': SCRIPT_PAGE, '/entry.js': 'console.error("Caught:", new Error("in render"))' },
    page: { status: 200 },
    error: 'in render',
  },
  {
    name: 'a worker throws as it starts',
    routes: {
      '/': SCRIPT_PAGE,
      '/entry.js': 'new Worker("/worker.js")',
      '/worker.js': 'throw new Error("no database")',
    },
    page: { status: 200 },
    error: 'no database',
  },
  {
    name: 'a worker cannot load its Wasm file',
    routes: {
      '/': SCRIPT_PAGE,
      '/entry.js': 'new Worker("/worker.js")',
      '/worker.js': 'fetch("/driver.wasm?v=1")',
    },
    page: { status: 200 },
    error: 'HTTP 404',
  },
  {
    name: 'the page redirects to a broken route in the error window',
    routes: { '/': redirectAfter(300, '/down'), '/down': status(503) },
    page: { status: 503 },
    error: 'HTTP 503',
  },
  {
    name: 'the page redirects to another origin',
    routes: { '/': redirectAfter(50, 'http://localhost:PORT/home'), '/home': 'Another host' },
    page: { status: 200 },
    error: 'redirected to another origin: http://localhost:',
  },
  {
    name: 'the route is not a page',
    routes: { '/': (response) => response.writeHead(200, { 'Content-Type': 'text/plain' }).end() },
    page: { status: 200 },
    error: 'Expected HTML',
  },
])('$name: error $error', async ({ routes, page, error }) => {
  const projectRoot = await setupFixtureAsync('go-app');
  const server = await serveAsync(routes);
  try {
    const result = await executeAgentCliAsync(
      projectRoot,
      ['smoke', '--web', '--no-start', '--port', `${server.port}`, '--window', '1s', '--json'],
      { reject: false }
    );
    expect(result.exitCode, result.all).toBe(error ? 20 : 0);
    const report = JSON.parse(result.stdout);
    expect(report).toMatchObject({ ok: !error, platform: 'web', started: false, page });
    expect(report.errors).toEqual(error ? [expect.stringContaining(error)] : []);
  } finally {
    server.close();
  }
});

browserIt('is inconclusive when the page never finishes loading', async () => {
  const projectRoot = await setupFixtureAsync('go-app');
  const server = await serveAsync({ '/': () => {} });
  try {
    const result = await executeAgentCliAsync(
      projectRoot,
      ['smoke', '--web', '--no-start', '--port', `${server.port}`, '--timeout', '5s', '--json'],
      { reject: false }
    );
    expect(result.exitCode, result.all).toBe(22);
    expect(JSON.parse(result.stdout)).toMatchObject({
      outcome: 'inconclusive',
      errors: [expect.stringContaining('did not finish loading')],
    });
  } finally {
    server.close();
  }
});

browserIt('two runs with no dev server share one, and leave it running', async () => {
  const projectRoot = await setupFixtureAsync('go-app');
  const env = {
    ...stubExpoEnv(projectRoot),
    ...startedDevServerEnv(await freePortAsync()),
    STUB_EXPO_WEB_PAGE: '<!doctype html><p>Home</p>',
  };
  const smokeAsync = (...args: string[]) =>
    executeAgentCliAsync(projectRoot, ['smoke', '--web', '--json', ...args], {
      env,
      reject: false,
    });
  try {
    // The short run ends inside the window of the long one.
    const runs = await Promise.all([
      smokeAsync('--window', '100ms'),
      smokeAsync('--window', '100ms'),
      smokeAsync('--window', '6s'),
    ]);
    for (const run of runs) expect(run.exitCode, run.all).toBe(0);
    const started = runs.map((run) => JSON.parse(run.stdout)).filter((report) => report.started);
    expect(started).toEqual([
      expect.objectContaining({
        followups: [expect.objectContaining({ command: 'npx @expo/agent-cli dev:stop' })],
      }),
    ]);
    const [start] = readStubExpoInvocations(projectRoot).filter(({ args }) => args[0] === 'start');
    expect(start).toMatchObject({ browser: 'none' });
    const later = await smokeAsync('--no-start', '--window', '100ms');
    expect(later.exitCode, later.all).toBe(0);
  } finally {
    await cleanUpDetachedAsync(projectRoot);
  }
});

it.concurrent('exits 20 and names the command to run when no dev server answers', async () => {
  const projectRoot = await setupFixtureAsync('go-app');
  const port = await freePortAsync();
  const result = await executeAgentCliAsync(
    projectRoot,
    ['smoke', '--web', '--no-start', '--port', `${port}`, '--json'],
    // Any executable file: this run ends before it opens a browser.
    { env: { EXPO_AGENT_CLI_CHROME: process.execPath }, reject: false }
  );
  expect(result.exitCode, result.all).toBe(20);
  expect(JSON.parse(result.stdout)).toMatchObject({
    outcome: 'failed',
    page: null,
    errors: [expect.stringContaining('dev --web --detach --wait-ready')],
  });
});

it.concurrent('is inconclusive when the browser stops, and says why', async () => {
  const projectRoot = await setupFixtureAsync('go-app');
  const server = await serveAsync({ '/': '<!doctype html>' });
  try {
    const result = await executeAgentCliAsync(
      projectRoot,
      ['smoke', '--web', '--no-start', '--port', `${server.port}`, '--json'],
      // Node refuses the options of Chrome, prints which one, and exits.
      { env: { EXPO_AGENT_CLI_CHROME: process.execPath }, reject: false }
    );
    expect(result.exitCode, result.all).toBe(22);
    expect(JSON.parse(result.stdout).errors).toEqual([expect.stringContaining('bad option')]);
  } finally {
    server.close();
  }
});

it.concurrent('refuses a route that the project does not have', async () => {
  const projectRoot = await setupFixtureAsync('go-app');
  await writeRoutesAsync(projectRoot, ['index.tsx', 'explore.tsx']);
  const result = await executeAgentCliAsync(
    projectRoot,
    ['smoke', '--web', '--route', '/exploree', '--json'],
    { reject: false }
  );
  expect(result.exitCode, result.all).toBe(1);
  expect(JSON.parse(result.stdout).error).toMatchObject({
    code: 'ROUTE_NOT_FOUND',
    suggestedCommand: 'npx @expo/agent-cli smoke --web --route /explore',
  });
});
