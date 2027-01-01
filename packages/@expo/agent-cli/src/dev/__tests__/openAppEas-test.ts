// @ref llp/0027-everything-on-eas.rfc.md §The open is a session
import fs from 'fs';
import * as Log from '../../log';
import {
  AGENT_DEVICE_VERSION,
  probeCloudSessionAsync,
  readCloudSessionIdSync,
} from '../../device/cloudSimulator';
import { cloudProbe } from '../../device/__tests__/fakeCloudProbe';
import { acquireCloudBindingAsync } from '../../deviceBinding/cloud';
import { writeCloudBinding } from '../../deviceBinding/__tests__/fakeCloudBinding';
import { bindingPathFor, readBindingFile, registryDirectory } from '../../deviceBinding/registry';
import { openRouteAsync } from '../../navigate/openRoute';
import { probeDevServerAsync } from '../../runtime/devServer';
import { resolveRouteUrlAsync } from '../../navigate/routeResolution';
import { resolveEasCli } from '../../utils/easCli';
import { ensureGitExcludedAsync } from '../../utils/gitExclude';
import { spawnCaptureAsync } from '../../utils/spawnCapture';
import { fetchAdvertisedUrlAsync } from '../advertisedUrl';
import { lookUpEasSimulatorBuildAsync } from '../../plan/easBuildLookup';
import {
  buildLatestSimulatorBuildArgs,
  easRunLifecycle,
  findLatestSimulatorBuildIdAsync,
  openAppOnEasAsync,
  otherPlatformRefusalAsync,
  type OpenAppOnEasOptions,
} from '../openAppEas';
import { ensureEasSessionAsync } from '../easSession';
import { buildSessionStartArgs } from '../easSessionStart';
import { stopEasSessionAsync } from '../../device/eas';

vi.mock('../../log');
vi.mock('../events', () => ({ event: vi.fn(), debugEvent: vi.fn() }));
vi.mock('../advertisedUrl', () => ({ fetchAdvertisedUrlAsync: vi.fn() }));
vi.mock('../../device/cloudSimulator', async () => {
  const actual = await vi.importActual<typeof import('../../device/cloudSimulator')>(
    '../../device/cloudSimulator'
  );
  return {
    ...actual,
    probeCloudSessionAsync: vi.fn(),
    readCloudSessionIdSync: vi.fn(actual.readCloudSessionIdSync),
  };
});
vi.mock('../../deviceBinding/cloud', async () => {
  const actual = await vi.importActual<typeof import('../../deviceBinding/cloud')>(
    '../../deviceBinding/cloud'
  );
  return {
    ...actual,
    acquireCloudBindingAsync: vi.fn(actual.acquireCloudBindingAsync),
  };
});
vi.mock('../../navigate/openRoute', () => ({ openRouteAsync: vi.fn() }));
vi.mock('../../runtime/devServer', () => ({ probeDevServerAsync: vi.fn() }));
vi.mock('../../navigate/routeResolution', () => ({ resolveRouteUrlAsync: vi.fn() }));
vi.mock('../../utils/easCli', async () => {
  const actual = await vi.importActual<typeof import('../../utils/easCli')>('../../utils/easCli');
  return { ...actual, resolveEasCli: vi.fn() };
});
vi.mock('../../utils/spawnCapture', () => ({ spawnCaptureAsync: vi.fn() }));
vi.mock('../../plan/easBuildLookup', () => ({ lookUpEasSimulatorBuildAsync: vi.fn() }));
vi.mock('../../utils/gitExclude', () => ({
  ensureGitExcludedAsync: vi.fn(async () => ({ result: 'skipped' })),
}));

const projectRoot = '/project/my-app';
const DEV_SERVER = 'http://127.0.0.1:8081';
const STARTED = '11111111-2222-3333-4444-555555555555';
const EAS_CLI = {
  command: '/usr/bin/npx',
  prefixArgs: ['--yes', 'eas-cli'],
  source: 'npx --yes eas-cli',
} as any;
const OPTIONS = {
  platform: 'ios',
  expoGo: true,
  devServerUrl: DEV_SERVER,
  buildId: null,
  keepSession: true,
} as const;

