// @ref llp/0005-runtime-loop-tools.rfc.md §What ships
// @ref llp/0010-agent-conventions.rfc.md §Exit codes
//
// `runtime:eval` and `runtime:errors` had no e2e suite: the two commands appeared in `wrapper-test`
// and `skills-test` only as names in a help listing, so nothing ran them through the published bin.
//
// llp/0002 §Tier 0 doubles the dev server, not the app. Its stub inspector answers `Runtime.evaluate`
// with a canned value or a thrown error, so this file proves the exit code of each answer, not
// what the app computes.
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';

import {
  executeAgentCliAsync,
  setupFixtureAsync,
  holdLockForAsync,
  stubExpoEnv,
  waitForAsync,
} from '../utils';
import { detachedLogPath } from '../../src/dev/logFile';
import { runtimeEvalHelp } from '../../src/runtime';
import { appRuntime, expoGoRuntimeTarget, runtimeTarget } from '../runtimeTargetFixtures';
import { InspectorThrows, METHOD_NOT_FOUND, startStubDevServerAsync } from '../stubDevServer';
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

/** Adds to the detached log what Expo CLI prints for an import that does not resolve. */
function logFailedBundle(projectRoot: string, platform: 'ios' | 'android' | 'web') {
  const tag = { ios: 'iOS', android: 'Android', web: 'Web' }[platform];
  const logFile = detachedLogPath(projectRoot);
  mkdirSync(path.dirname(logFile), { recursive: true });
  appendFileSync(
    logFile,
    `${tag} Bundling failed 200ms index.js (1 module)\nUnable to resolve "./${platform}" from "index.js"\n`
  );
}

describe('@expo/agent-cli runtime:eval', () => {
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

  // A thrown SyntaxError is not a parse error, and a statement does not fit in the promise wrapper.
  it.each([
    { expression: 'globalThis.count(), JSON.parse("{")', exitCode: 20, output: { threw: true } },
    { expression: 'var n = globalThis.count(); n', exitCode: 0, output: { value: 1 } },
  ])('runs $expression one time', async ({ expression, exitCode, output }) => {
    const projectRoot = await setupFixtureAsync('go-app');
    let count = 0;
    const app = appRuntime({ __r() {}, count: () => ++count });
    const stub = await startStubDevServerAsync({
      targets: [EXPO_GO_TARGET],
      inspectorEvaluate: (sent) => {
        try {
          return app.evaluate(sent);
        } catch (error) {
          return new InspectorThrows({ description: String(error) });
        }
      },
    });
    try {
      const result = await executeAgentCliAsync(
        projectRoot,
        ['runtime:eval', expression, '--dev-server-url', stub.url, '--json'],
        { env: stubExpoEnv(projectRoot), reject: false }
      );

      expect(result.exitCode, result.all).toBe(exitCode);
      expect(JSON.parse(result.stdout)).toMatchObject(output);
      expect(count).toBe(1);
    } finally {
      await stub.close();
    }
  });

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
    expect(Object.keys(report)).toEqual(['error']);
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
});

