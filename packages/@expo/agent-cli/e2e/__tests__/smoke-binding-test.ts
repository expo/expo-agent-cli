// These cases run the CLI and real configuration/binding readers. Device tools and the inspector
// are protocol doubles; successful evaluation proves selection and wiring, not Hermes behavior.
import fs from 'node:fs';
import path from 'node:path';

import {
  installStubEasAsync,
  writeCloudBindingAsync,
  writeCloudSessionFileAsync,
} from '../stubEas';
import { appRuntime, runtimeTarget } from '../runtimeTargetFixtures';
import { makeTarget } from '../../src/runtime/__tests__/targetSelectionFixtures';
import {
  executeAgentCliAsync,
  expoHomeOf,
  holdLockForAsync,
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
import { EXPO_GO_APP_ID } from '../../src/runtime/appId';
import { attachArgs, devClientFixtureAsync, writeAgentCliConfigAsync } from './smokeFixtures';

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
    inspectorEvaluate: appRuntime({ __r() {} }).evaluate,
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
    const loaded = appRuntime({ __r() {} });
    let reads = 0;
    const server = await startStubDevServerAsync({
      projectRoot: root,
      targets: emptyFirstList ? () => (reads++ ? targets : []) : targets,
      inspectorEvaluate: (expression, device) => {
        evaluated.add(device);
        return loaded.evaluate(expression);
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
      inspectorEvaluate: appRuntime({ __r() {} }).evaluate,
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

const SESSION_DEVICE = { ios: 'iPhone 17 Pro', android: 'sdk_gphone64_arm64 - 15 - API 35' };

// The session keeps the app it started with, so its binding answers for the installed app.
it.each([
  ['ios', 'the project fingerprint', EMBEDDED_HASH, null],
  ['android', 'the project fingerprint', EMBEDDED_HASH, null],
  ['ios', 'the project fingerprint, after a run with --go', EMBEDDED_HASH, null],
  ['android', 'the project fingerprint, after a run with --go', EMBEDDED_HASH, null],
  ['ios', 'another fingerprint', 'before-a-native-change', 'stale-build'],
  ['android', 'another fingerprint', 'before-a-native-change', 'stale-build'],
  ['ios', 'another fingerprint, and whose app does not attach', 'before', 'stale-build'],
  ['android', 'another fingerprint, and whose app does not attach', 'before', 'stale-build'],
  ['ios', 'Expo Go, before the project had expo-dev-client', 'expo-go', 'stale-build'],
  ['android', 'Expo Go, before the project had expo-dev-client', 'expo-go', 'stale-build'],
] as const)(
  'smoke judges an %s EAS session that started with %s',
  async (platform, name, started, kind) => {
    const appId = started !== 'expo-go' ? 'dev.example.app' : EXPO_GO_APP_ID[platform];
    const root = await devClientFixtureAsync({ [platform]: 'dev.example.app' });
    await installStubFingerprintAsync(root);
    await installStubEasAsync(root);
    await installStubXcrunAsync(root, { simulators: [] });
    const adb = await installStubAdbAsync(root, appId, { attached: false });
    await writeCloudBindingAsync(expoHomeOf(root), root, {
      id: 'sess-e2e',
      platform,
      app: started === 'expo-go' ? started : { fingerprint: started },
    });
    await writeCloudSessionFileAsync(root, 'sess-e2e');
    if (name.includes('--go')) {
      // The plan ignores `--go` for this project, so the saved flag is not the app that it wants.
      await fs.promises.writeFile(
        path.join(root, '.expo', 'agent-cli-last-dev.json'),
        JSON.stringify({
          version: 1,
          platform,
          port: 8081,
          buildBackend: 'eas',
          runTarget: 'expo-go',
        })
      );
    }
    const server = await startStubDevServerAsync({
      projectRoot: root,
      targets: name.includes('does not attach')
        ? []
        : [runtimeTarget('session', { deviceName: SESSION_DEVICE[platform], appId })],
      inspectorEvaluate: appRuntime({ __r() {} }).evaluate,
      manifestOrigin: 'https://stub-tunnel.example',
    });
    const releaseLock = await holdLockForAsync(root, server);
    try {
      const result = await executeAgentCliAsync(
        root,
        [
          'smoke',
          `--${platform}`,
          '--eas',
          '--json',
          '--no-screenshot',
          '--window',
          '100ms',
          '--no-start',
          '--no-reload',
          '--timeout',
          '8s',
        ],
        {
          reject: false,
          env: {
            ...adb.env,
            STUB_FINGERPRINT_HASH: EMBEDDED_HASH,
            STUB_SIM_PLATFORM: platform.toUpperCase(),
          },
        }
      );
      expect(result.exitCode, result.all).toBe(kind ? 22 : 0);
      const report = JSON.parse(result.stdout);
      expect(report.appMismatchKind).toBe(kind);
      const commands = report.followups.map((followup: { command: string }) => followup.command);
      const restart = expect.stringMatching(
        new RegExp(`dev:stop --eas && .* dev --${platform} --eas`)
      );
      expect(commands).toEqual(
        kind === 'stale-build' ? [restart] : expect.not.arrayContaining([restart])
      );
    } finally {
      releaseLock();
      await server.close();
    }
  }
);
