// @ref llp/0041-web-smoke.rfc.md
import fs from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';

import { resolveChrome } from '../../src/smoke/webBrowser';
import { DETACHED_LOG_PATH, cleanUpDetachedAsync } from '../detachUtils';
import {
  collectOutput,
  executeAgentCliAsync,
  readStubExpoInvocations,
  setupFixtureAsync,
  spawnAgentCli,
  stubExpoEnv,
  waitForExitAsync,
} from '../utils';
import { startedDevServerEnv, writeRoutesAsync } from './smokeFixtures';

// The job that sets this has Chrome or Chromium.
const browserIt = process.env.AGENT_CLI_LIVE_WEB === '1' ? it.concurrent : it.skip;

type Answer = string | ((response: ServerResponse) => void);

/** Serve `routes` as an Expo dev server with no app attached. Every other path is a 404. */
async function serveAsync(routes: Record<string, Answer>) {
  const server = createServer((request, response) => {
    const route = request.url!.split('?')[0]!;
    const answer = route === '/json/list' ? '[]' : routes[route];
    if (typeof answer === 'function') return answer(response);
    const type = route.endsWith('.js') ? 'text/javascript' : 'text/html';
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

/** The log that an earlier `dev --detach` left in the project. */
function writeDetachedLog(projectRoot: string) {
  const file = path.join(projectRoot, DETACHED_LOG_PATH);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'Starting Metro Bundler\n');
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
    name: 'the page opens a link of another app',
    routes: { '/': '<!doctype html><script>location.href = "mailto:a@b.c"</script>' },
    page: { status: 200 },
  },
  {
    name: 'the page starts a download',
    routes: {
      '/': redirectAfter(50, '/report.csv'),
      '/report.csv': (response) =>
        response.writeHead(200, { 'Content-Disposition': 'attachment' }).end('a,b'),
    },
    page: { status: 200, url: expect.stringMatching(/:\d+\/$/) },
  },
  {
    name: 'the page shows a dialog as it loads',
    routes: { '/': '<!doctype html><script>alert("Welcome")</script>' },
    page: { status: 200 },
  },
  {
    name: 'the page goes forward and back',
    routes: {
      '/': '<!doctype html><script>onpageshow = (it) => it.persisted || setTimeout(() => (location.href = "/next"), 100)</script>',
      '/next': '<!doctype html><script>setTimeout(() => history.back(), 300)</script>',
    },
    page: { status: 200, url: expect.stringMatching(/:\d+\/$/) },
  },
  {
    name: 'the page handles a rejection after some time',
    routes: {
      '/': SCRIPT_PAGE,
      '/entry.js':
        'const flags = Promise.reject(new Error("no flags")); setTimeout(() => flags.catch(() => {}), 300)',
    },
    page: { status: 200 },
  },
  {
    name: 'a route bundle arrives after the window, and throws',
    routes: {
      '/': SCRIPT_PAGE,
      '/entry.js': 'fetch("/route.bundle").then((it) => it.text()).then(eval)',
      '/route.bundle': (response) =>
        setTimeout(() => response.writeHead(200).end('throw new Error("route broke")'), 2500),
    },
    page: { status: 200 },
    error: 'route broke',
  },
  {
    name: 'workers load, and one ends before its request',
    routes: {
      '/': SCRIPT_PAGE,
      '/entry.js':
        'new Worker("/worker.js"); new Worker(URL.createObjectURL(new Blob(["1"]))); const ends = new Worker("/ends.js"); ends.onmessage = () => ends.terminate()',
      '/worker.js': 'fetch("/driver.wasm")',
      '/driver.wasm': 'wasm',
      '/ends.js': 'fetch("/slow.wasm"); setTimeout(() => postMessage(1), 200)',
      '/slow.wasm': () => {},
    },
    page: { status: 200 },
  },
  {
    name: 'a worker of a worker does not load',
    routes: {
      '/': SCRIPT_PAGE,
      '/entry.js': 'new Worker("/worker.js")',
      '/worker.js': 'new Worker("/nested.js")',
    },
    page: { status: 200 },
    error: 'HTTP 404',
  },
  {
    name: 'a dialog comes before an error',
    routes: { '/': SCRIPT_PAGE, '/entry.js': 'alert("Hi"); throw new Error("after dialog")' },
    page: { status: 200 },
    error: 'after dialog',
  },
  {
    name: 'an effect throws text',
    routes: { '/': SCRIPT_PAGE, '/entry.js': 'Promise.reject("no network")' },
    page: { status: 200 },
    error: 'no network',
  },
  {
    name: 'Metro cannot serve a Wasm asset',
    routes: {
      '/': SCRIPT_PAGE,
      '/entry.js': 'fetch("/assets/?unstable_path=.%2Fnode_modules%2Flib%2Fadd.wasm")',
      '/assets/': status(500),
    },
    page: { status: 200 },
    error: 'HTTP 500',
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
    name: 'the content security policy of the page blocks a script',
    routes: {
      '/': (response) =>
        response
          .writeHead(200, {
            'Content-Type': 'text/html',
            'Content-Security-Policy': "script-src 'none'",
          })
          .end(SCRIPT_PAGE),
    },
    page: { status: 200, scripts: 0 },
    error: 'csp http',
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
    const args = ['--port', `${server.port}`, '--window', '1s', '--timeout', '20s', '--json'];
    const result = await executeAgentCliAsync(
      projectRoot,
      ['smoke', '--web', '--no-start', ...args],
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

browserIt.each<[string, Record<string, Answer>]>([
  ['never finishes loading', { '/': () => {} }],
  [
    'stops in an endless loop after it loads',
    { '/': '<!doctype html><script>setTimeout(() => { for (;;); }, 300)</script>' },
  ],
])('is inconclusive when the page %s', async (_, routes) => {
  const projectRoot = await setupFixtureAsync('go-app');
  writeDetachedLog(projectRoot);
  const server = await serveAsync(routes);
  try {
    const args = ['--port', `${server.port}`, '--window', '1s', '--timeout', '5s', '--json'];
    const result = await executeAgentCliAsync(
      projectRoot,
      ['smoke', '--web', '--no-start', ...args],
      { reject: false }
    );
    expect(result.exitCode, result.all).toBe(22);
    expect(JSON.parse(result.stdout)).toMatchObject({
      outcome: 'inconclusive',
      errors: [expect.stringContaining('did not load and answer')],
      followups: [{ id: 'dev-logs' }],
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

browserIt('watches for a window that is longer than the timeout', async () => {
  const projectRoot = await setupFixtureAsync('go-app');
  const server = await serveAsync({ '/': '<!doctype html>' });
  try {
    const args = ['--port', `${server.port}`, '--window', '6s', '--timeout', '5s'];
    const result = await executeAgentCliAsync(
      projectRoot,
      ['smoke', '--web', '--no-start', ...args],
      { reject: false }
    );
    expect(result.exitCode, result.all).toBe(0);
  } finally {
    server.close();
  }
});

// Windows cannot start a script as a browser.
(process.platform === 'win32' ? it.skip : browserIt)(
  'does not count the start of the browser against the timeout',
  async () => {
    const projectRoot = await setupFixtureAsync('go-app');
    const slowChrome = path.join(projectRoot, 'slow-chrome');
    fs.writeFileSync(slowChrome, `#!/bin/sh\nsleep 6\nexec "${resolveChrome()}" "$@"\n`, {
      mode: 0o755,
    });
    const server = await serveAsync({ '/': '<!doctype html>' });
    try {
      const args = ['--port', `${server.port}`, '--window', '100ms', '--timeout', '5s'];
      const result = await executeAgentCliAsync(
        projectRoot,
        ['smoke', '--web', '--no-start', ...args],
        { env: { EXPO_AGENT_CLI_CHROME: slowChrome }, reject: false }
      );
      expect(result.exitCode, result.all).toBe(0);
    } finally {
      server.close();
    }
  }
);

// Windows has no signal that a process can handle.
(process.platform === 'win32' ? it.skip : browserIt).each(['SIGTERM', 'SIGHUP'] as const)(
  'stops its browser on %s',
  async (signal) => {
    const projectRoot = await setupFixtureAsync('go-app');
    let opened = () => {};
    const open = new Promise<void>((resolve) => (opened = resolve));
    const server = await serveAsync({
      '/': (response) => {
        opened();
        response.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html>');
      },
    });
    const temp = path.join(projectRoot, 'temp');
    await fs.promises.mkdir(temp);
    try {
      const child = spawnAgentCli(
        projectRoot,
        ['smoke', '--web', '--no-start', '--port', `${server.port}`, '--window', '1m'],
        { env: { TMPDIR: temp } }
      );
      const exit = waitForExitAsync(child, collectOutput(child));
      await open;
      child.kill(signal);
      const result = await exit;
      expect(result.exitCode, result.all).toBe(22);
      // The profile goes only after the browser has stopped.
      const left = await fs.promises.readdir(temp);
      expect(left.filter((name) => name.startsWith('expo-smoke-chrome-'))).toEqual([]);
    } finally {
      server.close();
    }
  }
);

it.concurrent('fails on a named port that serves another project', async () => {
  const projectRoot = await setupFixtureAsync('go-app');
  const server = await serveAsync({
    '/': '<!doctype html>',
    '/status': (response) =>
      response.writeHead(200, { 'X-React-Native-Project-Root': '/work/other-app' }).end(),
  });
  try {
    const result = await executeAgentCliAsync(
      projectRoot,
      ['smoke', '--web', '--port', `${server.port}`, '--json'],
      { env: { EXPO_AGENT_CLI_CHROME: process.execPath }, reject: false }
    );
    expect(result.exitCode, result.all).toBe(20);
    expect(JSON.parse(result.stdout)).toMatchObject({
      outcome: 'failed',
      started: false,
      errors: [expect.stringContaining('/work/other-app')],
    });
  } finally {
    server.close();
  }
});

// The lock of the start names its port at once. So a run that ends late is a run whose lock was read.
it.concurrent.each([0, 1500])(
  'fails when the dev server exits %i ms after its start, and names the next step',
  async (exitAfterMs) => {
    const projectRoot = await setupFixtureAsync('go-app');
    // Its own port: on the default one, the server of another test can answer for this one.
    const port = await freePortAsync();
    const result = await executeAgentCliAsync(
      projectRoot,
      ['smoke', '--web', '--port', `${port}`, '--json'],
      {
        env: {
          ...stubExpoEnv(projectRoot),
          STUB_EXPO_DELAY_MS: `${exitAfterMs}`,
          STUB_EXPO_EXIT_CODE: '1',
          EXPO_AGENT_CLI_CHROME: process.execPath,
        },
        reject: false,
      }
    );
    expect(result.exitCode, result.all).toBe(20);
    expect(JSON.parse(result.stdout)).toMatchObject({
      outcome: 'failed',
      started: false,
      errors: [expect.stringMatching(/^The plan stopped at .*"npx expo start .*" exited 1\.\n/)],
      followups: [
        expect.objectContaining({
          command: `npx @expo/agent-cli dev --web --no-open --port ${port}`,
        }),
      ],
    });
  }
);

it.concurrent('refuses a browser path that is a directory', async () => {
  const projectRoot = await setupFixtureAsync('go-app');
  const result = await executeAgentCliAsync(projectRoot, ['smoke', '--web', '--json'], {
    env: { EXPO_AGENT_CLI_CHROME: projectRoot },
    reject: false,
  });
  expect(result.exitCode, result.all).toBe(1);
  expect(JSON.parse(result.stdout).error).toMatchObject({ code: 'CHROME_NOT_FOUND' });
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
    errors: [expect.stringContaining(`:${port}`)],
    followups: [
      expect.objectContaining({
        command: `npx @expo/agent-cli dev --web --detach --wait-ready --port ${port}`,
      }),
    ],
  });
});

it.concurrent('is inconclusive when the browser stops, and says why', async () => {
  const projectRoot = await setupFixtureAsync('go-app');
  writeDetachedLog(projectRoot);
  const server = await serveAsync({ '/': '<!doctype html>' });
  try {
    const result = await executeAgentCliAsync(
      projectRoot,
      ['smoke', '--web', '--no-start', '--port', `${server.port}`, '--json'],
      // Node refuses the options of Chrome, prints which one, and exits.
      { env: { EXPO_AGENT_CLI_CHROME: process.execPath }, reject: false }
    );
    expect(result.exitCode, result.all).toBe(22);
    expect(JSON.parse(result.stdout)).toMatchObject({
      errors: [expect.stringContaining('bad option')],
      followups: [],
    });
  } finally {
    server.close();
  }
});

// The page `/` of this server does not compile, and the browser must check the route that was asked.
it.concurrent('leaves the check of the page to the browser when it starts the server', async () => {
  const projectRoot = await setupFixtureAsync('go-app');
  const port = await freePortAsync();
  const bundleError = path.join(projectRoot, 'bundle-error.json');
  await fs.promises.writeFile(bundleError, JSON.stringify({ message: 'Unable to resolve ./gone' }));
  try {
    const result = await executeAgentCliAsync(
      projectRoot,
      ['smoke', '--web', '--port', `${port}`, '--json'],
      {
        env: {
          ...startedDevServerEnv(port),
          STUB_EXPO_BUNDLE_ERROR: bundleError,
          STUB_EXPO_WEB_PAGE: '<script src="/index.bundle?platform=web"></script>',
          EXPO_AGENT_CLI_CHROME: process.execPath,
        },
        reject: false,
      }
    );
    expect(result.exitCode, result.all).toBe(22);
    expect(JSON.parse(result.stdout)).toMatchObject({
      started: true,
      errors: [expect.stringContaining('bad option')],
      followups: expect.arrayContaining([
        expect.objectContaining({ command: 'npx @expo/agent-cli dev:stop' }),
      ]),
    });
  } finally {
    await cleanUpDetachedAsync(projectRoot);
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