const open = (options: Partial<OpenAppOnEasOptions> = {}) =>
  openAppOnEasAsync(projectRoot, { ...OPTIONS, ...options });

const spawned = (stdout: string, result: { stderr?: string; exitCode?: number } = {}) =>
  ({ stdout, stderr: '', exitCode: 0, spawnError: null, ...result }) as any;

/** Stands for the name that the list was asked for. */
const ASKED_NAME = '<asked name>';

/** The list that EAS prints for the name of a start. */
const listOf = (...sessions: { id: string; status?: string; name?: string }[]) =>
  spawned(
    JSON.stringify({
      sessions: sessions.map(({ id, status = 'IN_PROGRESS', name = ASKED_NAME }) => ({
        id,
        status,
        name,
        platform: 'IOS',
        type: 'agent-device',
        deviceRunSessionUrl: `https://expo.dev/accounts/e2e/projects/app/simulator-sessions/${id}`,
      })),
      pageInfo: { hasNextPage: false },
    })
  );

const askedName = (args: string[]) => args[args.indexOf('--name') + 1]!;
const answerList = (list: any, args: string[]) => ({
  ...list,
  stdout: list.stdout.replaceAll(ASKED_NAME, askedName(args)),
});

/** Answers a start and the list of its session, and every other command with an empty success. */
function mockStart({
  start = spawned(''),
  list = listOf({ id: STARTED }),
  stop = spawned(''),
}: { start?: unknown; list?: any; stop?: unknown } = {}) {
  vi.mocked(spawnCaptureAsync).mockImplementation((async (_command: string, args: string[]) => {
    if (args.includes('simulator')) return start;
    if (args.includes('simulator:list')) return answerList(list, args);
    return args.includes('simulator:stop') ? stop : spawned('');
  }) as any);
}

const stopCalls = () =>
  vi.mocked(spawnCaptureAsync).mock.calls.filter(([, args]) => args.includes('simulator:stop'));

/** Runs `work` with a clock that jumps, so that its pauses take no real time. */
async function passTimeAsync<T>(work: Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  let settled = false;
  const settle = () => (settled = true);
  work.then(settle, settle);
  try {
    while (!settled) {
      await vi.advanceTimersByTimeAsync(1_000);
      await new Promise((resolve) => setImmediate(resolve));
    }
    return await work;
  } finally {
    vi.useRealTimers();
  }
}

function mockTunnel(host: string | null) {
  vi.mocked(fetchAdvertisedUrlAsync).mockResolvedValue(
    host ? { url: `https://${host}`, host, hostType: 'tunnel' } : null
  );
}

function mockActiveSession() {
  vi.mocked(probeCloudSessionAsync).mockResolvedValue(
    cloudProbe.active({ id: 'sess-up', platform: 'ios' })
  );
}

beforeEach(() => {
  fs.rmSync(registryDirectory(), { recursive: true, force: true });
  vi.mocked(resolveEasCli).mockReturnValue(EAS_CLI);
  mockTunnel('abc.tunnel.example');
  vi.mocked(resolveRouteUrlAsync).mockResolvedValue({
    connect: [
      { target: 'expo-go', url: 'exp://abc.tunnel.example', label: 'Expo Go' },
      {
        target: 'dev-build',
        url: 'myapp://?__expo_url=https%3A%2F%2Fabc.tunnel.example',
        label: 'the development build',
      },
    ],
    resolution: 'tunnel',
  } as any);
  vi.mocked(probeCloudSessionAsync).mockResolvedValue(cloudProbe.none());
  vi.mocked(openRouteAsync).mockResolvedValue({ exitCode: 0, command: 'x' } as any);
  mockStart();
});

