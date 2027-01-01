// @ref llp/0005-runtime-loop-tools.rfc.md §Where a device reaches the dev server
//
// The samples are the lines the Expo CLI actually prints, so a wording change upstream fails here
// rather than silently handing a cloud simulator a `127.0.0.1` URL again.

import { vol } from 'memfs';

import { readDevServerLockAsync } from '../../devLock';
import {
  classifyDevServerHost,
  expoGoUrlForHost,
  isTunnelCurrent,
  readDevServerLog,
  resolveDevServerReach,
  resolveDevServerReachAsync,
  type CapturedDevServerLog,
} from '../advertisedUrl';
import { detachedLogPath } from '../logFile';
import { lockInfo } from '../../devLock/__tests__/fakeLock';

vi.mock('../../devLock', () => ({
  readDevServerLockAsync: vi.fn(async () => null),
}));

const projectRoot = '/project';
const TUNNEL_HOST = 'znakdiwe5j2n5o0.boltexpo.dev';

/** The head of a real detached log of a tunnelled run. */
const TUNNELLED_LOG = [
  'Using src/app as the root directory for Expo Router.',
  `Waiting on http://${TUNNEL_HOST}`,
  '',
  'Logs for your project will appear below.',
];

/** The same run without a tunnel. */
const LOCAL_LOG = [
  'Using src/app as the root directory for Expo Router.',
  'Waiting on http://localhost:8210',
  '',
  'Logs for your project will appear below.',
];

describe(classifyDevServerHost, () => {
  // A public IP literal is somebody's address, not a tunnel: naming it a tunnel would let the
  // report claim a reconnectable thing where there is only a host.
  it.each([
    ['localhost', 'localhost'],
    ['127.0.0.1', 'localhost'],
    ['::1', 'localhost'],
    ['0.0.0.0', 'localhost'],
    ['192.168.1.233', 'lan'],
    ['10.0.0.7', 'lan'],
    ['172.16.4.2', 'lan'],
    ['169.254.1.1', 'lan'],
    ['93.184.216.34', 'lan'],
    [TUNNEL_HOST, 'tunnel'],
    ['sample-notes.on.expo.app', 'tunnel'],
    ['abc123.ngrok.io', 'tunnel'],
  ])(`reads %s as %s`, (hostname, expected) => {
    expect(classifyDevServerHost(hostname)).toBe(expected);
  });
});

describe(expoGoUrlForHost, () => {
  it.each([
    ['localhost:8210', 'exp://localhost:8210'],
    [TUNNEL_HOST, `exp://${TUNNEL_HOST}`],
  ])(`keeps the port of %s only when it has one`, (host, expected) => {
    expect(expoGoUrlForHost(host)).toBe(expected);
  });
});

describe(readDevServerLog, () => {
  it.each([
    [
      'the tunnel host out of the line the dev server printed',
      TUNNELLED_LOG,
      { url: `http://${TUNNEL_HOST}`, host: TUNNEL_HOST, hostType: 'tunnel' },
    ],
    [
      'a local run as local, so nothing claims a tunnel that is not there',
      LOCAL_LOG,
      { url: 'http://localhost:8210', host: 'localhost:8210', hostType: 'localhost' },
    ],
    [
      'the last line, because a log outlives the run that wrote it',
      [...LOCAL_LOG, ...TUNNELLED_LOG],
      { url: `http://${TUNNEL_HOST}`, host: TUNNEL_HOST, hostType: 'tunnel' },
    ],
    ['null for a log that never named a dev server', ['Starting Metro Bundler'], null],
    [
      'past the underline escape the CLI wraps the URL in',
      ['Waiting on \u001b[4mhttp://localhost:8081\u001b[24m'],
      { url: 'http://localhost:8081', host: 'localhost:8081', hostType: 'localhost' },
    ],
    // @ref llp/0021-honest-reports.rfc.md §The rules — K8.
    // With the v2 tunnel, the line names the dev server under the app's deep-link scheme, and
    // `URL.origin` is the string "null" for every non-special scheme. A tunnel terminates TLS, so
    // the rebuilt origin is https.
    [
      "the host of a line under the app's scheme, with an origin a client can use",
      ['Waiting on exp+sampleapp://x8fj2.on.expo.app'],
      { url: 'https://x8fj2.on.expo.app', host: 'x8fj2.on.expo.app', hostType: 'tunnel' },
    ],
    [
      'an exp:// line as the local dev server it names',
      ['Waiting on exp://192.168.1.5:8081'],
      { url: 'http://192.168.1.5:8081', host: '192.168.1.5:8081', hostType: 'lan' },
    ],
    // A route link is not a dev server address, and it has no authority to read one from.
    ['null for a scheme URL with no host', ['Waiting on exp+sampleapp:///--/lab'], null],
  ])(`reads %s`, (_case, lines, advertised) => {
    expect(readDevServerLog(lines)).toEqual({ advertised });
  });
});

