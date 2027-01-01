// @ref llp/0010-agent-conventions.rfc.md §Needs-human protocol — the port carve-out.
//
// The samples are what the Expo CLI prints, so a wording change upstream fails here rather than
// silently turning a recoverable stop back into "a person must answer this".

import net from 'net';

import {
  defaultMetroPort,
  detectPortCollision,
  findFreePortAsync,
  formatPortMove,
  isPortBindableAsync,
  resolvePlannedPortAsync,
} from '../portCollision';

/** Hold a port on the unspecified address, the way another project's Metro does. */
async function listenDualStackAsync(): Promise<net.Server> {
  const server = net.createServer();
  await new Promise<void>((resolve) => {
    server.once('error', () => server.listen(0, '0.0.0.0', () => resolve()));
    server.listen({ port: 0, host: '::', ipv6Only: false }, () => resolve());
  });
  return server;
}

function portOf(server: net.Server): number {
  return (server.address() as net.AddressInfo).port;
}

async function listenIPv4Async(host: string): Promise<net.Server> {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => resolve());
  });
  return server;
}

async function closeAsync(server: net.Server): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

describe(detectPortCollision, () => {
  it.each([
    [
      // The prompt helper quotes the question it could not ask under `Required input:`.
      'the question the prompt helper quoted back',
      [
        'Port 8180 is running node in another window',
        '  /Users/someone/app (pid 4242)',
        "Input is required, but 'npx expo' is in non-interactive mode.",
        'Required input:',
        '> Use port 8181 instead?',
      ].join('\n'),
      { requestedPort: 8180, offeredPort: 8181 },
    ],
    [
      'the line above the question when the question is gone',
      '› Port 8081 is being used by another process',
      { requestedPort: 8081, offeredPort: null },
    ],
    [
      // The newer branch of `choosePortAsync`, which throws instead of asking for an explicit port.
      'the non-interactive refusal of an explicit port',
      `Port 8180 is unavailable and 'npx expo' is running in non-interactive mode, so it can't prompt to use another port.`,
      { requestedPort: 8180, offeredPort: null },
    ],
    [
      // [observed — live suite, 2026-10-05]: `expo run:*` then deep-linked the app to that Metro.
      'the run:* output that skipped the dev server on a busy port',
      [
        '› Port 8081 is being used by another process',
        "Input is required, but 'npx expo' is in non-interactive mode.",
        '› Use port 8082 instead?',
        '› Skipping dev server',
      ].join('\n'),
      { requestedPort: 8081, offeredPort: 8082 },
    ],
    [
      // [observed — two worktrees resolving the port at once, 2026-10-05]
      "Metro's bind failure on a port taken after it was picked",
      [
        'Starting project at /Users/someone/app',
        'Error: listen EADDRINUSE: address already in use :::8082',
        '    at Server.setupListenHandle [as _listen2] (node:net:1940:16)',
        '    at listenInCluster (node:net:1997:12)',
      ].join('\n'),
      { requestedPort: 8082, offeredPort: null },
    ],
    [
      "Metro's bind failure on 127.0.0.1",
      'Error: listen EADDRINUSE: address already in use 127.0.0.1:8083',
      { requestedPort: 8083, offeredPort: null },
    ],
    [
      // `ensurePortAvailabilityAsync`: an explicit port taken while the app compiled.
      'the run:* stop for a port taken during the build',
      'CommandError: Port "8081" became busy running another process while the app was compiling. Re-run command to use a new port.',
      { requestedPort: 8081, offeredPort: null },
    ],
    // `reuseExistingPort` returns before any `Port N is` line when the holder is this project's.
    [
      "a skip that reuses this project's dev server",
      [
        '› Skipping dev server',
        '› Build Succeeded',
        '› Opening exp+stub://expo-development-client/?url=http%3A%2F%2F127.0.0.1%3A8081',
      ].join('\n'),
      null,
    ],
    ['nothing at all', '', null],
    [
      'another prompt entirely',
      "Input is required, but 'npx expo' is in non-interactive mode.",
      null,
    ],
    ['a build failure that mentions a port', 'Could not connect to http://127.0.0.1:8081', null],
  ])(`reads %s`, (_name, output, collision) => {
    expect(detectPortCollision(output)).toEqual(collision);
  });
});