afterEach(() => {
  vi.resetAllMocks();
});

describe(buildSessionStartArgs, () => {
  it(`names Expo Go and the URL to open, on the eas simulator command`, () => {
    expect(
      buildSessionStartArgs({
        platform: 'ios',
        app: { expoGo: true },
        openUrl: 'exp://abc.tunnel.example',
        name: 'my-app — agent-cli dev',
      })
    ).toEqual([
      'simulator',
      '--platform',
      'ios',
      '--type',
      'agent-device',
      '--package-version',
      AGENT_DEVICE_VERSION,
      '--expo-go',
      '--open-url',
      'exp://abc.tunnel.example',
      '--non-interactive',
      '--name',
      'my-app — agent-cli dev',
      '--max-idle-time-minutes',
      '30',
    ]);
  });
});

describe(buildLatestSimulatorBuildArgs, () => {
  it(`asks for the newest finished build of the simulator profile`, () => {
    expect(buildLatestSimulatorBuildArgs('ios')).toEqual([
      'build:list',
      '--platform',
      'ios',
      '--build-profile',
      'development-simulator',
      '--status',
      'finished',
      '--limit',
      '1',
      '--json',
      '--non-interactive',
    ]);
  });
});

describe(findLatestSimulatorBuildIdAsync, () => {
  it(`answers null for an empty list, a refusal, or no CLI`, async () => {
    vi.mocked(spawnCaptureAsync).mockResolvedValue(spawned('[]'));
    await expect(findLatestSimulatorBuildIdAsync(projectRoot, 'ios', EAS_CLI)).resolves.toBeNull();
    vi.mocked(spawnCaptureAsync).mockResolvedValue(spawned('', { stderr: 'refused', exitCode: 1 }));
    await expect(findLatestSimulatorBuildIdAsync(projectRoot, 'ios', EAS_CLI)).resolves.toBeNull();
    await expect(findLatestSimulatorBuildIdAsync(projectRoot, 'ios', null)).resolves.toBeNull();
  });
});

describe('the target ids read before a reused open', () => {
  const reused = { expoGo: false, readStaleTargets: true } as const;
  const target = (id: string) => ({ id }) as any;
  const unreachable = { reachable: false, targets: [], reason: 'refused' };

  beforeEach(() => {
    mockActiveSession();
  });

  it(`reads them after the tunnel wait and right before the open`, async () => {
    const order: string[] = [];
    vi.mocked(fetchAdvertisedUrlAsync).mockImplementation(async () => {
      order.push('tunnel');
      return { url: 'https://abc.tunnel.example', host: 'abc.tunnel.example', hostType: 'tunnel' };
    });
    vi.mocked(probeDevServerAsync).mockImplementation(async () => {
      order.push('probe');
      return { reachable: true, targets: [target('old')] };
    });
    vi.mocked(openRouteAsync).mockImplementation(async () => {
      order.push('open');
      return { exitCode: 0, command: 'x' } as any;
    });

    expect(await open(reused)).toMatchObject({ opened: true, targetsBeforeOpen: ['old'] });
    expect(order.slice(-2)).toEqual(['probe', 'open']);
  });

  it(`asks again after an unreachable read, and never takes it for an empty list`, async () => {
    vi.mocked(probeDevServerAsync)
      .mockResolvedValueOnce(unreachable)
      .mockResolvedValueOnce(unreachable)
      .mockResolvedValue({ reachable: true, targets: [target('old')] });

    expect(await open(reused)).toMatchObject({ opened: true, targetsBeforeOpen: ['old'] });
  });

  it(`does not open the app when no read ever reached the dev server`, async () => {
    vi.mocked(probeDevServerAsync).mockResolvedValue(unreachable);

    const report = await open(reused);

    expect(report).toMatchObject({ opened: false, targetsBeforeOpen: null });
    expect(report.reason).toContain('debugger targets');
    expect(openRouteAsync).not.toHaveBeenCalled();
  });

  it.each([
    ['neither reads nor refuses without readStaleTargets', { readStaleTargets: false }],
    ['reads none for Expo Go, whose open keeps its target', { expoGo: true }],
  ])(`%s`, async (_case, options) => {
    vi.mocked(probeDevServerAsync).mockResolvedValue(unreachable);

    expect(await open({ ...reused, ...options })).toMatchObject({
      opened: true,
      targetsBeforeOpen: null,
    });
    expect(probeDevServerAsync).not.toHaveBeenCalled();
  });
});

