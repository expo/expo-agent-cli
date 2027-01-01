// @ref llp/0035-one-device-per-worktree.rfc.md §Readers
// Exercise binding resolution, flag precedence and diagnostics through the published CLI.
import fs from 'node:fs';
import path from 'node:path';

import { appOnDevice, runtimeTarget } from '../runtimeTargetFixtures';
import { cloudBindingFile, writeCloudBindingAsync } from '../stubEas';
import { executeAgentCliAsync, expoHomeOf, setupFixtureAsync } from '../utils';
import { METHOD_NOT_FOUND, NO_ANSWER, startStubDevServerAsync } from '../stubDevServer';
import {
  bindingFixture,
  BOOTED_SIMULATOR,
  EMULATOR_SERIAL,
  installStubAdbAsync,
  installStubXcrunAsync,
  stubEmulatorStatePath,
} from './installedAppStubs';

const A = BOOTED_SIMULATOR;
const B = { udid: 'SIM-B', name: 'iPhone 16', state: 'Booted' as const };
const apps = {
  a: runtimeTarget('a', { deviceName: A.name, appId: 'host.exp.Exponent' }),
  b: runtimeTarget('b', { deviceName: B.name, appId: 'host.exp.Exponent' }),
  cloud: runtimeTarget('cloud', { deviceName: 'iPhone 17' }),
  android: runtimeTarget('android', {
    deviceName: 'sdk_gphone64_arm64 - 15 - API 35',
    appId: 'host.exp.exponent',
  }),
  androidTwin: runtimeTarget('androidTwin', {
    deviceName: 'sdk_gphone64_arm64 - 15 - API 35',
    appId: 'host.exp.exponent',
  }),
  androidOther: runtimeTarget('androidOther', {
    deviceName: 'sdk_gphone64_arm64 - 15 - API 35',
    appId: 'com.example.other',
  }),
  // An EAS Android session runs an x86_64 image; the local emulator on Apple Silicon is arm64.
  androidSession: runtimeTarget('androidSession', {
    deviceName: 'sdk_gphone64_x86_64 - 15 - API 35',
    appId: 'host.exp.exponent',
  }),
};
type BindingKind =
  | 'emulator'
  | 'simulator'
  | 'ios-cloud'
  | 'android-cloud'
  | 'simulator-and-ios-cloud'
  | 'ios-and-android-cloud';
type AppId = keyof typeof apps;
const sessionLine =
  'Scoped to ios: the EAS Simulator session 01a160c1, the device bound to this worktree.';
const simulatorLine = `Scoped to ios: the iOS simulator "${A.name}", the device bound to this worktree.`;

async function setupBoundAsync(
  binding: BindingKind,
  {
    shutdown = false,
    attached = binding === 'emulator',
    bound = binding === 'emulator',
    lastDev,
  }: {
    shutdown?: boolean;
    attached?: boolean;
    bound?: boolean;
    /** The device backend of the last `dev` on iOS that `.expo/agent-cli-last-dev.json` records. */
    lastDev?: 'local' | 'eas';
  } = {}
) {
  const root = await fs.promises.realpath(await setupFixtureAsync('go-app'));
  await installStubXcrunAsync(root, {
    simulators: [shutdown ? { ...A, state: 'Shutdown' as const } : A, B],
  });
  // The stub binds the first booted simulator; this worktree's binding is A in every state.
  const bindingFile = await bindingFixture(root, A.udid);
  if (!binding.startsWith('simulator')) await fs.promises.rm(bindingFile);
  const adb = await installStubAdbAsync(root, 'dev.example.app', {
    attached,
    bound,
  });
  if (binding.endsWith('cloud')) {
    await writeCloudBindingAsync(expoHomeOf(root), root, {
      platform: binding === 'android-cloud' ? 'android' : 'ios',
      id: binding === 'android-cloud' ? '01a15bf1' : '01a160c1',
    });
  }
  if (binding === 'ios-and-android-cloud') {
    await writeCloudBindingAsync(expoHomeOf(root), root, { platform: 'android', id: '01a15bf1' });
  }
  if (lastDev) {
    await fs.promises.mkdir(path.join(root, '.expo'), { recursive: true });
    await fs.promises.writeFile(
      path.join(root, '.expo', 'agent-cli-last-dev.json'),
      JSON.stringify({
        version: 1,
        platform: 'ios',
        port: null,
        buildBackend: null,
        runTarget: null,
        deviceBackend: lastDev,
      })
    );
  }
  return { root, bindingFile, env: { ...adb.env, AGENT_CLI_NO_DEVICE: '0' } };
}

