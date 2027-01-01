// @ref llp/0005-runtime-loop-tools.rfc.md §The app of an EAS session
// Which connected app is the EAS session's, end to end: the stub session closes and opens its app,
// and the stub dev server lists that app only while it runs.
import fs from 'node:fs';
import path from 'node:path';

import type { CdpTarget } from '../../src/runtime/cdpClient';
import { appRuntime, runtimeTarget } from '../runtimeTargetFixtures';
import { startStubDevServerAsync } from '../stubDevServer';
import {
  installStubEasAsync,
  stubEasArgs,
  writeCloudBindingAsync,
  writeCloudSessionFileAsync,
} from '../stubEas';
import { executeAgentCliAsync, expoHomeOf, holdDevLockAsync, setupFixtureAsync } from '../utils';
import {
  androidBindingFixture,
  EMULATOR_SERIAL,
  installStubAdbAsync,
  installStubXcrunAsync,
} from './installedAppStubs';

type Platform = 'ios' | 'android';

/** One device name for the session and for a device of this machine: the case a name cannot settle. */
const DEVICE_NAME = { ios: 'iPhone 17', android: 'sdk_gphone64_arm64 - 15 - API 35' };
const EXPO_GO = { ios: 'host.exp.Exponent', android: 'host.exp.exponent' };
const SIMULATOR = { udid: 'SIM-LOCAL', name: DEVICE_NAME.ios, state: 'Booted' as const };
const DEVELOPMENT_BUILD = 'dev.example.app';
const READ_APP = '"selected-app-sentinel"';

function appOn(id: string, platform: Platform): CdpTarget {
  return runtimeTarget(id, { deviceName: DEVICE_NAME[platform], appId: EXPO_GO[platform] });
}

/** Apps of other devices, which the session cannot close. A function gets the count of closes. */
type LocalApps = CdpTarget[] | ((closes: number) => CdpTarget[]);

async function setupAsync({
  platform = 'ios',
  running = true,
  local = [],
  localDevice = true,
  tunnel = true,
  sessionAppIds = ['session'],
  sessionAppId = EXPO_GO[platform],
  second = false,
}: {
  platform?: Platform;
  /** The session's app runs before the first command. */
  running?: boolean;
  local?: LocalApps;
  /** A device of this machine has the device name of the session. */
  localDevice?: boolean;
  /** The dev server has an address that the session can reach. */
  tunnel?: boolean;
  /** The debugger id of the session's app after each launch; the last one repeats. None: not listed. */
  sessionAppIds?: string[];
  /** The application id of the session's app. */
  sessionAppId?: string;
  /** A development build runs on the session too, in the background. */
  second?: boolean;
} = {}) {
  const root = await fs.promises.realpath(await setupFixtureAsync('go-app'));
  await installStubXcrunAsync(root, { simulators: localDevice ? [SIMULATOR] : [], bind: false });
  const adb = await installStubAdbAsync(root, DEVELOPMENT_BUILD, {
    attached: localDevice,
    bound: false,
  });
  await installStubEasAsync(root);
  await writeCloudSessionFileAsync(root, 'sess-e2e');
  await writeCloudBindingAsync(expoHomeOf(root), root, { id: 'sess-e2e', platform });

  const verbs = () =>
    stubEasArgs(root)
      .filter(([command]) => command === 'simulator:exec')
      .map((args) => ({ verb: args[3]!, target: args[4]!, relaunch: args.includes('--relaunch') }))
      .filter(({ verb }) => verb === 'open' || verb === 'close');
  const closes = () => verbs().filter(({ verb }) => verb === 'close');
  const isSecond = ({ target }: { target: string }) => second && target === DEVELOPMENT_BUILD;
  /** An app of the session: an open starts it and a close of its id ends it. */
  const sessionApp = (ids: string[], appId: string, own: ReturnType<typeof verbs>) => {
    let runs = running;
    let launches = running ? 1 : 0;
    for (const { verb, relaunch } of own) {
      if (verb === 'open' && (relaunch || !runs)) launches += 1;
      runs = verb === 'open';
    }
    const id = ids[Math.min(launches, ids.length) - 1];
    return runs && id ? [{ ...appOn(id, platform), appId }] : [];
  };
  const runtime = appRuntime({ __r() {} });
  const server = await startStubDevServerAsync({
    projectRoot: root,
    ...(tunnel && { manifestOrigin: 'https://stub-tunnel.example' }),
    targets: () => [
      ...(typeof local === 'function' ? local(closes().length) : local),
      ...sessionApp(
        sessionAppIds,
        sessionAppId,
        verbs().filter((each) => !isSecond(each))
      ),
      ...(second
        ? sessionApp(
            ['second'],
            DEVELOPMENT_BUILD,
            verbs().filter((each) => each.verb === 'open' || isSecond(each))
          )
        : []),
    ],
    inspectorEvaluate: (expression, device) =>
      expression.includes('selected-app-sentinel') ? device : runtime.evaluate(expression),
  });
  const releaseLock = await holdDevLockAsync(root, {
    url: server.url,
    port: server.port,
    pid: process.pid,
    startedAt: new Date().toISOString(),
    projectRoot: root,
  });
  const env = { ...adb.env, AGENT_CLI_NO_DEVICE: '0', STUB_SIM_PLATFORM: platform.toUpperCase() };
  const records = path.join(expoHomeOf(root), 'agent-cli', 'session-apps');
  return {
    root,
    server,
    closes,
    verbs,
    records,
    recorded: () =>
      fs.existsSync(records)
        ? fs.readFileSync(path.join(records, 'sess-e2e'), 'utf8').split('\n').filter(Boolean)
        : [],
    run: (args: string[], extraEnv: Record<string, string> = {}) =>
      executeAgentCliAsync(root, [...args, '--json'], {
        reject: false,
        env: { ...env, ...extraEnv },
      }),
    async close() {
      await releaseLock();
      await server.close();
    },
  };
}
type Harness = Awaited<ReturnType<typeof setupAsync>>;