describe(openAppOnEasAsync, () => {
  it(`refuses to start a session for a development build it cannot name, and says how to build one`, async () => {
    const report = await open({ expoGo: false });

    expect(report.opened).toBe(false);
    expect(report.reason).toContain(
      'npx --yes eas-cli build --platform ios --profile development-simulator'
    );
    expect(lookUpEasSimulatorBuildAsync).toHaveBeenCalledTimes(1);
    expect(spawnCaptureAsync).not.toHaveBeenCalled();
  });

  it(`looks up the build of a development build with no id only when it starts a session`, async () => {
    vi.mocked(lookUpEasSimulatorBuildAsync).mockResolvedValue({
      id: 'found-build',
      profile: 'development-simulator',
    });

    await open({ platform: 'android', expoGo: false, fingerprintCache: false });

    expect(lookUpEasSimulatorBuildAsync).toHaveBeenCalledWith(projectRoot, 'android', {
      fingerprintCache: false,
    });
    const args = vi.mocked(spawnCaptureAsync).mock.calls[0]![1];
    expect(args[args.indexOf('--build-id') + 1]).toBe('found-build');
    expect(args).not.toContain('--expo-go');
  });

  it.each([
    ['a named build', { expoGo: false, buildId: 'build-1' }, false],
    ['Expo Go', { expoGo: true }, false],
    ['a reused session', { expoGo: false }, true],
  ] as const)(`looks up no build for %s`, async (_case, app, active) => {
    if (active) mockActiveSession();

    await open(app);

    expect(lookUpEasSimulatorBuildAsync).not.toHaveBeenCalled();
  });

  // ENG-29348: the session's own open left an Android development build on the launcher home screen.
  it.each([
    [
      'an Android development build',
      { platform: 'android', expoGo: false, buildId: 'build-1' },
      true,
    ],
    ['an iOS development build', { platform: 'ios', expoGo: false, buildId: 'build-1' }, false],
    ['Expo Go on Android', { platform: 'android', expoGo: true }, false],
  ] as const)(
    `after it starts a session for %s, sends the launcher URL only for an Android development build`,
    async (_case, app, sends) => {
      const report = await open(app);

      expect(report).toMatchObject({ opened: true, started: true, sessionId: STARTED });
      expect(vi.mocked(openRouteAsync).mock.calls.map(([, options]) => options.route)).toEqual(
        sends ? ['myapp://?__expo_url=https%3A%2F%2Fabc.tunnel.example'] : []
      );
    }
  );

  // The lock can name a server of the other app, so the open says which app it is for.
  it.each([true, false])(`names the app that it opens: Expo Go %s`, async (expoGo) => {
    await open({ expoGo, buildId: expoGo ? null : 'build-1' });

    const names = expect.objectContaining({ opensExpoGo: expoGo });
    expect(resolveRouteUrlAsync).toHaveBeenCalledWith(projectRoot, names);

    mockActiveSession();
    await open({ expoGo });
    expect(openRouteAsync).toHaveBeenCalledWith(projectRoot, names);
  });

  it.each([
    ['has no connection URL', [], 'no URL to point the development build at this dev server'],
    ...['http://127.0.0.1:8081', 'http://192.168.1.2:8081', 'https://old.tunnel.example'].map(
      (origin) => [
        `points at ${origin} instead of the current tunnel`,
        [{ target: 'dev-build', url: `myapp://?__expo_url=${encodeURIComponent(origin)}` }],
        'does not point at the current tunnel',
      ]
    ),
  ])(`opens nothing when a reused development build %s`, async (_case, connect, reason) => {
    mockActiveSession();
    vi.mocked(resolveRouteUrlAsync).mockResolvedValue({ connect, resolution: 'scheme' } as any);

    const report = await open({ expoGo: false });

    expect(report).toMatchObject({ opened: false, sessionId: 'sess-up', started: false });
    expect(report.reason).toContain(reason);
    expect(report.reason).not.toContain('retry');
    expect(openRouteAsync).not.toHaveBeenCalled();
    expect(spawnCaptureAsync).not.toHaveBeenCalled();
  });

  // The wait is injected: the real one is two minutes, which no e2e run can afford.
  // The session is looked for before the wait: one that is up is found and kept, so it stays bound.
  it.each([
    {
      name: 'a session that is up',
      probe: cloudProbe.active({ id: 'sess-up', platform: 'ios' }),
      sessionId: 'sess-up',
    },
    { name: 'no session', probe: cloudProbe.none(), sessionId: null },
  ])(
    'gives up when the dev server advertises no tunnel inside the wait ($name)',
    async ({ probe, sessionId }) => {
      vi.mocked(probeCloudSessionAsync).mockResolvedValue(probe);
      mockTunnel(null);

      const report = await open({ waits: { tunnelMs: 1 } });

      expect(report).toMatchObject({ opened: false, started: false, sessionId });
      expect(report.reason).toContain('advertised no tunnel host');
      expect(probeCloudSessionAsync).toHaveBeenCalled();
      expect(openRouteAsync).not.toHaveBeenCalled();
      expect(spawnCaptureAsync).not.toHaveBeenCalled();
    }
  );

  it.each([
    [
      'stops quietly when the dev server is gone before the tunnel came up',
      () => mockTunnel(null),
      { stillWanted: () => false },
      'dev server stopped',
    ],
    [
      'says when no eas can be run at all',
      () => vi.mocked(resolveEasCli).mockReturnValue(null),
      {},
      'no package runner',
    ],
    [
      'says which command the session refused, and with which exit code',
      () => {
        mockActiveSession();
        vi.mocked(openRouteAsync).mockResolvedValue({ exitCode: 5, command: 'eas open' } as any);
      },
      {},
      'the session refused the deep link ("eas open" exited 5)',
    ],
  ])(`%s`, async (_case, arrange, options, reason) => {
    arrange();

    expect(await open(options)).toMatchObject({
      opened: false,
      reason: expect.stringContaining(reason),
    });
  });
});

