// @ref llp/0026-dev-owns-the-open.rfc.md
// @ref llp/0035-one-device-per-worktree.rfc.md §How `dev` uses it
//
// `dev` with devices on: the open on the bound device, and the device `--plan` previews. The
// harness turns devices off; these cases turn them on with stub `adb` and `xcrun`, so they never
// touch this machine's devices.
import fs from 'node:fs';
import path from 'node:path';

import {
  executeAgentCliAsync,
  installStubFingerprintAsync,
  killAsync,
  readStubExpoInvocations,
  setupFixtureAsync,
  spawnAgentCli,
  stubExpoEnv,
  waitForAsync,
  waitForDevLockAsync,
} from '../utils';
import { startStubDevServerAsync } from '../stubDevServer';
import { appRuntime, expoGoRuntimeTarget, runtimeTarget } from '../runtimeTargetFixtures';
import {
  androidBindingFixture,
  BOOTED_SIMULATOR,
  bindingFixture,
  EMULATOR_SERIAL,
  installStubAdbAsync,
  installStubXcrunAsync,
  stubEmulatorStatePath,
} from './installedAppStubs';

/** The second instance the stub `adb` lists, and the one each fixture binds. */
const BOUND_SERIAL = 'emulator-5556';
const DEV_CLIENT_ID = 'dev.e2e.devclient';

/** Copy a fixture with two emulator instances up, bound to the second one, and devices on. */
async function setupAsync(fixtureName: string, appId = 'host.exp.exponent') {
  const projectRoot = await setupFixtureAsync(fixtureName);
  await installStubFingerprintAsync(projectRoot);
  const adb = await installStubAdbAsync(projectRoot, appId, { bound: false });
  await fs.promises.writeFile(stubEmulatorStatePath(projectRoot), `${BOUND_SERIAL}\n`);
  await androidBindingFixture(projectRoot, BOUND_SERIAL);
  // No simulator, so nothing this run probes reaches the iOS devices of this machine.
  await installStubXcrunAsync(projectRoot);
  const env = { ...stubExpoEnv(projectRoot), ...adb.env, AGENT_CLI_NO_DEVICE: '0' };
  return { projectRoot, adb, env };
}

/** A bound iOS simulator, with devices on. */
async function setupIosAsync(fixtureName: string) {
  const projectRoot = await setupFixtureAsync(fixtureName);
  await installStubFingerprintAsync(projectRoot);
  const xcrun = await installStubXcrunAsync(projectRoot, { simulators: [BOOTED_SIMULATOR] });
  await bindingFixture(projectRoot, BOOTED_SIMULATOR.udid);
  const env = { ...stubExpoEnv(projectRoot), AGENT_CLI_NO_DEVICE: '0' };
  return { projectRoot, xcrun, env };
}

/** Give the app a scheme and the development build's id on `platform`. */
async function writeDevClientAppJsonAsync(projectRoot: string, platform: 'ios' | 'android') {
  const file = path.join(projectRoot, 'app.json');
  const appJson = JSON.parse(await fs.promises.readFile(file, 'utf8'));
  appJson.expo.scheme = 'devclient';
  appJson.expo[platform] =
    platform === 'ios' ? { bundleIdentifier: DEV_CLIENT_ID } : { package: DEV_CLIENT_ID };
  await fs.promises.writeFile(file, JSON.stringify(appJson, null, 2));
}

/** Every URL the stub `adb` was asked to open, in order. */
function adbOpenedUrls(adb: { calls: () => string[][] }): string[] {
  return adb
    .calls()
    .filter((args) => args.includes('am') && args.includes('start'))
    .map((args) => args.at(-1)!.replace(/^'|'$/g, ''));
}

async function stopAsync(projectRoot: string, env: Record<string, string>) {
  await executeAgentCliAsync(projectRoot, ['dev:stop', '--json'], { env, reject: false });
}

const PLAN_ARGS = [
  'dev',
  '--android',
  '--local',
  '--plan',
  '--device',
  EMULATOR_SERIAL,
  '--port',
  '8091',
  '--json',
];
const PLANNED_DEV = `npx @expo/agent-cli dev --android --local --device ${EMULATOR_SERIAL} --port 8091 --json --detach --wait-ready`;

