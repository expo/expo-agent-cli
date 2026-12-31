// @ref llp/0005-runtime-loop-tools.rfc.md §How it reloads
// Run the published command through real pipes and HTTP/WebSocket connections. The device tools
// and inspector protocol are doubles; this checks reload dispatch, not real Hermes behavior.
import fs from 'node:fs';
import path from 'node:path';

import { appRuntime, bindOtherWorktreeAsync, runtimeTarget } from '../runtimeTargetFixtures';
import { writeCloudBindingAsync } from '../stubEas';
import { executeAgentCliAsync, expoHomeOf, setupFixtureAsync } from '../utils';
import { startStubDevServerAsync } from '../stubDevServer';
import { bindingFixture, BOOTED_SIMULATOR, installStubXcrunAsync } from './installedAppStubs';
import { attachArgs } from './smokeFixtures';

const CLONE = { udid: 'SIM-CLONE', name: 'agent-cli c4ed0a60', state: 'Booted' } as const;
const app = (id: string, deviceName: string) =>
  runtimeTarget(id, { deviceName, appId: 'host.exp.Exponent' });

// Both rows read a booted local simulator, which exists only on macOS.
it.skipIf(process.platform !== 'darwin').each([
  { name: "another worktree's app", cloud: false },
  { name: 'a local simulator (bound cloud session, no --eas)', cloud: true },
])('smoke reloads only its own app beside $name', async ({ cloud }) => {
  const root = await fs.promises.realpath(await setupFixtureAsync('go-app'));
  let targets;
  if (cloud) {
    // The session's app runs on a cloud model no local tool reports.
    await installStubXcrunAsync(root, { simulators: [BOOTED_SIMULATOR] });
    await fs.promises.rm(await bindingFixture(root, BOOTED_SIMULATOR.udid, BOOTED_SIMULATOR.name));
    await writeCloudBindingAsync(expoHomeOf(root), root, { id: 'session' });
    targets = [app('other', BOOTED_SIMULATOR.name), app('own', 'iPhone 17')];
  } else {
    // This worktree's app runs on its bound simulator; another worktree's clone loads from the port.
    await installStubXcrunAsync(root, { simulators: [BOOTED_SIMULATOR, CLONE] });
    await bindingFixture(root, BOOTED_SIMULATOR.udid, BOOTED_SIMULATOR.name);
    await bindOtherWorktreeAsync(root, CLONE.udid, CLONE.name);
    targets = [app('other', CLONE.name), app('own', BOOTED_SIMULATOR.name)];
  }
  const server = await startStubDevServerAsync({
    projectRoot: root,
    targets,
    inspectorEvaluate: appRuntime({ __r() {} }).evaluate,
  });
  try {
    const result = await executeAgentCliAsync(
      root,
      ['smoke', '--ios', ...attachArgs(server.url), '--no-start', '--timeout', '5s'],
      { reject: false, env: { AGENT_CLI_NO_DEVICE: '0' } }
    );
    const report = JSON.parse(result.stdout);
    expect(report.reload).toMatchObject({
      disposition: 'reloaded',
      verifiedBy: 'debugger-context-replaced',
      targetOutcomes: [{ targetId: 'own', outcome: 'context-replaced', reason: null }],
    });
    expect(server.broadcasts()).toBe(0);
    expect(server.pageReloads()).toEqual(['own']);
  } finally {
    await server.close();
  }
});

// The skipped app is on iOS, so an Android bundle served after `Page.reload` is this app's proof.
it('smoke takes an Android bundle as proof when Page.reload kept the context beside an iOS app', async () => {
  const root = await fs.promises.realpath(await setupFixtureAsync('go-app'));
  await installStubXcrunAsync(root, { simulators: [BOOTED_SIMULATOR] });
  await fs.promises.rm(await bindingFixture(root, BOOTED_SIMULATOR.udid));
  await bindOtherWorktreeAsync(root, BOOTED_SIMULATOR.udid, BOOTED_SIMULATOR.name);
  const logPath = path.join(root, '.expo', 'dev', 'logs', 'dev-detached.log');
  await fs.promises.mkdir(path.dirname(logPath), { recursive: true });
  await fs.promises.writeFile(logPath, 'Starting Metro Bundler\n');
  const targets = [
    app('other', BOOTED_SIMULATOR.name),
    runtimeTarget('own', {
      deviceName: 'sdk_gphone64_arm64 - 15 - API 35',
      appId: 'host.exp.exponent',
    }),
  ];
  let bundled = false;
  let server: Awaited<ReturnType<typeof startStubDevServerAsync>> | undefined;
  server = await startStubDevServerAsync({
    projectRoot: root,
    targets: () => {
      if (!bundled && server?.pageReloads().length) {
        bundled = true;
        fs.appendFileSync(logPath, 'Android Bundled 25ms node_modules/expo-router/entry.js\n');
      }
      return targets;
    },
    pageReload: 'keeps-context',
    inspectorEvaluate: appRuntime({ __r() {} }).evaluate,
  });
  try {
    const result = await executeAgentCliAsync(
      root,
      ['smoke', '--android', ...attachArgs(server.url), '--no-start', '--timeout', '20s'],
      { reject: false }
    );
    const report = JSON.parse(result.stdout);
    expect(server.pageReloads(), result.all).toEqual(['own']);
    expect(server.broadcasts()).toBe(0);
    expect(report.reload).toMatchObject({
      disposition: 'reloaded',
      verifiedBy: 'dev-server-bundle',
      bundleServed: true,
      targetOutcomes: [{ targetId: 'own', outcome: 'delivered-unproved' }],
    });
  } finally {
    await server.close();
  }
});

