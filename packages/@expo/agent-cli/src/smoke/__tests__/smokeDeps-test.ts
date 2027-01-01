// @ref llp/0035-one-device-per-worktree.rfc.md §Lifecycle smoke
import { vol } from 'memfs';

import * as Log from '../../log';

import {
  acquireDeviceAsync,
  deviceIdOf,
  deviceNameOf,
  releaseWorktreeDevicesAsync,
} from '../../deviceBinding';
import {
  androidBindingFor,
  bindingFor,
  seedIosBinding,
} from '../../deviceBinding/__tests__/fakeTools';
import { bindingPathFor, readBindingFile } from '../../deviceBinding/registry';
import { probeCloudSessionAsync } from '../../device/cloudSimulator';
import { cloudProbe } from '../../device/__tests__/fakeCloudProbe';
import { lookUpEasSimulatorBuildAsync } from '../../plan/easBuildLookup';
import { PROGRAM_PREFIX } from '../../programName';
import { makeDeviceInventory, makeTarget } from '../../runtime/__tests__/targetSelectionFixtures';
import {
  resolveScopeAsync,
  resolveTargetSelectionAsync,
} from '../../runtime/resolveTargetSelection';
import {
  classifyTargets,
  describeSkippedApps,
  type TargetSelection,
} from '../../runtime/targetSelection';
import { resolveEasCli } from '../../utils/easCli';
import { spawnCaptureAsync } from '../../utils/spawnCapture';
import { ensureGitExcludedAsync } from '../../utils/gitExclude';
import { resolveNativeSmokeOptions as resolveSmokeOptions } from './nativeOptions';
import { CdpRuntimeErrorCollector } from '../../runtime/runtimeErrorCollector';
import { deviceBoundByStart } from '../deps/startArgs';
import { buildSmokeDeps, cleanupLeft } from '../smokeAsync';
import type { SmokeEnvironmentJson } from '../types';
import type { CdpTarget } from '../../runtime/cdpClient';
import { makeErrorWindow } from '../../runtime/__tests__/errorWindowFixture';
import { mockPlatform } from '../../utils/__tests__/mockPlatform';

vi.mock('../../log');
vi.mock('../../deviceBinding', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../deviceBinding')>()),
  acquireDeviceAsync: vi.fn(),
  releaseWorktreeDevicesAsync: vi.fn(async () => []),
}));

vi.mock('../../device/cloudSimulator', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../device/cloudSimulator')>()),
  probeCloudSessionAsync: vi.fn(),
}));
vi.mock('../../plan/easBuildLookup', () => ({ lookUpEasSimulatorBuildAsync: vi.fn() }));
vi.mock('../../dev/advertisedUrl', () => ({ fetchAdvertisedUrlAsync: vi.fn() }));
vi.mock('../../utils/easCli', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/easCli')>()),
  resolveEasCli: vi.fn(),
}));
vi.mock('../../utils/spawnCapture', () => ({ spawnCaptureAsync: vi.fn() }));
vi.mock('../../utils/gitExclude', () => ({ ensureGitExcludedAsync: vi.fn() }));
vi.mock('../../runtime/runtimeErrorCollector', async () => ({
  ...(await vi.importActual('../../runtime/runtimeErrorCollector')),
  CdpRuntimeErrorCollector: vi.fn(),
}));
vi.mock('../../runtime/resolveTargetSelection', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../runtime/resolveTargetSelection')>();
  return {
    ...actual,
    resolveScopeAsync: vi.fn(actual.resolveScopeAsync),
    resolveTargetSelectionAsync: vi.fn(actual.resolveTargetSelectionAsync),
  };
});

const projectRoot = '/project';

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vol.reset();
});

function serveTargets(targets: () => unknown, symbolicated?: unknown) {
  vi.stubGlobal('fetch', async (url: string) =>
    symbolicated && String(url).endsWith('/symbolicate')
      ? { ok: true, status: 200, json: async () => symbolicated }
      : { ok: true, json: async () => targets() }
  );
}

function simctlLists(simulators: object[]) {
  vi.mocked(spawnCaptureAsync).mockResolvedValue({
    stdout: JSON.stringify({ devices: { 'iOS-26-0': simulators } }),
    stderr: '',
    exitCode: 0,
  });
}

