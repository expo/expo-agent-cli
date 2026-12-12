import { createServer } from 'node:http';

import { executeAgentCliAsync, setupFixtureAsync } from '../utils';
import { writeRoutesAsync } from './smokeFixtures';

const web = process.env.AGENT_CLI_LIVE_WEB === '1' ? it : it.skip;

web.each([
  {
    name: 'healthy',
    platformArgs: ['--platform', 'web'],
    documentStatus: 200,
    bundleStatus: 200,
    script: 'document.title = "Loaded"',
    exitCode: 0,
    error: null,
  },
  {
    name: 'server render failure',
    documentStatus: 500,
    bundleStatus: 200,
    script: '',
    exitCode: 20,
    error: 'HTTP 500',
  },
  {
    name: 'bundle failure',
    documentStatus: 200,
    bundleStatus: 500,
    script: '',
    exitCode: 20,
    error: 'HTTP 500',
  },
  {
    name: 'truncated cross-origin script',
    documentStatus: 200,
    bundleStatus: 200,
    script: '',
    truncated: true,
    exitCode: 20,
    error: 'net::ERR_CONTENT_LENGTH_MISMATCH',
  },
  {
    name: 'slow explicit Metro endpoint',
    documentStatus: 200,
    bundleStatus: 200,
    script: 'document.title = "Loaded"',
    discoveryDelayMs: 3500,
    exitCode: 0,
    error: null,
  },
  {
    name: 'runtime failure',
    documentStatus: 200,
    bundleStatus: 200,
    script: 'throw new Error("storage worker failed")',
    exitCode: 20,
    error: 'storage worker failed',
  },
  {
    name: 'static HTML without scripts',
    documentStatus: 200,
    bundleStatus: 200,
    script: null,
    exitCode: 0,
    error: null,
  },
  {
    name: 'Wasm request failure',
    documentStatus: 200,
    bundleStatus: 200,
    script: 'fetch("/driver.wasm?v=1").catch(() => {})',
    exitCode: 20,
    error: 'HTTP 404',
  },
])('checks a $name in a real browser', async (scenario) => {
  const projectRoot = await setupFixtureAsync('go-app');
  const scripts = createServer((_request, response) => {
    response
      .writeHead(200, {
        'Content-Type': 'application/javascript',
        'Content-Length': 1024,
        Connection: 'close',
      })
      .end('document.title = "Partial"');
  });
  const scriptPort = scenario.truncated ? await listenAsync(scripts) : null;
  const server = createServer((request, response) => {
    if (request.url === '/json/list') {
      setTimeout(
        () => response.writeHead(200, { 'Content-Type': 'application/json' }).end('[]'),
        scenario.discoveryDelayMs ?? 0
      );
    } else if (request.url?.startsWith('/driver.wasm?')) {
      response.writeHead(404).end();
    } else if (request.url === '/entry.bundle') {
      response
        .writeHead(scenario.bundleStatus, { 'Content-Type': 'application/javascript' })
        .end(scenario.script);
    } else {
      response
        .writeHead(scenario.documentStatus, { 'Content-Type': 'text/html' })
        .end(
          scenario.script == null
            ? '<!doctype html><p>Static page</p>'
            : scriptPort != null
              ? `<!doctype html><script src="http://127.0.0.1:${scriptPort}/entry.bundle"></script>`
              : '<!doctype html><script src="/entry.bundle"></script>'
        );
    }
  });
  const port = await listenAsync(server);
  try {
    const result = await executeAgentCliAsync(
      projectRoot,
      [
        'smoke',
        ...(scenario.platformArgs ?? ['--web']),
        '--no-start',
        '--port',
        String(port),
        '--timeout',
        '15s',
        '--window',
        '100ms',
        '--json',
      ],
      { reject: false }
    );
    expect(result.exitCode, result.all).toBe(scenario.exitCode);
    const report = JSON.parse(result.stdout);
    expect(report).toMatchObject({
      platform: 'web',
      started: false,
      page: { status: scenario.documentStatus },
    });
    if (scenario.error) expect(report.errors.join('\n')).toContain(scenario.error);
    if (scenario.truncated) expect(report.page.scripts).toBe(0);
    if (!scenario.error) expect(report.page.scripts).toBe(scenario.script == null ? 0 : 1);
  } finally {
    server.close();
    server.closeAllConnections();
    if (scriptPort != null) {
      scripts.close();
      scripts.closeAllConnections();
    }
  }
});

it('rejects a typo in a known Router route before starting the browser', async () => {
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

it.each(['--window', '--timeout'])(
  'rejects a web %s that would overflow the timer',
  async (flag) => {
    const projectRoot = await setupFixtureAsync('go-app');
    const result = await executeAgentCliAsync(
      projectRoot,
      ['smoke', '--web', flag, '2147483648', '--json'],
      { reject: false }
    );
    expect(result.exitCode, result.all).toBe(1);
    expect(JSON.parse(result.stdout).error).toMatchObject({
      code: 'BAD_ARGS',
      message: expect.stringContaining(flag),
    });
  }
);

async function listenAsync(server: ReturnType<typeof createServer>): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address == null || typeof address === 'string') throw new Error('Expected a TCP port');
  return address.port;
}