describe(resolveDevServerReach, () => {
  const startedAt = '2026-08-25T10:00:00.000Z';
  const lock = { startedAt };
  const captured = (
    lines: string[],
    modifiedAt: number | null = Date.parse(startedAt) + 1000
  ): CapturedDevServerLog => ({ ...readDevServerLog(lines), modifiedAt });

  // An earlier log is where a stale URL comes from: the dev server that is up was started
  // attached, and the log on disk is a detached run that ended.
  it.each([
    [
      'passes the tunnel through for a log this run wrote',
      captured(TUNNELLED_LOG),
      lock,
      expect.objectContaining({
        advertised: expect.objectContaining({ host: TUNNEL_HOST }),
        running: true,
      }),
      true,
    ],
    [
      'refuses a log written before the dev server that is running started',
      captured(TUNNELLED_LOG, Date.parse(startedAt) - 60_000),
      lock,
      expect.objectContaining({ advertised: null, reason: expect.stringContaining('earlier run') }),
      false,
    ],
    [
      'keeps the URL but calls no tunnel current once the dev server is gone',
      captured(TUNNELLED_LOG),
      null,
      expect.objectContaining({
        advertised: expect.objectContaining({ host: TUNNEL_HOST }),
        running: false,
      }),
      false,
    ],
    ['never calls a localhost run a tunnel', captured(LOCAL_LOG), lock, expect.anything(), false],
    [
      'says why an attached dev server has nothing to read',
      null,
      lock,
      {
        advertised: null,
        running: true,
        reason: 'this dev server was started attached, so nothing captured the URL it printed',
      },
      false,
    ],
    [
      'says why a project that never detached has nothing to read',
      null,
      null,
      { advertised: null, running: false, reason: 'this project has no detached dev server log' },
      false,
    ],
  ])(`%s`, (_case, log, lockOrNull, expected, tunnelCurrent) => {
    const reach = resolveDevServerReach(log, lockOrNull);

    expect(reach).toEqual(expected);
    expect(isTunnelCurrent(reach)).toBe(tunnelCurrent);
  });
});