describe('bootDevice', () => {
  const spawned = { kind: 'spawned', avd: 'Pixel_9', port: 5556, emulatorPid: 4242 } as const;
  it.each([
    [
      'ios',
      {
        backend: 'local-ios',
        platform: 'ios',
        udid: 'SIM-1',
        name: 'agent-cli 0000',
        origin: 'created',
      },
      'created',
      {
        deviceId: 'SIM-1',
        backend: 'local-ios',
        choice: 'agent-cli 0000',
        bound: { name: 'agent-cli 0000', action: 'created' },
      },
    ],
    [
      'android',
      { backend: 'local-android', platform: 'android', serial: 'emulator-5556', origin: spawned },
      'spawned',
      { deviceId: 'emulator-5556', backend: 'local-android', choice: 'Pixel_9' },
    ],
    [
      'android',
      {
        backend: 'local-android',
        platform: 'android',
        serial: 'R58N123',
        origin: { kind: 'explicit' },
      },
      'reused',
      { deviceId: 'R58N123', choice: null },
    ],
  ] as const)(
    `binds this worktree's %s device and boots nothing itself`,
    async (platform, device, action, expected) => {
      vi.mocked(acquireDeviceAsync).mockResolvedValue({
        device,
        justBooted: true,
        action,
      } as never);

      const result = await buildSmokeDeps(
        projectRoot,
        resolveSmokeOptions([`--${platform}`])
      ).bootDevice();

      expect(acquireDeviceAsync).toHaveBeenCalledWith(projectRoot, platform);
      expect(result).toMatchObject({ ok: true, reason: null, ...expected });
    }
  );

  it(`reports the registry's refusal as a boot that failed`, async () => {
    vi.mocked(acquireDeviceAsync).mockRejectedValue(
      Object.assign(new Error('No iOS runtime with an iPhone is installed.\nHow: install one.'), {
        code: 'DEVICE_UNAVAILABLE',
      })
    );

    const result = await buildSmokeDeps(projectRoot, resolveSmokeOptions(['--ios'])).bootDevice();

    expect(result).toMatchObject({
      ok: false,
      deviceId: null,
      reason: 'No iOS runtime with an iPhone is installed. How: install one.',
    });
  });

  it(`binds nothing under AGENT_CLI_NO_DEVICE and says so`, async () => {
    vi.stubEnv('AGENT_CLI_NO_DEVICE', '1');
    const result = await buildSmokeDeps(
      projectRoot,
      resolveSmokeOptions(['--android'])
    ).bootDevice();

    expect(acquireDeviceAsync).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: false, reason: expect.stringContaining('android') });
  });
});

it('smoke releases only its acquired platform and binding', async () => {
  const binding = androidBindingFor(projectRoot, 'emulator-5554', { kind: 'explicit' });
  vi.mocked(acquireDeviceAsync).mockResolvedValue({
    binding,
    device: binding.device,
    action: 'reused',
    justBooted: false,
  });
  vi.mocked(releaseWorktreeDevicesAsync).mockResolvedValue([]);
  const deps = buildSmokeDeps(projectRoot, resolveSmokeOptions(['--android']));
  await deps.bootDevice();
  await deps.releaseDevice();
  expect(releaseWorktreeDevicesAsync).toHaveBeenCalledWith(projectRoot, {
    platform: 'android',
    expected: binding,
  });
});

describe(deviceBoundByStart, () => {
  const old = bindingFor(projectRoot, 'SIM-OLD');
  const created = bindingFor(projectRoot, 'SIM-NEW', { name: 'agent-cli 0000' });
  const spawned = androidBindingFor(projectRoot, 'emulator-5556', {
    kind: 'spawned',
    avd: 'Pixel_9',
    port: 5556,
    emulatorPid: 4242,
  });
  it.each([
    ['created', null, created, false],
    ['reused', old, old, false],
    ['spawned', null, spawned, false],
    // Live and up before the start.
    ['existing', old, old, true],
  ] as const)(
    'reads a %s device from the binding the detached dev wrote',
    (action, before, after, upBefore) => {
      expect(deviceBoundByStart(before, after, upBefore)).toEqual({
        id: deviceIdOf(after.device),
        name: deviceNameOf(after.device),
        action,
      });
    }
  );

  it('reads no device when the start left no binding', () => {
    expect(deviceBoundByStart(old, null, false)).toBeUndefined();
  });
});

