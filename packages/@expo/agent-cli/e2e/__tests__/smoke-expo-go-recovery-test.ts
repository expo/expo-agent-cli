// @ref llp/0005-runtime-loop-tools.rfc.md §Two mismatches, two next actions
import { devClientConnectUrl } from '../../src/navigate/connectUrl';
import { EXPO_GO_APP_ID } from '../../src/runtime/appId';
import { startStubDevServerAsync } from '../stubDevServer';
import { appRuntime, expoGoRuntimeTarget, runtimeTarget } from '../runtimeTargetFixtures';
import { executeAgentCliAsync, holdLockForAsync } from '../utils';
import { installStubAdbAsync, installStubXcrunAsync, BOOTED_SIMULATOR } from './installedAppStubs';
import { devClientFixtureAsync, phaseOf, writeRoutesAsync } from './smokeFixtures';

const APP_ID = 'com.example.recovery';

const ON_DEVICE = {
  android: {
    stopVerb: 'force-stop',
    install: (root: string, bound = true) => installStubAdbAsync(root, APP_ID, { bound }),
  },
  ios: {
    stopVerb: 'terminate',
    install: async (root: string, bind = true) => ({
      ...(await installStubXcrunAsync(root, { simulators: [BOOTED_SIMULATOR], bind })),
      env: {},
    }),
  },
};

// iOS suspends an app that is not in front, so the gate cannot read a build behind Expo Go.
const platforms = (['android', 'ios'] as const).filter(
  (platform) => platform === 'android' || process.platform === 'darwin'
);
const scenarios = platforms.flatMap((platform) => [
  { platform, state: 'does not run', behind: false },
  { platform, state: 'runs behind Expo Go', behind: true },
]);

it.each(scenarios)(
  'leaves Expo Go on $platform for a build that $state',
  async ({ platform, behind }) => {
    const projectRoot = await devClientFixtureAsync({ [platform]: APP_ID });
    // The caller names no route, and the project has no `/`.
    await writeRoutesAsync(projectRoot, ['beans.tsx']);
    const device = await ON_DEVICE[platform].install(projectRoot);
    const expoGo = expoGoRuntimeTarget(platform);
    const build = runtimeTarget('build', { appId: APP_ID, deviceName: expoGo.deviceName });
    let launcher = '';
    const server = await startStubDevServerAsync({
      projectRoot,
      // Each app stays until the device stops it. A stopped build comes only from its launcher URL.
      targets: () => {
        const calls = device.calls().map((args) => args.join(' '));
        const stopped = (appId: string) =>
          calls.some((call) => call.includes(ON_DEVICE[platform].stopVerb) && call.includes(appId));
        const opened = calls.some((call) => call.includes(launcher));
        return [
          ...(opened || (behind && !stopped(APP_ID)) ? [build] : []),
          ...(stopped(EXPO_GO_APP_ID[platform]) ? [] : [expoGo]),
        ];
      },
      inspectorEvaluate: appRuntime({ __r() {} }).evaluate,
    });
    launcher = devClientConnectUrl(
      'exp+dev-client-fresh-app',
      new URL(server.url).host,
      null,
      true
    );
    const release = await holdLockForAsync(projectRoot, server);
    const runAsync = (args: string[]) =>
      executeAgentCliAsync(projectRoot, args, {
        reject: false,
        env: { ...device.env, AGENT_CLI_NO_DEVICE: '0', STUB_ADB_PIDOF: '4242' },
      });
    try {
      const args = [
        `--${platform}`,
        '--no-start',
        '--no-screenshot',
        '--window',
        '100ms',
        '--json',
      ];
      const first = await runAsync(['smoke', ...args]);
      const report = JSON.parse(first.stdout);
      expect(first.exitCode, first.all).toBe(22);
      expect(report.appMismatchKind).toBe('expo-go-incompatible');

      const commands = String(report.followups[0].command)
        .split(' && ')
        .map((command) => command.replace('npx @expo/agent-cli ', '').split(' '));
      const again = commands.pop()!;
      for (const stop of commands) {
        const stopped = await runAsync(stop);
        expect(stopped.exitCode, stopped.all).toBe(0);
      }
      const second = await runAsync(again);
      expect(second.exitCode, second.all).toBe(0);
      expect(phaseOf(JSON.parse(second.stdout), 'app').status).toBe('ok');
      expect(device.calls().flat().join(' ')).toContain(launcher);
    } finally {
      release();
      await server.close();
    }
  }
);

// For example after `npx expo start --ios`, or when the lease ended.
it.each(platforms)('binds a device first when Expo Go on %s has none', async (platform) => {
  const projectRoot = await devClientFixtureAsync({ [platform]: APP_ID });
  const device = await ON_DEVICE[platform].install(projectRoot, false);
  const server = await startStubDevServerAsync({
    projectRoot,
    targets: [expoGoRuntimeTarget(platform)],
    inspectorEvaluate: appRuntime({ __r() {} }).evaluate,
  });
  const release = await holdLockForAsync(projectRoot, server);
  const runAsync = (args: string[]) =>
    executeAgentCliAsync(projectRoot, [...args, '--json'], {
      reject: false,
      env: { ...device.env, AGENT_CLI_NO_DEVICE: '0', STUB_ADB_PIDOF: '4242' },
    });
  try {
    const smoke = await runAsync(['smoke', `--${platform}`, '--no-start', '--no-screenshot']);
    const report = JSON.parse(smoke.stdout);
    expect(report.appMismatchKind, smoke.all).toBe('expo-go-incompatible');
    expect(report.followups[0].command).toBe(
      `npx @expo/agent-cli dev:stop && npx @expo/agent-cli dev --${platform} --detach --wait-ready`
    );
    // The reason for that command: no stop can reach this Expo Go.
    const stop = await runAsync(['runtime:stop', `--${platform}`]);
    expect(stop.exitCode, stop.all).toBe(20);
  } finally {
    release();
    await server.close();
  }
});