/** Attach a second emulator of the bound one's model. */
async function attachTwinAsync(root: string) {
  await fs.promises.writeFile(stubEmulatorStatePath(root), `${TWIN}\n`);
}
const TWIN = 'emulator-5556';

// Local iOS binding inspection intentionally only runs on macOS; cloud and Android rows run on all hosts.
const selectionCases: {
  binding: BindingKind;
  flag?: 'ios' | 'android';
  /** List the local emulator beside an EAS Android session. */
  emulatorAttached?: boolean;
  lastDev?: 'local' | 'eas';
  /** Run with AGENT_CLI_NO_DEVICE=1. */
  noDevice?: boolean;
  targets: AppId[];
  selected: AppId;
  line: string | null;
}[] = [
  {
    binding: 'emulator',
    targets: ['a', 'android'],
    selected: 'android',
    line: 'Scoped to android: the Android device emulator-5554, the device bound to this worktree.',
  },
  {
    binding: 'android-cloud',
    targets: ['a', 'android'],
    selected: 'android',
    line: 'Scoped to android: the EAS Simulator session 01a15bf1, the device bound to this worktree.',
  },
  {
    binding: 'android-cloud',
    emulatorAttached: true,
    targets: ['android', 'androidSession'],
    selected: 'androidSession',
    line: 'Scoped to android: the EAS Simulator session 01a15bf1, the device bound to this worktree.',
  },
  {
    binding: 'ios-cloud',
    targets: ['a', 'cloud', 'android'],
    selected: 'cloud',
    line: sessionLine,
  },
  {
    binding: 'ios-cloud',
    flag: 'ios',
    targets: ['a', 'cloud', 'android'],
    selected: 'cloud',
    line: sessionLine,
  },
  {
    binding: 'ios-cloud',
    flag: 'android',
    targets: ['a', 'cloud', 'android'],
    selected: 'android',
    line: null,
  },
  {
    binding: 'simulator',
    targets: ['b', 'a', 'android'],
    selected: 'a',
    line: simulatorLine,
  },
  {
    binding: 'simulator',
    flag: 'ios',
    targets: ['b', 'a', 'android'],
    selected: 'a',
    line: simulatorLine,
  },
  // Both bindings live: the last `dev` decides which device the readers read.
  {
    binding: 'simulator-and-ios-cloud',
    lastDev: 'eas',
    targets: ['a', 'cloud'],
    selected: 'cloud',
    line: sessionLine,
  },
  {
    binding: 'simulator-and-ios-cloud',
    lastDev: 'eas',
    flag: 'ios',
    targets: ['a', 'cloud'],
    selected: 'cloud',
    line: sessionLine,
  },
  {
    binding: 'simulator-and-ios-cloud',
    lastDev: 'local',
    targets: ['a', 'cloud'],
    selected: 'a',
    line: simulatorLine,
  },
  // A session on each platform and no local binding: the last `dev` names the session, as it
  // does for the commands that act on a device. Also with devices off.
  {
    binding: 'ios-and-android-cloud',
    lastDev: 'eas',
    targets: ['androidSession', 'cloud'],
    selected: 'cloud',
    line: sessionLine,
  },
  {
    binding: 'ios-and-android-cloud',
    lastDev: 'eas',
    noDevice: true,
    targets: ['androidSession', 'cloud'],
    selected: 'cloud',
    line: sessionLine,
  },
];
for (const row of selectionCases) {
  it.skipIf(row.binding.startsWith('simulator') && process.platform !== 'darwin')(
    `eval with ${row.binding}, flag ${row.flag ?? 'none'}${row.lastDev ? `, last dev ${row.lastDev}` : ''}${row.noDevice ? ', devices off' : ''}, reads ${row.selected}`,
    async () => {
      const { root, env } = await setupBoundAsync(row.binding, {
        attached: row.emulatorAttached ?? row.binding === 'emulator',
        lastDev: row.lastDev,
      });
      const evaluated: string[] = [];
      const server = await startStubDevServerAsync({
        projectRoot: root,
        targets: row.targets.map((id) => apps[id]),
        inspectorEvaluate: (expression, device) => {
          if (!expression.includes('selected-app-sentinel')) return undefined;
          evaluated.push(device);
          return device;
        },
      });
      try {
        const result = await executeAgentCliAsync(
          root,
          [
            'runtime:eval',
            '"selected-app-sentinel"',
            ...(row.flag ? [`--${row.flag}`] : []),
            '--dev-server-url',
            server.url,
            '--json',
          ],
          { reject: false, env: row.noDevice ? { ...env, AGENT_CLI_NO_DEVICE: '1' } : env }
        );
        expect(result.exitCode, result.all).toBe(0);
        expect(JSON.parse(result.stdout).value).toBe(row.selected);
        expect(evaluated).toEqual([row.selected]);
        expect(result.stderr.split('\n').filter((line) => line.startsWith('Scoped to'))).toEqual(
          row.line ? [row.line] : []
        );
      } finally {
        await server.close();
      }
    }
  );
}