describe(cleanupLeft, () => {
  const device = {
    id: 'SIM-1',
    name: 'agent-cli 0000',
    action: 'created',
    shutDown: true,
  } as const;
  const serverRow = {
    resource: 'dev-server',
    target: 'http://127.0.0.1:8081',
    ok: true,
    reason: null,
    ms: 1,
  } as const;
  const deviceRow = { resource: 'device', target: 'SIM-1', ok: true, reason: null, ms: 1 } as const;
  it.each<[string, Partial<SmokeEnvironmentJson>, ReturnType<typeof cleanupLeft>]>([
    [
      'a reused dev server and a released device',
      { boundDevice: { ...device, released: true }, cleanup: [deviceRow] },
      { serverStopped: false, deviceReleased: true, sessionEnded: false },
    ],
    [
      'a dev server this run stopped',
      { devServer: 'started', boundDevice: { ...device, released: true }, cleanup: [serverRow] },
      { serverStopped: true, deviceReleased: true, sessionEnded: false },
    ],
    [
      'an EAS session this run ended',
      { cleanup: [{ ...deviceRow, resource: 'session' }] },
      { serverStopped: false, deviceReleased: false, sessionEnded: true },
    ],
    [
      'a device the run did not bind',
      { device: 'reused', boundDevice: { ...device, action: 'existing', released: null } },
      { serverStopped: false, deviceReleased: false, sessionEnded: false },
    ],
  ])('reports %s', (_, overrides, expected) => {
    expect(
      cleanupLeft({
        devServer: 'reused',
        device: 'booted',
        deviceChoice: null,
        boundDevice: null,
        cleanup: [],
        ...overrides,
      })
    ).toEqual(expected);
  });
});

// @ref llp/0035-one-device-per-worktree.rfc.md §Session binding
describe('ensureEasSession with no EAS build to install', () => {
  const eas = () => buildSmokeDeps(projectRoot, resolveSmokeOptions(['--ios', '--eas']));
  const file = bindingPathFor(projectRoot, 'ios', 'cloud');

  beforeEach(() => {
    vi.mocked(lookUpEasSimulatorBuildAsync).mockResolvedValue(null);
    vi.mocked(resolveEasCli).mockReturnValue({
      command: 'eas',
      prefixArgs: [],
      source: 'eas',
    } as any);
  });

  it(`starts no session when none is up, with smoke's reason`, async () => {
    vi.mocked(probeCloudSessionAsync).mockResolvedValue(cloudProbe.none());

    const result = await eas().ensureEasSession('http://127.0.0.1:8081');

    expect(result).toEqual({
      ok: false,
      sessionId: null,
      started: false,
      reason: `no EAS Simulator session is up, and EAS has no finished "development-simulator" build of this project's ios fingerprint to start one with — "${PROGRAM_PREFIX} dev --ios --eas" builds it and starts the session; this gate compiles nothing`,
    });
    expect(spawnCaptureAsync).not.toHaveBeenCalled();
    expect(readBindingFile(file)).toEqual({ kind: 'none' });
  });

  it('keeps the session returned by ensure for subsequent device reads', async () => {
    vi.mocked(ensureGitExcludedAsync).mockResolvedValue({ result: 'already' });
    vi.mocked(probeCloudSessionAsync).mockResolvedValue(
      cloudProbe.active({ id: 'session-ready', platform: 'ios' })
    );
    const deps = eas();
    expect(await deps.ensureEasSession('http://127.0.0.1:8081')).toMatchObject({
      ok: true,
      sessionId: 'session-ready',
    });
    vi.mocked(probeCloudSessionAsync).mockResolvedValue(cloudProbe.unknown());
    expect(await deps.probeDevice()).toEqual({
      deviceId: 'session-ready',
      backend: 'cloud',
      reason: null,
    });
  });
});

