// @ref llp/0005-runtime-loop-tools.rfc.md §The smoke gate
// @ref llp/0010-agent-conventions.rfc.md §Exit codes
//
// The outcome table is the unit tests'. This tier owns the process boundary: exit codes, one JSON
// object on stdout, the argv that reaches the device tools, and bytes through a real pipe.
import fs from 'node:fs';
import path from 'node:path';

import { EXPO_GO_APP_ID } from '../../src/runtime/appId';
import { automationConnectUrl } from '../../src/navigate/connectUrl';
import { smokeHelp } from '../../src/smoke';
import {
  breakXcodeSelectAsync,
  executeAgentCliAsync,
  installStubFingerprintAsync,
  readDevLockAsync,
  setupFixtureAsync,
  readStubExpoInvocations,
  stubExpoEnv,
  holdLockForAsync,
  readEvents,
} from '../utils';
import { appRuntime, expoGoRuntimeTarget, runtimeTarget } from '../runtimeTargetFixtures';
import { DETACHED_LOG_PATH } from '../detachUtils';
import { startStubDevServerAsync, STUB_MANIFEST_ERROR } from '../stubDevServer';
import {
  appStartedMarkerPath,
  installStubAdbAsync as installCrashAdbAsync,
} from './installedAppStubs';
import {
  SIMULATOR_UDID,
  EXPO_GO_TARGET,
  DEV_BUILD_TARGET,
  installStubXcrunAsync,
  installStubAdbAsync,
  writeRoutesAsync,
  devServerOnlyEnv,
  phaseOf,
  runSmokeAsync,
  startedDevServerEnv,
  writeAgentCliConfigAsync,
} from './smokeFixtures';