const refusalCases: {
  name: string;
  binding: BindingKind;
  shutdown?: boolean;
  flag?: 'ios' | 'android';
  targets: AppId[];
  how?: string;
  app?: string;
  device?: string;
  text?: string;
  /** A sentence of the Why line. */
  why?: string;
  /** Attach a twin of the bound emulator, and say what `pidof` answers on the bound one. */
  twin?: 'app-not-running' | 'pidof-broken' | 'app-running';
  /** The app does not answer the debugger. By default it answers that it has none. */
  appSilent?: boolean;
  /** The bound emulator is not among the devices adb lists. */
  emulatorGone?: boolean;
}[] = [
  {
    name: 'two emulators of one model, and the bound one does not run the app',
    binding: 'emulator',
    targets: ['android'],
    twin: 'app-not-running',
    device: `the Android device ${EMULATOR_SERIAL}`,
    text: '"sdk_gphone64_arm64 - 15 - API 35" is not the device this run reads.',
  },
  {
    name: 'two emulators of one model that both have the app open on this dev server',
    binding: 'emulator',
    targets: ['android', 'androidTwin'],
    twin: 'app-running',
    text: `How: close the app on the other device with "adb -s ${TWIN} shell am force-stop `,
  },
  {
    name: 'two emulators of one model, and the bound one does not say what it runs',
    binding: 'emulator',
    targets: ['android'],
    twin: 'pidof-broken',
    text: 'How: run this command again once "adb -s emulator-5554 logcat -d" and "adb -s emulator-5554 shell pidof host.exp.exponent" work, or detach',
  },
  {
    name: 'two emulators of one model, and the app does not say on which one it is',
    binding: 'emulator',
    targets: ['androidTwin'],
    twin: 'app-running',
    appSilent: true,
    text: `How: run this command again when the app has loaded, or detach "${TWIN}".`,
  },
  {
    name: 'a bound emulator that is not attached',
    binding: 'emulator',
    targets: ['android'],
    emulatorGone: true,
  },
  {
    name: 'a shut-down bound simulator beside a booted one',
    binding: 'simulator',
    shutdown: true,
    targets: ['b'],
    app: `"${B.name}"`,
    device: `the iOS simulator "${A.name}"`,
  },
  {
    name: 'a shut-down bound simulator beside a live session',
    binding: 'simulator-and-ios-cloud',
    shutdown: true,
    targets: ['cloud'],
    device: `the iOS simulator "${A.name}"`,
    why: 'This worktree also has a live EAS Simulator session.',
  },
  {
    name: 'another simulator',
    binding: 'simulator',
    targets: ['b'],
    app: `"${B.name}"`,
    device: `the iOS simulator "${A.name}"`,
  },
  {
    name: 'cloud iOS can suggest Android',
    binding: 'ios-cloud',
    targets: ['android'],
    how: 'How: open the app on ios with "npx @expo/agent-cli navigate / --ios --eas", then run this command again. Pass --android to read the other app instead.',
  },
  {
    name: 'explicit iOS retains its platform',
    binding: 'ios-cloud',
    flag: 'ios',
    targets: ['android'],
    how: 'How: open the app on ios with "npx @expo/agent-cli navigate / --ios --eas", then run this command again.',
  },
  {
    name: 'explicit iOS can be dropped',
    binding: 'emulator',
    flag: 'ios',
    targets: ['android'],
    how: 'How: open the app on ios with "npx @expo/agent-cli navigate / --ios", then run this command again. Drop --ios to read whichever app is connected.',
  },
];
for (const row of refusalCases) {
  it.skipIf(row.binding.startsWith('simulator') && process.platform !== 'darwin')(
    `eval refusal: ${row.name}`,
    async () => {
      const { root, env } = await setupBoundAsync(row.binding, {
        shutdown: row.shutdown,
        attached: !row.emulatorGone && row.binding === 'emulator',
      });
      const server = await startStubDevServerAsync({
        projectRoot: root,
        targets: row.targets.map((id) => apps[id]),
        inspectorSocket: row.appSilent ? 'live' : 'no-debugger',
      });
      if (row.twin) await attachTwinAsync(root);
      try {
        const result = await executeAgentCliAsync(
          root,
          [
            'runtime:eval',
            '1',
            ...(row.flag ? [`--${row.flag}`] : []),
            '--dev-server-url',
            server.url,
            '--json',
          ],
          {
            reject: false,
            env: {
              ...env,
              ...(row.twin === 'pidof-broken' ? { STUB_ADB_PIDOF_BROKEN: '1' } : {}),
              ...(row.twin === 'app-running' ? { STUB_ADB_PIDOF: '4242' } : {}),
            },
          }
        );
        expect(result.exitCode).toBe(1);
        const { error } = JSON.parse(result.stdout);
        expect(error.code).toBe('NO_APP_CONNECTED');
        expect(error.message.split('\n').at(-1)).toMatch(/^How: /);
        expect(error.message.split('\n').at(-1)).toMatch(/^How: /);
        if (row.how) expect(error.message.split('\n').at(-1)).toBe(row.how);
        if (row.app) expect(error.message).toContain(row.app);
        if (row.device) expect(error.message).toContain(row.device);
        if (row.text) expect(error.message).toContain(row.text);
        if (row.why)
          expect(
            error.message.split('\n').find((line: string) => line.startsWith('Why:'))
          ).toContain(row.why);
        expect(result.stderr).not.toContain('Scoped to');
      } finally {
        await server.close();
      }
    }
  );
}