describe('beside an app of another worktree', () => {
  const CLONE = 'agent-cli c4ed0a60';
  const ON_CLONE = {
    id: '1',
    appId: 'host.exp.Exponent',
    deviceName: CLONE,
    webSocketDebuggerUrl: 'ws://127.0.0.1:1/inspector/debug?device=1&page=1',
  };

  beforeEach(() => {
    vol.fromJSON({ [`${projectRoot}/package.json`]: '{}', '/wt/legend/package.json': '{}' });
    seedIosBinding('/wt/legend', 'SIM-LEGEND', CLONE);
  });

  it(`evaluate skips that app, and names the worktree that bound its simulator`, async () => {
    simctlLists([{ udid: 'SIM-LEGEND', name: CLONE }]);
    let listed: unknown[] = [];
    serveTargets(() => listed);
    const deps = buildSmokeDeps(projectRoot, resolveSmokeOptions(['--ios']));
    await deps.evaluate('http://127.0.0.1:8081');
    listed = [ON_CLONE];

    const result = await deps.evaluate('http://127.0.0.1:8081');

    expect(result.reason).toContain(
      describeSkippedApps([
        { deviceName: CLONE, group: 'other-worktree', projectRoots: ['/wt/legend'] },
      ])
    );
  });

  // @ref llp/0005-runtime-loop-tools.rfc.md §Target owner
  it('waitForAppConnection reports the skipped apps and prints nothing, however many waits a run makes', async () => {
    mockPlatform('darwin');
    simctlLists([
      { udid: 'SIM-LEGEND', name: CLONE, state: 'Booted' },
      { udid: 'SIM-OWN', name: 'iPhone 17 Pro', state: 'Booted' },
    ]);
    serveTargets(() => [ON_CLONE, { ...ON_CLONE, id: '2', deviceName: 'iPhone 17 Pro' }]);
    const deps = buildSmokeDeps(projectRoot, resolveSmokeOptions(['--ios']));

    const first = await deps.waitForAppConnection('http://127.0.0.1:8081', 300);
    const second = await deps.waitForAppConnection('http://127.0.0.1:8081', 300);

    expect(second.skippedApps).toEqual(first.skippedApps);
    expect(first.skippedApps).toHaveLength(1);
    expect(vi.mocked(Log.progress)).not.toHaveBeenCalled();
  });
});

function selectTargets(targetSelection: TargetSelection, targets: CdpTarget[]) {
  mockPlatform('darwin');
  const deviceInventory = makeDeviceInventory({ booted: [{ name: 'iPhone 16e', udid: 'SIM-1' }] });
  vi.mocked(resolveScopeAsync).mockResolvedValue(targetSelection);
  vi.mocked(resolveTargetSelectionAsync).mockResolvedValue({
    targetSelection,
    deviceInventory,
    classifiedTargets: classifyTargets(targets, targetSelection, deviceInventory),
  });
}

// @ref llp/0005-runtime-loop-tools.rfc.md §How it reloads
it(`reloadApp on a bound EAS session keeps the app phase's placement when simctl fails before rung 1`, async () => {
  const session: TargetSelection = {
    platform: { value: 'ios', by: 'bound-device' },
    device: { backend: 'cloud', deviceId: 'session-1' },
    bound: true,
  };
  const targets = [
    makeTarget({ id: 'local', appId: 'host.exp.Exponent', deviceName: 'iPhone 16e' }),
    makeTarget({ id: 'session', appId: 'host.exp.Exponent', deviceName: 'iPhone 17' }),
  ];
  selectTargets(session, targets);
  vi.mocked(spawnCaptureAsync).mockResolvedValue({ stdout: '', stderr: 'failed', exitCode: 1 });
  serveTargets(() => targets);
  const deps = buildSmokeDeps(projectRoot, resolveSmokeOptions(['--ios']));
  await deps.waitForAppConnection('http://127.0.0.1:8081', 1000);

  const result = await deps.reloadApp('http://127.0.0.1:8081', 1000);

  expect(result.targetOutcomes.map((each) => each.targetId)).toEqual(['session']);
});

// @ref llp/0005-runtime-loop-tools.rfc.md §runtime:errors
it(`collectErrors reports the project file and line of an error, as runtime:errors does`, async () => {
  const bundleUrl = 'http://127.0.0.1:8081/index.bundle//&platform=ios&dev=true';
  selectTargets(
    {
      platform: { value: 'ios', by: 'bound-device' },
      device: { backend: 'local-ios', udid: 'SIM-1', name: 'iPhone 16e' },
      bound: true,
    },
    []
  );
  vi.mocked(CdpRuntimeErrorCollector).mockImplementation(function () {
    return {
      collectAsync: async () =>
        makeErrorWindow({
          errors: [
            {
              source: 'exception',
              timestamp: 1700000000000,
              message: "TypeError: Cannot read property 'name' of undefined",
              stack: `  at App (${bundleUrl}:49572:40)`,
              frames: [{ methodName: 'App', file: bundleUrl, lineNumber: 49572, column: 39 }],
            },
          ],
        }),
    } as never;
  });
  serveTargets(() => [], {
    stack: [
      {
        file: `${projectRoot}/App.js`,
        lineNumber: 10,
        column: 45,
        methodName: 'App',
        collapse: false,
      },
    ],
    codeFrame: null,
  });
  const deps = buildSmokeDeps(projectRoot, resolveSmokeOptions(['--ios']));

  const result = await deps.collectErrors('http://127.0.0.1:8081', 1000);

  expect(result.records[0]).toMatchObject({ stack: '  at App (App.js:10:46)', symbolicated: true });
});
