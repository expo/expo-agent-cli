// @ref llp/0035-one-device-per-worktree.rfc.md §Lifecycle smoke
//
// `smoke` on macOS, with a stub `xcrun` that keeps simulator state: which simulator the run counts
// as its own, which one it boots, and the binding it leaves behind.
import fs from 'node:fs';
import path from 'node:path';

import {
  appRuntime,
  bindOtherWorktreeAsync,
  expoGoRuntimeTarget,
  runtimeTarget,
} from '../runtimeTargetFixtures';
import {
  executeAgentCliAsync,
  setupFixtureAsync,
  stubExpoEnv,
  expoHomeOf,
  readEvents,
} from '../utils';
import { createdSimulatorName } from '../../src/deviceBinding/choose';
import { digestForRoot } from '../../src/deviceBinding/registry';
import {
  appStartedMarkerPath,
  bindingFixture,
  installStubXcrunAsync as installStatefulXcrunAsync,
} from './installedAppStubs';
import {
  EXPO_GO_TARGET,
  DEV_BUILD_TARGET,
  devClientFixtureAsync,
  installStubNpxAsync,
  phaseOf,
  runSmokeAsync,
  startedDevServerEnv,
} from './smokeFixtures';

type Simulator = { udid: string; name: string; state: 'Booted' | 'Shutdown' };

const ARGS = ['--ios', '--json', '--no-screenshot', '--timeout', '4s'];
const BOUND_ENV = { AGENT_CLI_NO_DEVICE: '0' };