async function withHarnessAsync(
  options: Parameters<typeof setupAsync>[0],
  work: (harness: Harness) => Promise<void>
) {
  const harness = await setupAsync(options);
  try {
    await work(harness);
  } finally {
    await harness.close();
  }
}

/** The app that `runtime:eval` reads, or its error. */
async function readAppAsync(harness: Harness) {
  const result = await harness.run(['runtime:eval', READ_APP]);
  const report = JSON.parse(result.stdout);
  return result.exitCode === 0 ? { app: report.value } : { error: report.error, all: result.all };
}

/** Run the command that a refusal names, as an agent does. */
function followAsync(harness: Harness, suggested: string) {
  expect(suggested).toMatch(/^npx @expo\/agent-cli /);
  return harness.run(suggested.split(' ').slice(2));
}

describe.concurrent.each<Platform>(['ios', 'android'])('the app of an %s session', (platform) => {
  const navigate = ['navigate', '/', `--${platform}`, '--eas'];

  it('is read and opened without a close, when no device of this machine has its name', () =>
    withHarnessAsync({ platform, localDevice: false }, async (harness) => {
      // A file where the directory of the records must be: a command works without the record.
      await fs.promises.mkdir(path.dirname(harness.records), { recursive: true });
      await fs.promises.writeFile(harness.records, '');
      expect(await readAppAsync(harness)).toEqual({ app: 'session' });
      const opened = await harness.run(navigate);
      expect(JSON.parse(opened.stdout), opened.all).toMatchObject({ attached: true });
      expect(await readAppAsync(harness)).toEqual({ app: 'session' });
      expect(harness.closes()).toEqual([]);
    }));

  it.each([
    { name: 'a device of this machine has its name', local: [] },
    { name: 'an app on another device has its name', local: ['local'] },
  ])('is read after the command that the refusal names, when $name', ({ local }) =>
    withHarnessAsync(
      { platform, local: local.map((id) => appOn(id, platform)) },
      async (harness) => {
        const refused = await readAppAsync(harness);
        expect(refused.error, refused.all).toMatchObject({
          code: 'NO_APP_CONNECTED',
          suggestedCommand: `npx @expo/agent-cli navigate / --${platform} --eas`,
        });

        const opened = await followAsync(harness, refused.error.suggestedCommand);
        expect(opened.exitCode, opened.all).toBe(0);
        expect(JSON.parse(opened.stdout)).toMatchObject({ deviceBackend: 'cloud', attached: true });
        expect(await readAppAsync(harness)).toEqual({ app: 'session' });
        expect(harness.closes()).toHaveLength(1);

        // The app is known now, so a later open does not close it.
        const again = await followAsync(harness, refused.error.suggestedCommand);
        expect(again.exitCode, again.all).toBe(0);
        expect(harness.closes()).toHaveLength(1);
      }
    )
  );

  it('is the only app that a reload reaches, beside an app of its name', () =>
    withHarnessAsync({ platform, local: [appOn('local', platform)] }, async (harness) => {
      await harness.run(navigate);
      const reloaded = await harness.run(['runtime:reload', `--${platform}`, '--eas']);
      expect(reloaded.exitCode, reloaded.all).toBe(0);
      expect(harness.server.pageReloads()).toEqual(['session']);
      expect(harness.server.broadcasts()).toBe(0);
    }));

  it('is learned by smoke, also when it does not run yet beside an app of its name', () =>
    withHarnessAsync(
      { platform, running: false, local: [appOn('local', platform)] },
      async (harness) => {
        // The record of a session that ended long ago.
        const old = path.join(harness.records, 'sess-old');
        await fs.promises.mkdir(harness.records, { recursive: true });
        await fs.promises.writeFile(old, 'old\n');
        await fs.promises.utimes(old, 0, 0);
        const smoke = ['smoke', `--${platform}`, '--eas', '--no-start', '--no-screenshot'];
        const result = await harness.run([...smoke, '--no-reload']);
        expect(result.exitCode, result.all).toBe(0);
        expect(harness.recorded()).toEqual(['session']);
        expect(fs.readdirSync(harness.records)).toEqual(['sess-e2e']);
      }
    ));

  it.each([
    { name: 'beside the first one', localDevice: false, closes: 0 },
    { name: 'on a device whose name this machine has too', localDevice: true, closes: 1 },
  ])('is the second app that --app-id names, $name', ({ localDevice, closes }) =>
    withHarnessAsync({ platform, localDevice, second: true }, async (harness) => {
      const opened = await harness.run([...navigate, '--app-id', DEVELOPMENT_BUILD]);
      expect(opened.exitCode, opened.all).toBe(0);
      expect(JSON.parse(opened.stdout)).toMatchObject({ attached: true });
      expect(harness.closes().map(({ target }) => target)).toEqual(
        Array(closes).fill(DEVELOPMENT_BUILD)
      );
    })
  );
});