// The bound emulator runs the app in each row, so its process list does not say which target is its.
// `apps` has each listed app, with the device whose log it writes to, or what it does instead.
it.each<{
  name: string;
  apps: Partial<Record<AppId, string>>;
  /** Each app writes its mark after it was asked again, and does not answer. */
  late?: boolean;
  /** Each app is asked first while it loads its bundle. */
  loads?: boolean;
  read: string | null;
  /** Whether the run says that it skipped an app of the other device. */
  skips?: boolean;
}>([
  {
    name: 'an app that cannot write to the device log',
    apps: { android: 'cannot log' },
    read: 'cannot log',
  },
  {
    name: 'its own app, when the app writes its mark late and does not answer',
    apps: { android: EMULATOR_SERIAL },
    late: true,
    read: EMULATOR_SERIAL,
  },
  {
    name: 'its own app, when the app of the twin does not answer',
    apps: { androidTwin: 'silent', android: EMULATOR_SERIAL },
    read: EMULATOR_SERIAL,
    skips: true,
  },
  {
    name: 'its own app, and asks another app of the same device only once',
    apps: { androidOther: 'silent', android: EMULATOR_SERIAL },
    read: EMULATOR_SERIAL,
  },
  {
    name: 'its own app, when both emulators have the app open on this dev server',
    apps: { androidTwin: TWIN, android: EMULATOR_SERIAL },
    read: EMULATOR_SERIAL,
    skips: true,
  },
  {
    name: 'no app, when only the app of the twin is open on this dev server',
    apps: { androidTwin: TWIN },
    read: null,
    skips: true,
  },
  {
    name: 'no app, when only a development build of the twin is there, and it loads its bundle',
    apps: { androidOther: TWIN },
    loads: true,
    read: null,
    skips: true,
  },
  {
    name: 'no app, when neither app can write to a device log and its own is busy at first',
    apps: { androidTwin: 'cannot log', android: 'busy, cannot log' },
    read: null,
  },
])(
  'eval beside a twin of the bound emulator reads $name',
  async ({ apps: open, late, loads, read, skips = false }) => {
    const { root, env } = await setupBoundAsync('emulator');
    const askedForMark: string[] = [];
    const server = await startStubDevServerAsync({
      projectRoot: root,
      targets: (Object.keys(open) as AppId[]).map((id) => apps[id]),
      inspectorEvaluate: (expression, device) => {
        const at = open[device as AppId]!;
        const isMark = expression.includes('nativeLoggingHook');
        if (isMark) askedForMark.push(device);
        if (at === 'silent') return NO_ANSWER;
        const isFirstAsk = askedForMark.filter((id) => id === device).length < 2;
        if (loads && isFirstAsk) return METHOD_NOT_FOUND;
        if (at.startsWith('busy') && isFirstAsk) return NO_ANSWER;
        if (expression.includes('selected-app-sentinel')) return at;
        if (at.includes('cannot log')) return undefined;
        const evaluate = () => appOnDevice(root, at).evaluate(expression);
        if (!late || !isMark) return evaluate();
        if (askedForMark.length === 1) setTimeout(evaluate, 2500);
        return NO_ANSWER;
      },
    });
    await attachTwinAsync(root);
    try {
      const result = await executeAgentCliAsync(
        root,
        ['runtime:eval', '"selected-app-sentinel"', '--dev-server-url', server.url, '--json'],
        { reject: false, env: { ...env, STUB_ADB_PIDOF: '4242' } }
      );
      const { value, error } = JSON.parse(result.stdout);
      if (read != null) {
        expect(value, result.all).toBe(read);
      } else {
        expect(error.code, result.all).toBe('NO_APP_CONNECTED');
      }
      expect(result.all.includes('is not the device this run reads.')).toBe(skips);
      if (read != null && !late) expect(askedForMark.sort()).toEqual(Object.keys(open).sort());
    } finally {
      await server.close();
    }
  }
);

