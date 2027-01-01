import { probeDevServerLockAsync, readDevRunAsync, type DevServerLockInfo } from '../../devLock';
import { EXIT_OK, EXIT_OUTCOME_FAILED, EXIT_OUTCOME_TIMEOUT } from '../../exitCodes';
import { findPortListenerAsync, findPortListenersAsync, isPortInUseAsync } from '../portListener';
import type { DevStopOptions } from '../resolveStopOptions';
import { PROGRAM_PREFIX } from '../../programName';
import {
  buildFollowUps,
  devStopAsync,
  looksLikeDevServerProcess,
  type DevStopResultJson,
} from '../stopAsync';
import type { MockInstance } from 'vitest';
import { fs, vol } from 'memfs';
import path from 'path';
import { cloudProbe } from '../../device/__tests__/fakeCloudProbe';
import { readCloudBindings } from '../../deviceBinding/cloud';
import { bindingPathFor } from '../../deviceBinding/registry';
import { writeCloudBinding } from '../../deviceBinding/__tests__/fakeCloudBinding';
import { lockInfo, planningInfo } from '../../devLock/__tests__/fakeLock';
import { readDevRunRecord, writeDevRunRecord } from '../../devLock/runRecord';
import { mockPlatform } from '../../utils/__tests__/mockPlatform';
import { printed } from '../../utils/__tests__/printed';

vi.mock('../../devLock', () => {
  const readDevRunAsync = vi.fn(async (_projectRoot: string): Promise<unknown> => null);
  return {
    readDevRunAsync,
    // The address is the project root, and a probe is held when the mocked read answers.
    lockAddressFor: (projectRoot: string) => ({ address: projectRoot }),
    probeDevServerLockAsync: vi.fn(async (address: string) => {
      const info = await readDevRunAsync(address);
      return info ? { status: 'named', info } : { status: 'gone' };
    }),
  };
});
vi.mock('../portListener', () => ({
  findPortListenerAsync: vi.fn(async () => null),
  findPortListenersAsync: vi.fn(async () => []),
  isPortInUseAsync: vi.fn(async () => false),
}));

const projectRoot = '/project';
const lock = lockInfo;

function options(overrides: Partial<DevStopOptions> = {}): DevStopOptions {
  return {
    eas: false,
    port: null,
    signal: 'SIGTERM',
    force: false,
    timeoutMs: 300,
    json: true,
    followups: false,
    ...overrides,
  };
}

/** Answer `/status` as an Expo dev server that names `root`, or refuse the connection. */
function mockPort({ answering, root }: { answering: boolean; root?: string }) {
  globalThis.fetch = (async () => {
    if (!answering) throw new Error('connect ECONNREFUSED');
    return {
      ok: true,
      text: async () => 'packager-status:running',
      headers: new Headers(root ? { 'x-react-native-project-root': encodeURI(root) } : {}),
      body: null,
    };
  }) as unknown as typeof fetch;
}

let originalFetch: typeof fetch | undefined;
let killed: { pid: number; signal: string }[] = [];
let killSpy: MockInstance;

/** The processes that exist on this fake machine; any other pid is gone. */
let livePids = new Set<number>();
/** Whether a signal ends the process it is delivered to. */
let signalKills = true;

beforeEach(() => {
  vi.mocked(probeDevServerLockAsync).mockImplementation(async (address) => {
    const info = await readDevRunAsync(address);
    return info ? { status: 'named', info: info as DevServerLockInfo } : { status: 'gone' };
  });
  mockPlatform('darwin');
  originalFetch = globalThis.fetch;
  killed = [];
  livePids = new Set();
  signalKills = true;
  killSpy = vi.spyOn(process, 'kill').mockImplementation(((
    pid: number,
    signal: string | number
  ) => {
    if (signal === 0) {
      if (!livePids.has(pid)) throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
      return true;
    }
    killed.push({ pid, signal: String(signal) });
    if (signalKills) livePids.delete(pid);
    return true;
  }) as never);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  if (originalFetch) globalThis.fetch = originalFetch;
  killSpy.mockRestore();
});

