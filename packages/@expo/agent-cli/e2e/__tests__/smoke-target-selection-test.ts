// @ref llp/0005-runtime-loop-tools.rfc.md §How it reloads
// Run the published command through real pipes and HTTP/WebSocket connections. The device tools
// and inspector protocol are doubles; this checks reload dispatch, not real Hermes behavior.
import fs from 'node:fs';
import path from 'node:path';

import { bindOtherWorktreeAsync, runtimeTarget } from '../runtimeTargetFixtures';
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
    inspectorEvaluate: () => 1,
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
    inspectorEvaluate: () => 1,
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
describe("smoke beside the other platform's app", () => {
  const ios = app('ios', 'iPhone 17');
  const android = runtimeTarget('android', {
    deviceName: 'sdk_gphone64_arm64 - 15 - API 35',
    appId: 'host.exp.exponent',
  });

  it.each(['ios', 'android'] as const)('reloads only its own app (--%s)', async (platform) => {
    const root = await fs.promises.realpath(await setupFixtureAsync('go-app'));
    const server = await startStubDevServerAsync({
      projectRoot: root,
      targets: [ios, android],
      messagePeers: { 'socket#1': 'role=ios', 'socket#2': 'role=android' },
      reloadTargets: 'stale',
      inspectorEvaluate: () => 1,
    });
    try {
      const result = await executeAgentCliAsync(
        root,
        ['smoke', `--${platform}`, ...attachArgs(server.url), '--no-start', '--timeout', '10s'],
        { reject: false }
      );
      expect(server.pageReloads(), result.all).toEqual([platform]);
      expect(server.broadcasts()).toBe(0);
      expect(JSON.parse(result.stdout).reload).toMatchObject({
        disposition: 'reloaded',
        verifiedBy: 'debugger-context-replaced',
        reachedOtherPlatforms: [],
      });
    } finally {
      await server.close();
    }
  });

  // The other app is not the cause when this app took Page.reload and did not prove it.
  it('names no runtime:stop when its own app answered Page.reload and kept its context', async () => {
    const root = await fs.promises.realpath(await setupFixtureAsync('go-app'));
    const server = await startStubDevServerAsync({
      projectRoot: root,
      targets: [ios, android],
      messagePeers: { 'socket#1': 'role=ios', 'socket#2': 'role=android' },
      reloadTargets: 'stale',
      pageReload: 'keeps-context',
      inspectorEvaluate: () => 1,
    });
    try {
      const result = await executeAgentCliAsync(
        root,
        ['smoke', '--android', ...attachArgs(server.url), '--no-start', '--timeout', '10s'],
        { reject: false }
      );
      expect(result.exitCode, result.all).toBe(22);
      expect(server.pageReloads()).toEqual(['android']);
      expect(result.stderr).not.toContain('runtime:stop');
      expect(JSON.parse(result.stdout).reload.reachedOtherPlatforms).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it('names runtime:stop for the other platform when its own app cannot take Page.reload', async () => {
    const root = await fs.promises.realpath(await setupFixtureAsync('go-app'));
    const server = await startStubDevServerAsync({
      projectRoot: root,
      targets: [ios, android],
      messagePeers: { 'socket#1': 'role=ios', 'socket#2': 'role=android' },
      reloadTargets: 'stale',
      inspectorSocket: 'no-debugger',
    });
    try {
      const result = await executeAgentCliAsync(
        root,
        ['smoke', '--android', ...attachArgs(server.url), '--no-start', '--timeout', '10s'],
        { reject: false }
      );
      expect(result.exitCode, result.all).toBe(22);
      expect(server.broadcasts()).toBe(1);
      expect(JSON.parse(result.stdout).reload.reachedOtherPlatforms).toEqual(['ios']);
      expect(result.stderr).toContain(
        'Run "npx @expo/agent-cli runtime:stop --ios", then run this gate again.'
      );
    } finally {
      await server.close();
    }
  });
});
