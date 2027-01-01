// @ref llp/0018-interaction-commands.rfc.md §What covers the app
// Something can be in front of the app: LogBox, a native dialog, or another app. The commands that
// describe the screen say so, and `smoke` does not pass.
import fs from 'node:fs';
import path from 'node:path';

import {
  appRoot,
  devToolsHook,
  logBoxRoot,
  RENDER_ERROR_LOG,
  routerScreen,
} from '../../src/runtime/interact/__tests__/fiberTree';
import { UNTRUSTED_OUTPUT_BEGIN } from '../../src/runtime/untrusted';
import { shellLine } from '../../src/utils/shellLine';
import { alertAnswer, IOS_ELEMENTS } from '../alertAnswers';
import { appRuntime, runtimeTarget } from '../runtimeTargetFixtures';
import { startStubDevServerAsync } from '../stubDevServer';
import {
  installStubEasAsync,
  stubEasArgs,
  writeCloudBindingAsync,
  writeCloudSessionFileAsync,
} from '../stubEas';
import { executeAgentCliAsync, expoHomeOf, setupFixtureAsync, stubExpoEnv } from '../utils';
import {
  appStartedMarkerPath,
  bindingFixture,
  BOOTED_SIMULATOR,
  EMULATOR_SERIAL,
  installStubAdbAsync,
  installStubXcrunAsync,
} from './installedAppStubs';

type Platform = 'ios' | 'android';

const APP_ID = 'dev.expo.parcels';

const ALERT = { title: 'Delete parcel?', message: 'You cannot undo this.', buttons: ['No', 'Yes'] };
const ERROR_LINE = RENDER_ERROR_LOG.message.content.split('\n')[0]!;

interface AppModel {
  appState: string;
  /** Whether React has a tree of the app. An uncaught error removes it. */
  mounted: boolean;
  logBox: 'absent' | 'closed' | 'open';
}

/** An app with one button. `press` is what the button does to the app. */
function stubApp(start: Partial<AppModel> = {}, press: Partial<AppModel> = {}) {
  const app: AppModel = { appState: 'active', mounted: true, logBox: 'absent', ...start };
  const button = {
    name: 'Pressable',
    props: { testID: 'open', onPress: () => Object.assign(app, press) },
    children: [{ name: 'RCTView' }],
  };
  const hook = () =>
    devToolsHook([
      ...(app.mounted ? [appRoot([routerScreen('SceneView', 'home', true, [button])])] : []),
      ...(app.logBox === 'absent' ? [] : [logBoxRoot(app.logBox === 'open' ? 0 : -1)]),
    ]);
  return appRuntime({
    __r() {},
    get __REACT_DEVTOOLS_GLOBAL_HOOK__() {
      return hook();
    },
    nativeModuleProxy: {
      AppState: {
        getCurrentAppState: (answer: (state: object) => void) => {
          answer({ app_state: app.appState });
        },
      },
    },
  }).evaluate;
}

const DEVICE_NAMES = {
  local: { ios: BOOTED_SIMULATOR.name, android: 'sdk_gphone64_arm64 - 15 - API 35' },
  eas: { ios: 'iPhone 17', android: 'sdk_gphone64_x86_64 - 15 - API 35' },
};

