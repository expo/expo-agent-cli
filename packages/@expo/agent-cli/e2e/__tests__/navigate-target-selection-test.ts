// @ref llp/0005-runtime-loop-tools.rfc.md §Pointing an app at this dev server
// The built CLI resolves the device, opens URLs through subprocesses, and polls a real HTTP
// server. Targets appear only after the recorded launcher open, not after an arbitrary delay.
import fs from 'node:fs';
import path from 'node:path';

import { devClientConnectUrl } from '../../src/navigate/connectUrl';
import { makeTarget } from '../../src/runtime/__tests__/targetSelectionFixtures';
import { EXPO_GO_APP_ID } from '../../src/runtime/appId';
import { appOnDevice, appRuntime, expoGoRuntimeTarget } from '../runtimeTargetFixtures';
import {
  installStubEasAsync,
  stubEasArgs,
  writeCloudBindingAsync,
  writeCloudSessionFileAsync,
} from '../stubEas';
import { executeAgentCliAsync, expoHomeOf, holdDevLockAsync, setupFixtureAsync } from '../utils';
import { NO_ANSWER, startStubDevServerAsync } from '../stubDevServer';
import {
  bindingFixture,
  BOOTED_SIMULATOR,
  EMULATOR_SERIAL,
  installStubAdbAsync,
  installStubXcrunAsync,
  stubEmulatorStatePath,
} from './installedAppStubs';

const APP_ID = 'com.example.demo';
const TWIN_SERIAL = 'emulator-5556';
const ROUTE = 'demoapp://profile/42';
const TUNNEL_HOST = 'stub-tunnel.example';

