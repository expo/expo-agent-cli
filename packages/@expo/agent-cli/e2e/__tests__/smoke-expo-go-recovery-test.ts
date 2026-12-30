// @ref llp/0005-runtime-loop-tools.rfc.md §Two mismatches, two next actions
import { devClientConnectUrl } from '../../src/navigate/connectUrl';
import { EXPO_GO_APP_ID } from '../../src/runtime/appId';
import { startStubDevServerAsync } from '../stubDevServer';
import { appRuntime, expoGoRuntimeTarget, runtimeTarget } from '../runtimeTargetFixtures';
import { executeAgentCliAsync, holdLockForAsync } from '../utils';
import { installStubAdbAsync } from './installedAppStubs';
import { devClientFixtureAsync, phaseOf, writeRoutesAsync } from './smokeFixtures';

const APP_ID = 'com.example.recovery';

it.each([
  { state: 'does not run', behind: false },
  // iOS suspends an app that is not in front, so the gate cannot read this build where it is.
  { state: 'runs behind Expo Go', behind: true },
])('leaves Expo Go for a build that $state', async ({ behind }) => {
  const projectRoot = await devClientFixtureAsync({ android: APP_ID });
  // The caller names no route, and the project has no `/`.
  await writeRoutesAsync(projectRoot, ['beans.tsx']);
  const adb = await installStubAdbAsync(projectRoot, APP_ID);
  const expoGo = expoGoRuntimeTarget('android');
  const build = runtimeTarget('build', { appId: APP_ID, deviceName: expoGo.deviceName });
  let launcher = '';
  const server = await startStubDevServerAsync({
    projectRoot,
    // Each app stays until the device stops it. A stopped build comes only from its launcher URL.
    targets: () => {
      const calls = adb.calls().map((args) => args.join(' '));
      const stopped = (appId: string) =>
        calls.some((call) => call.includes('force-stop') && call.includes(appId));
      const opened = calls.some((call) => call.includes(launcher));
      return [
        ...(opened || (behind && !stopped(APP_ID)) ? [build] : []),
        ...(stopped(EXPO_GO_APP_ID.android) ? [] : [expoGo]),
      ];
    },
    inspectorEvaluate: appRuntime({ __r() {} }).evaluate,
  });
  launcher = devClientConnectUrl('exp+dev-client-fresh-app', new URL(server.url).host, null, true);
  const release = await holdLockForAsync(projectRoot, server);
  const runAsync = (args: string[]) =>
    executeAgentCliAsync(projectRoot, args, {
      reject: false,
      env: { ...adb.env, AGENT_CLI_NO_DEVICE: '0', STUB_ADB_PIDOF: '4242' },
    });
  try {
    const args = ['--android', '--no-start', '--no-screenshot', '--window', '100ms', '--json'];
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
    expect(adb.calls().flat().join(' ')).toContain(launcher);
  } finally {
    release();
    await server.close();
  }
});