describe.concurrent('@expo/agent-cli smoke', () => {
  // @ref llp/0005-runtime-loop-tools.rfc.md §The run brings its own environment
  it('--help names the flags, the exit codes, and what the run starts and builds', async () => {
    const projectRoot = await setupFixtureAsync('go-app');

    const result = await executeAgentCliAsync(projectRoot, ['smoke', '--help']);

    expect(result.exitCode).toBe(0);
    for (const text of [
      '--route',
      '--start',
      '--no-start',
      '--window',
      '--no-screenshot',
      '20',
      '22',
      'brings its own environment',
      'stops exactly what it started',
      'It builds the development build',
      'never passes',
      'before it opened is not in it',
    ]) {
      expect(result.all).toContain(text);
    }
  });

  describe('with no dev server and --no-start', () => {
    // @ref llp/0006-agent-native-cli-surface.rfc.md §Output contract
    // @ref llp/0005-runtime-loop-tools.rfc.md §The gate says what it is doing while it does it
    it('exits 20, never starts one, prints one object on stdout and narrates on stderr', async () => {
      const projectRoot = await setupFixtureAsync('go-app');
      const eventsPath = path.join(projectRoot, 'events.jsonl');

      const result = await executeAgentCliAsync(
        projectRoot,
        ['smoke', '--ios', '--json', '--no-start', '--port', '59117'],
        { env: { ...stubExpoEnv(projectRoot), LOG_EVENTS: eventsPath }, reject: false }
      );

      expect(result.exitCode).toBe(20);
      const report = JSON.parse(result.stdout);
      expect(report).toMatchObject({ ok: false, outcome: 'failed', started: false });
      expect(Object.keys(report).sort()).toEqual([...smokeHelp.json!.keys].sort());
      expect(report.environment).toEqual({
        devServer: 'absent',
        device: 'absent',
        deviceChoice: null,
        boundDevice: null,
        cleanup: [],
      });
      expect(report.phases[0]).toMatchObject({ id: 'dev-server', status: 'failed' });
      expect(report.phases.map((phase: any) => phase.id)).not.toContain('start-dev-server');
      expect(report.phases.map((phase: any) => phase.id)).not.toContain('boot-device');
      for (const phase of report.phases.slice(1)) {
        expect(phase.status).toBe('skipped');
        expect(phase.reason).toEqual(expect.any(String));
      }
      expect(report.screenshot.ok).toBe(false);
      expect(result.stderr).toContain('Looking for a dev server');
      expect(result.stdout).not.toContain('Looking for a dev server');
      const event = readEvents(eventsPath).find((entry) => entry._e === 'cli:smoke');
      expect(event).toMatchObject({ outcome: 'failed', started: false });
      expect(event.phases).toHaveLength(9);
    });

    it('says what to run, on stderr, for a person', async () => {
      const projectRoot = await setupFixtureAsync('go-app');

      const result = await executeAgentCliAsync(
        projectRoot,
        ['smoke', '--ios', '--no-start', '--port', '59118'],
        { env: stubExpoEnv(projectRoot), reject: false }
      );

      expect(result.exitCode).toBe(20);
      expect(result.stderr).toContain('Why:');
      expect(result.stderr).toContain('How:');
      expect(result.all).toContain('npx @expo/agent-cli dev --ios --detach');
    });
  });

  // @ref llp/0005-runtime-loop-tools.rfc.md §It builds what the app needs, and says so first
  it('says it is building, on stderr, before it waits', async () => {
    // No recorded build for its fingerprint, so the plan compiles. EAS is chosen in config because
    // this PATH has no toolchain, and a bare run would stop before it builds.
    const projectRoot = await setupFixtureAsync('dev-client-app');
    await writeAgentCliConfigAsync(projectRoot, { buildBackend: 'eas' });

    const result = await executeAgentCliAsync(
      projectRoot,
      // The platform is named: the host default would make this sentence differ per runner.
      ['smoke', '--ios', '--json', '--no-screenshot', '--port', '9377', '--timeout', '4s'],
      { env: { ...devServerOnlyEnv(projectRoot), STUB_EXPO_EXIT_CODE: '1' }, reject: false }
    );

    expect(result.stderr).toContain('Building the ios development build');
    expect(result.stderr).toContain('nothing is stuck');
    expect(result.stderr).toContain(
      `Log: ${path.join(fs.realpathSync.native(projectRoot), DETACHED_LOG_PATH)}`
    );
    expect(() => JSON.parse(result.stdout)).not.toThrow();
  });

  // @ref llp/0005-runtime-loop-tools.rfc.md §The run brings its own environment
  describe('with no dev server, by default', () => {
    // The stub answers the entry bundle 4 s late, past `--timeout 2s`: the first compile of a dev
    // server this run started is charged to the bootstrap budget, not to the reads.
    it('starts one, waits out its first compile past --timeout, and stops it before it exits', async () => {
      const projectRoot = await setupFixtureAsync('go-app');

      try {
        const result = await executeAgentCliAsync(
          projectRoot,
          ['smoke', '--ios', '--json', '--no-screenshot', '--port', '9352', '--timeout', '2s'],
          {
            env: {
              ...devServerOnlyEnv(projectRoot),
              ...startedDevServerEnv(9352),
              STUB_EXPO_BUNDLE_DELAY_MS: '4000',
            },
            reject: false,
          }
        );

        const report = JSON.parse(result.stdout);
        expect(report.environment.devServer).toBe('started');
        expect(report.started).toBe(true);
        expect(report.phases[0]).toMatchObject({ id: 'start-dev-server', status: 'ok' });
        expect(report.phases[1]).toMatchObject({ id: 'dev-server', status: 'ok' });
        expect(phaseOf(report, 'bundle')).toMatchObject({ status: 'ok' });
        expect(phaseOf(report, 'bundle').ms).toBeGreaterThan(2_000);
        expect(report.bundle).toMatchObject({ checked: true, ok: true });
        expect(report.environment.cleanup).toContainEqual(
          expect.objectContaining({ resource: 'dev-server', ok: true })
        );
        expect(await readDevLockAsync(projectRoot)).toBeNull();
        // A project that needs no build says nothing about building.
        expect(result.stderr).not.toContain('Building the');
      } finally {
        await executeAgentCliAsync(projectRoot, ['dev:stop', '--json'], {
          env: stubExpoEnv(projectRoot),
          reject: false,
        });
      }
    });

    it('leaves a dev server that was already running', async () => {
      const projectRoot = await setupFixtureAsync('go-app');
      const stub = await startStubDevServerAsync({ projectRoot, targets: [] });
      const release = await holdLockForAsync(projectRoot, stub);

      try {
        const result = await executeAgentCliAsync(
          projectRoot,
          ['smoke', '--ios', '--json', '--no-screenshot', '--timeout', '4s'],
          { env: devServerOnlyEnv(projectRoot), reject: false }
        );

        const report = JSON.parse(result.stdout);
        expect(report.environment.devServer).toBe('reused');
        expect(report.started).toBe(false);
        expect(report.environment.cleanup).toEqual([]);
        expect(report.phases.map((phase: any) => phase.id)).not.toContain('start-dev-server');
        expect(await readDevLockAsync(projectRoot)).not.toBeNull();
      } finally {
        release();
        await stub.close();
      }
    });

    // A dev run that is still building has a lock and no dev server yet, so smoke takes its start
    // path, follows that run, and leaves it to the command that started it.
    it('leaves a dev run it found still building, and stops nothing', async () => {
      const projectRoot = await setupFixtureAsync('bare-app');
      await installStubFingerprintAsync(projectRoot);
      // Built here, not on EAS, so the start is not refused on a host that cannot build iOS.
      await writeAgentCliConfigAsync(projectRoot, { buildBackend: 'local' });
      const env = {
        ...stubExpoEnv(projectRoot),
        STUB_EXPO_LISTEN: '1',
        STUB_EXPO_DELAY_MS: '60000',
        STUB_EXPO_BUILD_DELAY_MS: '6000',
      };

      try {
        const first = await executeAgentCliAsync(
          projectRoot,
          ['dev', '--ios', '--local', '--detach', '--json'],
          { env, reject: false }
        );
        expect(first.exitCode, first.all).toBe(0);
        const { pid, phase } = JSON.parse(first.stdout);
        expect(phase).toBe('building');

        const result = await executeAgentCliAsync(
          projectRoot,
          ['smoke', '--ios', '--json', '--no-screenshot', '--timeout', '4s'],
          { env, reject: false }
        );

        const report = JSON.parse(result.stdout);
        expect(report.environment.devServer, result.all).toBe('reused');
        expect(report.started).toBe(false);
        expect(report.environment.cleanup).not.toContainEqual(
          expect.objectContaining({ resource: 'dev-server' })
        );
        expect(await readDevLockAsync(projectRoot)).toMatchObject({ pid, phase: 'serving' });
      } finally {
        await executeAgentCliAsync(projectRoot, ['dev:stop', '--json'], { env, reject: false });
      }
    });
  });

  // @ref llp/0005-runtime-loop-tools.rfc.md §The run brings its own environment
  //
  // The gate waits for a debugger target, not for `simctl openurl`. The stub dev server lists the
  // target only once the stub `xcrun` writes the file an open produces.
  describe('what counts as the app being there', () => {
    it('exits 22 when nothing is attached and no device answers', async () => {
      const projectRoot = await setupFixtureAsync('go-app');

      // An empty PATH, so no real `xcrun` or `adb` answers either.
      const { result, report } = await runSmokeAsync(
        projectRoot,
        ['--ios', '--json', '--no-start', '--timeout', '4s'],
        { env: devServerOnlyEnv(projectRoot) }
      );

      expect(result.exitCode).toBe(22);
      expect(report.outcome).toBe('inconclusive');
      expect(phaseOf(report, 'app').status).toBe('inconclusive');
      expect(report.appsConnected).toBe(0);
      expect(report.screenshot.ok).toBe(false);
    });

    it('reports the app connected only after the deep link produced a target', async () => {
      const projectRoot = await setupFixtureAsync('go-app');
      const opened = appStartedMarkerPath(projectRoot);
      await installStubXcrunAsync(projectRoot);

      const { report } = await runSmokeAsync(
        projectRoot,
        ['--ios', '--json', '--no-screenshot', '--window', '100ms', '--timeout', '20s'],
        {
          targets: [expoGoRuntimeTarget('ios')],
          targetsAppearWithFile: opened,
          inspectorEvaluate: appRuntime({ __r() {} }).evaluate,
        }
      );

      expect(phaseOf(report, 'app')).toMatchObject({ status: 'ok' });
      expect(phaseOf(report, 'app').reason).toContain('to connect one');
      expect(report.appsConnected).toBe(1);
      expect(fs.existsSync(opened)).toBe(true);
    });

    // Expo Go missing from the simulator: the link is accepted and nothing ever attaches.
    it('opens the app with the device tool, and never passes on the deep link alone', async () => {
      const projectRoot = await setupFixtureAsync('go-app');
      const readXcrun = await installStubXcrunAsync(projectRoot);

      const { result, report, stub } = await runSmokeAsync(
        projectRoot,
        ['--ios', '--json', '--no-screenshot', '--timeout', '4s'],
        { targets: [EXPO_GO_TARGET], targetsAppearWithFile: path.join(projectRoot, '.never') }
      );

      expect(readXcrun().filter((argv) => argv[1] === 'openurl')).toEqual([
        [
          'simctl',
          'openurl',
          SIMULATOR_UDID,
          automationConnectUrl(`exp://127.0.0.1:${stub.port}`, true),
        ],
      ]);
      expect(result.exitCode).toBe(22);
      expect(phaseOf(report, 'app')).toMatchObject({ status: 'inconclusive' });
      expect(report.appsConnected).toBe(0);
      for (const id of ['route', 'runtime', 'errors']) {
        expect(phaseOf(report, id)).toMatchObject({ status: 'skipped' });
      }
    });
  });

  // @ref llp/0005-runtime-loop-tools.rfc.md §Loading the app is not navigating it
  it('opens the dev-client loading link before the route link', async () => {
    const projectRoot = await setupFixtureAsync('dev-client-fresh-app');
    const readXcrun = await installStubXcrunAsync(projectRoot);

    const { stub } = await runSmokeAsync(
      projectRoot,
      // A generous budget: the ladder opens the loading link only while budget is left, and the
      // install alone can take most of a short one on a loaded machine.
      ['--ios', '--json', '--no-screenshot', '--window', '100ms', '--timeout', '60s'],
      {
        targets: [runtimeTarget('1', DEV_BUILD_TARGET)],
        targetsAppearWithFile: appStartedMarkerPath(projectRoot),
        inspectorEvaluate: appRuntime({ __r() {} }).evaluate,
      }
    );

    const opens = readXcrun()
      .filter((argv) => argv[1] === 'openurl')
      .map((argv) => argv[3]);
    expect(opens[0]).toContain('?__expo_url=');
    expect(opens[0]).toContain(encodeURIComponent(stub.url));
    expect(opens[1]).toBe('exp+dev-client-fresh-app://');
  });

  describe('the entry bundle', () => {
    it('exits 20 for a bundle that does not compile, and reads no app', async () => {
      const projectRoot = await setupFixtureAsync('go-app');
      await installStubXcrunAsync(projectRoot);

      const { result, report } = await runSmokeAsync(projectRoot, ['--ios', '--json'], {
        targets: [EXPO_GO_TARGET],
        bundle: 'broken',
      });

      expect(result.exitCode).toBe(20);
      expect(report.outcome).toBe('failed');
      expect(report.bundle).toMatchObject({
        checked: true,
        ok: false,
        error: { type: 'TransformError', filename: 'src/app/index.tsx' },
      });
      expect(phaseOf(report, 'app').status).toBe('skipped');
    });

    it.each(['ios', 'android'])(
      'exits 20 for a manifest the dev server cannot build on %s, and explains package and local plugin references',
      async (platform) => {
        const projectRoot = await setupFixtureAsync('go-app');
        await installStubXcrunAsync(projectRoot);

        const { result, report } = await runSmokeAsync(
          projectRoot,
          [`--${platform}`, '--no-start', '--no-reload', '--json'],
          { targets: [EXPO_GO_TARGET], bundle: 'manifest-error' }
        );

        expect(result.exitCode).toBe(20);
        expect(report.bundle).toMatchObject({
          platform,
          ok: false,
          error: { type: 'PluginError', message: STUB_MANIFEST_ERROR },
        });
        expect(report.followups.map((item: { id: string }) => item.id)).toEqual(['smoke-again']);
        expect(report.followups[0].command).toBe(
          `npx @expo/agent-cli smoke --${platform} --no-start --no-reload --json`
        );
        expect(report.followups[0].why).toContain('make sure it is installed');
        expect(report.followups[0].why).toContain('check that its path exists');
      }
    );
  });

  // @ref llp/0010-agent-conventions.rfc.md §Other gates, in brief
  it('exits 20 for another project s dev server', async () => {
    const projectRoot = await setupFixtureAsync('go-app');
    const stub = await startStubDevServerAsync({
      projectRoot: '/somewhere/else',
      targets: [EXPO_GO_TARGET],
    });

    try {
      const result = await executeAgentCliAsync(
        projectRoot,
        ['smoke', '--ios', '--json', '--dev-server-url', stub.url],
        { env: stubExpoEnv(projectRoot), reject: false }
      );

      expect(result.exitCode).toBe(20);
      const report = JSON.parse(result.stdout);
      expect(report.projectRootMatched).toBe(false);
      expect(phaseOf(report, 'bundler-ready').status).toBe('failed');
    } finally {
      await stub.close();
    }
  });

  // @ref llp/0005-runtime-loop-tools.rfc.md §Verifying the route
  describe('the route check', () => {
    it('exits 1 for a route the project has not got, and opens nothing', async () => {
      const projectRoot = await setupFixtureAsync('go-app');
      await writeRoutesAsync(projectRoot, ['index.tsx', 'notes.tsx']);
      const readXcrun = await installStubXcrunAsync(projectRoot);

      const { result, report } = await runSmokeAsync(
        projectRoot,
        ['--ios', '--json', '--route', '/note'],
        { targets: [EXPO_GO_TARGET] }
      );

      expect(result.exitCode).toBe(1);
      expect(report.error.code).toBe('ROUTE_NOT_FOUND');
      // The `Try:` line keeps the platform, so an agent can run it verbatim.
      expect(report.error.suggestedCommand).toBe('npx @expo/agent-cli smoke --ios --route /notes');
      expect(readXcrun().filter((argv) => argv.includes('openurl'))).toEqual([]);
    });
  });

  it.each(['absent', 'unreachable', 'unsupported'] as const)(
    'reports a startup crash before smoke when the debugger is %s',
    async (debuggerState) => {
      const projectRoot = await setupFixtureAsync('go-app');
      const configPath = path.join(projectRoot, 'app.json');
      const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      config.expo.android = { package: 'dev.expo.configured' };
      fs.writeFileSync(configPath, JSON.stringify(config));
      const appId = debuggerState === 'unsupported' ? 'dev.expo.attached' : EXPO_GO_APP_ID.android;
      const adb = await installCrashAdbAsync(projectRoot, appId);
      const stub = await startStubDevServerAsync({
        projectRoot,
        targets:
          debuggerState !== 'absent'
            ? [
                expoGoRuntimeTarget('android', {
                  appId,
                  deviceName: 'sdk_gphone64_arm64 - 16 - API 36',
                }),
              ]
            : [],
        inspectorSocket: debuggerState === 'unsupported' ? 'no-debugger' : 'none',
      });
      const closeLock = await holdLockForAsync(projectRoot, stub);
      try {
        const time = (Date.now() / 1000).toFixed(3);
        const crash = [
          `${time} 101 101 E AndroidRuntime: FATAL EXCEPTION: main`,
          `${time} 101 101 E AndroidRuntime: Process: ${appId}, PID: 101`,
          `${time} 101 101 E AndroidRuntime: java.lang.IllegalStateException: startup`,
        ].join('\n');
        const result = await executeAgentCliAsync(
          projectRoot,
          [
            'smoke',
            '--android',
            '--no-start',
            '--no-reload',
            '--no-screenshot',
            '--timeout',
            '4s',
            '--json',
            '--dev-server-url',
            stub.url,
          ],
          {
            reject: false,
            env: { ...adb.env, AGENT_CLI_NO_DEVICE: '0', STUB_ADB_CRASH_BUFFER: crash },
          }
        );
        expect(result.exitCode, result.all).toBe(20);
        const report = JSON.parse(result.stdout);
        if (debuggerState === 'unsupported') expect(report.runtimeSupported).toBe(false);
        expect(report.errors).toMatchObject({
          nativeCrashCheck: { appId },
          records: [
            { source: 'native-crash', message: 'java.lang.IllegalStateException: startup' },
          ],
        });
      } finally {
        closeLock();
        await stub.close();
      }
    }
  );

  describe('the screenshot', () => {
    it('hands xcrun simctl io the udid and the path', async () => {
      const projectRoot = await setupFixtureAsync('go-app');
      const readXcrun = await installStubXcrunAsync(projectRoot);
      const shotPath = path.join(projectRoot, 'shot.png');

      await runSmokeAsync(projectRoot, [
        '--ios',
        '--json',
        '--timeout',
        '4s',
        '--screenshot',
        shotPath,
      ]);

      expect(readXcrun()).toContainEqual(['simctl', 'io', SIMULATOR_UDID, 'screenshot', shotPath]);
      expect(fs.readFileSync(shotPath).subarray(0, 8)).toEqual(
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
      );
    });

    // `adb exec-out` writes the PNG to stdout; the `\r\n` in it would be rewritten by a pty.
    it('redirects adb exec-out screencap into the file, byte for byte', async () => {
      const projectRoot = await setupFixtureAsync('go-app');
      const adb = await installStubAdbAsync(projectRoot);
      const shotPath = path.join(projectRoot, 'android.png');

      await runSmokeAsync(
        projectRoot,
        ['--android', '--json', '--timeout', '4s', '--screenshot', shotPath],
        { env: adb.env }
      );

      expect(fs.readFileSync(shotPath)).toEqual(
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x0d, 0x0a, 0x00, 0xff])
      );
    });

    it('runs no device tool at all with --no-screenshot', async () => {
      const projectRoot = await setupFixtureAsync('go-app');
      const readXcrun = await installStubXcrunAsync(projectRoot);

      const { report } = await runSmokeAsync(
        projectRoot,
        ['--ios', '--json', '--no-screenshot', '--timeout', '6s'],
        { targets: [EXPO_GO_TARGET] }
      );

      expect(report.screenshot).toMatchObject({ ok: false, path: '' });
      expect(report.screenshot.reason).toContain('--no-screenshot');
      expect(readXcrun().filter((argv) => argv.includes('screenshot'))).toEqual([]);
    });

    // @ref llp/0035-one-device-per-worktree.rfc.md §Lifecycle smoke
    // `--no-start` binds nothing, so the skip names the `dev` command that binds a device.
    it('names the dev command that binds a device when there is none to photograph', async () => {
      const projectRoot = await setupFixtureAsync('go-app');

      const { report } = await runSmokeAsync(
        projectRoot,
        ['--ios', '--json', '--no-start', '--no-reload', '--timeout', '6s'],
        { targets: [EXPO_GO_TARGET], env: devServerOnlyEnv(projectRoot) }
      );

      expect(report.appsConnected).toBe(1);
      const screenshot = phaseOf(report, 'screenshot');
      expect(screenshot.status).toBe('skipped');
      expect(screenshot.reason).toContain('No ios device is bound to this worktree.');
      expect(screenshot.reason).toContain(
        'How: run "npx @expo/agent-cli dev --ios --detach --wait-ready", then this command again.'
      );
    });
  });

  // @ref llp/0005-runtime-loop-tools.rfc.md §The app under test is the code on disk
  //
  // An attached app runs whatever it last loaded, so the gate reloads it first. The stub dev
  // server speaks the real `/message` protocol.
  describe('putting the app on the code on disk', () => {
    const args = ['--ios', '--json', '--no-screenshot', '--window', '100ms', '--timeout', '20s'];

    it('reloads an app that was already attached, and says what proved it', async () => {
      const projectRoot = await setupFixtureAsync('go-app');

      const { report } = await runSmokeAsync(projectRoot, args, {
        targets: [expoGoRuntimeTarget('ios')],
        messageSocket: 'v2',
        reloadTargets: 'reconnect',
        inspectorEvaluate: appRuntime({ __r() {} }).evaluate,
      });

      expect(phaseOf(report, 'reload')).toMatchObject({ status: 'ok' });
      expect(report.reload.disposition).toBe('reloaded');
      expect(report.reload.verifiedBy).not.toBeNull();
      expect(
        report.reload.commandSocketReconnected === true ||
          report.reload.freshTargets > 0 ||
          report.reload.bundleServed === true
      ).toBe(true);
    });

    it('will not pass when nothing came of the reload', async () => {
      const projectRoot = await setupFixtureAsync('go-app');

      const { result, report } = await runSmokeAsync(projectRoot, args, {
        targets: [EXPO_GO_TARGET],
        messageSocket: 'no-churn',
        reloadTargets: 'stale',
      });

      expect(phaseOf(report, 'reload')).toMatchObject({ status: 'inconclusive' });
      expect(report.reload.disposition).toBe('unproved');
      expect(report.reload.verifiedBy).toBeNull();
      expect(report.outcome).toBe('inconclusive');
      expect(result.exitCode).toBe(22);
    });

    it('reads the app where it is under --no-reload, and says so', async () => {
      const projectRoot = await setupFixtureAsync('go-app');

      const { report } = await runSmokeAsync(projectRoot, [...args, '--no-reload'], {
        targets: [EXPO_GO_TARGET],
        // Deaf: a run that declines the reload must not touch this socket.
        messageSocket: 'deaf',
      });

      expect(phaseOf(report, 'reload')).toMatchObject({ status: 'skipped' });
      expect(phaseOf(report, 'reload').reason).toContain('--no-reload');
      expect(report.reload.disposition).toBe('declined');
    });
  });

  // @ref llp/0005-runtime-loop-tools.rfc.md §Which platform is the caller's to say
  it.each([
    { args: ['--ios', '--bogus'], suggested: 'npx @expo/agent-cli smoke --help' },
    { args: [], suggested: 'npx @expo/agent-cli smoke --ios' },
    { args: ['--platform', 'web'], suggested: 'npx @expo/agent-cli typecheck' },
  ])(
    'exits 1 with BAD_ARGS for $args and names the command to run',
    async ({ args, suggested }) => {
      const projectRoot = await setupFixtureAsync('go-app');

      const result = await executeAgentCliAsync(projectRoot, ['smoke', '--json', ...args], {
        reject: false,
      });

      expect(result.exitCode).toBe(1);
      const { error } = JSON.parse(result.stdout);
      expect(error.code).toBe('BAD_ARGS');
      expect(error.suggestedCommand).toBe(suggested);
    }
  );
});

// @ref llp/0015-backend-selection-and-config.rfc.md §The selection
// The only build route left is EAS, which costs credits, so the start phase names it and spawns nothing.
describe('a machine that cannot build, with no --eas', () => {
  it('fails the start phase naming smoke --eas and the credits it costs, and spawns nothing', async () => {
    const projectRoot = await setupFixtureAsync('dev-client-app');
    await breakXcodeSelectAsync(projectRoot);

    const result = await executeAgentCliAsync(
      projectRoot,
      ['smoke', '--ios', '--json', '--port', '59121', '--timeout', '4s'],
      { env: stubExpoEnv(projectRoot), reject: false }
    );

    expect(result.exitCode).toBe(20);
    const report = JSON.parse(result.stdout);
    expect(report.ok).toBe(false);
    const start = phaseOf(report, 'start-dev-server');
    expect(start).toMatchObject({ status: 'failed' });
    expect(start.reason).toContain('uses EAS credits');
    expect(start.reason).toContain('npx @expo/agent-cli smoke --ios --eas');
    expect(readStubExpoInvocations(projectRoot)).toEqual([]);
  });
});
