// @ref llp/0005-runtime-loop-tools.rfc.md §What ships
// @ref llp/0010-agent-conventions.rfc.md §Exit codes
//
// `runtime:eval` and `runtime:errors` had no e2e suite: the two commands appeared in `wrapper-test`
// and `skills-test` only as names in a help listing, so nothing ran them through the published bin.
//
// llp/0002 §Tier 0 doubles the dev server, not the app. Its stub inspector answers `Runtime.evaluate`
// with a canned value or a thrown error, so this file proves the exit code of each answer, not
// what the app computes.
import { writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import {
  executeAgentCliAsync,
  setupFixtureAsync,
  holdLockForAsync,
  stubExpoEnv,
  waitForAsync,
} from '../utils';
import { appRuntime, runtimeTarget } from '../runtimeTargetFixtures';
import { startStubDevServerAsync, InspectorThrows } from '../stubDevServer';
import { androidBindingFixture, EMULATOR_SERIAL, installStubAdbAsync } from './installedAppStubs';

/**
 * A debugger target the default selector will consider.
 *
 * `reactNative.capabilities.nativePageReloads` is the gate: the selector skips every target without
 * it, because Metro also lists stale and internal pages (`createDefaultTargetSelector`). A fixture
 * missing it is not a connected app — it is a page no runtime command would ever talk to.
 */
const EXPO_GO_TARGET = {
  id: '1',
  appId: 'host.exp.Exponent',
  title: 'Expo Go',
  type: 'native',
  description: '',
  devtoolsFrontendUrl: '/devtools',
  reactNative: { capabilities: { nativePageReloads: true } },
  webSocketDebuggerUrl: 'ws://127.0.0.1:8081/inspector/debug?device=1&page=1',
};

/** A port nothing listens on, for the "no dev server" cases. */
const DEAD_URL = 'http://127.0.0.1:1';

describe('@expo/agent-cli runtime:eval', () => {
  it('exits 1 and names the command that starts one when no dev server answers', async () => {
    const projectRoot = await setupFixtureAsync('go-app');

    const result = await executeAgentCliAsync(
      projectRoot,
      ['runtime:eval', '1 + 1', '--dev-server-url', DEAD_URL, '--json'],
      { reject: false }
    );

    expect(result.exitCode).toBe(1);
    const report = JSON.parse(result.stdout);
    expect(report.error.code).toBe('NO_DEV_SERVER');
    expect(report.error.suggestedCommand).toBe(
      `npx @expo/agent-cli dev --detach --${process.platform === 'darwin' ? 'ios' : 'android'}`
    );
    expect(report.error.needsHuman).toBeFalsy();
  });

  // The other half of "nobody to talk to", and a different answer in both the code and the band: the
  // dev server is up, so the recovery is opening the app rather than starting a server, and a
  // reloading app makes an empty list a thing a second look can disagree with (F141, exit 22). An
  // agent that could not tell these apart would restart a healthy dev server.
  it('exits 22 with a different code when the dev server has no app attached', async () => {
    const projectRoot = await setupFixtureAsync('go-app');
    const stub = await startStubDevServerAsync({ targets: [] });
    try {
      const result = await executeAgentCliAsync(
        projectRoot,
        ['runtime:eval', '1 + 1', '--dev-server-url', stub.url, '--json'],
        { reject: false }
      );

      expect(result.exitCode).toBe(22);
      const report = JSON.parse(result.stdout);
      expect(report.error.code).toBe('NO_APP_CONNECTED');
    } finally {
      await stub.close();
    }
  });

  // @ref llp/0010-agent-conventions.rfc.md §Exit codes — the tool worked and the app threw: an
  // outcome, so the report stays on stdout and the code is 20, not the tool error 1.
  it.each([
    {
      name: 'an Error',
      thrown: { description: 'TypeError: boom is not a function' },
      text: 'TypeError: boom is not a function',
    },
    // An empty message is still a throw: `throw ""` must not read as a value.
    { name: 'an empty string', thrown: { value: '' }, text: '' },
  ])(
    'exits 20 with the report when the expression throws $name in the app',
    async ({ thrown, text }) => {
      const projectRoot = await setupFixtureAsync('go-app');
      const stub = await startStubDevServerAsync({
        targets: [EXPO_GO_TARGET],
        inspectorEvaluate: (expression) =>
          expression.includes('boom()') ? new InspectorThrows(thrown) : undefined,
      });
      try {
        const result = await executeAgentCliAsync(
          projectRoot,
          ['runtime:eval', 'boom()', '--dev-server-url', stub.url, '--json'],
          { env: stubExpoEnv(projectRoot), reject: false }
        );

        expect(result.exitCode).toBe(20);
        expect(JSON.parse(result.stdout)).toMatchObject({
          threw: true,
          exception: { text, stack: null },
        });
      } finally {
        await stub.close();
      }
    }
  );

  it('reads the dev server off the project lock rather than assuming 8081', async () => {
    const projectRoot = await setupFixtureAsync('go-app');
    const stub = await startStubDevServerAsync({ projectRoot, targets: [] });
    const release = await holdLockForAsync(projectRoot, stub);
    try {
      const result = await executeAgentCliAsync(projectRoot, ['runtime:eval', '1 + 1', '--json'], {
        reject: false,
      });

      // The lock was read: the failure names the stub's own port, not 8081.
      const report = JSON.parse(result.stdout);
      expect(report.error.code).toBe('NO_APP_CONNECTED');
      expect(report.error.message).toContain(`:${stub.port}`);
    } finally {
      release();
      await stub.close();
    }
  });

  it('refuses an invocation with no expression, before it opens a connection', async () => {
    const projectRoot = await setupFixtureAsync('go-app');

    const result = await executeAgentCliAsync(projectRoot, ['runtime:eval', '--json'], {
      reject: false,
    });

    expect(result.exitCode).toBe(1);
    const report = JSON.parse(result.stdout);
    expect(typeof report.error.message).toBe('string');
    // A usage error, so nothing was attempted: the dev server is never named.
    expect(report.error.code).not.toBe('NO_DEV_SERVER');
  });

  it('reports an unknown flag rather than passing it through as an expression', async () => {
    const projectRoot = await setupFixtureAsync('go-app');

    const result = await executeAgentCliAsync(projectRoot, ['runtime:eval', '1', '--nope'], {
      reject: false,
    });

    expect(result.exitCode).toBe(1);
    expect(result.all).toContain('--nope');
  });

  // @ref llp/0010-agent-conventions.rfc.md §The `--json` error envelope — the property, checked as
  // a property: a caller that committed to parsing stdout can parse a failure too.
  it('prints exactly one parseable object on stdout for every failure', async () => {
    const projectRoot = await setupFixtureAsync('go-app');

    for (const argv of [
      ['runtime:eval', '1 + 1', '--dev-server-url', DEAD_URL, '--json'],
      ['runtime:errors', '--dev-server-url', DEAD_URL, '--json'],
      ['runtime:eval', '--json'],
    ]) {
      const result = await executeAgentCliAsync(projectRoot, argv, { reject: false });
      expect(() => JSON.parse(result.stdout)).not.toThrow();
      expect(Object.keys(JSON.parse(result.stdout))).toEqual(['error']);
    }
  });
});

describe('@expo/agent-cli runtime:errors', () => {
  it('exits 1 when no dev server answers, whatever --fail-on-error says', async () => {
    const projectRoot = await setupFixtureAsync('go-app');

    const result = await executeAgentCliAsync(
      projectRoot,
      ['runtime:errors', '--dev-server-url', DEAD_URL, '--fail-on-error', '--json'],
      { reject: false }
    );

    // A tool error, not an outcome: the window never opened, so there is no outcome to report.
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout).error.code).toBe('NO_DEV_SERVER');
  });

  it('exits 22 when the dev server is up and nothing is attached', async () => {
    const projectRoot = await setupFixtureAsync('go-app');
    const stub = await startStubDevServerAsync({ targets: [] });
    try {
      const result = await executeAgentCliAsync(
        projectRoot,
        ['runtime:errors', '--dev-server-url', stub.url, '--fail-on-error', '--json'],
        { reject: false }
      );

      expect(result.exitCode).toBe(22);
      expect(JSON.parse(result.stdout).error.code).toBe('NO_APP_CONNECTED');
    } finally {
      await stub.close();
    }
  });

  it('reports a startup crash until the bound app has run again', async () => {
    const projectRoot = await setupFixtureAsync('go-app');
    const configPath = path.join(projectRoot, 'app.json');
    const config = JSON.parse(await fs.readFile(configPath, 'utf8'));
    const appId = 'host.exp.exponent';
    config.expo.android = { package: 'dev.expo.configured' };
    await fs.writeFile(configPath, JSON.stringify(config));
    const adb = await installStubAdbAsync(projectRoot, appId);
    const bindingFile = await androidBindingFixture(projectRoot, EMULATOR_SERIAL);
    const binding = JSON.parse(await fs.readFile(bindingFile, 'utf8'));
    let attached = false;
    let rebound = false;
    let debuggerAppId = appId;
    let nextAppId = appId;
    const loaded = appRuntime({ __r() {} });
    const unloaded = appRuntime({});
    const target = runtimeTarget('android', {
      appId,
      deviceName: 'sdk_gphone64_arm64 - 16 - API 36',
    });
    const stub = await startStubDevServerAsync({
      targets: () => (attached ? [{ ...target, appId: debuggerAppId }] : []),
      inspectorEvaluate: (expression) => {
        debuggerAppId = nextAppId;
        if (!rebound) return loaded.evaluate(expression);
        writeFileSync(
          bindingFile,
          JSON.stringify({
            ...binding,
            boundAt: new Date(Date.parse(binding.boundAt) + 1).toISOString(),
          })
        );
        return unloaded.evaluate(expression);
      },
    });
    const closeLock = await holdLockForAsync(projectRoot, stub);
    try {
      const crashBufferAt = (time: string) =>
        [
          '--------- beginning of crash',
          `         ${time}  101  101 E AndroidRuntime: FATAL EXCEPTION: main`,
          `         ${time}  101  101 E AndroidRuntime: Process: ${appId}, PID: 101`,
          `         ${time}  101  101 E AndroidRuntime: java.lang.IllegalStateException: startup`,
        ].join('\n');
      const firstCrash = crashBufferAt((Date.now() / 1000).toFixed(3));
      const runErrors = (crashBuffer = firstCrash) =>
        executeAgentCliAsync(
          projectRoot,
          [
            'runtime:errors',
            '--android',
            '--dev-server-url',
            stub.url,
            '--duration',
            '200ms',
            '--fail-on-error',
            '--json',
          ],
          {
            reject: false,
            env: { ...adb.env, AGENT_CLI_NO_DEVICE: '0', STUB_ADB_CRASH_BUFFER: crashBuffer },
          }
        );
      const result = await runErrors();
      expect(result.exitCode, result.all).toBe(20);
      expect(JSON.parse(result.stdout)).toMatchObject({
        runtimeReadable: null,
        nativeCrashCheck: { appId, deviceId: EMULATOR_SERIAL, status: 'read' },
        followups: [{ id: 'smoke-again' }],
        errors: [{ source: 'native-crash', message: 'java.lang.IllegalStateException: startup' }],
      });
      expect(adb.calls()).toContainEqual([
        '-s',
        EMULATOR_SERIAL,
        'logcat',
        '-b',
        'crash',
        '-d',
        '-v',
        'epoch',
      ]);
      attached = true;
      // Another worktree holds the device registry lock through the debugger's recovery reply.
      const registryLock = path.join(path.dirname(bindingFile), '.lock');
      await fs.mkdir(registryLock);
      await fs.writeFile(path.join(registryLock, `pid-${process.pid}-abcdef`), '');
      const recovering = runErrors();
      try {
        expect(await waitForAsync(() => loaded.answers().includes(1), 10_000)).toBe(true);
        await delay(1_000);
      } finally {
        await fs.rm(registryLock, { recursive: true });
      }
      const recovered = await recovering;
      expect(recovered.exitCode, recovered.all).toBe(0);
      expect(JSON.parse(recovered.stdout)).toMatchObject({
        runtimeReadable: true,
        nativeCrashCheck: { appId },
        errors: [],
      });
      const crashBeforeSwitch = crashBufferAt((Date.now() / 1000).toFixed(3));
      nextAppId = 'dev.expo.running';
      const differentApp = await runErrors();
      expect(JSON.parse(differentApp.stdout).nativeCrashCheck).toMatchObject({
        appId: nextAppId,
      });
      debuggerAppId = appId;
      attached = false;
      const quit = await runErrors();
      expect(quit.exitCode, quit.all).toBe(22);
      expect(JSON.parse(quit.stdout).error.code).toBe('NO_APP_CONNECTED');
      const crashedAgain = await runErrors(crashBeforeSwitch);
      expect(crashedAgain.exitCode, crashedAgain.all).toBe(20);

      attached = true;
      rebound = true;
      const scopeLost = await runErrors(crashBufferAt((Date.now() / 1000).toFixed(3)));
      expect(scopeLost.exitCode, scopeLost.all).toBe(22);
      expect(JSON.parse(scopeLost.stdout).error).toMatchObject({ code: 'APP_NOT_LOADED' });
      expect(JSON.parse(scopeLost.stdout).error.data.nativeCrashCheck).toBeUndefined();
      expect(adb.calls()).not.toContainEqual([
        '-s',
        'emulator-5560',
        'logcat',
        '-b',
        'crash',
        '-d',
        '-v',
        'epoch',
      ]);
    } finally {
      closeLock();
      await stub.close();
    }
  });

  // @ref llp/0005-runtime-loop-tools.rfc.md §Android — a gate given no observation must not exit 0.
  // This is the 20-vs-22 rule at the process boundary: 22 is "nothing was shown to be wrong and
  // nothing was proved right", and it is the answer whenever the window could not observe.
  it.each([false, true])(
    'reports startup crash evidence, if present (%s), without a readable debugger',
    async (hasCrash) => {
      const projectRoot = await setupFixtureAsync('go-app');
      // A runtime with no debugger behind a listed page: the socket is open and every method comes
      // back -32601, which is what Expo Go for Android does.
      const appId = 'host.exp.exponent';
      const stub = await startStubDevServerAsync({
        targets: [
          runtimeTarget('android', { appId, deviceName: 'sdk_gphone64_arm64 - 16 - API 36' }),
        ],
        inspectorSocket: 'no-debugger',
      });
      const adb = await installStubAdbAsync(projectRoot, appId);
      await androidBindingFixture(projectRoot, EMULATOR_SERIAL);
      const closeLock = await holdLockForAsync(projectRoot, stub);
      const time = (Date.now() / 1000).toFixed(3);
      const crash = [
        `${time} 101 101 E AndroidRuntime: FATAL EXCEPTION: main`,
        `${time} 101 101 E AndroidRuntime: Process: ${appId}, PID: 101`,
        `${time} 101 101 E AndroidRuntime: java.lang.IllegalStateException: startup`,
      ].join('\n');
      try {
        const result = await executeAgentCliAsync(
          projectRoot,
          [
            'runtime:errors',
            '--android',
            '--dev-server-url',
            stub.url,
            '--duration',
            '400ms',
            '--fail-on-error',
            '--json',
          ],
          {
            reject: false,
            env: {
              ...adb.env,
              AGENT_CLI_NO_DEVICE: '0',
              STUB_ADB_CRASH_BUFFER: hasCrash ? crash : '',
            },
          }
        );

        expect(result.exitCode, result.all).toBe(hasCrash ? 20 : 22);
        const report = JSON.parse(result.stdout);
        expect(report.nativeCrashCheck).toMatchObject({ appId });
        expect(report.errors).toEqual(
          hasCrash ? [expect.objectContaining({ source: 'native-crash' })] : []
        );
      } finally {
        closeLock();
        await stub.close();
      }
    }
  );

  it('exits 0 for the same window without the gate flag', async () => {
    const projectRoot = await setupFixtureAsync('go-app');
    const stub = await startStubDevServerAsync({
      targets: [EXPO_GO_TARGET],
      inspectorSocket: 'no-debugger',
    });
    try {
      const result = await executeAgentCliAsync(projectRoot, [
        'runtime:errors',
        '--dev-server-url',
        stub.url,
        '--duration',
        '400ms',
        '--json',
      ]);

      // An empty window is a report, not a failure: the command was asked to watch and it watched.
      expect(result.exitCode).toBe(0);
      const report = JSON.parse(result.stdout);
      expect(Array.isArray(report.errors)).toBe(true);
    } finally {
      await stub.close();
    }
  });

  it('rejects a duration that is not one, before it connects to anything', async () => {
    const projectRoot = await setupFixtureAsync('go-app');

    const result = await executeAgentCliAsync(
      projectRoot,
      ['runtime:errors', '--duration', 'soon', '--json'],
      { reject: false }
    );

    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout).error.message).toContain('soon');
  });

  it('accepts a duration with a unit, which is what the help promises', async () => {
    const projectRoot = await setupFixtureAsync('go-app');
    const stub = await startStubDevServerAsync({
      targets: [EXPO_GO_TARGET],
      inspectorSocket: 'no-debugger',
    });
    try {
      const result = await executeAgentCliAsync(projectRoot, [
        'runtime:errors',
        '--dev-server-url',
        stub.url,
        '--duration',
        '1s',
        '--json',
      ]);

      expect(result.exitCode).toBe(0);
    } finally {
      await stub.close();
    }
  });
});