describe(devStopAsync, () => {
  describe('observations on --port when no stop is authorized', () => {
    beforeEach(() => {
      vi.mocked(readDevRunAsync).mockResolvedValue(null);
      vi.mocked(findPortListenerAsync).mockResolvedValue(null);
      vi.mocked(isPortInUseAsync).mockResolvedValue(false);
      mockPort({ answering: false });
    });

    it.each([
      ...[false, true].map((force) => ({
        name: `a live foreign process, without signalling it (force=${force})`,
        force,
        arrange: () => {
          vi.mocked(findPortListenerAsync).mockResolvedValue({ pid: 777, command: 'nginx' });
          livePids.add(777);
          mockPort({ answering: true });
        },
        code: EXIT_OUTCOME_FAILED,
        report: {
          stopped: false,
          signal: null,
          pid: 777,
          processStillRunning: true,
          portStillAnswering: true,
        },
        notDetail: 'was not started by this CLI',
      })),
      {
        name: "the listener's pid, rather than claiming the port is quiet",
        arrange: () =>
          vi.mocked(findPortListenerAsync).mockResolvedValue({ pid: 63465, command: 'python3' }),
        code: EXIT_OUTCOME_FAILED,
        report: { stopped: false },
        detail: 'pid 63465 (python3) is listening and is not one',
      },
      {
        name: 'a port that cannot be bound as a foreign listener, with no invented process state',
        arrange: () => vi.mocked(isPortInUseAsync).mockResolvedValue(true),
        code: EXIT_OUTCOME_FAILED,
        report: {
          stopped: false,
          reason: 'foreign-dev-server',
          processStillRunning: null,
          portStillAnswering: true,
        },
        detail: 'no Expo dev server answered on port 8195',
        notDetail: 'nothing is listening',
      },
      {
        name: 'nothing running only when the port is free, and a measured free port as quiet',
        arrange: () => {},
        code: EXIT_OK,
        report: {
          stopped: false,
          reason: 'not-running',
          processStillRunning: false,
          portStillAnswering: false,
        },
        detail: 'nothing is listening on port 8195',
      },
    ] as Array<{
      name: string;
      force?: boolean;
      arrange: () => void;
      code: number;
      report: object;
      detail?: string;
      notDetail?: string;
    }>)('reports $name', async ({ force = false, arrange, code, report, detail, notDetail }) => {
      arrange();

      await expect(devStopAsync(projectRoot, options({ port: 8195, force }))).resolves.toBe(code);

      const json = JSON.parse(printed());
      expect(json).toMatchObject(report);
      if (detail) expect(json.detail).toContain(detail);
      if (notDetail) expect(json.detail).not.toContain(notDetail);
      expect(killed).toEqual([]);
    });
  });

  // @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization
  describe('the pid is the evidence, and the port is not', () => {
    function lockThenGone(held = lock()) {
      vi.mocked(readDevRunAsync)
        .mockResolvedValueOnce(held as never)
        .mockResolvedValue(null as never);
      return held;
    }

    it.each([true, false])(
      `should report a signalled pid that is still running as still-running (port answering: %s)`,
      async (answering) => {
        lockThenGone();
        mockPort({ answering });
        livePids.add(4242);
        signalKills = false;

        await expect(
          devStopAsync(projectRoot, options({ timeoutMs: 200, followups: true }))
        ).resolves.toBe(EXIT_OUTCOME_FAILED);
        const report = JSON.parse(printed());
        expect(report).toMatchObject({
          stopped: false,
          processStillRunning: true,
          reason: 'still-running',
          easPlatform: null,
        });
        expect(report.followups).toEqual([]);
        expect(printed(console.error)).toContain('SIGKILL');
      }
    );

    // @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization — on Windows the signal is
    // `taskkill /F`, which skips the holder's own cleanup, so the stop ends the record itself.
    it(`should end the record of the run it stopped through its lock`, async () => {
      const held = lockThenGone();
      mockPort({ answering: false });
      vol.mkdirSync(projectRoot, { recursive: true });
      writeDevRunRecord(projectRoot, { pid: held.pid, port: held.port, serverPid: 9191 });

      await expect(devStopAsync(projectRoot, options())).resolves.toBe(EXIT_OK);

      expect(readDevRunRecord(projectRoot)).toBeNull();
    });

    // The checks are over 127.0.0.1, so a dev server on ::1 and a stranger on 127.0.0.1 share a
    // port and neither sees the other.
    it(`should report it stopped when the process is gone and the port still answers`, async () => {
      lockThenGone();
      mockPort({ answering: true });

      await expect(devStopAsync(projectRoot, options({ timeoutMs: 200 }))).resolves.toBe(EXIT_OK);
      expect(JSON.parse(printed())).toMatchObject({
        stopped: true,
        processStillRunning: false,
        portStillAnswering: true,
        reason: null,
      });
    });

    it(`should say whose listener the port is not, rather than leaving the contradiction`, async () => {
      lockThenGone();
      mockPort({ answering: true });

      await devStopAsync(projectRoot, options({ timeoutMs: 200, json: false, followups: true }));

      expect(printed()).toContain('still answering, by something else');
      expect(printed()).toContain('::1');
      expect(printed()).toContain('npx @expo/agent-cli dev:stop --port 8081');
    });

    // The signal worked, and what did not go away is the project's own lock.
    it(`should not offer SIGKILL when the pid is gone and the lock still answers`, async () => {
      vi.mocked(readDevRunAsync).mockResolvedValue(lock() as never);
      mockPort({ answering: false });

      await expect(devStopAsync(projectRoot, options({ timeoutMs: 200 }))).resolves.toBe(
        EXIT_OUTCOME_FAILED
      );
      expect(JSON.parse(printed())).toMatchObject({
        stopped: false,
        reason: 'still-running',
        processStillRunning: false,
      });
      expect(printed(console.error)).toContain('SIGKILL has nothing left to signal');
      expect(printed(console.error)).not.toContain('which the process cannot decline');
      expect(printed(console.error)).toContain('npx @expo/agent-cli status --json');
    });

    // @ref llp/0004-smart-start-and-project-state.rfc.md §Dev-server lock — a run that plans.
    it.each([
      ['with no --port', null, [4242]],
      ['on the port that the run named', 8195, [4242]],
      ['on another port', 8196, []],
    ])(`should act on a run that has no dev server yet %s`, async (_name, port, signalled) => {
      vi.mocked(readDevRunAsync)
        .mockReset()
        .mockResolvedValue(planningInfo({ namedPort: 8195 }));
      vi.mocked(probeDevServerLockAsync).mockResolvedValue({ status: 'gone' });
      mockPort({ answering: false });
      livePids.add(4242);

      await expect(devStopAsync(projectRoot, options({ port }))).resolves.toBe(EXIT_OK);

      expect(killed.map(({ pid }) => pid)).toEqual(signalled);
      const report = JSON.parse(printed());
      expect(report).toMatchObject(
        signalled.length
          ? { stopped: true, pid: 4242, port: null, url: null, portStillAnswering: false }
          : { stopped: false, detail: expect.stringContaining('with no --port stops it') }
      );
    });

    it(`should not call a silent lock holder or a slow /status a finished dev --eas run`, async () => {
      lockThenGone(lock({ easPlatform: 'ios' }));
      vi.mocked(probeDevServerLockAsync).mockResolvedValue({ status: 'silent' });
      globalThis.fetch = (async () => {
        throw new DOMException('timed out', 'TimeoutError');
      }) as unknown as typeof fetch;
      livePids.add(4242);
      signalKills = false;

      await expect(devStopAsync(projectRoot, options({ timeoutMs: 2_500 }))).resolves.toBe(
        EXIT_OUTCOME_FAILED
      );
      expect(JSON.parse(printed())).toMatchObject({ stopped: false, reason: 'still-running' });
    });

    // @ref llp/0035-one-device-per-worktree.rfc.md §Preserved sessions
    it.each([
      ['at the first read', 'finishing', null],
      ['after the signal', 'serving', 'SIGTERM'],
    ] as const)(
      `should report a dev --eas run whose lock says finishing %s as stopped, without SIGKILL`,
      async (_when, firstPhase, signal) => {
        vi.mocked(readDevRunAsync)
          .mockResolvedValueOnce(lock({ easPlatform: 'android', phase: firstPhase }) as never)
          .mockResolvedValue(lock({ easPlatform: 'android', phase: 'finishing' }) as never);
        mockPort({ answering: false });
        livePids.add(4242);
        signalKills = false;

        await expect(
          devStopAsync(projectRoot, options({ timeoutMs: 60_000, followups: true }))
        ).resolves.toBe(EXIT_OK);

        const report = JSON.parse(printed());
        expect(report).toMatchObject({ stopped: true, signal, processStillRunning: true });
        expect(killed.map((k) => k.signal)).toEqual(signal ? [signal] : []);
        expect(report.waitedMs).toBeLessThan(5_000);
        expect(report.followups.map((f: { command: string }) => f.command)).toEqual([
          `${PROGRAM_PREFIX} dev:stop --eas`,
          `${PROGRAM_PREFIX} dev --android --eas`,
        ]);
      }
    );

    it(`should say the dev --eas run is finishing its session start`, async () => {
      vi.mocked(readDevRunAsync).mockResolvedValue(
        lock({ easPlatform: 'ios', phase: 'finishing' }) as never
      );
      mockPort({ answering: false });
      livePids.add(4242);

      await devStopAsync(projectRoot, options({ json: false, followups: true }));

      expect(printed()).toContain('finishing its EAS session start');
      expect(printed()).not.toContain('SIGKILL');
    });

    // The plan adds `--go` to each Expo Go step, so the lock alone does not say who asked for it.
    it.each([
      ['the last dev asked for it', 'expo-go', true, / --go$/],
      ['nobody asked for it', null, true, /dev --ios$/],
      ['another server ran', 'expo-go', false, /dev --ios$/],
    ])(`suggests --go only when %s`, async (_name, runTarget, expoGo, command) => {
      vol.fromJSON({
        [`${projectRoot}/.expo/agent-cli-last-dev.json`]: JSON.stringify({
          version: 1,
          platform: 'ios',
          port: null,
          buildBackend: null,
          runTarget,
        }),
      });
      lockThenGone(lock({ expoGo }));
      mockPort({ answering: false });

      await devStopAsync(projectRoot, options({ followups: true }));

      expect(JSON.parse(printed()).followups).toEqual([
        expect.objectContaining({ id: 'dev', command: expect.stringMatching(command) }),
      ]);
    });

    it.each(['ios', 'android', 'web'])(`suggests dev on %s after a run there`, async (platform) => {
      const last = { version: 1, platform, port: null, buildBackend: null, runTarget: null };
      vol.fromJSON({ [`${projectRoot}/.expo/agent-cli-last-dev.json`]: JSON.stringify(last) });
      lockThenGone(lock());
      mockPort({ answering: false });

      await devStopAsync(projectRoot, options({ followups: true }));

      expect(JSON.parse(printed()).followups).toMatchObject([
        { id: 'dev', command: `${PROGRAM_PREFIX} dev --${platform}` },
      ]);
    });

    // @ref llp/0021-honest-reports.rfc.md §How they show up
    it(`should signal the lock's pid when --port names the port the lock holds`, async () => {
      lockThenGone(lock({ port: 8190, url: 'http://127.0.0.1:8190' }));
      livePids.add(4242);
      mockPort({ answering: false });

      await expect(devStopAsync(projectRoot, options({ port: 8190 }))).resolves.toBe(EXIT_OK);

      expect(killed).toEqual([{ pid: 4242, signal: 'SIGTERM' }]);
      expect(JSON.parse(printed())).toMatchObject({ stopped: true, port: 8190, lockHeld: true });
    });
  });

  // @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization — the e2e "after a SIGKILL of
  // a foreground dev" proves the stop with no flags; these are the cases e2e cannot set up.
  describe('the dev server a killed run left', () => {
    beforeEach(() => {
      vi.mocked(readDevRunAsync).mockResolvedValue(null as never);
      vi.mocked(findPortListenerAsync).mockResolvedValue({ pid: 9191, command: 'node' });
      vi.mocked(findPortListenersAsync).mockResolvedValue([{ pid: 9191, command: 'node' }]);
      livePids.add(9191);
      vol.mkdirSync(projectRoot, { recursive: true });
      writeDevRunRecord(projectRoot, { pid: 4242, port: 8082, serverPid: 9191 });
      mockPort({ answering: true, root: projectRoot });
    });

    // A dev server another user owns (a run under sudo): it is there, and no signal reaches it.
    it(`should say at once that the signal could not be sent, and not wait`, async () => {
      killSpy.mockImplementation(((pid: number, signal: string | number) => {
        const code = !livePids.has(pid) ? 'ESRCH' : signal === 0 ? null : 'EPERM';
        if (code == null) return true;
        throw Object.assign(new Error(`kill ${code}`), { code });
      }) as never);

      await devStopAsync(projectRoot, options({ timeoutMs: 2000 }));

      const report = JSON.parse(printed());
      expect(report).toMatchObject({
        stopped: false,
        signal: null,
        reason: 'still-running',
        detail: 'SIGTERM could not be sent to 9191: kill EPERM',
      });
      expect(report.waitedMs).toBeLessThan(2000);
      expect(readDevRunRecord(projectRoot)).not.toBeNull();
      expect(printed(console.error)).toContain('How: stop pid 9191 as the user that owns it');
      expect(printed(console.error)).not.toContain('--signal SIGKILL');
    });

    it(`should treat another port as any unlocked port, and refuse it without --force`, async () => {
      await expect(devStopAsync(projectRoot, options({ port: 8081 }))).resolves.toBe(
        EXIT_OUTCOME_FAILED
      );

      expect(killed).toEqual([]);
      expect(JSON.parse(printed())).toMatchObject({
        untracked: false,
        reason: 'foreign-dev-server',
      });
    });
  });

  describe('a dev server this CLI did not start', () => {
    beforeEach(() => {
      vi.mocked(readDevRunAsync).mockResolvedValue(null as never);
      mockPort({ answering: true });
      vi.mocked(findPortListenerAsync).mockResolvedValue({ pid: 777, command: 'node' });
    });

    it(`should stop it with --force, when both proofs agree`, async () => {
      let statusCalls = 0;
      globalThis.fetch = (async () => {
        // Answering while the proof is taken, gone once the signal has landed.
        if (statusCalls++ < 2) {
          return { ok: true, text: async () => 'packager-status:running' };
        }
        throw new Error('connect ECONNREFUSED');
      }) as unknown as typeof fetch;

      await expect(devStopAsync(projectRoot, options({ port: 8081, force: true }))).resolves.toBe(
        EXIT_OK
      );
      expect(killed).toEqual([{ pid: 777, signal: 'SIGTERM' }]);
      expect(JSON.parse(printed())).toMatchObject({ stopped: true, forced: true, reason: null });
    });

    // @ref llp/0004-smart-start-and-project-state.rfc.md §A busy port — a refusal of --force says
    // which of the two proofs did not hold, and never "run it again with --force".
    it.each([
      {
        proof: 'the process does not look like a dev server',
        arrange: () =>
          vi.mocked(findPortListenerAsync).mockResolvedValue({ pid: 777, command: 'nginx' }),
        report: { forceRefusedBy: 'foreign-process' },
        says: 'nginx',
      },
      {
        proof: 'the port does not answer as a dev server',
        arrange: () => {
          globalThis.fetch = (async () => ({
            ok: true,
            text: async () => '<!DOCTYPE html>',
          })) as unknown as typeof fetch;
        },
        report: { forceRefusedBy: 'not-a-dev-server' },
        says: 'packager-status:running',
      },
      {
        proof: 'the machine will not name the process',
        arrange: () => vi.mocked(findPortListenerAsync).mockResolvedValue(null),
        report: {
          forceRefusedBy: 'unnamed-process',
          detail: expect.stringContaining('would not name'),
        },
        says: '',
      },
    ])(
      `should refuse --force when $proof, and name that proof`,
      async ({ arrange, report, says }) => {
        arrange();

        await expect(devStopAsync(projectRoot, options({ port: 8081, force: true }))).resolves.toBe(
          EXIT_OUTCOME_FAILED
        );

        expect(killed).toEqual([]);
        expect(JSON.parse(printed())).toMatchObject(report);
        expect(printed(console.error)).toContain(says);
        expect(printed(console.error)).not.toContain('again with --force');
      }
    );

    it(`should report no refused proof when --force was not passed`, async () => {
      await devStopAsync(projectRoot, options({ port: 8081 }));

      expect(JSON.parse(printed()).forceRefusedBy).toBeNull();
      expect(printed(console.error)).toContain('--force');
    });
  });
});