it('eval beside a twin that does not run the app finds a development build that always refuses', async () => {
  const { root, env } = await setupBoundAsync('emulator');
  const server = await startStubDevServerAsync({
    projectRoot: root,
    targets: [apps.androidOther],
    inspectorEvaluate: () => METHOD_NOT_FOUND,
  });
  await attachTwinAsync(root);
  try {
    const result = await executeAgentCliAsync(
      root,
      ['runtime:eval', '1', '--dev-server-url', server.url, '--json'],
      { reject: false, env: { ...env, STUB_ADB_PIDOF: '4242', STUB_ADB_PIDOF_ON: EMULATOR_SERIAL } }
    );
    expect(JSON.parse(result.stdout).error.code, result.all).toBe('RUNTIME_EVALUATE_UNSUPPORTED');
  } finally {
    await server.close();
  }
});

// Each is a command that a person runs on an app that hangs, so the app's silence must not stop it.
it.each([
  { command: 'runtime:reload', hangs: 'before it' },
  { command: 'runtime:reload', hangs: 'after it', appId: 'host.exp.exponent' },
  { command: 'runtime:stop', hangs: 'before it' },
])(
  '$command beside a twin of the bound emulator works on an app that hangs $hangs',
  async ({ command, hangs, appId = 'com.example.demo' }) => {
    const { root, env } = await setupBoundAsync('emulator');
    const app = appOnDevice(root, EMULATOR_SERIAL);
    const server = await startStubDevServerAsync({
      projectRoot: root,
      targets: [runtimeTarget('android', { ...apps.android, appId })],
      inspectorEvaluate: (expression) => {
        if (server.broadcasts() > 0 === (hangs === 'after it')) return NO_ANSWER;
        return appId === 'com.example.demo' ? app.evaluate(expression) : undefined;
      },
    });
    await attachTwinAsync(root);
    try {
      const timeout = command === 'runtime:reload' ? ['--timeout', '10s'] : [];
      const result = await executeAgentCliAsync(
        root,
        [command, ...timeout, '--dev-server-url', server.url, '--json'],
        { reject: false, env: { ...env, STUB_ADB_PIDOF: '4242' } }
      );
      expect(result.exitCode, result.all).toBe(0);
      if (command === 'runtime:stop') {
        expect(JSON.parse(result.stdout).bundleId).toBe(appId);
      }
    } finally {
      await server.close();
    }
  }
);