async function runAsync(
  args: string[],
  {
    platform,
    device = 'local',
    alert,
    elements = IOS_ELEMENTS.alert,
    app = stubApp(),
    isBooted = true,
    errorInWindow,
  }: {
    platform: Platform;
    device?: 'local' | 'eas';
    alert?: string;
    /** The elements on the screen of the EAS session. */
    elements?: object[];
    app?: (expression: string) => unknown;
    /** A run that boots the simulator also shuts it down. */
    isBooted?: boolean;
    errorInWindow?: string;
  }
) {
  const root = await fs.promises.realpath(await setupFixtureAsync('go-app'));
  const env: Record<string, string> = { ...stubExpoEnv(root), AGENT_CLI_NO_DEVICE: '0' };
  if (device === 'eas') {
    await installStubXcrunAsync(root, { bind: false });
    await installStubEasAsync(root);
    await writeCloudBindingAsync(expoHomeOf(root), root, { platform, id: 'A' });
    await writeCloudSessionFileAsync(root, 'A');
    env.STUB_SIM_STORE = path.join(root, '.stub-sessions.json');
    env.STUB_SIM_SESSIONS = '0';
    if (alert) env.STUB_SIM_ALERT = alert;
    env.STUB_SIM_ELEMENTS = JSON.stringify(elements);
    fs.writeFileSync(
      env.STUB_SIM_STORE,
      JSON.stringify([
        {
          id: 'A',
          type: 'agent-device',
          platform: platform.toUpperCase(),
          status: 'IN_PROGRESS',
          createdAt: new Date().toISOString(),
        },
      ])
    );
  } else if (platform === 'ios') {
    const state = isBooted ? 'Booted' : 'Shutdown';
    await installStubXcrunAsync(root, { simulators: [{ ...BOOTED_SIMULATOR, state }] });
    await bindingFixture(root, BOOTED_SIMULATOR.udid, BOOTED_SIMULATOR.name);
  } else {
    Object.assign(env, (await installStubAdbAsync(root, APP_ID)).env);
  }
  const stub = await startStubDevServerAsync({
    projectRoot: root,
    targets: [
      runtimeTarget(platform, {
        deviceName: DEVICE_NAMES[device][platform],
        appId: APP_ID,
      }),
    ],
    inspectorEvaluate: app,
    targetsAppearWithFile: isBooted ? null : appStartedMarkerPath(root),
    ...(errorInWindow == null ? {} : { inspectorErrors: { [platform]: errorInWindow } }),
  });
  try {
    const smokeArgs = args[0] === 'smoke' ? ['--no-screenshot', '--window', '300ms', '--json'] : [];
    const result = await executeAgentCliAsync(
      root,
      [...args, ...smokeArgs, '--dev-server-url', stub.url],
      {
        env,
        reject: false,
      }
    );
    return { ...result, root };
  } finally {
    await stub.close();
  }
}

const UNCAUGHT = { mounted: false, logBox: 'open' } as const;

describe.concurrent('an error of the app', () => {
  it.each([
    { command: ['runtime:tree'], exitCode: 0 },
    { command: ['runtime:tree', '--testID', 'open'], exitCode: 20 },
    { command: ['runtime:tap', 'open'], exitCode: 20 },
    { command: ['runtime:type', 'a', '--testID', 'open'], exitCode: 20 },
  ])('is what $command reports', async ({ command, exitCode }) => {
    const run = await runAsync(command, { platform: 'android', app: stubApp(UNCAUGHT) });

    expect(run.exitCode).toBe(exitCode);
    const [ours, theirs] = run.stdout.split(UNTRUSTED_OUTPUT_BEGIN);
    expect(ours).toContain('LogBox');
    expect(theirs).toContain(ERROR_LINE);
    expect(theirs).not.toContain('logbox-');
    const output = `${run.stdout}\n${run.stderr}`;
    expect(output).toContain('runtime:errors');
    expect(output).not.toContain('React Navigation');
    expect(output).not.toContain('runtime:tree --all');
  });

  // The user can close LogBox, and it opens up to one second after the error.
  it('is suggested when React has no tree of the app and LogBox is closed', async () => {
    const run = await runAsync(['runtime:tap', 'open'], {
      platform: 'android',
      app: stubApp({ mounted: false, logBox: 'closed' }),
    });

    expect(run.exitCode).toBe(20);
    expect(run.stdout).toContain('React has no tree of the app');
    expect(run.stderr).toContain('runtime:errors');
    expect(`${run.stdout}${run.stderr}`).not.toContain('React Navigation');
  });

  // The error came before the window of this run, so no record of it is in the window.
  it('stops a pass of smoke', async () => {
    const run = await runAsync(['smoke', '--ios', '--no-start', '--no-reload'], {
      platform: 'ios',
      app: stubApp({ logBox: 'open' }),
    });

    expect(run.exitCode).toBe(22);
    const report = JSON.parse(run.stdout);
    expect(report).toMatchObject({
      outcome: 'inconclusive',
      coveredBy: { kind: 'error-overlay', message: ERROR_LINE },
    });
    expect(report.followups[0].id).toBe('runtime-errors');
  });

  it('is the finding of smoke when it is in the window', async () => {
    const run = await runAsync(['smoke', '--android', '--no-start', '--no-reload'], {
      platform: 'android',
      app: stubApp(UNCAUGHT),
      errorInWindow: `TypeError: ${ERROR_LINE}\n    at Home (src/app/index.tsx:10:5)`,
    });

    expect(run.exitCode).toBe(20);
    expect(run.stderr).toContain('The smoke gate failed at "errors".');
  });

  it('tells how to open the app again when smoke shut the simulator down', async () => {
    const run = await runAsync(['smoke', '--ios'], {
      platform: 'ios',
      app: stubApp({ logBox: 'open' }),
      isBooted: false,
    });

    expect(run.exitCode).toBe(22);
    const { followups } = JSON.parse(run.stdout);
    expect(followups.map(({ id }: { id: string }) => id)).toEqual([
      'dev-restart',
      'navigate',
      'runtime-errors',
    ]);
  });

  it('is what a verified tap reports when the handler caused it', async () => {
    const run = await runAsync(['runtime:tap', 'open', '--verify', '--json'], {
      platform: 'android',
      app: stubApp({}, UNCAUGHT),
    });

    const report = JSON.parse(run.stdout);
    expect(report).toMatchObject({
      called: true,
      appMounted: false,
      coveredBy: { kind: 'error-overlay', message: ERROR_LINE },
    });
    expect(report.followups.map(({ id }: { id: string }) => id)).toEqual(['runtime-errors']);
  });
});