type Scenario = {
  name: string;
  backend: 'cloud' | 'local-ios' | 'local-android';
  platform: 'ios' | 'android';
  /** Flags after the route, besides the ones every row passes. */
  flags?: string[];
  /** `expo-go` is an Expo Go on the device that this run opens. */
  initial: 'own' | 'other' | 'expo-go' | 'own-and-expo-go' | 'empty';
  neverAttaches?: boolean;
  /**
   * What `pidof` answers when the recovery asks: the app runs (the default), the app does not run,
   * or `pidof` cannot run, so the recovery cannot tell.
   */
  pidof?: 'running' | 'none' | 'broken';
  /** The device refuses the link when the recovery opens it a second time. */
  reopenFails?: boolean;
  /** The app attaches only once this run has stopped it and opened the link again. */
  attachesAfterStop?: boolean;
  /** An Android app of another model is attached too, which this run must not stop or count. */
  otherModelApp?: boolean;
  /** A second emulator of the bound model is attached. With `leftover`, its app is on this server. */
  twin?: 'beside' | 'leftover';
  /** A second emulator of the bound model attaches with the app, while this run waits. */
  twinAttachesWhileWaiting?: boolean;
  /**
   * Both emulators open the app, and each app is silent when it is asked the first time. Another app
   * of the bound emulator attaches too, and hangs.
   */
  loadsSlowly?: boolean;
};
const scenarios: Scenario[] = [
  {
    name: 'no flag, Android session, only an iOS app attached',
    backend: 'cloud',
    platform: 'android',
    initial: 'other',
  },
  {
    name: 'no flag, Android session, its app attached',
    backend: 'cloud',
    platform: 'android',
    initial: 'own',
  },
  {
    name: 'no flag, iOS session, its app attached',
    backend: 'cloud',
    platform: 'ios',
    initial: 'own',
  },
  {
    name: 'no flag, iOS session, only a local simulator app attached',
    backend: 'cloud',
    platform: 'ios',
    initial: 'other',
  },
  {
    name: '--ios without --eas, iOS session, its app attached',
    backend: 'cloud',
    platform: 'ios',
    flags: ['--ios'],
    initial: 'own',
  },
  {
    name: '--ios --eas --app-id, iOS session, its app attached',
    backend: 'cloud',
    platform: 'ios',
    flags: ['--ios', '--eas', '--app-id', APP_ID],
    initial: 'own',
  },
  {
    name: 'iOS session, empty first list, then only a local app',
    backend: 'cloud',
    platform: 'ios',
    initial: 'empty',
    neverAttaches: true,
  },
  {
    name: '--ios, bound simulator A, only an app on B attached',
    backend: 'local-ios',
    platform: 'ios',
    flags: ['--ios'],
    initial: 'other',
  },
  {
    name: 'no flag, bound Android emulator, only an iOS app attached',
    backend: 'local-android',
    platform: 'android',
    initial: 'other',
  },
  {
    name: "no flag, bound Android emulator, only an iOS app and another model's Android app attached",
    backend: 'local-android',
    platform: 'android',
    initial: 'other',
    neverAttaches: true,
    otherModelApp: true,
  },
  {
    name: '--app-id names the build, bound Android emulator, only Expo Go attached',
    backend: 'local-android',
    platform: 'android',
    flags: ['--app-id', APP_ID],
    initial: 'expo-go',
  },
  {
    name: '--app-id names the build, bound Android emulator, only Expo Go ever attaches',
    backend: 'local-android',
    platform: 'android',
    flags: ['--app-id', APP_ID],
    initial: 'expo-go',
    neverAttaches: true,
  },
  {
    name: '--ios, --app-id names the build, bound simulator, only Expo Go attached',
    backend: 'local-ios',
    platform: 'ios',
    flags: ['--ios', '--app-id', APP_ID],
    initial: 'expo-go',
  },
  {
    name: 'no flag, bound Android emulator beside a twin, only the app of the twin attached',
    backend: 'local-android',
    platform: 'android',
    initial: 'own',
    neverAttaches: true,
    pidof: 'none',
    twin: 'leftover',
  },
  {
    name: 'no flag, bound Android emulator beside a twin, its app attached',
    backend: 'local-android',
    platform: 'android',
    initial: 'own',
    twin: 'beside',
  },
  {
    name: '--app-id names the build, bound Android emulator beside a twin, its busy app and Expo Go attached',
    backend: 'local-android',
    platform: 'android',
    flags: ['--app-id', APP_ID],
    initial: 'own-and-expo-go',
    twin: 'beside',
    loadsSlowly: true,
  },
  {
    name: 'no flag, bound Android emulator beside a twin, both apps attach and load slowly',
    backend: 'local-android',
    platform: 'android',
    initial: 'empty',
    twin: 'beside',
    loadsSlowly: true,
  },
  {
    name: 'no flag, bound Android emulator, the app is not running when the recovery asks',
    backend: 'local-android',
    platform: 'android',
    initial: 'empty',
    neverAttaches: true,
    pidof: 'none',
  },
  {
    name: 'no flag, bound Android emulator, pidof cannot run when the recovery asks',
    backend: 'local-android',
    platform: 'android',
    initial: 'empty',
    neverAttaches: true,
    pidof: 'broken',
  },
  {
    name: 'no flag, bound Android emulator, the device refuses the link the recovery opens a second time',
    backend: 'local-android',
    platform: 'android',
    initial: 'empty',
    neverAttaches: true,
    reopenFails: true,
  },
  {
    name: 'no flag, bound Android emulator, the app is not running and the device refuses the second link',
    backend: 'local-android',
    platform: 'android',
    initial: 'empty',
    neverAttaches: true,
    pidof: 'none',
    reopenFails: true,
  },
  {
    name: 'no flag, bound Android emulator, pidof cannot run and the device refuses the second link',
    backend: 'local-android',
    platform: 'android',
    initial: 'empty',
    neverAttaches: true,
    pidof: 'broken',
    reopenFails: true,
  },
  {
    name: 'no flag, Android session, the session refuses the second link',
    backend: 'cloud',
    platform: 'android',
    initial: 'empty',
    neverAttaches: true,
    reopenFails: true,
  },
  {
    name: 'no flag, Android session, never attaches',
    backend: 'cloud',
    platform: 'android',
    initial: 'empty',
    neverAttaches: true,
  },
  {
    name: 'no flag, bound Android emulator, the app attaches after the recovery stops it and opens the link again',
    backend: 'local-android',
    platform: 'android',
    initial: 'empty',
    attachesAfterStop: true,
  },
  {
    name: 'no flag, bound Android emulator, a twin attaches with the app while it waits',
    backend: 'local-android',
    platform: 'android',
    initial: 'empty',
    twinAttachesWhileWaiting: true,
  },
];