it.skipIf(process.platform !== 'darwin')(
  'eval refuses with NO_BOUND_DEVICE when its own binding file cannot be read',
  async () => {
    const { root, bindingFile, env } = await setupBoundAsync('simulator');
    await fs.promises.writeFile(bindingFile, '{');
    const server = await startStubDevServerAsync({
      projectRoot: root,
      targets: [apps.a],
    });
    try {
      const result = await executeAgentCliAsync(
        root,
        ['runtime:eval', '1', '--dev-server-url', server.url, '--json'],
        { reject: false, env }
      );
      expect(result.exitCode, result.all).toBe(7);
      expect(JSON.parse(result.stdout).error.code).toBe('NO_BOUND_DEVICE');
    } finally {
      await server.close();
    }
  }
);

it('eval refuses with NO_BOUND_DEVICE when its own cloud binding file cannot be read', async () => {
  const { root, env } = await setupBoundAsync('ios-cloud');
  await fs.promises.writeFile(cloudBindingFile(expoHomeOf(root), root, 'ios'), '{');
  const server = await startStubDevServerAsync({
    projectRoot: root,
    targets: [apps.a],
  });
  try {
    const result = await executeAgentCliAsync(
      root,
      ['runtime:eval', '1', '--dev-server-url', server.url, '--json'],
      { reject: false, env }
    );
    expect(result.exitCode, result.all).toBe(7);
    expect(JSON.parse(result.stdout).error.code).toBe('NO_BOUND_DEVICE');
  } finally {
    await server.close();
  }
});

// The variable keeps this machine's devices untouched; an EAS session is not one of them.
it('eval with AGENT_CLI_NO_DEVICE=1 still scopes to the EAS session binding', async () => {
  const { root, env } = await setupBoundAsync('ios-cloud');
  const server = await startStubDevServerAsync({
    projectRoot: root,
    targets: [apps.cloud],
    inspectorEvaluate: (expression) => (expression === '1' ? 1 : undefined),
  });
  try {
    const result = await executeAgentCliAsync(
      root,
      ['runtime:eval', '1', '--dev-server-url', server.url, '--json'],
      { reject: false, env: { ...env, AGENT_CLI_NO_DEVICE: '1' } }
    );
    expect(result.exitCode, result.all).toBe(0);
    expect(result.stderr).toContain('Scoped to');
  } finally {
    await server.close();
  }
});

it.skipIf(process.platform !== 'darwin')(
  'eval with no dev server refuses with NO_DEV_SERVER beside an unreadable binding file',
  async () => {
    const { root, bindingFile, env } = await setupBoundAsync('simulator');
    await fs.promises.writeFile(bindingFile, '{');
    const result = await executeAgentCliAsync(
      root,
      ['runtime:eval', '1', '--dev-server-url', 'http://127.0.0.1:1', '--json'],
      { reject: false, env }
    );
    expect(result.exitCode, result.all).toBe(1);
    expect(JSON.parse(result.stdout).error.code).toBe('NO_DEV_SERVER');
  }
);

it.skipIf(process.platform !== 'darwin')(
  'eval with AGENT_CLI_NO_DEVICE=1 reads by the flag and skips the binding',
  async () => {
    const { root, env } = await setupBoundAsync('simulator');
    const evaluated: string[] = [];
    const server = await startStubDevServerAsync({
      projectRoot: root,
      targets: [apps.b, apps.android],
      inspectorEvaluate: (expression, device) => {
        if (!expression.includes('selected-app-sentinel')) return undefined;
        evaluated.push(device);
        return device;
      },
    });
    try {
      const result = await executeAgentCliAsync(
        root,
        [
          'runtime:eval',
          '"selected-app-sentinel"',
          '--ios',
          '--dev-server-url',
          server.url,
          '--json',
        ],
        { reject: false, env: { ...env, AGENT_CLI_NO_DEVICE: '1' } }
      );
      expect(result.exitCode, result.all).toBe(0);
      expect(evaluated).toEqual(['b']);
      expect(result.stderr).not.toContain('Scoped to');
    } finally {
      await server.close();
    }
  }
);