describe(looksLikeDevServerProcess, () => {
  it.each([
    ['node', true],
    ['/usr/local/bin/node', true],
    ['expo', true],
    ['metro', true],
    ['bun', true],
    ['nginx', false],
    ['Docker', false],
    ['python3', false],
    ['', false],
  ])(`should read %s as a dev server: %s`, (command, expected) => {
    expect(looksLikeDevServerProcess({ pid: 1, command })).toBe(expected);
  });
});

// @ref llp/0027-everything-on-eas.rfc.md §dev:stop
describe('dev:stop --eas', () => {
  const cloud = () =>
    require('../../device/cloudSimulator') as typeof import('../../device/cloudSimulator');
  const eas = () => require('../../device/eas') as typeof import('../../device/eas');

  beforeEach(() => {
    vol.reset();
    vol.fromJSON({ [`${projectRoot}/package.json`]: '{}' });
    vi.spyOn(cloud(), 'probeCloudSessionAsync');
    vi.spyOn(eas(), 'stopEasSessionAsync');
  });

  // @ref llp/0035-one-device-per-worktree.rfc.md §Preserved sessions — a finishing run binds its
  // session when its start returns, so the stop waits for that start; a silent holder still holds.
  describe('beside a finishing run', () => {
    const finishingLock = lock({
      easPlatform: 'ios',
      phase: 'finishing',
      startedAt: new Date(0).toISOString(),
    });

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
      vi.setSystemTime(0);
      livePids.add(4242);
      mockPort({ answering: false });
      vi.mocked(readDevRunAsync).mockResolvedValue(finishingLock as never);
      vi.mocked(cloud().probeCloudSessionAsync).mockResolvedValue(
        cloudProbe.active({ id: 'sess-1', platform: 'ios' })
      );
      vi.mocked(eas().stopEasSessionAsync).mockResolvedValue({ ok: true, reason: null });
    });
    afterEach(() => {
      vi.useRealTimers();
      vi.mocked(readDevRunAsync).mockResolvedValue(null as never);
    });

    it(`waits past a silent holder until the open returns, then stops the session`, async () => {
      vi.mocked(probeDevServerLockAsync).mockImplementation(async () =>
        Date.now() < 30_000
          ? { status: 'silent' }
          : { status: 'named', info: { ...finishingLock, easOpenFinished: true } }
      );

      const code = devStopAsync(projectRoot, options({ eas: true }));
      await vi.advanceTimersByTimeAsync(31_000);

      await expect(code).resolves.toBe(EXIT_OK);
      expect(JSON.parse(printed()).session).toMatchObject({ id: 'sess-1', stopped: true });
    });

    it(`goes on when the run is gone and a run that plans holds the address in silence`, async () => {
      vi.mocked(probeDevServerLockAsync).mockResolvedValue({ status: 'silent' });
      livePids.delete(4242);

      const code = devStopAsync(projectRoot, options({ eas: true }));
      await vi.advanceTimersByTimeAsync(200_000);

      await expect(code).resolves.toBe(EXIT_OK);
      expect(JSON.parse(printed()).session).toMatchObject({ id: 'sess-1', stopped: true });
    });

    it(`exits 22 and stops nothing while the start outlasts the wait`, async () => {
      vi.mocked(probeDevServerLockAsync).mockResolvedValue({
        status: 'named',
        info: finishingLock,
      });

      const code = devStopAsync(projectRoot, options({ eas: true, followups: true }));
      await vi.advanceTimersByTimeAsync(200_000);

      await expect(code).resolves.toBe(EXIT_OUTCOME_TIMEOUT);
      const report = JSON.parse(printed());
      expect(report.session).toMatchObject({ id: null, stopped: false });
      expect(report.followups[0].command).toBe(`${PROGRAM_PREFIX} dev:stop --eas`);
      expect(eas().stopEasSessionAsync).not.toHaveBeenCalled();
    });
  });

  it(`exits 20 when the session would not stop — it is still billing`, async () => {
    vi.mocked(cloud().probeCloudSessionAsync).mockResolvedValue(
      cloudProbe.active({ id: 'sess-1', platform: 'ios' })
    );
    vi.mocked(eas().stopEasSessionAsync).mockResolvedValue({
      ok: false,
      reason: '"npx --yes eas-cli simulator:stop --id sess-1 --non-interactive" exited 1: refused',
    });

    const code = await devStopAsync(projectRoot, options({ eas: true }));

    expect(code).toBe(EXIT_OUTCOME_FAILED);
    expect(JSON.parse(printed()).session).toMatchObject({ id: 'sess-1', stopped: false });
  });

  describe('with a cloud binding on another platform', () => {
    beforeEach(() => {
      vol.reset();
      vol.fromJSON({ [`${projectRoot}/package.json`]: '{}' });
      writeCloudBinding(projectRoot, 'android', 'sess-2');
      vi.mocked(cloud().probeCloudSessionAsync).mockResolvedValue(
        cloudProbe.active({ id: 'sess-1', platform: 'ios' })
      );
      vi.mocked(eas().stopEasSessionAsync).mockImplementation(async (_root, id) =>
        id === 'sess-2' ? { ok: false, reason: 'refused' } : { ok: true, reason: null }
      );
    });

    it(`reports the failed stop as a device row and as the device error`, async () => {
      const code = await devStopAsync(projectRoot, options({ eas: true }));

      expect(code).toBe(EXIT_OUTCOME_FAILED);
      const report = JSON.parse(printed());
      expect(report.session).toEqual({
        id: 'sess-1',
        stopped: true,
        reason: null,
        platform: 'ios',
      });
      expect(report.devices).toEqual([
        {
          backend: 'cloud',
          platform: 'android',
          id: 'sess-2',
          name: 'sess-2',
          released: false,
          shutDown: false,
          reason: 'refused; "npx --yes eas-cli simulator:stop --id sess-2" ends it',
        },
      ]);
      expect(report.deviceError).toBe(
        'refused; "npx --yes eas-cli simulator:stop --id sess-2" ends it'
      );
      expect(readCloudBindings(projectRoot).bindings).toMatchObject([{ device: { id: 'sess-2' } }]);
    });

    it(`prints one line per cloud row`, async () => {
      await devStopAsync(projectRoot, options({ eas: true, json: false }));

      expect(printed()).toContain(
        'Could not release sess-2: refused; "npx --yes eas-cli simulator:stop --id sess-2" ends it'
      );
      expect(printed(console.error)).toBe(
        'refused; "npx --yes eas-cli simulator:stop --id sess-2" ends it'
      );
    });
  });

  it(`plain dev:stop reaps a deleted worktree's session and keeps this worktree's own cloud binding`, async () => {
    const gone = '/gone-worktree';
    vol.reset();
    vol.fromJSON({ [`${projectRoot}/package.json`]: '{}', [`${gone}/package.json`]: '{}' });
    const lease = {
      boundAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    };
    writeCloudBinding(gone, 'ios', 'sess-orphan', lease);
    writeCloudBinding(projectRoot, 'android', 'sess-own', lease);
    require('node:fs').rmSync(gone, { recursive: true });
    vi.mocked(eas().stopEasSessionAsync).mockResolvedValue({ ok: true, reason: null });

    const code = await devStopAsync(projectRoot, options());

    expect(code).toBe(EXIT_OK);
    expect(eas().stopEasSessionAsync).toHaveBeenCalledTimes(1);
    expect(eas().stopEasSessionAsync).toHaveBeenCalledWith(projectRoot, 'sess-orphan');
    expect(readCloudBindings(projectRoot).bindings).toMatchObject([{ device: { id: 'sess-own' } }]);
  });

  it.each([
    [
      'a failed listing',
      cloudProbe.unknown({ reason: 'no Expo account is signed in' }),
      'no Expo account is signed in',
    ],
    ['an unavailable account', cloudProbe.unavailable(), 'not enabled on this account'],
  ])(
    `keeps the reason of %s on session.reason and exits 0 with nothing to stop`,
    async (_name, probe, reason) => {
      vi.mocked(cloud().probeCloudSessionAsync).mockResolvedValue(probe);

      const code = await devStopAsync(projectRoot, options({ eas: true }));

      expect(code).toBe(EXIT_OK);
      const report = JSON.parse(printed());
      expect(report.session).toMatchObject({ id: null, reason: expect.stringContaining(reason) });
      expect(report.deviceError).toBeNull();
    }
  );

  it.each([
    ['a stop that works', { ok: true, reason: null }, EXIT_OK],
    ['a stop that fails', { ok: false, reason: 'getaddrinfo ENOTFOUND' }, EXIT_OUTCOME_FAILED],
  ])(`stops the session of the dotenv when the listing failed: %s`, async (_, stop, expected) => {
    vi.mocked(cloud().probeCloudSessionAsync).mockResolvedValue(
      cloudProbe.unknown({ reason: 'listing failed', sessionId: 'sess-dotenv' })
    );
    vi.mocked(eas().stopEasSessionAsync).mockResolvedValue(stop);

    const code = await devStopAsync(projectRoot, options({ eas: true }));

    expect(code).toBe(expected);
    expect(JSON.parse(printed()).session).toMatchObject({ id: 'sess-dotenv', stopped: stop.ok });
  });

  // A start that EAS did not name leaves only the dotenv, and its session can be up.
  it.each([
    ['names the session of the dotenv before an older binding', 0, {}, ['sess-dotenv', 'sess-old']],
    ['does not name a session that is over by its age', 2 * 60 * 60_000, {}, ['sess-old']],
    ['of `smoke`, for one platform, does not name it', 0, { platform: 'ios' }, ['sess-old']],
  ] as const)(`a plain stop %s`, async (_, ageMs, asked, kept) => {
    writeCloudBinding(projectRoot, 'ios', 'sess-old');
    const file = path.join(projectRoot, '.env.eas-simulator');
    vol.writeFileSync(file, 'EAS_SIMULATOR_SESSION_ID=sess-dotenv\n');
    const writtenAt = new Date(Date.now() - ageMs);
    vol.utimesSync(file, writtenAt, writtenAt);

    await devStopAsync(projectRoot, options({ followups: true, ...asked }));

    const { devices, followups } = JSON.parse(printed());
    expect(devices).toEqual(
      kept.map((id) => expect.objectContaining({ backend: 'cloud', id, released: null }))
    );
    expect(followups).toEqual([
      expect.objectContaining({
        command: 'npx @expo/agent-cli dev:stop --eas',
        why: expect.stringContaining(kept[0]!),
      }),
    ]);
  });

  it(`exits 0 when every bound session stopped though the listing failed`, async () => {
    writeCloudBinding(projectRoot, 'android', 'sess-2');
    vi.mocked(cloud().probeCloudSessionAsync).mockResolvedValue(
      cloudProbe.unknown({ reason: 'listing failed' })
    );
    vi.mocked(eas().stopEasSessionAsync).mockResolvedValue({ ok: true, reason: null });

    const code = await devStopAsync(projectRoot, options({ eas: true }));

    expect(code).toBe(EXIT_OK);
    const report = JSON.parse(printed());
    expect(report.devices).toMatchObject([{ id: 'sess-2', released: true }]);
    expect(report.session.reason).toBe('listing failed');
  });

  it.each([
    ['lists', cloudProbe.active({ id: 'sess-2', platform: 'android' })],
    ['does not list', cloudProbe.none({ reason: 'x' })],
  ])(
    `reports a stopped session that EAS %s as kept when the lock is busy`,
    async (_name, probe) => {
      writeCloudBinding(projectRoot, 'android', 'sess-2');
      vi.mocked(cloud().probeCloudSessionAsync).mockResolvedValue(probe);
      vi.mocked(eas().stopEasSessionAsync).mockResolvedValue({ ok: true, reason: null });
      const registry =
        require('../../deviceBinding/registry') as typeof import('../../deviceBinding/registry');
      const locked = vi
        .spyOn(registry, 'withRegistryLockAsync')
        .mockRejectedValue(new Error('lock wait timed out'));
      const code = await devStopAsync(projectRoot, options({ eas: true, followups: true })).finally(
        () => locked.mockRestore()
      );

      expect(code).toBe(EXIT_OUTCOME_FAILED);
      const report = JSON.parse(printed());
      expect(report.devices).toMatchObject([
        { id: 'sess-2', released: null, shutDown: true, reason: 'lock wait timed out' },
      ]);
      expect(report.followups.map((f: { why: string }) => f.why).join('\n')).toContain('sess-2');
      expect(readCloudBindings(projectRoot).bindings).toMatchObject([{ device: { id: 'sess-2' } }]);
    }
  );

  it(`names a session that did not stop before a record that cannot be read`, async () => {
    fs.mkdirSync(bindingPathFor(projectRoot, 'ios', 'cloud'), { recursive: true });
    writeCloudBinding(projectRoot, 'android', 'sess-2');
    vi.mocked(cloud().probeCloudSessionAsync).mockResolvedValue(cloudProbe.none({ reason: 'x' }));
    vi.mocked(eas().stopEasSessionAsync).mockResolvedValue({ ok: false, reason: 'refused' });

    await devStopAsync(projectRoot, options({ eas: true }));

    expect(JSON.parse(printed()).deviceError).toMatch(/^refused; .* --id sess-2"/);
  });

  it(`names an unreadable cloud binding file`, async () => {
    vol.reset();
    vol.fromJSON({ [`${projectRoot}/package.json`]: '{}' });
    const file = bindingPathFor(projectRoot, 'android', 'cloud');
    require('node:fs').mkdirSync(require('node:path').dirname(file), { recursive: true });
    require('node:fs').writeFileSync(file, 'garbage');
    vi.mocked(cloud().probeCloudSessionAsync).mockResolvedValue(cloudProbe.none({ reason: 'x' }));

    await devStopAsync(projectRoot, options({ eas: true }));

    const { deviceError } = JSON.parse(printed());
    expect(deviceError).toContain(`The binding file ${file} does not parse`);
    expect(deviceError).toContain(`How: run "rm -f '${file}'"`);
  });
});