const PRESS = shellLine(['press', '@eN', '--settle']);

describe.concurrent.each(['ios', 'android'] as const)(
  'a dialog on an EAS session (%s)',
  (platform) => {
    const dialog = { platform, device: 'eas', alert: alertAnswer(platform, ALERT) } as const;
    // The iOS controller gives no message.
    const coveredBy = {
      kind: 'native-dialog',
      title: ALERT.title,
      message: platform === 'ios' ? null : ALERT.message,
      buttons: ALERT.buttons,
    };

    it('is named by a verified tap, with the commands that press a button', async () => {
      const [text, json] = await Promise.all([
        runAsync(['runtime:tap', 'open', '--verify'], dialog),
        runAsync(['runtime:tap', 'open', '--verify', '--json'], dialog),
      ]);

      const [ours, theirs] = text.stdout.split(UNTRUSTED_OUTPUT_BEGIN);
      expect(ours).toContain('native dialog is in front of the app');
      expect(ours).not.toContain(ALERT.title);
      expect(theirs).toContain(`"${ALERT.title}"`);
      expect(theirs).toContain('[No] [Yes]');
      expect(theirs).not.toContain('nothing at all');

      const report = JSON.parse(json.stdout);
      expect(report).toMatchObject({ ok: true, verify: { changed: false }, coveredBy });
      expect(report.untrusted).toContain('coveredBy.title');
      expect(report.followups[0]).toMatchObject({
        command: report.coveredBy.command,
        why: expect.stringContaining(PRESS),
      });
    });

    it('stops a pass of smoke', async () => {
      const run = await runAsync(['smoke', `--${platform}`, '--no-start', '--no-reload'], dialog);

      const report = JSON.parse(run.stdout);
      expect(run.exitCode).toBe(22);
      expect(report).toMatchObject({ outcome: 'inconclusive', focusedScreen: 'home', coveredBy });
      expect(report.followups.map(({ id }: { id: string }) => id)).toEqual([
        'answer-dialog',
        'smoke-again',
      ]);
      expect(run.stderr).toContain('native dialog is in front of the app');
    });

    it('is asked for once, and not by a command that makes no claim about it', async () => {
      const reads = (root: string) =>
        stubEasArgs(root).filter((argv) => argv.includes('alert')).length;
      const [tree, tap, verified] = await Promise.all([
        runAsync(['runtime:tree'], dialog),
        runAsync(['runtime:tap', 'open'], dialog),
        runAsync(['runtime:tap', 'open', '--verify'], dialog),
      ]);
      expect([tree, tap, verified].map(({ root }) => reads(root))).toEqual([0, 0, 1]);
    });
  }
);