describe('the session half on its own', () => {
  it(`says no session can be stopped when no eas can be run`, async () => {
    await expect(stopEasSessionAsync(projectRoot, 'sess-1', null)).resolves.toMatchObject({
      ok: false,
    });
  });

  it(`ends its own session when a concurrent start in this worktree owns the dotenv`, async () => {
    const root = '/project/race-app';
    fs.mkdirSync(root, { recursive: true });
    vi.mocked(spawnCaptureAsync).mockImplementation((async (_command: string, args: string[]) => {
      if (args.includes('simulator')) {
        await acquireCloudBindingAsync(root, { platform: 'ios', id: 'A', origin: 'started' });
        fs.writeFileSync(`${root}/.env.eas-simulator`, 'EAS_SIMULATOR_SESSION_ID=A\n');
      }
      return args.includes('simulator:list') ? answerList(listOf({ id: 'B' }), args) : spawned('');
    }) as any);
    const report = await ensureEasSessionAsync(root, OPTIONS);
    expect(report).toMatchObject({ ok: false, sessionId: null, started: false });
    expect(report.reason).toContain('session A');
    expect(readBindingFile(bindingPathFor(root, 'ios', 'cloud'))).toMatchObject({
      binding: { device: { id: 'A' } },
    });
    expect(stopCalls()).not.toHaveLength(0);
  });

  // @ref llp/0035-one-device-per-worktree.rfc.md §Session binding — a session no binding records belongs to no run
  describe('a session this run started and could not record', () => {
    beforeEach(() => {
      vi.mocked(acquireCloudBindingAsync).mockRejectedValue(new Error('lock wait timed out'));
    });

    it(`stops it when no binding in this worktree records it`, async () => {
      const report = await ensureEasSessionAsync(projectRoot, OPTIONS);
      expect(stopCalls()).toHaveLength(1);
      expect(stopCalls()[0]![1]).toEqual(
        expect.arrayContaining(['simulator:stop', '--id', STARTED])
      );
      expect(report).toMatchObject({ ok: false, started: false, sessionId: null });
      expect(report.reason).toContain('stopped it');
    });

    it(`keeps it started, and names the stop, when the stop fails`, async () => {
      mockStart({ stop: spawned('', { stderr: 'boom', exitCode: 1 }) });
      const report = await ensureEasSessionAsync(projectRoot, OPTIONS);
      expect(report).toMatchObject({ ok: false, started: true, sessionId: STARTED });
      expect(report.reason).toContain(`simulator:stop --id ${STARTED}`);
    });

    it(`keeps it when another run in this worktree bound it before the stop`, async () => {
      vi.mocked(acquireCloudBindingAsync).mockImplementation(async () => {
        writeCloudBinding(projectRoot, 'ios', STARTED, { origin: 'dotenv' });
        throw new Error('lock wait timed out');
      });
      const report = await ensureEasSessionAsync(projectRoot, OPTIONS);
      expect(stopCalls()).toHaveLength(0);
      expect(report).toMatchObject({ ok: false, started: false, sessionId: STARTED });
      expect(report.reason).toContain('another run in this worktree recorded it, so it stays');
      expect(report.reason).not.toContain('simulator:stop');
    });
  });

  // @ref llp/0035-one-device-per-worktree.rfc.md §Session start
  describe('which session a start created', () => {
    const TIMED_OUT = spawned('', { stderr: 'Timed out after 600s', exitCode: 1 });
    const UNREADABLE = spawned('', { stderr: 'fetch failed', exitCode: 1 });
    const bound = () =>
      readBindingFile(bindingPathFor(projectRoot, 'ios', 'cloud')).kind === 'binding';

    it.each([
      ['a start that worked', {}, { ok: true, sessionId: STARTED, started: true }, null],
      [
        'a failed start that left its session up',
        { start: TIMED_OUT },
        { ok: false, sessionId: STARTED, started: true, leftUp: true },
        /Timed out after 600s.*simulator:stop --id 1111/,
      ],
      [
        'a failed start that left its session in the queue',
        { start: TIMED_OUT, list: listOf({ id: STARTED, status: 'QUEUED' }) },
        { ok: false, sessionId: STARTED, started: true, leftUp: false },
        /Timed out after 600s.*simulator:stop --id 1111/,
      ],
      [
        'a failed start whose session EAS stopped',
        { start: TIMED_OUT, list: listOf({ id: STARTED, status: 'STOPPED' }) },
        { ok: false, sessionId: null, started: false },
        /Timed out after 600s$/,
      ],
      [
        'a start that failed before it created a session',
        { start: TIMED_OUT, list: listOf() },
        { ok: false, sessionId: null, started: false },
        /Timed out after 600s$/,
      ],
      [
        'a start that failed, and the session of a start with a longer name',
        { start: TIMED_OUT, list: listOf({ id: 'other', name: `${ASKED_NAME}0` }) },
        { ok: false, sessionId: null, started: false },
        /Timed out after 600s$/,
      ],
      [
        'a failed start, and a list that cannot be read',
        { start: TIMED_OUT, list: UNREADABLE },
        { ok: false, sessionId: null, started: true },
        /Timed out after 600s.*simulator:list --name 'my-app — agent-cli dev [0-9a-f]{8}'" shows it.*simulator:stop --id <id>" stops it/,
      ],
      [
        'a start that worked, and a list that cannot be read',
        { list: UNREADABLE },
        { ok: false, sessionId: null, started: true },
        /EAS did not name it.*simulator:list --name 'my-app.*simulator:stop --id <id>" stops it/,
      ],
      [
        'a start that worked, and a list that stays empty',
        { list: listOf() },
        { ok: false, sessionId: null, started: true },
        /EAS did not name it.*simulator:list --name 'my-app.*simulator:stop --id <id>" stops it/,
      ],
      [
        'a session that ended before the run recorded it',
        { list: listOf({ id: STARTED, status: 'STOPPED' }) },
        { ok: false, sessionId: null, started: false },
        /ended before it was recorded; nothing is bound$/,
      ],
    ])('reports %s', async (_case, answers, report, reason) => {
      mockStart(answers);
      const session = await passTimeAsync(ensureEasSessionAsync(projectRoot, OPTIONS));

      expect(session).toMatchObject(report);
      expect(session.reason ?? '').toMatch(reason ?? /^$/);
      expect(bound()).toBe(report.sessionId != null);
      // The start can leave a token in this file, bound or not.
      expect(ensureGitExcludedAsync).toHaveBeenCalledWith(projectRoot, '.env.eas-simulator');
    });

    it('asks for the name of the start, until EAS lists the session', async () => {
      const answers = [UNREADABLE, listOf(), UNREADABLE, listOf({ id: STARTED })];
      vi.mocked(spawnCaptureAsync).mockImplementation((async (_command: string, args: string[]) => {
        if (!args.includes('simulator:list')) return spawned('');
        return answerList(answers.shift(), args);
      }) as any);

      const session = await passTimeAsync(ensureEasSessionAsync(projectRoot, OPTIONS));
      expect(session).toMatchObject({
        ok: true,
        sessionId: STARTED,
        sessionUrl: expect.stringContaining(STARTED),
      });
      const names = vi.mocked(spawnCaptureAsync).mock.calls.map(([, args]) => askedName(args));
      expect(names).toHaveLength(5);
      expect(new Set(names).size).toBe(1);
    });
  });
});