const PIDOF_ENV = {
  running: { STUB_ADB_PIDOF: '4242' },
  none: {},
  broken: { STUB_ADB_PIDOF_BROKEN: '1' },
} as const;

/** What the recovery could tell about the stop, which only a local `pidof` answers. */
const STOP_SEEN_STDERR = {
  running: 'The app was stopped and the link opened a second time, and that did not attach either.',
  none: 'The app was not running, so nothing was stopped; the link opened a second time',
  broken: 'link was opened again after a stop whose effect could not be checked',
} as const;

/** What a failed second open says about the stop before it. */
const REOPEN_FAILED_STDERR = {
  running: 'an app the stop closed stays closed',
  none: 'The app was not running, so nothing was stopped, and opening the link again failed',
  broken: "The stop's effect could not be checked, and opening the link again failed",
} as const;

async function deviceFixture(root: string, scenario: Scenario) {
  const xcrun = await installStubXcrunAsync(root, {
    simulators: [BOOTED_SIMULATOR, { udid: 'OTHER-SIM', name: 'Simulator B', state: 'Booted' }],
  });
  const localFile = await bindingFixture(root, BOOTED_SIMULATOR.udid, BOOTED_SIMULATOR.name);
  // Give every case a stub SDK so fact reads never consult a developer's adb.
  const adb = await installStubAdbAsync(root, APP_ID, {
    attached: scenario.backend === 'local-android',
  });
  if (scenario.backend === 'local-ios') {
    return {
      env: adb.env,
      opens: () =>
        xcrun
          .calls()
          .filter((args) => args[1] === 'openurl')
          .map((args) => args[3]!),
    };
  }
  await fs.promises.rm(localFile);
  if (scenario.backend === 'local-android') {
    return {
      env: adb.env,
      calls: adb.calls,
      failures: adb.failures,
      forceStops: () => adb.calls().filter((args) => args.includes('force-stop')),
      opens: () =>
        adb
          .calls()
          .filter((args) => args.includes('start') && args.includes('-d'))
          // adb forwards these quoted arguments to the device's shell.
          .map((args) => args[args.indexOf('-d') + 1]!.replace(/^'|'$/g, '')),
    };
  }
  await installStubEasAsync(root);
  await writeCloudSessionFileAsync(root, 'sess-e2e');
  await writeCloudBindingAsync(expoHomeOf(root), root, {
    id: 'sess-e2e',
    platform: scenario.platform,
  });
  return {
    env: { ...adb.env, STUB_SIM_PLATFORM: scenario.platform.toUpperCase() },
    opens: () =>
      stubEasArgs(root)
        .filter((args) => args[0] === 'simulator:exec' && args[3] === 'open')
        .map((args) => args[4]!),
  };
}

