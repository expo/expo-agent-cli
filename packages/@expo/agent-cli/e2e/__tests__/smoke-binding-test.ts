// These cases run the CLI and real configuration/binding readers. Device tools and the inspector
// are protocol doubles; successful evaluation proves selection and wiring, not Hermes behavior.
import fs from 'node:fs';
import path from 'node:path';

import {
  installStubEasAsync,
  readStubEasInvocations,
  writeCloudBindingAsync,
  writeCloudSessionFileAsync,
} from '../stubEas';
import { expoGoRuntimeTarget, runtimeTarget } from '../runtimeTargetFixtures';
import { makeTarget } from '../../src/runtime/__tests__/targetSelectionFixtures';
import { PROGRAM_PREFIX } from '../../src/programName';
import {
  executeAgentCliAsync,
  expoHomeOf,
  holdLockForAsync,
  stubExpoEnv,
  installStubFingerprintAsync,
  readStubExpoInvocations,
  setupFixtureAsync,
} from '../utils';
import { startStubDevServerAsync } from '../stubDevServer';
import {
  bindingFixture,
  BOOTED_SIMULATOR,
  EMBEDDED_HASH,
  installStubAdbAsync,
  installStubEmulatorAsync,
  installStubXcrunAsync,
  killBoundEmulatorsAsync,
} from './installedAppStubs';
import { attachArgs, devClientFixtureAsync, writeAgentCliConfigAsync } from './smokeFixtures';

it.each([
  { platform: 'ios', refused: true, linked: true },
  { platform: 'ios', refused: false, linked: true },
  { platform: 'android', refused: false, linked: true },
  { platform: 'ios', refused: false, linked: false },
] as const)(
  'EAS screenshot on $platform refused=$refused linked=$linked',
  async ({ platform, refused, linked }) => {
    const root = await fs.promises.realpath(await setupFixtureAsync('go-app'));
    await installStubEasAsync(root, { linked });
    await installStubXcrunAsync(root, { simulators: [] });
    const adb = await installStubAdbAsync(root, 'host.exp.exponent', { attached: false });
    await writeCloudSessionFileAsync(root, 'sess-e2e');
    await writeCloudBindingAsync(expoHomeOf(root), root, { id: 'sess-e2e', platform });
    let disconnected = false;
    const stub = await startStubDevServerAsync({
      projectRoot: root,
      manifestOrigin: 'https://stub-tunnel.example',
      targets: () =>
        disconnected && !fs.existsSync(path.join(root, 'stub-eas-app-opened'))
          ? []
          : [expoGoRuntimeTarget(platform)],
      inspectorEvaluate: () => 1,
    });
    const release = await holdLockForAsync(root, stub);
    try {
      const env = {
        ...stubExpoEnv(root),
        ...adb.env,
        STUB_SIM_PLATFORM: platform.toUpperCase(),
        ...(refused ? { STUB_SIM_EXEC_SESSION_ID: 'sess-other' } : {}),
      };
      const result = await executeAgentCliAsync(
        root,
        [
          'smoke',
          `--${platform}`,
          ...(linked ? ['--eas'] : []),
          ...(platform === 'android' ? ['--dev-server-url', stub.url] : []),
          '--no-start',
          '--no-reload',
          '--window',
          '100ms',
          '--timeout',
          '6s',
          '--json',
        ],
        { env: { ...env, STUB_SIM_SCREENSHOT_EXIT: '1' }, reject: false }
      );
      const report = JSON.parse(result.stdout);
      expect(report.screenshot, result.all).toMatchObject({
        ok: false,
        deviceId: 'sess-e2e',
        command: expect.stringContaining('simulator:exec'),
        reason: expect.stringContaining(refused ? 'sess-other' : 'Remote daemon is unavailable'),
      });
      if (!refused) expect(report.screenshot.reason).not.toContain('simulator:exec');
      const retry = report.followups.find(({ id }: { id: string }) => id === 'retry-screenshot');
      expect(report.screenshot).not.toHaveProperty('retryable');
      if (refused) {
        expect(retry).toBeUndefined();
        expect(readStubEasInvocations(root).some(({ args }) => args[0] === '__controller')).toBe(
          false
        );
        return;
      }
      disconnected = linked && platform === 'ios';
      const server = platform === 'android' ? ` --dev-server-url ${stub.url}` : '';
      expect(retry?.command).toBe(
        `${PROGRAM_PREFIX} smoke --${platform}${linked ? ' --eas' : ''} --no-start --no-reload${server}`
      );
      const args = retry.command.slice(PROGRAM_PREFIX.length + 1).split(' ');
      const replay = await executeAgentCliAsync(root, [...args, '--json'], { env, reject: false });
      const again = JSON.parse(replay.stdout);
      expect(again.screenshot, replay.all).toMatchObject({ ok: true, deviceId: 'sess-e2e' });
      expect(again.screenshot.path).not.toBe(report.screenshot.path);
      expect(fs.readFileSync(again.screenshot.path).subarray(0, 8).toString('hex')).toBe(
        '89504e470d0a1a0a'
      );
      expect(
        readStubEasInvocations(root)
          .filter(({ args }) => args[0] === '__controller' && args.includes('screenshot'))
          .map((x) => x.executedSessionId)
      ).toEqual(['sess-e2e', 'sess-e2e']);
      if (disconnected) {
        expect(
          readStubEasInvocations(root)
            .find(({ args }) => args[0] === '__controller' && args.includes('open'))
            ?.args.join(' '),
          replay.all
        ).toContain('stub-tunnel.example');
      }
    } finally {
      release();
      await stub.close();
    }
  }
);