// One dev server with no detached log, and an app of each platform on it: a broadcast reloads both.
// Expo Go's app id places each app on its platform.
describe.concurrent("smoke beside the other platform's app", () => {
  const ios = app('ios', 'iPhone 17');
  const android = runtimeTarget('android', {
    deviceName: 'sdk_gphone64_arm64 - 15 - API 35',
    appId: 'host.exp.exponent',
  });

  async function smokeAsync(
    platform: 'ios' | 'android',
    server: Partial<Parameters<typeof startStubDevServerAsync>[0]> = {}
  ) {
    const root = await fs.promises.realpath(await setupFixtureAsync('go-app'));
    const stub = await startStubDevServerAsync({
      projectRoot: root,
      targets: [ios, android],
      messagePeers: { 'socket#1': 'role=ios', 'socket#2': 'role=android' },
      reloadTargets: 'stale',
      ...server,
    });
    try {
      const result = await executeAgentCliAsync(
        root,
        ['smoke', `--${platform}`, ...attachArgs(stub.url), '--no-start', '--timeout', '10s'],
        { reject: false }
      );
      return {
        result,
        reload: JSON.parse(result.stdout).reload,
        pageReloads: stub.pageReloads(),
        broadcasts: stub.broadcasts(),
        port: new URL(stub.url).port,
      };
    } finally {
      await stub.close();
    }
  }

  it.each(['ios', 'android'] as const)('reloads only its own app (--%s)', async (platform) => {
    const { result, reload, pageReloads, broadcasts } = await smokeAsync(platform, {
      inspectorEvaluate: appRuntime({ __r() {} }).evaluate,
    });
    expect(pageReloads, result.all).toEqual([platform]);
    expect(broadcasts).toBe(0);
    expect(reload).toMatchObject({
      disposition: 'reloaded',
      verifiedBy: 'debugger-context-replaced',
      reachedOtherPlatforms: [],
    });
  });

  // The other app is not the cause when this app took Page.reload and did not prove it.
  it('names no runtime:stop when its own app answered Page.reload and kept its context', async () => {
    const { result, reload, pageReloads } = await smokeAsync('android', {
      pageReload: 'keeps-context',
      inspectorEvaluate: appRuntime({ __r() {} }).evaluate,
    });
    expect(result.exitCode, result.all).toBe(22);
    expect(pageReloads).toEqual(['android']);
    expect(result.stderr).not.toContain('runtime:stop');
    expect(reload.reachedOtherPlatforms).toEqual([]);
  });

  it.each(['v2', 'no-churn'] as const)(
    'names runtime:stop for the other platform after broadcasting (%s)',
    async (messageSocket) => {
      const { result, reload, broadcasts, port } = await smokeAsync('android', {
        messageSocket,
        targets: [
          ios,
          { ...android, reactNative: { capabilities: {}, logicalDeviceId: android.id } },
        ],
        inspectorEvaluate: appRuntime({ __r() {} }).evaluate,
      });
      expect(result.exitCode, result.all).toBe(22);
      expect(broadcasts).toBe(1);
      expect(reload.reachedOtherPlatforms).toEqual(['ios']);
      expect(reload.commandSocketReconnected).toBe(messageSocket === 'v2');
      expect(result.stderr).toContain(
        `Run "npx @expo/agent-cli runtime:stop --ios --port ${port}", then run this gate again.`
      );
    }
  );

  it('names no runtime:stop when its own app has no debugger', async () => {
    const { result, reload, broadcasts } = await smokeAsync('android', {
      inspectorSocket: 'no-debugger',
    });
    expect(result.exitCode, result.all).toBe(22);
    expect(broadcasts).toBe(1);
    expect(reload.reachedOtherPlatforms).toEqual(['ios']);
    expect(result.stderr).toContain('This runtime carries no debugger');
    expect(result.stderr).not.toContain('runtime:stop');
  });
});