describe('the runtime group at the process boundary', () => {
  it('resolves the space form to the same command as the colon form', async () => {
    const projectRoot = await setupFixtureAsync('go-app');

    const colon = await executeAgentCliAsync(
      projectRoot,
      ['runtime:errors', '--dev-server-url', DEAD_URL, '--json'],
      { reject: false }
    );
    const space = await executeAgentCliAsync(
      projectRoot,
      ['runtime', 'errors', '--dev-server-url', DEAD_URL, '--json'],
      { reject: false }
    );

    expect(space.exitCode).toBe(colon.exitCode);
    expect(JSON.parse(space.stdout).error.code).toBe(JSON.parse(colon.stdout).error.code);
  });

  it('names the actions of the group for an action it does not have', async () => {
    const projectRoot = await setupFixtureAsync('go-app');

    const result = await executeAgentCliAsync(projectRoot, ['runtime:evaluate', '1'], {
      reject: false,
    });

    expect(result.exitCode).toBe(1);
    expect(result.all).toContain('runtime:eval');
  });
});

// @ref llp/0005-runtime-loop-tools.rfc.md §How it reloads — the cloud loop, K3.
//
// The runtime an expression lands in is Hermes, and finding that out cost a dogfooding session:
// there is no `require` and no `import()`, so every "reload it by hand" recipe written for Node or
// for a browser is unreachable, and the one door — `expo.reloadAppAsync(reason)` — was findable only by
// dumping `Object.keys(expo)`.
describe('what runtime:eval says about the runtime it evaluates in', () => {
  it('documents the Hermes idioms, so the expo global is not a discovery', async () => {
    const projectRoot = await setupFixtureAsync('go-app');

    const result = await executeAgentCliAsync(projectRoot, ['runtime:eval', '--help']);

    expect(result.stdout).toContain('Hermes');
    expect(result.stdout).toMatch(/no require/i);
    expect(result.stdout).toContain('Object.keys(expo)');
    expect(result.stdout).toContain('expo.reloadAppAsync(reason)');
    // And the command that makes the manual call unnecessary.
    expect(result.stdout).toContain('npx @expo/agent-cli runtime:reload');
  });

  it('explains the reload mechanisms and same-page bundle proof in runtime:reload --help', async () => {
    const projectRoot = await setupFixtureAsync('go-app');

    const result = await executeAgentCliAsync(projectRoot, ['runtime:reload', '--help']);

    expect(result.stdout).toContain('auto (default), dev-server, runtime, or device');
    expect(result.stdout).toContain('expo.reloadAppAsync(reason)');
    expect(result.stdout.replace(/\s+/g, ' ')).toContain(
      'a command socket reconnect followed by a new Metro bundle starting on the same target'
    );
    // What picks the rung, in the help rather than only in a failure (wave 21): the command socket,
    // and never `--eas`, which names the device backend that may relaunch.
    expect(result.stdout).toMatch(/the command socket picks the rung/i);
    expect(result.stdout).toMatch(/the rung is the socket, not the location/i);
    // ...and what the rung that relaunches costs, where a caller is deciding.
    expect(result.stdout).toMatch(/costs the app's JavaScript state/i);
  });
});