// @ref llp/0035-one-device-per-worktree.rfc.md §Preserved sessions
// `finished` feeds `easOpenFinished` on the dev lock, which a detached `--wait-ready` re-run reads;
// a foreground run waits for the open itself, so no e2e run hangs when `finished` never settles.
describe(easRunLifecycle, () => {
  it.each([
    { name: 'an open that bound a session', open: true, failed: false },
    { name: 'an open that failed', open: true, failed: true },
    { name: 'no open', open: false, failed: false },
  ])(`settles finished only after an open: $name`, async ({ open, failed }) => {
    if (failed) vi.mocked(resolveEasCli).mockReturnValue(null);
    const eas = easRunLifecycle(projectRoot, { platform: 'ios', expoGo: true, keepSession: true });
    let settled = false;
    void eas.finished.then(() => (settled = true));

    if (open) eas.open({ devServerUrl: DEV_SERVER, stillWanted: () => true, buildId: null });
    await eas.finishAsync();
    await new Promise((resolve) => setImmediate(resolve));

    expect(settled).toBe(open);
    expect(vi.mocked(Log.warn).mock.calls.length).toBe(failed ? 1 : 0);
    const progress = vi.mocked(Log.progress).mock.calls.map(([line]) => String(line));
    expect(progress.some((line) => line.startsWith('Finishing EAS session work'))).toBe(open);
  });
});