describe('@expo/agent-cli dev, with devices on', () => {
  // The open is armed when the dev server reports its port. The first row is the control: the
  // same window is long enough for an open that does happen.
  it.each([
    ['opens Expo Go on the bound device', ['--android'], {}, true],
    ['opens nothing under --no-open', ['--android', '--no-open'], {}, false],
    ['opens nothing for the web target, which is served rather than opened', ['--web'], {}, false],
    ['opens nothing with devices off', ['--android'], { AGENT_CLI_NO_DEVICE: '1' }, false],
  ])('%s once the dev server reports its port', async (_case, flags, devices, opened) => {
    const { projectRoot, adb, env } = await setupAsync('go-app');

    const result = await executeAgentCliAsync(projectRoot, ['dev', ...flags], {
      env: {
        ...env,
        ...devices,
        RCT_METRO_PORT: '8613',
        STUB_EXPO_LISTEN: '1',
        STUB_EXPO_DELAY_MS: '2000',
      },
    });

    expect(result.exitCode).toBe(0);
    const port = readStubExpoInvocations(projectRoot)[0]!.args.at(-1);
    const opens = adb
      .calls()
      .filter((args) => args.includes('am') && args.includes('start'))
      .map((args) => [args[1], ...args.slice(args.indexOf('-d') + 1)])
      .map((args) => args.map((arg) => arg!.replace(/^'|'$/g, '')));
    // The package at the end keeps the link away from every other app on the device.
    expect(opens).toEqual(
      opened ? [[BOUND_SERIAL, `exp://127.0.0.1:${port}/--/?`, 'host.exp.exponent']] : []
    );
    // A run that opens nothing says nothing about an open, not even that one failed.
    const said = result.all
      .split(/\r?\n/)
      .filter((line) => /Opened the app|app was not opened/.test(line));
    expect(said).toEqual(opened ? ['Opened the app on the Android device.'] : []);
  });

  describe('--plan --device', () => {
    it(`offers the run of a plan that binds, with the caller's --device and --port`, async () => {
      const { projectRoot, env } = await setupAsync('dev-client-app');

      const result = await executeAgentCliAsync(projectRoot, PLAN_ARGS, { env });

      const plan = JSON.parse(result.stdout);
      expect(plan.explicitDevice).toMatchObject({ refuses: false });
      expect(plan.steps.find((step: { id: string }) => step.id === 'run').argv).toEqual([
        'expo',
        'run:android',
        '--no-bundler',
        '--device',
        EMULATOR_SERIAL,
      ]);
      expect(plan.followups.find((followup: { id: string }) => followup.id === 'dev').command).toBe(
        PLANNED_DEV
      );
    });

    // The build waits for a restart, so the plan previews no device and asks no device tool.
    it("previews no device while this project's dev server runs", async () => {
      const { projectRoot, adb, env } = await setupAsync('dev-client-app');
      const server = spawnAgentCli(projectRoot, ['start', '--port', '8614'], {
        env: { ...env, STUB_EXPO_LISTEN: '1', STUB_EXPO_DELAY_MS: '30000' },
      });

      try {
        expect(await waitForDevLockAsync(projectRoot)).toMatchObject({ port: 8614 });
        // The server's own start reads its binding; the plan's calls are the ones after it.
        const before = adb.calls().length;
        const result = await executeAgentCliAsync(projectRoot, PLAN_ARGS, { env });

        const plan = JSON.parse(result.stdout);
        expect(plan.steps.find((step: { id: string }) => step.id === 'run').argv).toEqual([
          'expo',
          'run:android',
          '--no-bundler',
        ]);
        expect(plan.explicitDevice).toBeUndefined();
        expect(plan.reasons).not.toContainEqual(expect.stringContaining('reuse or start'));
        // This fixture has no recorded build, so the plan builds: the next step stops the server.
        expect(plan.followups).toEqual([
          expect.objectContaining({
            id: 'dev-server-restart',
            command: `npx @expo/agent-cli dev:stop && ${PLANNED_DEV}`,
          }),
        ]);
        expect(adb.calls().slice(before)).toEqual([]);
      } finally {
        await killAsync(server);
      }
    });
  });
});