// On iOS, `alert get` also answers with a half-height sheet or a popover of the app.
it('a sheet of the app on an EAS session (ios) is not a dialog, and smoke passes', async () => {
  const alert = alertAnswer('ios', { title: 'Filters', buttons: ['Apply'] });
  const run = await runAsync(['smoke', '--ios', '--no-start', '--no-reload'], {
    platform: 'ios',
    device: 'eas',
    alert,
    elements: IOS_ELEMENTS.sheet,
  });

  expect(JSON.parse(run.stdout)).toMatchObject({
    outcome: 'passed',
    coveredBy: {
      kind: 'unknown',
      title: null,
      reason: expect.stringContaining("a sheet can be the app's own"),
      command: expect.stringContaining('snapshot -i'),
    },
  });
  expect(run.exitCode).toBe(0);
});

// The system draws it, so it is not in the elements of the app.
it('a permission dialog on an EAS session (ios) is named, because the app is not active', async () => {
  const run = await runAsync(['smoke', '--ios', '--no-start', '--no-reload'], {
    platform: 'ios',
    device: 'eas',
    alert: alertAnswer('ios', { title: 'Allow notifications?', buttons: ['Allow'] }),
    elements: IOS_ELEMENTS.sheet,
    app: stubApp({ appState: 'inactive' }),
  });

  expect(JSON.parse(run.stdout).coveredBy).toMatchObject({
    kind: 'native-dialog',
    title: 'Allow notifications?',
    buttons: ['Allow'],
  });
  expect(run.exitCode).toBe(22);
});

const LOCAL_READ = {
  ios: `alert get --udid ${BOOTED_SIMULATOR.udid}`,
  android: `alert get --serial ${EMULATOR_SERIAL}`,
};

// Only macOS has the tools that find a local simulator.
const localPlatforms = (['ios', 'android'] as const).filter(
  (platform) => platform === 'android' || process.platform === 'darwin'
);

describe.concurrent.each(localPlatforms)('a local device (%s)', (platform) => {
  // `Alert.alert` leaves the app active, and no local tool that this CLI runs can see it.
  it('never says that nothing is in front of the app', async () => {
    const [tap, tree, smoke] = await Promise.all([
      runAsync(['runtime:tap', 'open', '--verify', '--json'], { platform }),
      runAsync(['runtime:tree', '--json'], { platform }),
      runAsync(['smoke', `--${platform}`, '--no-start', '--no-reload'], { platform }),
    ]);

    for (const run of [tap, tree, smoke]) {
      expect(run.exitCode).toBe(0);
      expect(JSON.parse(run.stdout).coveredBy).toMatchObject({
        kind: 'unknown',
        command: expect.stringContaining(LOCAL_READ[platform]),
      });
    }
    expect(JSON.parse(tap.stdout).followups[0].command).toContain(LOCAL_READ[platform]);
  });

  it('says that the app is not active, and smoke does not pass', async () => {
    const covered = () => ({ platform, app: stubApp({}, { appState: 'background' }) });
    const [tap, smoke] = await Promise.all([
      runAsync(['runtime:tap', 'open', '--verify'], covered()),
      runAsync(['smoke', `--${platform}`, '--no-start', '--no-reload'], {
        platform,
        app: stubApp({ appState: 'background' }),
      }),
    ]);

    expect(tap.exitCode).toBe(0);
    expect(tap.stdout).toMatch(/not active: its state is "background"/);
    expect(tap.stdout).toContain(LOCAL_READ[platform]);
    expect(tap.stdout).toContain(`npx @expo/agent-cli navigate /`);
    expect(smoke.exitCode).toBe(22);
    expect(JSON.parse(smoke.stdout)).toMatchObject({
      outcome: 'inconclusive',
      coveredBy: { kind: 'app-not-active' },
    });
  });
});