// @ref llp/0035-one-device-per-worktree.rfc.md §Session start
describe('the end of a run whose session EAS did not name', () => {
  const NO_ANSWER = spawned('', { exitCode: 1, stderr: 'fetch failed' });
  const WORKED = { start: spawned(''), keepSession: false };
  const FAILED = {
    start: spawned('', { exitCode: 1, stderr: 'fetch failed' }),
    keepSession: false,
  };
  const ENDED = listOf({ id: STARTED, status: 'STOPPED' });

  it.each([
    ['stops the session when EAS names it now', WORKED, listOf({ id: STARTED }), 1, 0],
    ['stops nothing when the session is over now', WORKED, ENDED, 0, 0],
    ['says that it can be up when EAS has no answer', WORKED, NO_ANSWER, 0, 1],
    ['says that it can be up when the list has no such session', WORKED, listOf(), 0, 1],
    ['says nothing when a failed start created no session', FAILED, listOf(), 0, 0],
    [
      'says that it can be up in a detached run',
      { ...WORKED, keepSession: true },
      listOf({ id: STARTED }),
      0,
      1,
    ],
  ])('%s', async (_case, { start, keepSession }, listAtEnd, stops, warnings) => {
    mockStart({ start, list: NO_ANSWER });
    const eas = easRunLifecycle(projectRoot, { platform: 'ios', expoGo: true, keepSession });
    // The dev server is gone when the start returns, so the open itself reports nothing.
    const stillWanted = () => vi.mocked(spawnCaptureAsync).mock.calls.length === 0;
    eas.open({ devServerUrl: DEV_SERVER, stillWanted, buildId: null });
    await passTimeAsync(eas.finished);
    mockStart({ list: listAtEnd });

    await eas.finishAsync();

    expect(stopCalls()).toHaveLength(stops);
    expect(vi.mocked(Log.warn).mock.calls.flat()).toEqual(
      Array(warnings).fill(
        expect.stringMatching(/simulator:list --name .*simulator:stop --id <id>/)
      )
    );
  });
});

