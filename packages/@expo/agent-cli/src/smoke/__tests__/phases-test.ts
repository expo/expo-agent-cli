// @ref llp/0005-runtime-loop-tools.rfc.md §The smoke gate
// @ref llp/0010-agent-conventions.rfc.md §Exit codes
//
// The core of the outcome table, the environment the run brings, and the exit codes. The other
// `phases*-test.ts` files hold the rest, one topic each.

import { RELOAD_REFUSAL_MS } from '../../runtime/appLoaded';
import { READ_EVERY_TARGET } from '../../runtime/targetSelection';
import type { SmokeDeps } from '../contract';
import { runSmokePhasesAsync, smokeExitCode } from '../phases';
import { SMOKE_ALWAYS_PHASE_IDS } from '../types';
import {
  options,
  discovery,
  bundle,
  deps,
  device,
  bootableDevice,
  nothingAttaches,
  startableDevServer,
  NOTHING_ATTACHED,
  BOOTED,
  reasonOf,
  statusOf,
  statuses,
  steppingClock,
} from './phasesFixtures';

const unreachable = { discoverDevServer: async () => discovery({ reachable: false }) };

describe(runSmokePhasesAsync, () => {
  it(`passes a healthy app, with every phase answered`, async () => {
    const run = await runSmokePhasesAsync(deps(), options());

    expect(run.outcome).toBe('passed');
    expect(run.phases.map((phase) => [phase.id, phase.status])).toEqual([
      ['dev-server', 'ok'],
      ['bundler-ready', 'ok'],
      ['bundle', 'ok'],
      ['app', 'ok'],
      ['reload', 'ok'],
      ['route', 'skipped'],
      ['runtime', 'ok'],
      ['errors', 'ok'],
      ['screenshot', 'ok'],
    ]);
    expect(run.screenshot.ok).toBe(true);
    expect(run.durationMs).toBeGreaterThan(0);
  });

  it('fails with the native record when the app dies before the debugger attaches', async () => {
    const crash = {
      source: 'native-crash',
      isError: true,
      message: 'SIGABRT',
      timestamp: 100,
    } as const;
    const run = await runSmokePhasesAsync(
      deps({
        ...nothingAttaches,
        readNativeCrashes: async () => ({ records: [crash], check: null }),
      }),
      options()
    );

    expect(smokeExitCode(run.outcome)).toBe(20);
    expect(run.errors).toEqual([crash]);
    expect(statusOf(run, 'errors')).toBe('failed');
  });

  it.each([
    ['dev.expo.replacement', 'first'],
    ['dev.expo.app', 'second'],
  ])('keeps the error window scoped to %s on acquisition %s', async (appId, boundAt) => {
    const probe = {
      appId: 'dev.expo.app',
      scope: { ...READ_EVERY_TARGET, boundAt: 'first' },
      answeredAt: 100,
    };
    const window = { appId, scope: { ...READ_EVERY_TARGET, boundAt } };
    const run = await runSmokePhasesAsync(
      deps({
        evaluate: async () => ({ ok: true, unsupported: false, reason: null, observation: probe }),
        collectErrors: async () => ({ ok: true, records: [], reason: null, observation: window }),
      }),
      options()
    );
    expect(run.observation).toEqual(window);
  });

  it.each([
    [undefined, 200, 200],
    [100, 200, 200],
    [100, undefined, 100],
  ])(
    'keeps the latest debugger reply for the same app (%s, %s)',
    async (probeAt, windowAt, expected) => {
      const selection = { appId: 'dev.expo.app', scope: READ_EVERY_TARGET };
      const run = await runSmokePhasesAsync(
        deps({
          evaluate: async () => ({
            ok: probeAt != null,
            unsupported: false,
            reason: null,
            observation: { ...selection, answeredAt: probeAt },
          }),
          collectErrors: async () => ({
            ok: true,
            records: [],
            reason: null,
            observation: { ...selection, answeredAt: windowAt },
          }),
          now: steppingClock(RELOAD_REFUSAL_MS),
        }),
        options({ reload: false })
      );
      expect(run.observation?.answeredAt).toBe(expected);
    }
  );

  it('keeps the JavaScript failure reason when the native scan also finds a crash', async () => {
    let scanMs = 0;
    const run = await runSmokePhasesAsync(
      deps({
        collectErrors: async () => ({
          ok: true,
          records: [
            { source: 'exception', isError: true, timestamp: 90, message: 'JavaScript failed' },
          ],
          reason: null,
        }),
        evaluate: async () => ({
          observation: { appId: 'dev.expo.app', scope: READ_EVERY_TARGET, answeredAt: 0 },
          ok: true,
          unsupported: false,
          reason: null,
        }),
        now: () => scanMs,
        readNativeCrashes: async ({ observation }) => {
          expect(observation).toMatchObject({ appId: 'dev.expo.app', answeredAt: 0 });
          scanMs += 15;
          return {
            check: {
              platform: 'ios',
              deviceId: 'SIM',
              appId: 'dev.expo.app',
              checkedAt: 'now',
              since: 'start',
              status: 'read',
              note: '',
            },
            records: [
              { source: 'native-crash', isError: true, timestamp: 100, message: 'SIGABRT' },
            ],
          };
        },
      }),
      options()
    );

    expect(reasonOf(run, 'errors')).toContain('JavaScript failed');
    expect(reasonOf(run, 'errors')).toContain('1 native crash report');
    expect(run.phases.find((phase) => phase.id === 'errors')?.ms).toBe(15);
  });

  it.each<[string, Partial<SmokeDeps>]>([
    ['no dev server', unreachable],
    ['a broken bundle', { checkEntryBundle: async () => bundle({ outcome: 'broken' }) }],
    ['no app', nothingAttaches],
  ])(
    `reports every phase once, in order, with a reason for each it skipped, after %s`,
    async (_, overrides) => {
      const run = await runSmokePhasesAsync(deps(overrides), options());

      expect(run.phases.map((phase) => phase.id)).toEqual(SMOKE_ALWAYS_PHASE_IDS);
      for (const phase of run.phases.filter((entry) => entry.status === 'skipped')) {
        expect(phase.reason).toEqual(expect.stringMatching(/\S/));
      }
    }
  );

  it(`fails when it could not start a dev server, says why, and stops what it spawned`, async () => {
    const stopDevServer = vi.fn(async () => ({ ok: true, target: null, reason: null }));
    const run = await runSmokePhasesAsync(
      deps({
        ...unreachable,
        startDevServer: async () => ({
          ok: false,
          started: true,
          devServerUrl: 'http://127.0.0.1:8081',
          reason: 'port 8081 is taken',
        }),
        stopDevServer,
      }),
      options({ bootstrap: true })
    );

    expect(run.outcome).toBe('failed');
    expect(statusOf(run, 'start-dev-server')).toBe('failed');
    expect(reasonOf(run, 'start-dev-server')).toContain('port 8081 is taken');
    expect(run.started).toBe(false);
    expect(run.environment.devServer).toBe('failed');
    expect(stopDevServer).toHaveBeenCalled();
  });

  // @ref llp/0005-runtime-loop-tools.rfc.md §The run brings its own environment
  // Start what is missing, stop only what this run started, and leave what was already there.
  describe('the environment this run brings', () => {
    /** No dev server and no device; an app attaches once the run has booted one. */
    function bareMachine(boot?: SmokeDeps['bootDevice']): Partial<SmokeDeps> {
      const machine = bootableDevice(boot);
      return {
        ...startableDevServer(),
        ...machine,
        waitForAppConnection: async () => ({
          ...NOTHING_ATTACHED,
          appsConnected: (await machine.probeDevice()).deviceId ? 1 : 0,
          timedOut: false,
        }),
      };
    }
    const started = (overrides: object = {}) => ({
      startDevServer: async () => ({
        ok: true,
        started: true,
        devServerUrl: 'http://127.0.0.1:8081',
        reason: null,
        ...overrides,
      }),
    });

    // A start that followed another run's lock leaves that run to the command that started it.
    it.each([
      [true, true, 'started', ['dev-server']],
      [false, false, 'reused', ['device']],
      [false, true, 'reused', ['device', 'dev-server']],
    ] as const)(
      'a start whose child holds the lock (%s) and that spawned one (%s) reports the dev server %s, and stops only its own',
      async (holds, spawned, disposition, cleanup) => {
        const stopDevServer = vi.fn(deps().stopDevServer);
        const run = await runSmokePhasesAsync(
          deps({ ...bareMachine(), ...started({ started: holds, spawned }), stopDevServer }),
          options({ bootstrap: true })
        );

        expect(statusOf(run, 'start-dev-server')).toBe('ok');
        expect(run.environment.devServer).toBe(disposition);
        expect(run.started).toBe(holds);
        expect(run.environment.device).toBe('booted');
        expect(stopDevServer).toHaveBeenCalledTimes(spawned ? 1 : 0);
        expect(run.environment.cleanup.map((entry) => entry.resource)).toEqual(cleanup);
      }
    );

    it.each([
      ['started', {}],
      ['reused', { discoverDevServer: async () => discovery() }],
    ] as const)(
      'names the device it bound and its release, after a %s dev server',
      async (_, server) => {
        const released = {
          backend: 'local-ios' as const,
          platform: 'ios' as const,
          id: 'SIM-BOOTED',
          name: 'agent-cli 0000',
          released: true,
          shutDown: true,
          reason: null,
        };
        const release = async () => ({
          ok: true,
          target: 'SIM-BOOTED',
          reason: null,
          devices: [released],
        });
        const run = await runSmokePhasesAsync(
          deps({
            ...bareMachine(async () => ({
              ...BOOTED,
              bound: { name: 'agent-cli 0000', action: 'created' as const },
            })),
            ...server,
            stopDevServer: release,
            releaseDevice: release,
          }),
          options({ bootstrap: true })
        );

        expect(run.environment.boundDevice).toEqual({
          id: 'SIM-BOOTED',
          name: 'agent-cli 0000',
          action: 'created',
          released: true,
          shutDown: true,
        });
      }
    );

    const emulator = {
      backend: 'local-android' as const,
      platform: 'android' as const,
      id: 'emulator-5556',
      name: 'emulator-5556',
    };
    const spawnedEmulator = {
      id: 'emulator-5556',
      name: 'emulator-5556',
      action: 'spawned',
    } as const;
    const KEPT = "Devices were kept because this worktree's dev server is still running.";
    it.each([
      [
        'the release dev:stop did',
        spawnedEmulator,
        [{ ...emulator, released: true, shutDown: true, reason: null }],
        { released: true, shutDown: true },
        [
          { resource: 'dev-server', target: 'http://127.0.0.1:8081', ok: true },
          { resource: 'device', target: 'emulator-5556', ok: true },
        ],
      ],
      [
        'a device dev:stop kept, as a cleanup row that is not ok',
        spawnedEmulator,
        [{ ...emulator, released: null, shutDown: false, reason: KEPT }],
        { released: null, shutDown: false },
        [{ resource: 'dev-server' }, { resource: 'device', ok: false, reason: KEPT }],
      ],
      [
        'keeps a device that was bound and up before the run',
        { id: 'SIM-UP', name: 'agent-cli f5ce27a6', action: 'existing' },
        undefined,
        { released: null, shutDown: false },
        [{ resource: 'dev-server' }],
      ],
    ] as const)(
      'names the device its started dev server bound, and %s',
      async (_, bound, devices, release, cleanup) => {
        const bootDevice = vi.fn();
        const run = await runSmokePhasesAsync(
          deps({
            ...bareMachine(),
            ...device(bound.id),
            bootDevice,
            ...started({ bound }),
            stopDevServer: async () => ({
              ok: true,
              target: 'http://127.0.0.1:8081',
              reason: null,
              devices: devices && [...devices],
            }),
          }),
          options({ bootstrap: true, platform: 'android' })
        );

        expect(bootDevice).not.toHaveBeenCalled();
        expect(run.environment.device).toBe('reused');
        expect(run.environment.boundDevice).toEqual({ ...bound, ...release });
        expect(run.environment.cleanup).toEqual(
          cleanup.map((entry) => expect.objectContaining(entry))
        );
      }
    );

    it.each([
      ['the device its started dev server bound, which the run releases', true, false],
      ['a device this run did not bind', false, true],
    ] as const)(
      `says it left the app it installed on %s only when the device stays`,
      async (_, bound, left) => {
        const run = await runSmokePhasesAsync(
          deps({
            ...bareMachine(),
            ...device('emulator-5556', 'local-android'),
            ...started({ bound: bound ? spawnedEmulator : undefined }),
            installNeededOnDevice: async () => true,
          }),
          options({ bootstrap: true, platform: 'android' })
        );

        const install = reasonOf(run, 'install-app');
        expect(install).toContain('installed the app on emulator-5556');
        expect(install?.includes('left it there')).toBe(left);
      }
    );

    it('releases its own boot after a reused server, without stopping that server', async () => {
      const releaseDevice = vi.fn(deps().releaseDevice);
      const stopDevServer = vi.fn();
      const run = await runSmokePhasesAsync(
        deps({
          ...bareMachine(),
          discoverDevServer: async () => discovery(),
          releaseDevice,
          stopDevServer,
        }),
        options({ bootstrap: true })
      );

      expect(releaseDevice).toHaveBeenCalledTimes(1);
      expect(stopDevServer).not.toHaveBeenCalled();
      expect(run.environment.cleanup.map((entry) => entry.resource)).toEqual(['device']);
    });

    // A caller verifying the dev server they started must not have one started for them.
    it(`starts, boots and releases nothing with --no-start`, async () => {
      const untouched = {
        startDevServer: vi.fn(),
        bootDevice: vi.fn(),
        releaseDevice: vi.fn(),
        stopDevServer: vi.fn(),
      };
      const run = await runSmokePhasesAsync(
        deps({ ...bareMachine(), ...untouched }),
        options({ bootstrap: false })
      );

      expect(run.outcome).toBe('failed');
      expect(statusOf(run, 'dev-server')).toBe('failed');
      for (const fake of Object.values(untouched)) {
        expect(fake).not.toHaveBeenCalled();
      }
      expect(run.environment).toMatchObject({ devServer: 'absent', device: 'absent', cleanup: [] });
    });

    // A row for a step nothing needed would read as a step that was owed and not done.
    it(`leaves a dev server and a device it found, cleans nothing up, and reports no act`, async () => {
      const stopDevServer = vi.fn();
      const run = await runSmokePhasesAsync(deps({ stopDevServer }), options({ bootstrap: true }));

      expect(run.environment.devServer).toBe('reused');
      expect(run.environment.device).toBe('reused');
      expect(stopDevServer).not.toHaveBeenCalled();
      expect(run.environment.cleanup).toEqual([]);
      expect(statuses(run)).not.toHaveProperty('start-dev-server');
      expect(statuses(run)).not.toHaveProperty('boot-device');
      expect(statuses(run)).not.toHaveProperty('install-app');
    });

    it.each([
      ['the device it found', 'SIM-1', { action: 'existing', released: null, shutDown: false }],
      ['no device for a binding of another device', 'SIM-OTHER', null],
    ] as const)(`names this worktree's binding when it reuses %s`, async (_, id, expected) => {
      const run = await runSmokePhasesAsync(
        deps({ readBoundDevice: () => ({ id, name: 'dogfood-explicit' }) }),
        options({ bootstrap: true })
      );

      expect(run.environment.device).toBe('reused');
      expect(run.environment.boundDevice).toEqual(
        expected && { id, name: 'dogfood-explicit', ...expected }
      );
      expect(run.environment.cleanup).toEqual([]);
    });

    // An attached app on a phone this machine cannot see is still the app to read.
    it(`boots nothing when an app is already attached`, async () => {
      const bootDevice = vi.fn();
      const run = await runSmokePhasesAsync(
        deps({ ...device(null), bootDevice }),
        options({ bootstrap: true })
      );

      expect(bootDevice).not.toHaveBeenCalled();
      expect(run.environment.device).toBe('absent');
      expect(statusOf(run, 'boot-device')).toBeUndefined();
    });

    // @ref llp/0035-one-device-per-worktree.rfc.md §Lifecycle smoke — a bound simulator stays.
    it.each([
      [
        'a bound simulator',
        {
          ...BOOTED,
          deviceId: 'SIM-BOUND',
          choice: 'agent-cli 0000',
          bound: { name: 'agent-cli 0000', action: 'created' },
        },
        'booted SIM-BOUND for this run because agent-cli 0000',
      ],
      [
        'an emulator instance',
        { ...BOOTED, deviceId: 'emulator-5554', backend: 'local-android', choice: 'Pixel_9' },
        'booted emulator-5554 for this run because Pixel_9',
      ],
    ] as const)(`says why it chose %s, and keeps it`, async (_, booted, reason) => {
      const run = await runSmokePhasesAsync(
        deps({
          ...bareMachine(async () => booted),
          installNeededOnDevice: async (_deviceId, _backend, createdByBoot) => createdByBoot,
        }),
        options({ bootstrap: true })
      );

      expect(run.environment.device).toBe('booted');
      expect(run.environment.deviceChoice).toBe(booted.choice);
      expect(reasonOf(run, 'boot-device')).toBe(reason);
      expect(run.environment.cleanup.map((entry) => entry.resource)).toEqual(['dev-server']);
      // A created simulator has no app, so the install follows the boot.
      expect(statusOf(run, 'install-app')).toBe('bound' in booted ? 'ok' : undefined);
    });

    it(`fails the boot phase when the device would not come up, and skips what needed it`, async () => {
      const run = await runSmokePhasesAsync(
        deps(
          bareMachine(async () => ({
            ok: false,
            deviceId: null,
            backend: null,
            reason: 'no iOS runtime is installed',
          }))
        ),
        options({ bootstrap: true })
      );

      expect(run.outcome).toBe('failed');
      expect(run.environment.device).toBe('failed');
      expect(statuses(run)).toMatchObject({
        'boot-device': 'failed',
        app: 'skipped',
        route: 'skipped',
        runtime: 'skipped',
        errors: 'skipped',
        screenshot: 'skipped',
      });
      expect(run.environment.cleanup.map((entry) => entry.resource)).toEqual(['dev-server']);
    });

    // A leaked dev server is the caller's problem the moment they run anything else.
    it(`reports a cleanup that failed, and keeps the verdict about the app`, async () => {
      const run = await runSmokePhasesAsync(
        deps({
          ...bareMachine(),
          stopDevServer: async () => ({
            ok: false,
            target: 'http://127.0.0.1:8081',
            reason: 'SIGTERM was sent to 4242 and it was still running',
          }),
        }),
        options({ bootstrap: true })
      );

      expect(run.outcome).toBe('passed');
      expect(run.environment.cleanup).toContainEqual(
        expect.objectContaining({
          resource: 'dev-server',
          ok: false,
          reason: expect.stringContaining('still running'),
        })
      );
    });
  });
});

// After `20` the next action is to fix something, and after `22` it is to look again.
describe(smokeExitCode, () => {
  it.each([
    ['passed', 0],
    ['failed', 20],
    ['inconclusive', 22],
  ] as const)(`answers %s with %i`, (outcome, code) => {
    expect(smokeExitCode(outcome)).toBe(code);
  });
});