it.concurrent.each(scenarios)('$name', async (scenario) => {
  const root = await fs.promises.realpath(await setupFixtureAsync('dev-client-app'));
  const device = await deviceFixture(root, scenario);
  if (scenario.backend === 'local-android') {
    // The launcher's main activity and the recovery's force-stop both come from this config.
    const configPath = path.join(root, 'app.json');
    const { expo } = JSON.parse(await fs.promises.readFile(configPath, 'utf8'));
    await fs.promises.writeFile(
      configPath,
      JSON.stringify({ expo: { ...expo, android: { package: APP_ID } } })
    );
  }
  const own = makeTarget({
    id: 'own',
    appId: APP_ID,
    deviceName:
      scenario.platform === 'android'
        ? 'sdk_gphone64_arm64 - 15 - API 35'
        : scenario.backend === 'local-ios'
          ? BOOTED_SIMULATOR.name
          : 'iPhone 17',
  });
  const other = makeTarget({
    id: 'other',
    appId: 'host.exp.Exponent',
    deviceName: scenario.backend === 'local-ios' ? 'Simulator B' : BOOTED_SIMULATOR.name,
  });
  const otherModel = makeTarget({
    id: 'other-model',
    appId: 'host.exp.exponent',
    deviceName: 'Pixel 9 - 15 - API 35',
  });
  const expoGo = makeTarget({
    id: 'expo-go',
    appId: EXPO_GO_APP_ID[scenario.platform],
    deviceName: own.deviceName,
    webSocketDebuggerUrl: 'ws://x/?device=expo-go',
  });
  const hangs = makeTarget({
    id: 'hangs',
    appId: 'com.example.hangs',
    deviceName: own.deviceName,
    webSocketDebuggerUrl: 'ws://x/?device=hangs',
  });
  const initial = [
    ...{
      own: [own],
      other: [other],
      'expo-go': [expoGo],
      'own-and-expo-go': [own, expoGo],
      empty: [],
    }[scenario.initial],
    ...(scenario.otherModelApp ? [otherModel] : []),
  ];
  const twinApp = makeTarget({ ...own, id: 'twin', webSocketDebuggerUrl: 'ws://x/?device=twin' });
  const runtimes = {
    own: appOnDevice(root, scenario.twin === 'leftover' ? TWIN_SERIAL : EMULATOR_SERIAL),
    twin: appOnDevice(root, TWIN_SERIAL),
  };
  const asked = new Set<string>();
  let launcher = '';
  const server = await startStubDevServerAsync({
    projectRoot: root,
    ...(scenario.twin || scenario.twinAttachesWhileWaiting
      ? {
          inspectorEvaluate: (expression: string, device: string) => {
            if (device === 'expo-go') return undefined;
            const silent = device === 'hangs' || (scenario.loadsSlowly && !asked.has(device));
            asked.add(device);
            return silent
              ? NO_ANSWER
              : runtimes[device === 'twin' ? 'twin' : 'own'].evaluate(expression);
          },
        }
      : {}),
    manifestOrigin: scenario.backend === 'cloud' ? `https://${TUNNEL_HOST}` : undefined,
    targets: () => {
      if (scenario.twinAttachesWhileWaiting && device.opens().includes(launcher)) {
        fs.writeFileSync(stubEmulatorStatePath(root), `${TWIN_SERIAL}\n`);
      }
      return scenario.attachesAfterStop
        ? device.forceStops!().length > 0
          ? [own]
          : []
        : device.opens().includes(launcher)
          ? scenario.neverAttaches
            ? scenario.initial === 'expo-go'
              ? initial
              : [other, ...(scenario.otherModelApp ? [otherModel] : [])]
            : [...initial, ...(scenario.loadsSlowly ? [twinApp, hangs] : []), own]
          : initial;
    },
  });
  launcher = devClientConnectUrl(
    'demoapp',
    scenario.backend === 'cloud' ? TUNNEL_HOST : new URL(server.url).host,
    scenario.backend === 'cloud' ? 'tunnel' : null,
    true
  );
  if (scenario.twin) {
    await fs.promises.writeFile(stubEmulatorStatePath(root), `${TWIN_SERIAL}\n`);
  }
  const releaseLock = await holdDevLockAsync(root, {
    url: server.url,
    port: server.port,
    pid: process.pid,
    startedAt: new Date().toISOString(),
    projectRoot: root,
  });
  try {
    const result = await executeAgentCliAsync(
      root,
      [
        'navigate',
        '/profile/42',
        ...(scenario.flags ?? []),
        '--scheme',
        'demoapp',
        '--no-route-check',
        '--attach-timeout',
        scenario.loadsSlowly ? '10s' : '2s',
        '--json',
        '--no-followups',
      ],
      {
        reject: false,
        env: {
          ...device.env,
          ...PIDOF_ENV[scenario.pidof ?? 'running'],
          ...(scenario.reopenFails
            ? { STUB_ADB_START_FAILS_AFTER_STOP: '1', STUB_SIM_OPEN_FAILS_AFTER_CLOSE: '1' }
            : {}),
        },
      }
    );
    expect(result.exitCode, result.all).toBe(scenario.neverAttaches ? 22 : 0);
    const report = JSON.parse(result.stdout);
    expect(report).toMatchObject({
      deviceBackend: scenario.backend,
      platform: scenario.platform,
      url: ROUTE,
      attached: !scenario.neverAttaches,
    });
    // An app on the other device neither counts as attached nor holds the launcher.
    const ownAttached = scenario.initial.startsWith('own') && scenario.twin !== 'leftover';
    const stuck = !!(scenario.neverAttaches || scenario.attachesAfterStop);
    const recovers = stuck && scenario.platform === 'android' && scenario.backend !== 'local-ios';
    const stopSeen =
      scenario.backend === 'local-android' ? (scenario.pidof ?? 'running') : 'broken';
    // A refused component open is followed by one ordinary open of the same link.
    const recoveryOpens = !recovers
      ? []
      : scenario.reopenFails && scenario.backend === 'local-android'
        ? [launcher, launcher]
        : [launcher];
    // Only a loaded app gets the route link. A stub that threw left its stack in `failures()`.
    expect(device.opens(), `${result.all}\n${device.failures?.() ?? ''}`).toEqual([
      ...(ownAttached ? [] : [launcher, ...recoveryOpens]),
      ...(scenario.neverAttaches ? [] : [ROUTE]),
    ]);
    expect(report.routeSent).toBe(!scenario.neverAttaches);
    if (!recovers) expect(device.forceStops?.() ?? []).toEqual([]);
    expect(report.attachRecovered).toBe(
      recovers && stopSeen === 'running' && !scenario.reopenFails
    );
    if (ownAttached) expect(report.launch).toBeNull();
    else expect(report.launch).toMatchObject({ url: launcher, exitCode: 0 });
    if (scenario.neverAttaches && scenario.platform === 'android') {
      const named = scenario.flags?.includes('--app-id') === true;
      expect(result.stderr).toContain(`no ${named ? APP_ID : 'android'} app connected`);
      expect(result.stderr.includes(`Only ${APP_ID} counts as connected`)).toBe(named);
      expect(result.stderr).toContain('accepted the intent and nothing more');
      expect(result.stderr).toContain(
        scenario.reopenFails
          ? REOPEN_FAILED_STDERR[stopSeen]
          : STOP_SEEN_STDERR[recovers ? stopSeen : 'running']
      );
      if (stopSeen !== 'running' || scenario.reopenFails)
        expect(result.stderr).not.toContain(
          'The app was stopped and the link opened a second time'
        );
      if (scenario.reopenFails) {
        expect(result.stderr).not.toContain('opened a second time');
        if (stopSeen !== 'running') expect(result.stderr).not.toContain('stays closed');
      }
    }
    if (device.calls) {
      const calls = device.calls();
      const startOf = (url: string) =>
        calls.findIndex((args) => args.includes('start') && args.some((arg) => arg.includes(url)));
      if (!ownAttached) {
        // The launcher goes to the main activity by component: a VIEW intent reaches the
        // dev launcher before its app runs, and the app lands on an error screen.
        const launch = calls[startOf(launcher)]!.join(' ');
        expect(launch).toContain(`-n '${APP_ID}/.MainActivity'`);
        expect(launch).not.toContain('android.intent.action.VIEW');
      }
      if (scenario.twin === 'beside' && !ownAttached) {
        // The link would load against a port nothing on the device listens on, if it came first.
        expect(report.reversedPort).toBe(server.port);
        const reverse = calls.findIndex(
          (args) => args[2] === 'reverse' && args[3] === `tcp:${server.port}`
        );
        expect(reverse).toBeGreaterThan(-1);
        expect(reverse).toBeLessThan(startOf(launcher));
      }
      if (scenario.neverAttaches) {
        // The recovery stops the configured app, not the app of another model.
        const stops = device.forceStops!();
        expect(stops.length).toBeGreaterThan(0);
        for (const args of stops) expect(args.at(-1)!.replace(/^'|'$/g, '')).toBe(APP_ID);
      }
    }
  } finally {
    await releaseLock();
    await server.close();
  }
});