describe(findFreePortAsync, () => {
  it(`answers a port nothing can be bound on`, async () => {
    const port = await findFreePortAsync(49500);

    expect(port).not.toBeNull();
    expect(await isPortBindableAsync(port!)).toBe(true);
  });

  it.each([
    // A fixed port can be reserved by Windows even when nothing is listening on it.
    ['a listener on 127.0.0.1', () => listenIPv4Async('127.0.0.1')],
    // [observed — macOS, 2027-01-01]: it left `::` and `127.0.0.1` bindable.
    ['a listener on 0.0.0.0', () => listenIPv4Async('0.0.0.0')],
    // [observed — macOS, 2026-10-05]: another project's Metro on `*:8081` left `127.0.0.1:8081`
    // bindable.
    ['a dual-stack listener on the unspecified address', listenDualStackAsync],
  ])(`does not offer a port %s holds`, async (_name, listenAsync) => {
    const server = await listenAsync();
    const port = portOf(server);

    try {
      expect(await isPortBindableAsync(port)).toBe(false);
      const free = await findFreePortAsync(port);
      expect(free).not.toBeNull();
      expect(free).not.toBe(port);
    } finally {
      await closeAsync(server);
    }
  });
});

// @ref llp/0004-smart-start-and-project-state.rfc.md §A busy port
describe(formatPortMove, () => {
  it.each([
    [{ busy: 8081, to: 8082, when: 'plan' }, 'Port 8081 is busy; the dev server uses 8082.'],
    [
      { busy: 8082, to: 8083, when: 'retry' },
      'Port 8082 was taken before the dev server bound it; the dev server uses 8083.',
    ],
    // The Expo CLI does not always name the port it wanted.
    [
      { busy: null, to: 8210, when: 'retry' },
      'The port the dev server wanted is busy; it uses 8210.',
    ],
  ] as const)(`says %j as a sentence`, (move, sentence) => {
    expect(formatPortMove(move)).toBe(sentence);
  });
});

// @ref llp/0004-smart-start-and-project-state.rfc.md §A busy port
describe(resolvePlannedPortAsync, () => {
  it(`keeps the preferred port when it is free`, async () => {
    const preferred = (await findFreePortAsync(49600))!;

    expect(await resolvePlannedPortAsync(null, { preferred })).toEqual({
      port: preferred,
      movedFrom: null,
      bindable: true,
    });
  });

  it(`moves off a preferred port another project's Metro holds on the unspecified address`, async () => {
    const server = await listenDualStackAsync();
    const busy = portOf(server);
    try {
      const planned = await resolvePlannedPortAsync(null, { preferred: busy });

      expect(planned.movedFrom).toBe(busy);
      expect(planned.port).toBeGreaterThan(busy);
      expect(planned.bindable).toBe(true);
    } finally {
      await closeAsync(server);
    }
  });

  // A named port is a requirement: it is never moved, and the caller learns whether it is free.
  it(`keeps a named port, and says when it is taken`, async () => {
    const server = await listenDualStackAsync();
    const busy = portOf(server);
    try {
      expect(await resolvePlannedPortAsync(busy)).toEqual({
        port: busy,
        movedFrom: null,
        bindable: false,
      });
    } finally {
      await closeAsync(server);
    }
  });
});

describe(defaultMetroPort, () => {
  afterEach(() => {
    delete process.env.RCT_METRO_PORT;
  });

  // `expo start` and `expo run:*` read their own default from RCT_METRO_PORT.
  it.each([
    [undefined, 8081],
    ['8300', 8300],
  ])(`is 8081, or RCT_METRO_PORT (%s)`, (value, port) => {
    if (value) process.env.RCT_METRO_PORT = value;
    else delete process.env.RCT_METRO_PORT;
    expect(defaultMetroPort()).toBe(port);
  });
});