// @ref llp/0035-one-device-per-worktree.rfc.md §Session cleanup
describe(buildFollowUps, () => {
  const result = (overrides: Partial<DevStopResultJson>): DevStopResultJson => ({
    stopped: true,
    pid: 1234,
    port: 8081,
    url: 'http://127.0.0.1:8081',
    lockHeld: true,
    signal: 'SIGTERM',
    forced: false,
    forceRefusedBy: null,
    processStillRunning: false,
    portStillAnswering: false,
    easPlatform: null,
    reason: null,
    detail: null,
    untracked: false,
    waitedMs: 0,
    followups: [],
    simulators: null,
    ...overrides,
  });
  const cloud = (released: boolean | null) => ({
    backend: 'cloud' as const,
    platform: 'android' as const,
    id: 'sess-1',
    name: 'sess-1',
    released,
    shutDown: false,
    reason: null,
  });

  it.each<[string, Partial<DevStopResultJson>, string[], string | null | undefined, boolean?]>([
    [
      'a kept cloud session, on its platform',
      { devices: [cloud(null)] },
      ['stop-session', 'dev'],
      '--android --eas',
    ],
    [
      'a kept session whose platform is not known, beside one with a platform',
      { devices: [{ ...cloud(null), platform: null }, cloud(null)] },
      ['stop-session', 'dev'],
      '--android --eas',
    ],
    ['a released cloud session', { devices: [cloud(true)] }, ['dev'], '--android --eas'],
    [
      'nothing running and a kept cloud session',
      { stopped: false, reason: 'not-running', devices: [cloud(null)] },
      ['stop-session'],
      null,
    ],
    [
      "a failed stop of the probe's session",
      { devices: [], session: { id: 'A', stopped: false, reason: 'x', platform: null } },
      ['stop-session', 'dev'],
      undefined,
    ],
    [
      'no session on record',
      { devices: [], session: { id: null, stopped: false, reason: 'unknown', platform: null } },
      ['dev'],
      undefined,
    ],
    [
      "the probe's session stopped, on its platform",
      { devices: [], session: { id: 'A', stopped: true, reason: null, platform: 'android' } },
      ['dev'],
      '--android --eas',
    ],
    [
      'nothing running and this run stopped the session',
      {
        stopped: false,
        reason: 'not-running',
        devices: [],
        session: { id: 's', stopped: true, reason: null, platform: 'ios' },
      },
      ['dev'],
      '--ios --eas',
    ],
    ['a live pid of a run with no EAS platform', { processStillRunning: true }, ['dev'], undefined],
    [
      'a finishing dev --eas process, on its EAS platform',
      { processStillRunning: true, easPlatform: 'android' },
      ['stop-session', 'dev'],
      '--android --eas',
      true,
    ],
    [
      'a finishing dev --eas process when dev:stop --eas already ran',
      {
        processStillRunning: true,
        easPlatform: 'ios',
        session: { id: 'sess-1', stopped: true, reason: null, platform: 'ios' },
      },
      ['dev'],
      undefined,
      true,
    ],
  ])('names the follow-ups after %s', (_name, input, ids, platformFlag, finishing) => {
    const followups = buildFollowUps(result(input), finishing);

    expect(followups.map((f) => f.id)).toEqual(ids);
    if (finishing && ids[0] === 'stop-session') expect(followups[0]!.why).toContain('pid 1234');
    if (platformFlag !== undefined) {
      expect(followups.find((f) => f.id === 'dev')?.command ?? null).toBe(
        platformFlag && `${PROGRAM_PREFIX} dev ${platformFlag}`
      );
    }
  });

  it(`does not say the dev server is stopped when no dev-server lock answered`, () => {
    const followups = buildFollowUps(
      result({
        stopped: false,
        reason: 'not-running',
        devices: [],
        session: { id: 's', stopped: true, reason: null, platform: 'ios' },
      })
    );

    expect(followups.find((f) => f.id === 'dev')?.why).toBe(
      'The EAS session is stopped, and no dev-server lock answered for this project. This starts a dev server and a session again when the app is needed.'
    );
  });

  it.each<[string, Partial<DevStopResultJson>, string]>([
    [
      'a cloud session whose stop failed',
      { devices: [{ ...cloud(false), reason: 'refused\nHow: retry' }] },
      'The stop of EAS Simulator session sess-1 failed: refused. If it still runs, it bills until this ends it.',
    ],
    [
      "the probe's session whose stop failed",
      { session: { id: 'A', stopped: false, reason: 'refused', platform: 'ios' } },
      'The stop of EAS Simulator session A failed: refused. If it still runs, it bills until this ends it.',
    ],
    [
      'a kept cloud session',
      { devices: [cloud(null)] },
      'EAS Simulator session sess-1 is recorded for this worktree and was not checked. If it still runs, it bills until this ends it.',
    ],
  ])(`says why the session needs a stop after %s`, (_name, input, why) => {
    const followups = buildFollowUps(result(input));

    expect(followups.map((f) => f.id)).toEqual(['stop-session', 'dev']);
    expect(followups[0]!.why).toBe(why);
  });
});