it.each([
  { platform: 'ios', serverRunning: false },
  { platform: 'android', serverRunning: false },
  { platform: 'ios', serverRunning: true },
  { platform: 'android', serverRunning: true },
] as const)(
  'smoke refuses an expired $platform EAS lease with serverRunning=$serverRunning',
  async ({ platform, serverRunning }) => {
    const root = await fs.promises.realpath(await setupFixtureAsync('go-app'));
    await installStubEasAsync(root);
    const parked =
      platform === 'ios' && serverRunning
        ? { ...BOOTED_SIMULATOR, state: 'Shutdown' as const }
        : null;
    const xcrun = await installStubXcrunAsync(root, { simulators: parked ? [parked] : [] });
    if (parked) await bindingFixture(root, parked.udid);
    const adb = await installStubAdbAsync(root, 'host.exp.Exponent', { attached: false });
    const emulator = await installStubEmulatorAsync(root);
    await writeCloudBindingAsync(expoHomeOf(root), root, {
      id: 'sess-expired',
      platform,
      expiresAt: '2000-01-01T00:00:00.000Z',
    });

    const server = serverRunning ? await startStubDevServerAsync({ projectRoot: root }) : null;
    try {
      const result = await executeAgentCliAsync(
        root,
        [
          'smoke',
          `--${platform}`,
          ...(server ? attachArgs(server.url) : []),
          '--json',
          '--timeout',
          '5s',
        ],
        { reject: false, env: { ...adb.env, AGENT_CLI_NO_DEVICE: '0' } }
      );

      expect(
        xcrun
          .calls()
          .some(
            ([tool, command, ...args]) =>
              tool === 'simctl' &&
              (command === 'create' ||
                command === 'boot' ||
                (command === 'bootstatus' && args.includes('-b')))
          )
      ).toBe(false);
      expect(emulator.calls().some((args) => args.includes('-avd'))).toBe(false);
      expect(readStubExpoInvocations(root).map(({ args }) => args[0])).not.toContain('start');
      expect(result.exitCode, result.all).toBe(20);
      expect(JSON.parse(result.stdout).phases).toContainEqual(
        expect.objectContaining({
          id: server ? 'boot-device' : 'start-dev-server',
          status: 'failed',
          reason: expect.stringContaining(`The bound ${platform} EAS session is expired.`),
        })
      );
    } finally {
      await server?.close();
      await killBoundEmulatorsAsync(expoHomeOf(root));
    }
  }
);

it('smoke evaluates the cloud app selected by deviceBackend config without --eas', async () => {
  const root = await fs.promises.realpath(await setupFixtureAsync('go-app'));
  await writeAgentCliConfigAsync(root, { deviceBackend: 'eas' });
  await installStubXcrunAsync(root, { simulators: [] });
  await installStubEasAsync(root);
  await writeCloudBindingAsync(expoHomeOf(root), root, { id: 'sess-e2e' });
  const ready = path.join(root, '.expo-started');
  const expoBin = path.join(root, 'node_modules/expo/bin/cli');
  const original = await fs.promises.readFile(expoBin, 'utf8');
  await fs.promises.writeFile(
    expoBin,
    original.replace(
      '#!/usr/bin/env node',
      `#!/usr/bin/env node
if (process.argv[2] === 'start') require('fs').writeFileSync(${JSON.stringify(ready)}, 'ready');`
    )
  );
  const server = await startStubDevServerAsync({
    projectRoot: root,
    readyWithFile: ready,
    targets: [
      makeTarget({
        id: 'cloud',
        deviceName: 'iPhone 17',
        reactNative: { capabilities: { nativePageReloads: true }, logicalDeviceId: 'cloud' },
      }),
    ],
    inspectorEvaluate: () => 1,
  });
  try {
    const result = await executeAgentCliAsync(
      root,
      ['smoke', '--ios', ...attachArgs(server.url), '--no-reload', '--timeout', '5s'],
      {
        reject: false,
        env: {
          STUB_EXPO_DELAY_MS: '30000',
          STUB_EXPO_TUNNEL_HOST: 'stub-tunnel.example',
          STUB_EXPO_DEV_SERVER_PORT: String(server.port),
        },
      }
    );
    expect(result.exitCode, result.all).toBe(0);
    expect(readStubExpoInvocations(root).find(({ args }) => args[0] === 'start')?.args).toContain(
      '--tunnel'
    );
    const report = JSON.parse(result.stdout);
    expect(report.started, result.all).toBe(true);
    expect(report.runtimeSupported).toBe(true);
    expect(report.phases).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: 'runtime', status: 'ok' })])
    );
  } finally {
    await executeAgentCliAsync(root, ['dev:stop', '--json'], { reject: false });
    await server.close();
  }
});