it('recovers an Expo Go run by stopping Expo Go, not the android.package of the config', async () => {
  const root = await fs.promises.realpath(await setupFixtureAsync('go-app'));
  const device = await deviceFixture(root, {
    name: 'expo go',
    backend: 'local-android',
    platform: 'android',
    initial: 'empty',
  });
  const configPath = path.join(root, 'app.json');
  const { expo } = JSON.parse(await fs.promises.readFile(configPath, 'utf8'));
  await fs.promises.writeFile(
    configPath,
    JSON.stringify({ expo: { ...expo, android: { package: APP_ID } } })
  );
  const server = await startStubDevServerAsync({ projectRoot: root, targets: () => [] });
  const releaseLock = await holdDevLockAsync(root, {
    url: server.url,
    port: server.port,
    pid: process.pid,
    startedAt: new Date().toISOString(),
    projectRoot: root,
  });
  try {
    const result = await executeAgentCliAsync(
      root,
      ['navigate', '/profile/42', '--no-route-check', '--attach-timeout', '2s', '--json'],
      { reject: false, env: { ...device.env, STUB_ADB_PIDOF: '4242' } }
    );
    expect(result.exitCode, result.all).toBe(22);
    const stops = device.forceStops!();
    expect(stops.length).toBeGreaterThan(0);
    for (const args of stops) expect(args.at(-1)!.replace(/^'|'$/g, '')).toBe('host.exp.exponent');
    expect(result.stderr).toContain(
      'The app was stopped and the link opened a second time, and that did not attach either.'
    );
  } finally {
    await releaseLock();
    await server.close();
  }
});