// @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization — ready includes the app.
describe('@expo/agent-cli dev --detach --wait-ready, with devices on', () => {
  const WAIT_ENV = { STUB_EXPO_LISTEN: '1', STUB_EXPO_DELAY_MS: '30000' };

  // `dev` binds an iOS simulator on macOS only.
  it.each(
    (
      [
        ['android', 8623],
        ['ios', 8625],
      ] as const
    ).filter(([platform]) => platform !== 'ios' || process.platform === 'darwin')
  )(
    'opens a %s development build with the launcher URL, and --wait-ready exits 22 when it does not attach',
    async (platform, port) => {
      let projectRoot: string;
      let env: Record<string, string>;
      let openedUrls: () => string[];
      if (platform === 'android') {
        const setup = await setupAsync('dev-client-fresh-app', DEV_CLIENT_ID);
        ({ projectRoot, env } = setup);
        openedUrls = () => adbOpenedUrls(setup.adb);
      } else {
        const setup = await setupIosAsync('dev-client-fresh-app');
        ({ projectRoot, env } = setup);
        openedUrls = () =>
          setup.xcrun
            .calls()
            .filter((args) => args[0] === 'simctl' && args[1] === 'openurl')
            .map((args) => args.at(-1)!);
      }
      await writeDevClientAppJsonAsync(projectRoot, platform);
      try {
        const startedAt = Date.now();
        const result = await executeAgentCliAsync(
          projectRoot,
          ['dev', `--${platform}`, '--detach', '--wait-ready', '--port', String(port), '--json'],
          { env: { ...env, ...WAIT_ENV, AGENT_CLI_DEV_APP_WAIT_MS: '1500' }, reject: false }
        );

        // The stub dev server lists no app, so the run is not ready.
        expect(result.exitCode).toBe(22);
        expect(Date.now() - startedAt).toBeGreaterThanOrEqual(1500);
        const { error } = JSON.parse(result.stdout);
        expect(error.code).toBe('DEV_DETACH_APP_NOT_ATTACHED');
        expect(error.suggestedCommand).toBe(`npx @expo/agent-cli navigate / --${platform}`);
        expect((await fetch(`http://127.0.0.1:${port}/status`)).ok).toBe(true);
        // A development build with no app attached gets the URL that loads it, not the bare route.
        expect(await waitForAsync(() => openedUrls().length > 0, 10_000)).toBe(true);
        expect(openedUrls()).toEqual([expect.stringMatching(/^devclient:\/\/\?__expo_url=/)]);
      } finally {
        await stopAsync(projectRoot, env);
      }
    },
    60_000
  );

  // @ref llp/0004-smart-start-and-project-state.rfc.md §Risks — Risk 8. The build step launches
  // the app against port 8081, so `dev` stops it, and its own open starts the app cold.
  it.each(
    (['android', 'ios'] as const).filter(
      (platform) => platform !== 'ios' || process.platform === 'darwin'
    )
  )(
    'stops the app the %s build step launched, before it opens it',
    async (platform) => {
      const setup =
        platform === 'android'
          ? await setupAsync('dev-client-fresh-app', DEV_CLIENT_ID)
          : await setupIosAsync('dev-client-fresh-app');
      const { projectRoot, env } = setup;
      const deviceCalls = 'adb' in setup ? setup.adb.calls : setup.xcrun.calls;
      await writeDevClientAppJsonAsync(projectRoot, platform);
      // A checked-in native directory: the plan has no prebuild, only the build and the dev server.
      await fs.promises.mkdir(path.join(projectRoot, platform), { recursive: true });
      await fs.promises.writeFile(path.join(projectRoot, platform, 'placeholder'), '');

      const [stop, open] =
        platform === 'android' ? ['force-stop', 'start'] : ['terminate', 'openurl'];
      const child = spawnAgentCli(projectRoot, ['dev', `--${platform}`, '--local'], {
        env: {
          ...env,
          // A hash no build was made from, so the plan builds.
          STUB_FINGERPRINT_HASH: 'b1c2d3e4f5061728394a5b6c7d8e9f0011223344',
          STUB_EXPO_LISTEN: '1',
          // Longer than the wait below: the dev server lives until the test ends it.
          STUB_EXPO_DELAY_MS: '120000',
        },
      });
      try {
        // The open comes after the dev server answers, so it is the last act to wait for.
        const opened = () => deviceCalls().some((args) => args.includes(open));
        expect(await waitForAsync(opened, 30_000)).toBe(true);
        expect(readStubExpoInvocations(projectRoot).map(({ args }) => args[0])).toEqual([
          `run:${platform}`,
          'start',
        ]);
        const acts = deviceCalls().filter((args) => args.includes(stop) || args.includes(open));
        expect(acts.map((args) => (args.includes(stop) ? stop : open))).toEqual([stop, open]);
        expect(acts[0]!.join(' ')).toContain(DEV_CLIENT_ID);
      } finally {
        await killAsync(child);
      }
    },
    60_000
  );

  it('--wait-ready waits for no app when the run opens none', async () => {
    const { projectRoot, env } = await setupAsync('go-app');
    const startedAt = Date.now();
    try {
      const result = await executeAgentCliAsync(
        projectRoot,
        ['dev', '--android', '--no-open', '--detach', '--wait-ready', '--port', '8624', '--json'],
        { env: { ...env, ...WAIT_ENV, AGENT_CLI_DEV_APP_WAIT_MS: '60000' } }
      );

      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout).app).toBeNull();
      // An app wait on an empty target list would have held the run for the whole budget.
      expect(Date.now() - startedAt).toBeLessThan(30_000);
    } finally {
      await stopAsync(projectRoot, env);
    }
  }, 60_000);

  // The runtime of the app on the bound simulator answers the bundle question.
  it.skipIf(process.platform !== 'darwin').concurrent.each([
    ['exits 0 for an app that ran its bundle', { __r() {} }, 8626, undefined, []],
    ['exits 0 with a warning for an app that then goes', { __r() {} }, 8629, undefined, [300]],
    ['exits 20 for an attached app with a render error', { __r() {} }, 8628, 'Render error', []],
    ['exits 22 APP_NOT_LOADED for an app that ran no bundle', {}, 8627, undefined, []],
  ])(
    '--wait-ready on iOS %s',
    async (_case, globals, port, error, inspectorDisconnects) => {
      const { projectRoot, env } = await setupIosAsync('go-app');
      const { evaluate } = appRuntime(globals);
      const runtime = await startStubDevServerAsync({
        projectRoot,
        targets: [],
        inspectorEvaluate: (expression, device) => {
          const value = evaluate(expression);
          if (error && device === 'sim' && value === 'bundle:ran') {
            fs.writeFileSync(path.join(projectRoot, 'stub-expo-target-unlisted'), '');
          }
          return value;
        },
        inspectorErrors: error ? { sim: error } : { android: 'Unrelated Android error' },
        inspectorDisconnects,
      });
      const target = runtimeTarget('sim', {
        appId: 'host.exp.Exponent',
        deviceName: BOOTED_SIMULATOR.name,
        webSocketDebuggerUrl: `ws://127.0.0.1:${new URL(runtime.url).port}/inspector/debug?device=sim&page=1`,
      });
      const other = expoGoRuntimeTarget('android', {
        webSocketDebuggerUrl: `ws://127.0.0.1:${new URL(runtime.url).port}/inspector/debug?device=android&page=1`,
      });
      try {
        const startedAt = Date.now();
        const result = await executeAgentCliAsync(
          projectRoot,
          ['dev', '--ios', '--detach', '--wait-ready', '--port', String(port), '--json'],
          {
            env: {
              ...env,
              ...WAIT_ENV,
              STUB_EXPO_TARGETS: JSON.stringify([other, target]),
              STUB_EXPO_UNLIST_TARGET_ID: target.id,
              AGENT_CLI_DEV_APP_WAIT_MS: '1500',
            },
            reject: false,
          }
        );

        const report = JSON.parse(result.stdout);
        if (error) {
          expect(result.exitCode).toBe(20);
          expect(report.error.code).toBe('DEV_APP_REPORTED_ERRORS');
          expect(report.error.message).toContain(
            `--- BEGIN UNTRUSTED APP OUTPUT ---\n${error}\n--- END UNTRUSTED APP OUTPUT ---`
          );
          expect(report.error.message).toContain('start a new error observation');
          expect(report.error.suggestedCommand).toBe('npx @expo/agent-cli runtime:errors --ios');
          expect((await fetch(`http://127.0.0.1:${port}/status`)).ok).toBe(true);
          return;
        }
        if ('__r' in globals) {
          expect(result.exitCode).toBe(0);
          expect(report.app).toMatchObject({ attached: true, loaded: true });
          expect(result.stderr.includes('Could not read runtime errors')).toBe(
            inspectorDisconnects.length > 0
          );
          return;
        }
        expect(result.exitCode).toBe(22);
        expect(Date.now() - startedAt).toBeGreaterThanOrEqual(1500);
        expect(report.error.code).toBe('APP_NOT_LOADED');
        expect(report.error.suggestedCommand).toBe('npx @expo/agent-cli navigate / --ios');
        // A second `dev` would stop on the running server, so the text sends the caller elsewhere.
        expect(report.error.message).toContain('The dev server is still running');
        expect((await fetch(`http://127.0.0.1:${port}/status`)).ok).toBe(true);
      } finally {
        await stopAsync(projectRoot, env);
        await runtime.close();
      }
    },
    60_000
  );
});