it.skipIf(process.platform !== 'darwin').each([
  {
    name: 'expired binding',
    expiresAt: '2000-01-01T00:00:00.000Z',
    ownBooted: true,
    selected: 'other',
  },
  {
    name: 'bound simulator that is not up',
    expiresAt: '2999-01-01T00:00:00.000Z',
    ownBooted: false,
    selected: null,
  },
  {
    name: 'development build on the live bound simulator beside another app',
    expiresAt: '2999-01-01T00:00:00.000Z',
    ownBooted: true,
    selected: 'own',
  },
  {
    name: 'live bound simulator and an app that appears after an empty first list',
    expiresAt: '2999-01-01T00:00:00.000Z',
    ownBooted: true,
    selected: null,
    emptyFirstList: true,
  },
  {
    name: 'bound simulator that is not up and an app that appears after an empty first list',
    expiresAt: '2999-01-01T00:00:00.000Z',
    ownBooted: false,
    selected: null,
    emptyFirstList: true,
  },
])(
  'smoke evaluates the selected app with $name',
  async ({ expiresAt, ownBooted, selected, emptyFirstList }) => {
    const root = await fs.promises.realpath(await setupFixtureAsync('go-app'));
    const own = { udid: 'SIM-OWN', name: 'agent-cli own', state: 'Booted' as const };
    const other = BOOTED_SIMULATOR;
    await installStubXcrunAsync(root, { simulators: ownBooted ? [own, other] : [other] });
    const file = await bindingFixture(root, own.udid, own.name);
    const binding = JSON.parse(await fs.promises.readFile(file, 'utf8'));
    await fs.promises.writeFile(file, JSON.stringify({ ...binding, expiresAt }));
    const targets = [
      runtimeTarget('other', { deviceName: other.name, appId: 'host.exp.Exponent' }),
    ];
    if (selected === 'own') {
      targets.push(runtimeTarget('own', { deviceName: own.name, appId: 'dev.example.app' }));
    }
    const evaluated = new Set<string>();
    let reads = 0;
    const server = await startStubDevServerAsync({
      projectRoot: root,
      targets: emptyFirstList ? () => (reads++ ? targets : []) : targets,
      inspectorEvaluate: (_expression, device) => {
        evaluated.add(device);
        return 1;
      },
    });
    try {
      const result = await executeAgentCliAsync(
        root,
        [
          'smoke',
          '--ios',
          ...attachArgs(server.url),
          '--no-start',
          '--no-reload',
          '--timeout',
          '5s',
        ],
        { reject: false, env: { AGENT_CLI_NO_DEVICE: '0' } }
      );
      const report = JSON.parse(result.stdout);
      if (selected == null) {
        // The binding is the scope whether or not its simulator is up: the other app is not read.
        expect(result.exitCode, result.all).toBe(22);
        expect(report.appsConnected).toBe(0);
        expect(report.phases).toContainEqual(
          expect.objectContaining({ id: 'app', status: 'inconclusive' })
        );
        expect([...evaluated]).toEqual([]);
        return;
      }
      expect(result.exitCode, result.all).toBe(0);
      expect(report.appsConnected).toBe(1);
      expect(report.phases).toContainEqual(
        expect.objectContaining({ id: 'runtime', status: 'ok' })
      );
      expect([...evaluated]).toEqual([selected]);
    } finally {
      await server.close();
    }
  }
);

// @ref llp/0005-runtime-loop-tools.rfc.md §The app under test is the build of the project on disk
it.each([
  ['the project fingerprint', EMBEDDED_HASH, 0, null],
  ['another fingerprint', 'after-a-native-change', 22, 'stale-build'],
])(
  'smoke judges a development build that embeds %s',
  async (_name, projectHash, exitCode, kind) => {
    const appId = 'dev.example.app';
    const root = await devClientFixtureAsync({ android: appId });
    await installStubFingerprintAsync(root);
    const adb = await installStubAdbAsync(root, appId);
    await installStubXcrunAsync(root, { simulators: [] });
    const server = await startStubDevServerAsync({
      projectRoot: root,
      targets: [runtimeTarget('own', { deviceName: 'sdk_gphone64_arm64', appId })],
      inspectorEvaluate: () => 1,
    });
    try {
      const result = await executeAgentCliAsync(
        root,
        ['smoke', '--android', ...attachArgs(server.url), '--no-start', '--no-reload'],
        {
          reject: false,
          env: { ...adb.env, AGENT_CLI_NO_DEVICE: '0', STUB_FINGERPRINT_HASH: projectHash },
        }
      );
      expect(result.exitCode, result.all).toBe(exitCode);
      expect(JSON.parse(result.stdout).appMismatchKind).toBe(kind);
    } finally {
      await server.close();
    }
  }
);