// @ref llp/0021-honest-reports.rfc.md §The rules — S3, and wave 19.
// Where a device reaches the dev server is the manifest's answer, so a manifest that names a
// reachable host wins over a log line that names this machine. A dev server behind a proxy prints
// `Waiting on http://localhost:<port>` while its manifest names the public origin, and a detached
// `--tunnel` log may never name the tunnel host.
describe('resolveDevServerReachAsync', () => {
  const lockUrl = 'http://127.0.0.1:8309';
  const startedAt = '2026-08-27T09:00:00.000Z';

  function mockManifest(origin: string | null): void {
    globalThis.fetch = (async () => {
      if (origin == null) {
        throw new Error('fetch failed');
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ launchAsset: { url: `${origin}/entry.bundle?dev=true` } }),
      };
    }) as unknown as typeof fetch;
  }

  function writeProject(lines: string[] | null): void {
    vol.reset();
    vol.fromJSON({
      [`${projectRoot}/package.json`]: '{}',
      ...(lines ? { [detachedLogPath(projectRoot)]: lines.join('\n') + '\n' } : {}),
    });
    vi.mocked(readDevServerLockAsync).mockResolvedValue(
      lockInfo({ url: lockUrl, port: 8309, pid: 1, startedAt, projectRoot })
    );
  }

  afterEach(() => {
    vol.reset();
  });

  it.each([
    [
      "prefers the manifest's host over a log line that names this machine",
      LOCAL_LOG,
      'https://wave19reload.tuft.host',
      { advertised: { host: 'wave19reload.tuft.host', hostType: 'tunnel' }, running: true },
    ],
    // Replacing a LAN address with `localhost` would hand back a URL a phone cannot use.
    [
      "keeps the log's own reading when the manifest is local too",
      LOCAL_LOG,
      'http://127.0.0.1:8309',
      { advertised: { host: 'localhost:8210' } },
    ],
    [
      'still answers from the manifest when the log named nothing (S3)',
      ['Starting Metro Bundler'],
      'https://chx3ba8-alice-8303.exp.direct',
      { advertised: { host: 'chx3ba8-alice-8303.exp.direct', hostType: 'tunnel' } },
    ],
  ])(`%s`, async (_case, lines, origin, expected) => {
    writeProject(lines);
    mockManifest(origin);

    await expect(resolveDevServerReachAsync(projectRoot)).resolves.toMatchObject(expected);
  });

  // A run that builds has no server yet, so the manifest on its port is of another project.
  it(`takes no tunnel from a manifest while the run builds`, async () => {
    writeProject(['Starting Metro Bundler']);
    vi.mocked(readDevServerLockAsync).mockResolvedValue(
      lockInfo({ url: lockUrl, startedAt, projectRoot, phase: 'building' })
    );
    mockManifest('https://other-app-8081.exp.direct');

    await expect(resolveDevServerReachAsync(projectRoot)).resolves.toMatchObject({
      advertised: null,
    });
  });

  // The log is the dev server's own account of the run, and a second request cannot improve on it.
  it(`keeps a tunnel host the log named, and asks no manifest for it`, async () => {
    writeProject(TUNNELLED_LOG);
    const fetched = vi.fn();
    globalThis.fetch = fetched as unknown as typeof fetch;

    await expect(resolveDevServerReachAsync(projectRoot)).resolves.toMatchObject({
      advertised: { host: TUNNEL_HOST },
    });
    expect(fetched).not.toHaveBeenCalled();
  });

  // @ref llp/0004-smart-start-and-project-state.rfc.md §Status — with no lock, the log
  // may be an earlier run's. Only the running dev server's own manifest confirms its tunnel.
  describe('no lock answers', () => {
    it.each([
      ['names a tunnel', TUNNELLED_LOG],
      ['names this machine', LOCAL_LOG],
      ['is missing', null],
    ])(`takes the manifest's tunnel when the captured log %s`, async (_, lines) => {
      writeProject(lines);
      vi.mocked(readDevServerLockAsync).mockResolvedValue(null);
      mockManifest('https://real-orphan.on.expo.app');

      const reach = await resolveDevServerReachAsync(projectRoot, lockUrl);
      expect(reach.advertised).toMatchObject({
        host: 'real-orphan.on.expo.app',
        hostType: 'tunnel',
      });
      expect(reach.tunnelUnconfirmed).toBeUndefined();
    });

    it(`marks the log's tunnel unconfirmed when the manifest does not name one`, async () => {
      writeProject(TUNNELLED_LOG);
      vi.mocked(readDevServerLockAsync).mockResolvedValue(null);
      mockManifest(null);

      await expect(resolveDevServerReachAsync(projectRoot, lockUrl)).resolves.toMatchObject({
        advertised: { hostType: 'tunnel' },
        tunnelUnconfirmed: true,
      });
    });
  });
});