describe.concurrent('@expo/agent-cli runtime:errors', () => {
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
        // The first "bundle:ran" is for the preflight, and the second is for the window.
        const windowRead = () => loaded.answers().filter((a) => a === 'bundle:ran').length > 1;
        expect(await waitForAsync(windowRead, 10_000)).toBe(true);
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

  // ENG-30328. A quiet log does not say that the app runs: an Android app gives the same answer while
  // it loads its bundle, and when that load failed (llp/0005 §A reloading runtime …).
  it.each(['ios', 'android'] as const)(
    '--fail-on-error exits 22 for an app with no debugger, also when it read a quiet log (%s)',
    async (platform) => {
      const projectRoot = await setupFixtureAsync('go-app');
      logFailedBundle(projectRoot, platform);
      const stub = await startStubDevServerAsync({
        projectRoot,
        targets: [expoGoRuntimeTarget(platform)],
        inspectorSocket: 'no-debugger',
      });
      const release = await holdLockForAsync(projectRoot, stub);
      try {
        const result = await executeAgentCliAsync(
          projectRoot,
          ['runtime:errors', `--${platform}`, '--duration', '400ms', '--fail-on-error', '--json'],
          { env: stubExpoEnv(projectRoot), reject: false }
        );

        expect(result.exitCode, result.all).toBe(22);
        expect(JSON.parse(result.stdout)).toMatchObject({
          count: 0,
          runtimeReadable: false,
          appLoaded: null,
          devServerLog: { read: true, older: 1 },
        });
        // Each next step ends: the log shows a failed load, and a development build has a debugger.
        expect(result.stderr).toContain('npx @expo/agent-cli dev:logs');
        expect(result.stderr).toContain(`npx @expo/agent-cli run:${platform}`);
      } finally {
        release();
        await stub.close();
      }
    }
  );

  // The app answered before the reload, so the debugger alone shows no error.
  it.each(['ios', 'android'] as const)(
    '--fail-on-error exits 20 when the bundle of a reload fails inside the window (%s)',
    async (platform) => {
      const projectRoot = await setupFixtureAsync('go-app');
      logFailedBundle(projectRoot, 'web');
      const loaded = appRuntime({ __r() {} });
      let ran = 0;
      const stub = await startStubDevServerAsync({
        projectRoot,
        targets: [expoGoRuntimeTarget(platform)],
        inspectorEvaluate: (expression) => {
          if (ran === 2) return METHOD_NOT_FOUND;
          const answer = loaded.evaluate(expression);
          // The preflight got the first "bundle:ran", and the open of the window got the second.
          if (answer === 'bundle:ran' && ++ran === 2) {
            logFailedBundle(projectRoot, 'web');
            logFailedBundle(projectRoot, platform);
          }
          return answer;
        },
      });
      const release = await holdLockForAsync(projectRoot, stub);
      try {
        const result = await executeAgentCliAsync(
          projectRoot,
          ['runtime:errors', `--${platform}`, '--duration', '400ms', '--fail-on-error', '--json'],
          { env: stubExpoEnv(projectRoot), reject: false }
        );

        expect(result.exitCode, result.all).toBe(20);
        expect(JSON.parse(result.stdout)).toMatchObject({
          endedBy: 'no-answer',
          appLoaded: true,
          errors: [
            {
              source: 'dev-server-log',
              message: `Unable to resolve "./${platform}" from "index.js"`,
            },
          ],
        });
      } finally {
        release();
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

  // @ref llp/0005-runtime-loop-tools.rfc.md §A window that ends early — the app quit or the dev
  // server dropped it, so the rest of the window was not observed.
  it.each([
    { name: 'no error', error: undefined, exitCode: 22, next: 'runtime-errors-again' },
    { name: 'an error', error: 'Error: boom', exitCode: 20, next: 'runtime-errors-rerun' },
  ])(
    'reports the observed time when the debugger disconnects after $name',
    async ({ error, exitCode, next }) => {
      const projectRoot = await setupFixtureAsync('go-app');
      const stub = await startStubDevServerAsync({
        projectRoot,
        targets: [expoGoRuntimeTarget('ios')],
        inspectorEvaluate: appRuntime({ __r() {} }).evaluate,
        inspectorErrors: error ? { ios: error } : {},
        inspectorDisconnects: [300],
      });
      const release = await holdLockForAsync(projectRoot, stub);
      const run = (args: string[]) =>
        executeAgentCliAsync(projectRoot, args, { env: stubExpoEnv(projectRoot), reject: false });
      try {
        const cut = await run(['runtime:errors', '--duration', '2s', '--fail-on-error', '--json']);

        expect(cut.exitCode, cut.all).toBe(exitCode);
        const report = JSON.parse(cut.stdout);
        expect(report).toMatchObject({ endedBy: 'disconnect', count: error ? 1 : 0 });
        expect(report.durationMs).toBeGreaterThanOrEqual(250);
        expect(report.durationMs).toBeLessThan(2000);

        if (error) expect(report.devServerLog.reason).toContain('already reported an error');
        else expect(cut.stderr).toContain('disconnected after');

        // The follow-up is the same gate, for the window that was requested.
        const { command } = report.followups.find(({ id }: { id: string }) => id === next);
        const again = await run([...command.split(' ').slice(2), '--json']);
        expect(again.exitCode, again.all).toBe(error ? 20 : 0);
        expect(JSON.parse(again.stdout)).toMatchObject({ endedBy: 'duration', durationMs: 2000 });
      } finally {
        release();
        await stub.close();
      }
    }
  );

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

    const report = JSON.parse(colon.stdout);
    expect(Object.keys(report)).toEqual(['error']);
    expect(space.exitCode).toBe(colon.exitCode);
    expect(JSON.parse(space.stdout).error.code).toBe(report.error.code);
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

  // The help examples run here as they are printed. The module table has the shape of a real one
  // [observed — SDK 58.1.5 development bundle, 2026-12-31]. The live-cloud suite runs the same
  // expressions in a real app.
  it('documents expressions that list and read the modules of the app', async () => {
    const projectRoot = await setupFixtureAsync('go-app');
    const moduleOf = (verboseName: string, exports: object) => ({
      verboseName,
      isInitialized: true,
      publicModule: { exports },
    });
    const app = {
      __r: {
        getModules: () =>
          new Map([
            [0, moduleOf('node_modules/react/index.js', {})],
            [7, moduleOf('src/data/store.ts', { getItems: () => ['milk', 'eggs'] })],
          ]),
      },
    };
    const stub = await startStubDevServerAsync({
      projectRoot,
      targets: [expoGoRuntimeTarget('ios')],
      inspectorEvaluate: (expression) => runInNewContext(expression, app),
    });
    const release = await holdLockForAsync(projectRoot, stub);
    try {
      const examples = runtimeEvalHelp.examples.filter(({ run }) => run.includes('getModules'));
      const values = await Promise.all(
        examples.map(async ({ run }) => {
          const expression = /^npx @expo\/agent-cli runtime:eval "(.+)"$/.exec(run)![1]!;
          // A shell gives the text between double quotes unchanged only without these.
          expect(expression).not.toMatch(/["$`\\!]/);
          const result = await executeAgentCliAsync(projectRoot, [
            'runtime:eval',
            expression,
            '--json',
          ]);
          return JSON.parse(result.stdout).value;
        })
      );

      expect(values).toEqual([['src/data/store.ts'], ['milk', 'eggs']]);
    } finally {
      release();
      await stub.close();
    }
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
    expect(result.stdout).toContain('auto broadcasts on the command socket, also with --eas.');
    // ...and what the rung that relaunches costs, where a caller is deciding.
    expect(result.stdout).toMatch(/costs the app's JavaScript state/i);
  });
});