describe.skipIf(process.platform !== 'darwin').concurrent('@expo/agent-cli smoke', () => {
  /** This worktree's simulator and another worktree's clone, both booted. */
  async function besideOtherWorktreeAsync() {
    const projectRoot = await fs.promises.realpath(await setupFixtureAsync('go-app'));
    await installStatefulXcrunAsync(projectRoot, {
      simulators: [
        { udid: 'SIM-OWN', name: 'iPhone 17 Pro', state: 'Booted' },
        { udid: 'SIM-LEGEND', name: 'agent-cli c4ed0a60', state: 'Booted' },
      ],
    });
    const otherRoot = await bindOtherWorktreeAsync(projectRoot, 'SIM-LEGEND', 'agent-cli c4ed0a60');
    const skipped = {
      deviceName: 'agent-cli c4ed0a60',
      group: 'other-worktree',
      projectRoots: [otherRoot],
    };
    return { projectRoot, otherRoot, skipped };
  }

  // @ref llp/0005-runtime-loop-tools.rfc.md §Target owner
  describe("an app on another worktree's simulator", () => {
    it.each([
      { name: 'listed from the first poll', appearsAfterOpen: false },
      { name: 'listed only after the app was opened', appearsAfterOpen: true },
    ])('is not counted as the app, $name', async ({ appearsAfterOpen }) => {
      const { projectRoot, otherRoot, skipped } = await besideOtherWorktreeAsync();

      const { result, report } = await runSmokeAsync(projectRoot, ARGS, {
        targets: [{ ...EXPO_GO_TARGET, deviceName: 'agent-cli c4ed0a60' }],
        ...(appearsAfterOpen ? { targetsAppearWithFile: appStartedMarkerPath(projectRoot) } : {}),
      });

      expect(result.exitCode).toBe(22);
      expect(phaseOf(report, 'app')).toMatchObject({ status: 'inconclusive' });
      expect(report.appsConnected).toBe(0);
      expect(report.skippedApps).toEqual([skipped]);
      const reason: string = phaseOf(report, 'app').reason;
      expect(reason).toContain('agent-cli c4ed0a60');
      expect(reason).toContain(otherRoot);
      expect(reason.match(/Skipped 1 app/g)).toHaveLength(1);
    });

    it('reads its own app beside it, and names the skipped app on stderr and in the report', async () => {
      const { projectRoot, otherRoot, skipped } = await besideOtherWorktreeAsync();

      const { result, report } = await runSmokeAsync(projectRoot, ARGS, {
        targets: [
          { ...EXPO_GO_TARGET, deviceName: 'iPhone 17 Pro' },
          {
            ...EXPO_GO_TARGET,
            id: '2',
            webSocketDebuggerUrl: 'ws://127.0.0.1:8081/inspector/debug?device=2&page=1',
            deviceName: 'agent-cli c4ed0a60',
          },
        ],
      });

      expect(report.appsConnected).toBe(1);
      expect(report.skippedApps).toEqual([skipped]);
      expect(result.stderr.match(/Skipped 1 app: "agent-cli c4ed0a60"/g)).toHaveLength(1);
      expect(result.stderr).toContain(otherRoot);
    });
  });

  // The device a bootstrapping run boots is this worktree's own simulator, from the binding or
  // created for it, and is released after the run.
  describe('binding the device to boot', () => {
    const DEV_CLIENT_ID = 'com.example.dcapp';
    const PARKED = { udid: 'E2E-PARKED', name: 'agent-cli deadbeef', state: 'Shutdown' } as const;

    function readBinding(projectRoot: string): Record<string, any> | null {
      const dir = path.join(expoHomeOf(projectRoot), 'agent-cli', 'bindings');
      const file = fs.existsSync(dir)
        ? fs.readdirSync(dir).find((name) => name.endsWith('-ios-local-ios.json'))
        : null;
      return file ? JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')) : null;
    }

    /** A go-app fixture whose binding names one simulator in the given state. */
    async function boundFixtureAsync({ udid, name, state }: Simulator) {
      const projectRoot = await setupFixtureAsync('go-app');
      const { calls } = await installStatefulXcrunAsync(projectRoot, {
        simulators: [{ udid, name, state }],
      });
      await bindingFixture(projectRoot, udid, name);
      await installStubNpxAsync(projectRoot);
      return { projectRoot, readXcrun: calls };
    }

    async function startingSmokeAsync(projectRoot: string, port: number, env = {}) {
      const result = await executeAgentCliAsync(
        projectRoot,
        ['smoke', '--ios', '--json', '--no-screenshot', '--port', String(port), '--timeout', '4s'],
        {
          env: { ...stubExpoEnv(projectRoot), ...BOUND_ENV, ...startedDevServerEnv(port), ...env },
          reject: false,
        }
      );
      return JSON.parse(result.stdout);
    }

    async function releaseAsync(projectRoot: string): Promise<void> {
      await executeAgentCliAsync(projectRoot, ['dev:stop', '--release', '--json'], {
        env: { ...stubExpoEnv(projectRoot), ...BOUND_ENV },
        reject: false,
      });
    }

    it('creates and binds a simulator, boots it with bootstatus -b, and installs the development build onto it', async () => {
      const projectRoot = await devClientFixtureAsync({ ios: DEV_CLIENT_ID });
      const { calls: readXcrun } = await installStatefulXcrunAsync(projectRoot);
      const readNpx = await installStubNpxAsync(projectRoot);

      const { report } = await runSmokeAsync(projectRoot, ARGS, {
        env: BOUND_ENV,
        // A target counts as an iOS app only on a booted simulator's name.
        targets: [
          runtimeTarget('1', {
            ...DEV_BUILD_TARGET,
            appId: DEV_CLIENT_ID,
            deviceName: createdSimulatorName(digestForRoot(projectRoot)),
          }),
        ],
        targetsAppearWithFile: appStartedMarkerPath(projectRoot),
        inspectorEvaluate: appRuntime({ __r() {} }).evaluate,
      });

      const binding = readBinding(projectRoot);
      expect(binding).toMatchObject({
        version: 1,
        device: { backend: 'local-ios', udid: 'E2E-CREATED-1', origin: 'created' },
      });
      expect(binding!.device.name).toMatch(/^agent-cli [0-9a-f]{8}$/);
      expect(readXcrun()).toContainEqual(['simctl', 'bootstatus', 'E2E-CREATED-1', '-b']);
      expect(readXcrun().some((argv) => argv[1] === 'boot')).toBe(false);
      expect(readXcrun()).toContainEqual(['simctl', 'shutdown', 'E2E-CREATED-1']);
      expect(Date.parse(binding!.expiresAt)).toBeLessThanOrEqual(Date.now());
      expect(phaseOf(report, 'boot-device')).toMatchObject({ status: 'ok' });
      expect(phaseOf(report, 'boot-device').reason).not.toContain('shut it down');
      expect(report.environment.cleanup).toContainEqual(
        expect.objectContaining({ resource: 'device', ok: true })
      );
      expect(report.environment.boundDevice).toEqual({
        id: 'E2E-CREATED-1',
        name: binding!.device.name,
        action: 'created',
        released: true,
        shutDown: true,
      });
      // A created simulator has no app, so the install is a native build pinned to it.
      expect(phaseOf(report, 'install-app')).toMatchObject({ status: 'ok' });
      expect(readNpx().find((argv) => argv.includes('run:ios'))).toEqual([
        'expo',
        'run:ios',
        '--no-bundler',
        '--device',
        'E2E-CREATED-1',
      ]);
      expect(readNpx().some((argv) => argv.includes('start'))).toBe(false);
      expect(phaseOf(report, 'app')).toMatchObject({ status: 'ok' });
      expect(report.appsConnected).toBe(1);
    });

    it('downloads and installs missing Expo Go onto the bound simulator before opening and attaching', async () => {
      const projectRoot = await setupFixtureAsync('go-app');
      const opened = appStartedMarkerPath(projectRoot);
      const { calls: readXcrun } = await installStatefulXcrunAsync(projectRoot, {
        expoGoMissing: true,
      });
      const readNpx = await installStubNpxAsync(projectRoot);
      const eventsPath = path.join(projectRoot, 'events.jsonl');
      const runtime = appRuntime({ __r() {} });
      const bundleProbes: { answer: unknown; opens: number }[] = [];

      const { report, stub } = await runSmokeAsync(
        projectRoot,
        [...ARGS, '--route', '/', '--timeout', '20s'],
        {
          env: { ...BOUND_ENV, LOG_EVENTS: eventsPath, EXPO_NO_DEV_MENU: '0' },
          targets: () => {
            if (!readXcrun().some((argv) => argv[1] === 'install')) return [];
            return [
              expoGoRuntimeTarget('ios', {
                deviceName: readBinding(projectRoot)?.device.name ?? '',
              }),
            ];
          },
          inspectorEvaluate(expression) {
            const answer = runtime.evaluate(expression);
            if (answer !== 'bundle:ran') return answer;
            // A relaunched process can register under the same debugger page ID.
            const loaded = fs.existsSync(opened) && bundleProbes.length > 0 ? answer : null;
            bundleProbes.push({
              answer: loaded,
              opens: readXcrun().filter((argv) => argv[1] === 'openurl').length,
            });
            return loaded;
          },
        }
      );

      expect(bundleProbes.slice(0, 2)).toEqual([
        { answer: null, opens: 1 },
        { answer: 'bundle:ran', opens: 1 },
      ]);
      expect(phaseOf(report, 'route')).toMatchObject({ status: 'ok' });
      const binding = readBinding(projectRoot);
      expect(binding).toMatchObject({ device: { udid: 'E2E-CREATED-1', origin: 'created' } });
      const udid = binding!.device.udid;
      expect(readNpx()).toContainEqual(['--yes', 'expo-go', 'download', 'ios', '54.0.0', '--json']);
      const calls = readXcrun();
      const installAt = calls.findIndex((argv) => argv[1] === 'install');
      expect(calls[installAt]).toEqual([
        'simctl',
        'install',
        udid,
        expect.stringMatching(/Expo-Go-57\.0\.9\.tar\.app$/),
      ]);
      const openAt = calls.findIndex((argv) => argv[1] === 'openurl');
      expect(openAt).toBeGreaterThan(installAt);
      const origin = `exp://127.0.0.1:${stub.port}`;
      expect(calls.filter((argv) => argv[1] === 'openurl')).toEqual([
        ['simctl', 'openurl', udid, origin],
        ['simctl', 'openurl', udid, origin + '/--/?'],
      ]);
      expect(readEvents(eventsPath).filter((event) => event._e === 'cli:navigate')).toMatchObject([
        { route: null, url: origin },
        { route: '/', url: origin + '/--/?' },
      ]);
      for (const scheme of ['exp', 'exps']) {
        expect(calls.slice(installAt + 1, openAt)).toContainEqual([
          'simctl',
          'spawn',
          udid,
          'defaults',
          'write',
          'com.apple.launchservices.schemeapproval',
          `com.apple.CoreSimulator.CoreSimulatorBridge-->${scheme}`,
          '-string',
          'host.exp.Exponent',
        ]);
      }
      expect(phaseOf(report, 'install-app')).toMatchObject({ status: 'ok' });
      expect(phaseOf(report, 'app')).toMatchObject({ status: 'ok' });
      expect(report.appsConnected).toBe(1);
    });

    it('reuses the parked simulator the worktree already has', async () => {
      const { projectRoot, readXcrun } = await boundFixtureAsync(PARKED);

      const { report } = await runSmokeAsync(projectRoot, ARGS, {
        env: BOUND_ENV,
        targets: [expoGoRuntimeTarget('ios', { deviceName: PARKED.name })],
        targetsAppearWithFile: appStartedMarkerPath(projectRoot),
        inspectorEvaluate: appRuntime({ __r() {} }).evaluate,
      });

      expect(report.appsConnected).toBe(1);
      expect(readXcrun().some((argv) => argv[1] === 'create')).toBe(false);
      expect(readXcrun()).toContainEqual(['simctl', 'bootstatus', 'E2E-PARKED', '-b']);
      expect(readBinding(projectRoot)).toMatchObject({ device: { udid: 'E2E-PARKED' } });
      expect(readXcrun()).toContainEqual(['simctl', 'shutdown', 'E2E-PARKED']);
      expect(report.environment.boundDevice).toMatchObject({
        id: 'E2E-PARKED',
        action: 'reused',
        released: true,
        shutDown: true,
      });
      expect(phaseOf(report, 'boot-device')).toMatchObject({ status: 'ok' });
    });

    it('suggests a restart for the parked simulator when no app connected', async () => {
      const { projectRoot } = await boundFixtureAsync(PARKED);

      const { report } = await runSmokeAsync(projectRoot, ARGS, {
        env: { ...BOUND_ENV, AGENT_CLI_COLD_ATTACH_MS: '2000' },
      });

      expect(report.appsConnected).toBe(0);
      // The wait for the app was the harness budget, not the two-minute one.
      expect(phaseOf(report, 'app').ms).toBeLessThan(10_000);
      expect(report.environment).toMatchObject({ devServer: 'reused', device: 'booted' });
      expect(report.environment.boundDevice).toMatchObject({ id: 'E2E-PARKED', released: true });
      expect(report.followups[0].command).toBe(
        'npx @expo/agent-cli dev:stop && npx @expo/agent-cli dev --ios --detach --wait-ready --local'
      );
    });

    it('names the bound device it found the app on, and keeps it', async () => {
      const { projectRoot, readXcrun } = await boundFixtureAsync({
        udid: 'E2E-BOOTED',
        name: 'dogfood-explicit',
        state: 'Booted',
      });
      const before = readBinding(projectRoot);

      const { report } = await runSmokeAsync(projectRoot, ['--ios', '--json', '--timeout', '4s'], {
        env: BOUND_ENV,
        targets: [EXPO_GO_TARGET],
      });

      expect(report.environment).toMatchObject({ devServer: 'reused', device: 'reused' });
      expect(report.environment.boundDevice).toEqual({
        id: 'E2E-BOOTED',
        name: 'dogfood-explicit',
        action: 'existing',
        released: null,
        shutDown: false,
      });
      expect(report.environment.cleanup).toEqual([]);
      expect(readXcrun().some((argv) => argv[1] === 'shutdown')).toBe(false);
      expect(readBinding(projectRoot)?.device).toEqual(before?.device);
    });

    it('names the device its started dev server bound, and the release dev:stop did', async () => {
      const { projectRoot, readXcrun } = await boundFixtureAsync(PARKED);

      try {
        const report = await startingSmokeAsync(projectRoot, 9353, {
          AGENT_CLI_COLD_ATTACH_MS: '2000',
        });

        expect(report.environment.devServer).toBe('started');
        expect(phaseOf(report, 'app').ms).toBeLessThan(10_000);
        expect(report.environment.boundDevice).toEqual({
          id: 'E2E-PARKED',
          name: 'agent-cli deadbeef',
          action: 'reused',
          released: true,
          shutDown: true,
        });
        expect(report.environment.cleanup).toContainEqual(
          expect.objectContaining({ resource: 'device', target: 'E2E-PARKED', ok: true })
        );
        expect(readXcrun()).toContainEqual(['simctl', 'shutdown', 'E2E-PARKED']);
        // The run put back both the dev server and the device, so `navigate` alone has neither.
        expect(report.outcome).toBe('inconclusive');
        expect(report.followups.map((followup: any) => followup.command)).toEqual([
          'npx @expo/agent-cli dev --ios --detach --wait-ready --port 9353',
          'npx @expo/agent-cli navigate / --ios',
          'npx @expo/agent-cli smoke --ios --port 9353',
        ]);
      } finally {
        await releaseAsync(projectRoot);
      }
    });

    it('keeps the device that was bound and booted before its started dev server', async () => {
      const { projectRoot, readXcrun } = await boundFixtureAsync({
        udid: 'E2E-BOOTED',
        name: 'agent-cli f5ce27a6',
        state: 'Booted',
      });
      const before = readBinding(projectRoot);

      try {
        const report = await startingSmokeAsync(projectRoot, 9354, {
          STUB_EXPO_TARGETS: JSON.stringify([
            { ...EXPO_GO_TARGET, deviceName: 'agent-cli f5ce27a6' },
          ]),
        });

        expect(report.environment.devServer).toBe('started');
        expect(report.appsConnected).toBe(1);
        expect(report.environment.boundDevice).toEqual({
          id: 'E2E-BOOTED',
          name: 'agent-cli f5ce27a6',
          action: 'existing',
          released: null,
          shutDown: false,
        });
        expect(report.environment.cleanup.map((entry: any) => entry.resource)).toEqual([
          'dev-server',
        ]);
        expect(readXcrun().some((argv) => argv[1] === 'shutdown')).toBe(false);
        expect(readBinding(projectRoot)?.device).toEqual(before?.device);
      } finally {
        await releaseAsync(projectRoot);
      }
    });

    it('binds nothing and installs nothing under --no-start', async () => {
      const projectRoot = await devClientFixtureAsync({ ios: DEV_CLIENT_ID });
      const { calls: readXcrun } = await installStatefulXcrunAsync(projectRoot);
      const readNpx = await installStubNpxAsync(projectRoot);

      const { report } = await runSmokeAsync(projectRoot, [...ARGS, '--no-start'], {
        env: BOUND_ENV,
      });

      expect(readBinding(projectRoot)).toBeNull();
      expect(readXcrun().some((argv) => argv[1] === 'create' || argv[1] === 'bootstatus')).toBe(
        false
      );
      expect(readNpx().some((argv) => argv.includes('run:ios'))).toBe(false);
      expect(report.phases.some((phase: any) => phase.id === 'install-app')).toBe(false);
    });
  });
});