// @ref llp/0035-one-device-per-worktree.rfc.md §One session per worktree
describe(otherPlatformRefusalAsync, () => {
  const BESIDE_METRO = { devServerRunning: true };

  it.each([
    ['this worktree has no binding and no dotenv', false, null],
    ['the only binding and the dotenv are on the asked platform', true, 'a1'],
  ])(`asks nothing when %s`, async (_case, binding, dotenvId) => {
    if (binding) writeCloudBinding(projectRoot, 'android', 'a1');
    vi.mocked(readCloudSessionIdSync).mockReturnValue(dotenvId);
    await expect(
      otherPlatformRefusalAsync(projectRoot, 'android', BESIDE_METRO)
    ).resolves.toBeNull();
    expect(probeCloudSessionAsync).not.toHaveBeenCalled();
  });

  it(`names a session that reports no platform, as the open refuses it`, async () => {
    vi.mocked(readCloudSessionIdSync).mockReturnValue('x1');
    vi.mocked(probeCloudSessionAsync).mockResolvedValue(cloudProbe.active({ id: 'x1' }));
    await expect(
      otherPlatformRefusalAsync(projectRoot, 'android', BESIDE_METRO)
    ).resolves.toMatchObject({
      data: { sessionId: 'x1', platform: null },
    });

    const report = await open({ platform: 'android' });
    expect(report.refusal).toMatchObject({
      code: 'CLOUD_SIMULATOR_PLATFORM_MISMATCH',
      data: { sessionId: 'x1', platform: null },
    });
    expect(report.refusal!.message).toContain('did not report its platform');
  });

  it(`leaves the answer to the child when discovery is unsure`, async () => {
    writeCloudBinding(projectRoot, 'ios', 'i1', { expiresAt: '2999-01-01T00:00:00.000Z' });
    vi.mocked(readCloudSessionIdSync).mockReturnValue(null);
    vi.mocked(probeCloudSessionAsync).mockResolvedValue(cloudProbe.unknown());
    await expect(
      otherPlatformRefusalAsync(projectRoot, 'android', BESIDE_METRO)
    ).resolves.toBeNull();
  });
});