// @ref llp/0005-runtime-loop-tools.rfc.md §A loaded app — a stop discards the load in progress.
it.each([
  { name: 'that stays listed', listedForAnswers: Infinity },
  // The list is empty after two polls asked the app. The app that the wait saw is the answer.
  { name: 'that leaves the list before the wait ends', listedForAnswers: 4 },
])('does not stop an Android app that ran no bundle, $name', async ({ listedForAnswers }) => {
  const root = await fs.promises.realpath(await setupFixtureAsync('go-app'));
  const device = await deviceFixture(root, {
    name: 'no bundle',
    backend: 'local-android',
    platform: 'android',
    initial: 'empty',
  });
  const runtime = appRuntime({});
  const server = await startStubDevServerAsync({
    projectRoot: root,
    targets: () =>
      runtime.answers().length < listedForAnswers ? [expoGoRuntimeTarget('android')] : [],
    inspectorEvaluate: runtime.evaluate,
  });
  const releaseLock = await holdDevLockAsync(root, {
    url: server.url,
    port: server.port,
    pid: process.pid,
    startedAt: new Date().toISOString(),
    projectRoot: root,
  });
  try {
    const result = await executeAgentCliAsync(
      root,
      ['navigate', '/profile/42', '--no-route-check', '--attach-timeout', '2s', '--json'],
      { reject: false, env: { ...device.env, STUB_ADB_PIDOF: '4242' } }
    );
    expect(result.exitCode, result.all).toBe(22);
    expect(JSON.parse(result.stdout)).toMatchObject({ attached: true, appLoaded: false });
    expect(device.forceStops!()).toEqual([]);
  } finally {
    await releaseLock();
    await server.close();
  }
});

it('--print-url scopes to the bound EAS session like navigate, so an iOS Expo Go app does not count', async () => {
  const root = await fs.promises.realpath(await setupFixtureAsync('dev-client-app'));
  const device = await deviceFixture(root, scenarios[0]!);
  const server = await startStubDevServerAsync({
    projectRoot: root,
    manifestOrigin: `https://${TUNNEL_HOST}`,
    targets: () => [
      makeTarget({
        id: 'other',
        appId: 'host.exp.Exponent',
        deviceName: BOOTED_SIMULATOR.name,
      }),
    ],
  });
  const releaseLock = await holdDevLockAsync(root, {
    url: server.url,
    port: server.port,
    pid: process.pid,
    startedAt: new Date().toISOString(),
    projectRoot: root,
  });
  try {
    const result = await executeAgentCliAsync(
      root,
      ['navigate', '/profile/42', '--print-url', '--no-route-check', '--json', '--no-followups'],
      { reject: false, env: device.env }
    );
    expect(result.exitCode, result.all).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      url: 'exp+dev-client-app://profile/42',
      printUrl: true,
    });
    expect(device.opens()).toEqual([]);
  } finally {
    await releaseLock();
    await server.close();
  }
});

