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
    name: 'runtime failure',
    documentStatus: 200,
    bundleStatus: 200,
    script: 'throw new Error("storage worker failed")',
    exitCode: 20,
    error: 'storage worker failed',
  },
])('checks a $name in a real browser', async (scenario) => {
  const projectRoot = await setupFixtureAsync('go-app');
  const server = createServer((request, response) => {
    if (request.url === '/json/list') {
      response.writeHead(200, { 'Content-Type': 'application/json' }).end('[]');
    } else if (request.url === '/entry.bundle') {
      response
        .writeHead(scenario.bundleStatus, { 'Content-Type': 'application/javascript' })
        .end(scenario.script);
    } else {
      response
        .writeHead(scenario.documentStatus, { 'Content-Type': 'text/html' })
        .end('<!doctype html><script src="/entry.bundle"></script>');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    if (address == null || typeof address === 'string') throw new Error('Expected a TCP port');
    const result = await executeAgentCliAsync(
      projectRoot,
      [
        'smoke',
        ...(scenario.platformArgs ?? ['--web']),
        '--no-start',
        '--port',
        String(address.port),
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
    else expect(report.page.scripts).toBe(1);
  } finally {
    server.close();
    server.closeAllConnections();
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