it.concurrent.each([
  {
    name: 'two apps leave the list at the same time',
    options: { local: (closes: number) => (closes > 0 ? [] : [appOn('local', 'android')]) },
  },
  {
    name: 'no app leaves the list',
    options: { sessionAppIds: [], local: [appOn('local', 'android')] },
  },
])('records no app when $name', ({ options }) =>
  withHarnessAsync({ platform: 'android', ...options }, async (harness) => {
    const opened = await harness.run([
      'navigate',
      '/',
      '--android',
      '--eas',
      '--attach-timeout',
      '1s',
    ]);
    expect(opened.exitCode, opened.all).toBe(22);
    expect(harness.recorded()).toEqual([]);
  })
);

it.concurrent('learns the app again after it was installed again, which gives it a new id', () =>
  withHarnessAsync(
    { platform: 'android', sessionAppIds: ['first', 'first', 'second'] },
    async (harness) => {
      await harness.run(['navigate', '/', '--android', '--eas']);
      expect(await readAppAsync(harness)).toEqual({ app: 'first' });
      await harness.run(['runtime:stop', '--android', '--eas']);

      const again = await harness.run(['navigate', '/', '--android', '--eas']);
      expect(again.exitCode, again.all).toBe(0);
      expect(await readAppAsync(harness)).toEqual({ app: 'second' });
    }
  ));

it.concurrent('is known to each of two opens at the same time', () =>
  withHarnessAsync({ platform: 'android', local: [appOn('local', 'android')] }, async (harness) => {
    const opened = await Promise.all(
      ['/first', '/second'].map((route) =>
        harness.run(['navigate', route, '--android', '--eas', '--no-route-check'])
      )
    );
    for (const { exitCode, all } of opened) expect(exitCode, all).toBe(0);
    expect(new Set(harness.recorded())).toEqual(new Set(['session']));
  }));

it.concurrent.each([
  { name: 'Expo Go', sessionAppId: EXPO_GO.ios, flags: [] },
  {
    name: 'a development build',
    sessionAppId: DEVELOPMENT_BUILD,
    flags: ['--app-id', DEVELOPMENT_BUILD, '--attach-timeout', '1s'],
  },
])('does not close $name when the session cannot reach the dev server', ({ sessionAppId, flags }) =>
  withHarnessAsync({ tunnel: false, sessionAppId }, async (harness) => {
    const opened = await harness.run(['navigate', '/', '--ios', '--eas', ...flags]);
    expect(opened.exitCode, opened.all).not.toBe(0);
    expect(harness.closes()).toEqual([]);
  })
);

it.concurrent("does not read the session's app for a bound emulator of the same name", () =>
  withHarnessAsync({ platform: 'android' }, async (harness) => {
    expect((await harness.run(['navigate', '/', '--android', '--eas'])).exitCode).toBe(0);
    await androidBindingFixture(harness.root, EMULATOR_SERIAL);
    const { error, all } = await readAppAsync(harness);
    expect(error, all).toMatchObject({ code: 'NO_APP_CONNECTED' });
  }));