it('--print-url reads the bound emulator beside a twin as navigate does', async () => {
  const root = await fs.promises.realpath(await setupFixtureAsync('dev-client-app'));
  const scenario = scenarios.find((each) => each.backend === 'local-android')!;
  const device = await deviceFixture(root, scenario);
  await fs.promises.writeFile(stubEmulatorStatePath(root), `${TWIN_SERIAL}\n`);
  const server = await startStubDevServerAsync({
    projectRoot: root,
    targets: [
      makeTarget({
        id: 'go',
        appId: 'host.exp.exponent',
        deviceName: 'sdk_gphone64_arm64 - 15 - API 35',
      }),
    ],
    inspectorSocket: 'no-debugger',
  });
  const releaseLock = await holdDevLockAsync(root, {
    url: server.url,
    port: server.port,
    pid: process.pid,
    startedAt: new Date().toISOString(),
    projectRoot: root,
  });
  try {
    const result = await executeAgentCliAsync(
      root,
      ['navigate', '/profile/42', '--print-url', '--no-route-check', '--json', '--no-followups'],
      {
        reject: false,
        env: {
          ...device.env,
          AGENT_CLI_NO_DEVICE: '0',
          STUB_ADB_PIDOF: '4242',
        },
      }
    );
    expect(result.exitCode, result.all).toBe(0);
    // The Expo Go app on the bound emulator is the app; its link is the Expo Go one.
    expect(JSON.parse(result.stdout).url).toMatch(/^exp:\/\//);
  } finally {
    await releaseLock();
    await server.close();
  }
});

describe('--print-url beside an unreadable binding file', () => {
  const PRINT_URL = ['navigate', '/profile/42', '--print-url', '--no-route-check', '--json'];

  async function setupAsync(targets: ReturnType<typeof makeTarget>[]) {
    const root = await fs.promises.realpath(await setupFixtureAsync('dev-client-app'));
    const scenario = scenarios.find((each) => each.backend === 'local-ios')!;
    const device = await deviceFixture(root, scenario);
    await fs.promises.writeFile(
      await bindingFixture(root, BOOTED_SIMULATOR.udid, BOOTED_SIMULATOR.name),
      '{not json'
    );
    const server = await startStubDevServerAsync({ projectRoot: root, targets: () => targets });
    const releaseLock = await holdDevLockAsync(root, {
      url: server.url,
      port: server.port,
      pid: process.pid,
      startedAt: new Date().toISOString(),
      projectRoot: root,
    });
    return {
      root,
      env: { ...device.env, AGENT_CLI_NO_DEVICE: '0' },
      close: async () => {
        await releaseLock();
        await server.close();
      },
    };
  }

  it('prints the URL when the dev server lists no app', async () => {
    const { root, env, close } = await setupAsync([]);
    try {
      const result = await executeAgentCliAsync(root, PRINT_URL, { reject: false, env });
      expect(result.exitCode, result.all).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({
        url: 'exp+dev-client-app://profile/42',
        printUrl: true,
      });
    } finally {
      await close();
    }
  });

  // Only macOS reads a local iOS binding, so only there can an unreadable one refuse.
  it.skipIf(process.platform !== 'darwin')(
    'refuses with NO_BOUND_DEVICE once the dev server lists an app',
    async () => {
      const { root, env, close } = await setupAsync([
        makeTarget({ id: 'go', appId: 'host.exp.Exponent', deviceName: BOOTED_SIMULATOR.name }),
      ]);
      try {
        const result = await executeAgentCliAsync(root, PRINT_URL, { reject: false, env });
        expect(result.exitCode, result.all).toBe(7);
        expect(JSON.parse(result.stdout).error.code).toBe('NO_BOUND_DEVICE');
      } finally {
        await close();
      }
    }
  );
});
