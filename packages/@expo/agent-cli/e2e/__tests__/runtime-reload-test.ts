// @ref llp/0005-runtime-loop-tools.rfc.md §Reloading the app
//
// `@expo/agent-cli runtime:reload` speaks a protocol nobody promises: the dev server's client command socket, on
// `/message`, where every frame has to carry `version: 2` and a frame without it is dropped with
// no answer at all. A unit test can only check what this CLI sends; these run the published bin
// against a socket that answers the way the dev server answers, so the version stamp and the
// `getpeers` round trip are pinned at the process boundary they actually cross.
import fs from 'node:fs';
import path from 'node:path';

import {
  executeAgentCliAsync,
  freePortAsync,
  holdDevLockAsync,
  holdLockForAsync,
  installStubBinAsync,
  setupFixtureAsync,
  stubExpoEnv,
} from '../utils';
import { NO_ANSWER, startStubDevServerAsync } from '../stubDevServer';
import { appRuntime, runtimeTarget } from '../runtimeTargetFixtures';
import {
  appStartedMarkerPath,
  BOOTED_SIMULATOR,
  installStubAdbAsync,
  installStubXcrunAsync,
  SIMULATOR_NAME,
  SIMULATOR_UDID,
} from './installedAppStubs';

/** The shape `reload --json` prints, per `src/runtime/reload/reloadAsync.ts`. */
type ReloadReport = {
  reloaded: boolean;
  method: 'dev-server' | 'runtime' | 'device' | null;
  verifiedBy:
    | 'message-socket-peers'
    | 'fresh-debugger-target'
    | 'app-relaunch'
    | 'debugger-context-replaced'
    | null;
  devServerUrl: string;
  devServerSource: string;
  appsConnected: number;
  commandSocketChurn: {
    observed: boolean | null;
    before: number | null;
    after: number | null;
    reconnected: number;
    reason: string | null;
  };
  appsReconnected: number;
  appsReconnectedReason: string | null;
  bundlesAfterReload: { observed: boolean | null; count: number; line: string | null };
  bundle: {
    checked: boolean;
    ok: boolean | null;
    platform: string | null;
    url: string | null;
    error: { type: string | null; filename: string | null; lineNumber: number | null } | null;
    reason: string | null;
  };
  route: string | null;
  routeCheck: { checked: boolean; ok: boolean | null; matched: string | null };
  url: string | null;
  platform: string | null;
  deviceId: string | null;
  attempts: { method: string; ok: boolean; delivered?: boolean | null; reason: string }[];
  waitedMs: number;
  followups: { id: string; command: string; why: string }[];
};

const EXPO_GO_TARGET = {
  id: '1',
  appId: 'host.exp.Exponent',
  webSocketDebuggerUrl: 'ws://127.0.0.1:8081/inspector/debug?device=1&page=1',
};

/** A stub `xcrun` that reports no booted device, for the runs where no rung may act. */
async function writeNoDeviceXcrunAsync(projectRoot: string): Promise<string> {
  const scriptPath = path.join(projectRoot, '.stub-bin', 'xcrun-empty.js');
  await fs.promises.mkdir(path.dirname(scriptPath), { recursive: true });
  await fs.promises.writeFile(
    scriptPath,
    [
      `if (process.argv[3] === 'list') {`,
      `  process.stdout.write(JSON.stringify({ devices: {} }));`,
      `}`,
      `process.exit(0);`,
    ].join('\n')
  );
  return scriptPath;
}

describe('@expo/agent-cli runtime:reload', () => {
  it('reloads over the dev server, and says what proved it', async () => {
    const projectRoot = await setupFixtureAsync('go-app');
    const stub = await startStubDevServerAsync({
      projectRoot,
      targets: [EXPO_GO_TARGET],
      messageSocket: 'v2',
    });
    const releaseLock = await holdLockForAsync(projectRoot, stub);
    const { calls: readXcrun } = await installStubXcrunAsync(projectRoot, {
      simulators: [BOOTED_SIMULATOR],
    });

    try {
      const result = await executeAgentCliAsync(projectRoot, ['runtime:reload', '--json'], {
        env: stubExpoEnv(projectRoot),
      });

      expect(result.exitCode).toBe(0);
      const report: ReloadReport = JSON.parse(result.stdout);
      expect(report.reloaded).toBe(true);
      expect(report.method).toBe('dev-server');
      expect(report.verifiedBy).toBe('message-socket-peers');
      expect(report.devServerSource).toBe('lock');
      expect(report.appsConnected).toBe(1);
      // The number success is decided on: a target the dev server had not listed before.
      expect(report.appsReconnected).toBe(1);
      // Nothing was asked of a device, which is the whole advantage of this method.
      expect(readXcrun()).toEqual([]);
    } finally {
      releaseLock();
      await stub.close();
    }
  });

  describe('which attached apps a run reads', () => {
    const IOS_TARGET = { ...EXPO_GO_TARGET, deviceName: 'iPhone 17 Pro' };
    const ANDROID_TARGET = {
      id: '2',
      appId: 'host.exp.exponent',
      deviceName: 'sdk_gphone64_arm64 - 15 - API 35',
      webSocketDebuggerUrl: 'ws://127.0.0.1:8081/inspector/debug?device=2&page=1',
    };
    it('checks the bundle on both platforms when no platform is named', async () => {
      const projectRoot = await setupFixtureAsync('go-app');
      const stub = await startStubDevServerAsync({
        projectRoot,
        targets: [IOS_TARGET, ANDROID_TARGET],
        messagePeers: { 'socket#1': 'role=ios', 'socket#2': 'role=android' },
      });
      const releaseLock = await holdLockForAsync(projectRoot, stub);

      try {
        const result = await executeAgentCliAsync(
          projectRoot,
          ['runtime:reload', '--method', 'dev-server', '--json'],
          { env: { ...stubExpoEnv(projectRoot), AGENT_CLI_NO_DEVICE: '1' } }
        );

        expect(result.exitCode).toBe(0);
        const report: ReloadReport & { bundlePlatforms: string[]; bundlePlatformSource: string } =
          JSON.parse(result.stdout);
        expect(report.bundlePlatforms).toEqual(['ios', 'android']);
        expect(report.bundlePlatformSource).toBe('connected-app');
      } finally {
        releaseLock();
        await stub.close();
      }
    });
  });

  it('prints one JSON object with a stable set of keys', async () => {
    const projectRoot = await setupFixtureAsync('go-app');
    const stub = await startStubDevServerAsync({ projectRoot, targets: [EXPO_GO_TARGET] });
    const releaseLock = await holdLockForAsync(projectRoot, stub);

    try {
      const result = await executeAgentCliAsync(projectRoot, ['runtime:reload', '--json'], {
        env: stubExpoEnv(projectRoot),
      });

      const report = JSON.parse(result.stdout);
      expect(report.untrusted).toEqual(['bundle.error', 'bundlesAfterReload.line']);
      expect(Object.keys(report).sort()).toEqual([
        'appsConnected',
        'appsReconnected',
        // F95: a zero on the count above is three different facts, and this is which one.
        'appsReconnectedReason',
        'attempts',
        'bundle',
        'bundlePlatformSource',
        'bundlePlatforms',
        'bundlesAfterReload',
        // F95: the evidence `verifiedBy: 'message-socket-peers'` rests on. Without it the label was
        // checked against `appsReconnected`, which belongs to a different signal.
        'commandSocketChurn',
        'commandSocketClients',
        'devServerSource',
        'devServerUrl',
        'deviceId',
        'followups',
        'method',
        'platform',
        'reloaded',
        'route',
        'routeCheck',
        'scope',
        'skippedApps',
        'untrusted',
        'url',
        'verifiedBy',
        'waitedMs',
      ]);
    } finally {
      releaseLock();
      await stub.close();
    }
  });

  // The silent failure the protocol makes possible, and the reason `getpeers` is asked first: a
  // dev server that does not speak this version drops the broadcast without an error, so a
  // command that sent one and reported success would be inventing a reload.
  it('reports no reload when the dev server never answers on the command socket', async () => {
    const projectRoot = await setupFixtureAsync('go-app');
    const stub = await startStubDevServerAsync({
      projectRoot,
      targets: [EXPO_GO_TARGET],
      messageSocket: 'deaf',
    });
    const releaseLock = await holdLockForAsync(projectRoot, stub);

    try {
      const result = await executeAgentCliAsync(
        projectRoot,
        ['runtime:reload', '--method', 'dev-server', '--json'],
        { env: stubExpoEnv(projectRoot), reject: false }
      );

      // @ref llp/0010-agent-conventions.rfc.md §Exit codes — the tool worked, the operation failed.
      expect(result.exitCode).toBe(20);
      const report: ReloadReport = JSON.parse(result.stdout);
      expect(report.reloaded).toBe(false);
      expect(report.attempts[0]!.reason).toContain('protocol version');
    } finally {
      releaseLock();
      await stub.close();
    }
  });

  // @ref llp/0005-runtime-loop-tools.rfc.md §What proves a reload
  // — F97. `22`, and it used to be `20`. The socket named a client and the frame went out to it, so
  // a mechanism *ran*; what is missing is its proof. `20` said "nothing ran", which sent the run
  // past the two observations that answer this exact state and cost a live cloud reload 8.9 s of a
  // 180 s budget [observed — 2026-08-27].
  it('reports an unproved reload when nothing reconnected after the broadcast', async () => {
    const projectRoot = await setupFixtureAsync('go-app');
    const stub = await startStubDevServerAsync({
      projectRoot,
      targets: [EXPO_GO_TARGET],
      messageSocket: 'no-churn',
    });
    const releaseLock = await holdLockForAsync(projectRoot, stub);

    try {
      const result = await executeAgentCliAsync(
        projectRoot,
        ['runtime:reload', '--method', 'dev-server', '--json'],
        { env: stubExpoEnv(projectRoot), reject: false }
      );

      expect(result.exitCode).toBe(22);
      const report: ReloadReport = JSON.parse(result.stdout);
      expect(report.attempts[0]!.reason).toContain('did not act on it');
      // Unproved, and never claimed: the label stays null and `reloaded` stays false.
      expect(report.reloaded).toBe(false);
      expect(report.verifiedBy).toBeNull();
    } finally {
      releaseLock();
      await stub.close();
    }
  });

  // @ref llp/0010-agent-conventions.rfc.md §Other gates, in brief — friction run 4, F38.
  // The check runs against the dev server, so this is the tier that can prove the two requests it
  // makes and, more importantly, that the broadcast never goes out.
  it.each([
    [
      'broken',
      { type: 'TransformError', filename: 'src/app/index.tsx', lineNumber: 101 },
      'does not compile',
    ],
    ['manifest-error', { type: 'PluginError', source: 'manifest' }, 'The native manifest failed'],
  ] as const)(
    'refuses to reload when the bundle gate reports %s',
    async (bundle, error, explanation) => {
      const projectRoot = await setupFixtureAsync('go-app');
      const stub = await startStubDevServerAsync({
        projectRoot,
        targets: [EXPO_GO_TARGET],
        bundle,
      });
      const releaseLock = await holdLockForAsync(projectRoot, stub);
      const { calls: readXcrun } = await installStubXcrunAsync(projectRoot, {
        simulators: [BOOTED_SIMULATOR],
      });

      try {
        const result = await executeAgentCliAsync(projectRoot, ['runtime:reload', '--json'], {
          env: stubExpoEnv(projectRoot),
          reject: false,
        });

        expect(result.exitCode).toBe(20);
        const report: ReloadReport = JSON.parse(result.stdout);
        expect(report.reloaded).toBe(false);
        expect(report.method).toBe(null);
        expect(report.bundle).toMatchObject({
          checked: true,
          ok: false,
          error,
        });
        // Nothing was reloaded and no device was touched: the gate is before the broadcast.
        expect(report.attempts).toEqual([]);
        expect(readXcrun()).toEqual([]);
        expect(result.stderr).toContain(explanation);
      } finally {
        releaseLock();
        await stub.close();
      }
    }
  );

  it('reloads onto a broken bundle when --no-bundle-check says to', async () => {
    const projectRoot = await setupFixtureAsync('go-app');
    const stub = await startStubDevServerAsync({
      projectRoot,
      targets: [EXPO_GO_TARGET],
      bundle: 'broken',
    });
    const releaseLock = await holdLockForAsync(projectRoot, stub);

    try {
      const result = await executeAgentCliAsync(
        projectRoot,
        ['runtime:reload', '--no-bundle-check', '--json'],
        { env: stubExpoEnv(projectRoot) }
      );

      expect(result.exitCode).toBe(0);
      const report: ReloadReport = JSON.parse(result.stdout);
      expect(report.reloaded).toBe(true);
      expect(report.bundle).toMatchObject({ checked: false, ok: null });
    } finally {
      releaseLock();
      await stub.close();
    }
  });

  // @ref llp/0004-smart-start-and-project-state.rfc.md §Discovery ladder — the lock proves the
  // server is this project's and alive, so its first answer gets the `/status` budget, not the
  // port scan's 800 ms [observed — Windows CI, 2026-11-12: NO_DEV_SERVER for a held lock whose
  // stub "did not answer (no answer within 800ms)"].
  it('waits past the port-scan budget for the dev server its lock names', async () => {
    const projectRoot = await setupFixtureAsync('go-app');
    const stub = await startStubDevServerAsync({
      projectRoot,
      targets: [EXPO_GO_TARGET],
      targetsDelayMs: 1200,
    });
    const releaseLock = await holdLockForAsync(projectRoot, stub);

    try {
      const result = await executeAgentCliAsync(projectRoot, ['runtime:reload'], {
        env: stubExpoEnv(projectRoot),
      });

      expect(result.stdout).toContain('Reloaded yes');
      expect(result.stdout).toContain('Use --route <path>');
    } finally {
      releaseLock();
      await stub.close();
    }
  });

  // @ref llp/0005-runtime-loop-tools.rfc.md §What proves a reload — friction run 4, F45.
  // Peer churn proves the app acted on the broadcast. It does not prove the app came back, and
  // this is the case where it did not: the two facts have to be read separately or the command
  // reports success for an app that is gone.
  it('exits 22 when the app acted on the reload and did not come back', async () => {
    const projectRoot = await setupFixtureAsync('go-app');
    const stub = await startStubDevServerAsync({
      projectRoot,
      targets: [EXPO_GO_TARGET],
      reloadTargets: 'gone',
    });
    const releaseLock = await holdLockForAsync(projectRoot, stub);

    try {
      const result = await executeAgentCliAsync(
        projectRoot,
        // `--timeout` covers the whole command, so the discovery and device reads before the
        // bundle check spend it too; on a busy Windows runner they spent all of 1s, and the run
        // refused on the bundle check instead of reaching the reload this test is about.
        [
          'runtime:reload',
          '--dev-server-url',
          stub.url,
          '--method',
          'dev-server',
          '--timeout',
          '2s',
          '--json',
        ],
        { env: stubExpoEnv(projectRoot), reject: false }
      );

      expect(result.exitCode, result.all).toBe(22);
      const report: ReloadReport = JSON.parse(result.stdout);
      expect(report.reloaded).toBe(true);
      expect(report.appsConnected).toBe(0);
      expect(report.appsReconnected).toBe(0);
    } finally {
      releaseLock();
      await stub.close();
    }
  });

  // F95 — MAJOR, found by the live tier on 2026-08-27. `verifiedBy: 'message-socket-peers'` sat
  // beside `appsReconnected: 0`, which is a label reconciled against a *different* signal's count:
  // the peer churn's own count was not in the payload at all. The rule (llp/0021 §The rules,
  // or the band): a label may name only a signal whose evidence is here and non-empty.
  //
  // Run against every reload mode the stub has, because "the happy path is consistent" is the claim
  // that was true before the fix as well.
  describe('the verification payload is consistent, whatever the app does', () => {
    it.each([['reconnect'], ['stale'], ['gone']] as const)(
      'reloadTargets %s',
      async (reloadTargets) => {
        const projectRoot = await setupFixtureAsync('go-app');
        const stub = await startStubDevServerAsync({
          projectRoot,
          targets: [EXPO_GO_TARGET],
          reloadTargets,
        });

        try {
          // This table tests reload evidence; the stub's known URL avoids discovery's short
          // probe deadline when the CI worker serving it is busy.
          const result = await executeAgentCliAsync(
            projectRoot,
            [
              'runtime:reload',
              '--dev-server-url',
              stub.url,
              '--method',
              'dev-server',
              '--timeout',
              '2s',
              '--json',
            ],
            { env: stubExpoEnv(projectRoot), reject: false }
          );

          const report = JSON.parse(result.stdout);
          expect(result.exitCode, result.all).toBe(reloadTargets === 'reconnect' ? 0 : 22);
          // `reloaded` is exactly "a label was earned", so the two can never disagree.
          expect(report.reloaded, result.all).toBe(report.verifiedBy != null);
          const evidence: Record<string, number> = {
            'message-socket-peers': report.commandSocketChurn.reconnected,
            'fresh-debugger-target': report.appsReconnected,
            'dev-server-bundle': report.bundlesAfterReload.count,
            'app-relaunch': report.attempts.filter(
              (attempt: { method: string; ok: boolean }) =>
                attempt.method === 'device' && attempt.ok
            ).length,
          };
          if (report.verifiedBy != null) {
            expect(evidence[report.verifiedBy]).toBeGreaterThan(0);
          }
          // A zero is never a bare number: it says which of the three facts it is.
          if (report.appsReconnected === 0) {
            expect(report.appsReconnectedReason).toBeTruthy();
          } else {
            expect(report.appsReconnectedReason).toBeNull();
          }
        } finally {
          await stub.close();
        }
      }
    );

    it('carries the churn count behind the label the happy path prints', async () => {
      const projectRoot = await setupFixtureAsync('go-app');
      const stub = await startStubDevServerAsync({ projectRoot, targets: [EXPO_GO_TARGET] });
      const releaseLock = await holdLockForAsync(projectRoot, stub);

      try {
        const result = await executeAgentCliAsync(projectRoot, ['runtime:reload', '--json'], {
          env: stubExpoEnv(projectRoot),
        });

        expect(result.exitCode).toBe(0);
        const report = JSON.parse(result.stdout);
        expect(report.verifiedBy).toBe('message-socket-peers');
        // The count the label rests on, from a socket that really did replace its client id.
        expect(report.commandSocketChurn).toMatchObject({ observed: true, reconnected: 1 });
        expect(report.commandSocketChurn.reason).toBeNull();
      } finally {
        releaseLock();
        await stub.close();
      }
    });
  });

  // @ref llp/0005-runtime-loop-tools.rfc.md §What proves a reload — **F141**, the reload half.
  //
  // The bundle signal and the fresh-target watch share one budget and the first to answer ends both,
  // so a reload the *bundle* proved leaves `appsConnected` at whatever the target watch had last
  // read — and inside the re-registration window that is zero. The walk got `Reloaded yes` over
  // `Apps connected 0`, exit 0, and then `runtime:tree` refused on the same empty list four times in
  // five [friction run 9]. Both halves are this one number being read too early.
  it('does not report zero connected apps for a reload it proved', async () => {
    const projectRoot = await setupFixtureAsync('go-app');
    // The log a detached dev server writes, present before the reload because that is when the
    // bundle watch takes its mark: a mark against a file that does not exist watches nothing.
    const logPath = path.join(projectRoot, '.expo', 'dev', 'logs', 'dev-detached.log');
    await fs.promises.mkdir(path.dirname(logPath), { recursive: true });
    await fs.promises.writeFile(logPath, 'Starting Metro Bundler\n');
    const stub = await startStubDevServerAsync({
      projectRoot,
      targets: [EXPO_GO_TARGET],
      messageSocket: 'v2',
      // The window itself: the runtime that was listed goes, and its replacement registers later.
      reloadTargets: 'late-reconnect',
      reloadReconnectDelayMs: 1200,
      // Which makes the dev server's own `Bundled` line the signal that answers first, and so the
      // one that stops the target watch mid-window.
      bundleLogPath: logPath,
    });
    const releaseLock = await holdLockForAsync(projectRoot, stub);

    try {
      const result = await executeAgentCliAsync(projectRoot, ['runtime:reload', '--json'], {
        env: stubExpoEnv(projectRoot),
      });

      expect(result.exitCode).toBe(0);
      const report: ReloadReport = JSON.parse(result.stdout);
      expect(report.reloaded).toBe(true);
      // The app came back, and the report waited long enough to say so — which is also what makes
      // the next command in the chain find a runtime rather than an empty list.
      expect(report.appsConnected).toBe(1);
    } finally {
      releaseLock();
      await stub.close();
    }
  });

  it('falls back to stopping the app on the device when no app is connected', async () => {
    const projectRoot = await setupFixtureAsync('go-app');
    const stub = await startStubDevServerAsync({
      projectRoot,
      targets: [EXPO_GO_TARGET],
      messagePeers: {},
      // Nothing is connected until the stub `xcrun` has opened the app, which is what "no app is
      // connected" means on both channels at once: no peer on the command socket and no runtime in
      // the target list. The target that appears afterwards is therefore one this run produced.
      targetsAppearWithFile: appStartedMarkerPath(projectRoot),
    });
    const releaseLock = await holdLockForAsync(projectRoot, stub);
    const { calls: readXcrun } = await installStubXcrunAsync(projectRoot, {
      simulators: [BOOTED_SIMULATOR],
    });

    try {
      const result = await executeAgentCliAsync(
        projectRoot,
        ['runtime:reload', '--ios', '--json'],
        {
          env: stubExpoEnv(projectRoot),
        }
      );

      expect(result.exitCode).toBe(0);
      const report: ReloadReport = JSON.parse(result.stdout);
      expect(report.method).toBe('device');
      expect(report.verifiedBy).toBe('app-relaunch');
      const calls = readXcrun();
      expect(calls).toContainEqual(['simctl', 'terminate', SIMULATOR_UDID, 'host.exp.Exponent']);
      expect(calls.some((call) => call[1] === 'openurl')).toBe(true);
    } finally {
      releaseLock();
      await stub.close();
    }
  });

  it('refuses to reload onto a dev server that is not there', async () => {
    const projectRoot = await setupFixtureAsync('go-app');

    const result = await executeAgentCliAsync(
      projectRoot,
      ['runtime:reload', '--dev-server-url', 'http://127.0.0.1:8199', '--json'],
      { env: stubExpoEnv(projectRoot), reject: false }
    );

    // A tool error, not an outcome: there was nothing to reload onto.
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout).error.code).toBe('NO_DEV_SERVER');
  });

  // A held lock whose URL did not answer is named in the reason, not only the 8081 the ladder ends on.
  it("names the lock's URL when the dev server it names does not answer", async () => {
    const projectRoot = await setupFixtureAsync('go-app');
    const port = await freePortAsync();
    const releaseLock = await holdDevLockAsync(projectRoot, {
      url: `http://127.0.0.1:${port}`,
      port,
      pid: process.pid,
      startedAt: new Date().toISOString(),
      projectRoot,
    });

    try {
      const result = await executeAgentCliAsync(projectRoot, ['runtime:reload', '--json'], {
        env: stubExpoEnv(projectRoot),
        reject: false,
      });

      const { error } = JSON.parse(result.stdout);
      expect(error.code, result.all).toBe('NO_DEV_SERVER');
      expect(error.message).toContain(
        `the project's dev-server lock named http://127.0.0.1:${port}, which did not answer`
      );
    } finally {
      releaseLock();
    }
  });

  // @ref llp/0010-agent-conventions.rfc.md §Registry rules.
  it('refuses a bare route and names the flag that takes one', async () => {
    const projectRoot = await setupFixtureAsync('go-app');

    const result = await executeAgentCliAsync(projectRoot, ['runtime:reload', '/notes', '--json'], {
      reject: false,
    });

    expect(result.exitCode).toBe(1);
    const { error } = JSON.parse(result.stdout);
    expect(error.code).toBe('BAD_ARGS');
    expect(error.message).toContain('--route /notes');
  });

  it('advertises the command in the top-level help', async () => {
    const projectRoot = await setupFixtureAsync('go-app');

    const result = await executeAgentCliAsync(projectRoot, ['--help']);

    expect(result.exitCode).toBe(0);
    expect(result.all).toContain('runtime:reload');
  });
});

// @ref llp/0005-runtime-loop-tools.rfc.md §How it reloads — the cloud loop, K2.
//
// Two connection lists describe one app, and this command read the wrong one. `getpeers` on the
// dev server's command socket names the clients that speak *that* protocol; `/json/list` names the
// JavaScript runtimes that have a debugger — which is the list `status`, `runtime:eval` and `smoke`
// all use. Against a cloud app the first was empty and the second had the app in it, so
// `runtime:reload` printed "Apps connected 1 · no reload happened", then said "no app is connected
// to the dev server, so there is nothing to reload", then went looking for a booted simulator that
// this machine did not have — while `runtime:eval` was evaluating in that same app.
describe('an app the command socket cannot see', () => {
  /**
   * The same app, listed the way a dev server lists one a debugger can reach.
   *
   * `nativePageReloads` is what the target selector filters on, so a target without it is one no
   * CDP command can pick — which is right for the tests above and wrong for these.
   */
  const CDP_TARGET = {
    ...EXPO_GO_TARGET,
    title: 'React Native Experimental (Improved Chrome Reloads)',
    description: 'host.exp.Exponent',
    deviceName: 'iPhone 17 Pro',
    reactNative: { capabilities: { nativePageReloads: true }, logicalDeviceId: 'device-1' },
  };

  // @ref llp/0005-runtime-loop-tools.rfc.md §How it reloads — wave 21.
  //
  // The K2 shape at the process boundary: the app is in `/json/list` and holds no client on the
  // command socket. `auto` used to refuse here and exit 20 with two methods to pick between; the
  // ladder now takes the rung that can reach the app, which is the relaunch — the same rung wave 19
  // made primary on a cloud session for the same reason.
  it('relaunches the app when the command socket has no client to broadcast to', async () => {
    const projectRoot = await setupFixtureAsync('go-app');
    const stub = await startStubDevServerAsync({
      projectRoot,
      targets: [CDP_TARGET],
      messagePeers: {},
    });
    const releaseLock = await holdLockForAsync(projectRoot, stub);
    const { calls: readXcrun } = await installStubXcrunAsync(projectRoot, {
      simulators: [BOOTED_SIMULATOR],
    });

    try {
      const result = await executeAgentCliAsync(
        projectRoot,
        // A short wait, because this run cannot end early: neither observation is available, so it
        // spends the whole budget establishing that. The default 30s is the same wait live.
        ['runtime:reload', '--ios', '--timeout', '2s', '--json'],
        { env: stubExpoEnv(projectRoot), reject: false }
      );

      // 22, and honestly so: this stub relists the app under the page id it had before, which is
      // what a relaunched app does [observed — 2026-08-27, live on a cloud session: `…ce-1` before
      // the relaunch and `…ce-1` after it]. So there is no *fresh* target to be had, and this
      // project has no captured dev server log to read a `Bundled` line out of — the run reports
      // the mechanism it ran and says nothing was observed, which is "look again" and never a
      // success off a verb that accepted an argument.
      expect(result.exitCode).toBe(22);
      const report: ReloadReport = JSON.parse(result.stdout);
      expect(report.method).toBe('device');

      // @ref llp/0005-runtime-loop-tools.rfc.md §What proves a reload. No captured log: the How line
      // names the command that captures one.
      expect(result.stderr).toContain('npx @expo/agent-cli dev --detach --ios');
      expect(result.stderr).not.toContain('dev:logs');

      // The dev-server rung says the two lists disagreed rather than that nothing is connected.
      const broadcast = report.attempts.find((attempt) => attempt.method === 'dev-server')!;
      expect(broadcast.ok).toBe(false);
      expect(broadcast.reason).toContain('1 connected app');
      expect(broadcast.reason).not.toBe(
        'no app is connected to the dev server, so there is nothing to reload'
      );

      // The relaunch ran on the local device backend, and the attempt says what it cost.
      const device = report.attempts.find((attempt) => attempt.method === 'device')!;
      expect(device.ok).toBe(true);
      expect(device.reason).toContain(`the app's JavaScript state`);
      expect(readXcrun()).toContainEqual([
        'simctl',
        'terminate',
        SIMULATOR_UDID,
        'host.exp.Exponent',
      ]);
    } finally {
      releaseLock();
      await stub.close();
    }
  });

  // ...and with no device to relaunch on, the same state is exit 20 with the two deliberate
  // methods, which is what the ladder has left to offer.
  it('exits 20 and names the deliberate methods when no rung can reach the app', async () => {
    const projectRoot = await setupFixtureAsync('go-app');
    const stub = await startStubDevServerAsync({
      projectRoot,
      targets: [CDP_TARGET],
      messagePeers: {},
    });
    const releaseLock = await holdLockForAsync(projectRoot, stub);
    // A stub `xcrun` that reports nothing booted, so the relaunch rung has no device.
    await installStubBinAsync(
      path.join(projectRoot, '.stub-bin'),
      'xcrun',
      await writeNoDeviceXcrunAsync(projectRoot)
    );

    try {
      const result = await executeAgentCliAsync(
        projectRoot,
        ['runtime:reload', '--ios', '--json'],
        {
          env: stubExpoEnv(projectRoot),
          reject: false,
        }
      );

      expect(result.exitCode).toBe(20);
      expect(JSON.parse(result.stdout).reloaded).toBe(false);
      // Both deliberate methods are on stderr, with what each one costs.
      expect(result.stderr).toContain('--method device');
      expect(result.stderr).toContain('--method runtime');
    } finally {
      releaseLock();
      await stub.close();
    }
  });
});

async function onPlatformAsync(platform: 'ios' | 'android') {
  const root = await fs.promises.realpath(await setupFixtureAsync('go-app'));
  if (platform === 'ios') {
    const xcrun = await installStubXcrunAsync(root, { simulators: [BOOTED_SIMULATOR] });
    return {
      root,
      xcrunCalls: xcrun.calls,
      env: { AGENT_CLI_NO_DEVICE: '0' },
      target: runtimeTarget('ios', { deviceName: SIMULATOR_NAME, appId: 'dev.example.app' }),
    };
  }
  const xcrun = await installStubXcrunAsync(root, { simulators: [] });
  const adb = await installStubAdbAsync(root, 'dev.example.app');
  return {
    root,
    xcrunCalls: xcrun.calls,
    env: { ...adb.env, AGENT_CLI_NO_DEVICE: '0' },
    target: runtimeTarget('android', {
      deviceName: 'sdk_gphone64_arm64 - 15 - API 35',
      appId: 'dev.example.app',
    }),
  };
}

describe('runtime:reload with a persistent debugger page', () => {
  it('rechecks recipients after probing Metro, before broadcasting', async () => {
    const { root, env, target } = await onPlatformAsync('ios');
    const other = runtimeTarget('android', { deviceName: 'sdk_gphone64_arm64 - 15 - API 35' });
    const own = {
      ...target,
      reactNative: {
        logicalDeviceId: target.id,
        capabilities: { supportsMultipleDebuggers: true },
      },
    };
    let probed = false;
    const stub = await startStubDevServerAsync({
      projectRoot: root,
      targets: () => (probed ? [other] : [own]),
      inspectorEvaluate: () => {
        probed = true;
        return 100;
      },
    });
    try {
      const result = await executeAgentCliAsync(
        root,
        [
          'runtime:reload',
          '--ios',
          '--method',
          'dev-server',
          '--dev-server-url',
          stub.url,
          '--timeout',
          '4s',
        ],
        { env, reject: false }
      );
      expect(probed).toBe(true);
      expect(stub.broadcasts()).toBe(0);
      expect(result.exitCode, result.all).toBe(20);
    } finally {
      await stub.close();
    }
  });

  it.each([
    { platform: 'ios', method: 'dev-server', outcome: 'new bundle' },
    { platform: 'android', method: 'auto', outcome: 'new bundle' },
    { platform: 'ios', method: 'dev-server', outcome: 'same bundle' },
    { platform: 'android', method: 'dev-server', outcome: 'invalid timestamp' },
    { platform: 'android', method: 'dev-server', outcome: 'no Metro require' },
  ] as const)(
    '$platform $method with peer churn and $outcome',
    async ({ platform, method, outcome }) => {
      const { root, env, target } = await onPlatformAsync(platform);
      const log = path.join(root, '.expo', 'dev', 'logs', 'dev-detached.log');
      if (outcome === 'same bundle') {
        await fs.promises.mkdir(path.dirname(log), { recursive: true });
        await fs.promises.writeFile(log, 'Starting Metro Bundler\n');
      }
      const before = appRuntime({ __r() {}, __BUNDLE_START_TIME__: 100 });
      const after = appRuntime({
        __r: outcome === 'no Metro require' ? undefined : () => {},
        __BUNDLE_START_TIME__:
          outcome === 'same bundle' ? 100 : outcome === 'invalid timestamp' ? '200' : 200,
      });
      const stub = await startStubDevServerAsync({
        projectRoot: root,
        targets: [
          {
            ...target,
            reactNative: {
              logicalDeviceId: target.id,
              capabilities: { supportsMultipleDebuggers: true },
            },
          },
        ],
        reloadTargets: 'stale',
        inspectorEvaluate: (expression) => {
          // A bundle served during the baseline probe predates dispatch and cannot prove it.
          if (outcome === 'same bundle' && !stub.broadcasts()) {
            fs.appendFileSync(
              log,
              'iOS Bundled 25ms node_modules/expo-router/entry.js (1 module)\n'
            );
          }
          return (stub.broadcasts() ? after : before).evaluate(expression);
        },
      });
      try {
        const result = await executeAgentCliAsync(
          root,
          [
            'runtime:reload',
            `--${platform}`,
            '--method',
            method,
            '--dev-server-url',
            stub.url,
            '--timeout',
            '4s',
            '--json',
          ],
          { env, reject: false }
        );
        expect(result.exitCode, result.all).toBe(outcome === 'new bundle' ? 0 : 22);
        const report: ReloadReport = JSON.parse(result.stdout);
        expect(report).toMatchObject({
          method: 'dev-server',
          appsConnected: 1,
          appsReconnected: 0,
          commandSocketChurn: { observed: true },
        });
        if (outcome === 'new bundle') {
          expect(report.appsReconnectedReason).toContain('new bundle');
        } else {
          expect(result.stderr).toContain('could not confirm');
          expect(result.stderr).toContain('the same debugger target');
        }
        expect(stub.broadcasts()).toBe(1);
      } finally {
        await stub.close();
      }
    }
  );
});

// @ref llp/0005-runtime-loop-tools.rfc.md §How it reloads — `--method runtime`.
//
// The stub app reloads only on `expo.reloadAppAsync(reason)`, as SDK 58 does, and keeps its page id
// (`stale`), so the only proof is a new JavaScript context on the same target.
describe('runtime:reload --method runtime', () => {
  const RELOAD_CALL = /reloadAppAsync\(/;

  async function reloadAsync(
    platform: 'ios' | 'android',
    stubOptions: Parameters<typeof startStubDevServerAsync>[0] = {}
  ) {
    const { root, env, target, xcrunCalls } = await onPlatformAsync(platform);
    const stub = await startStubDevServerAsync({
      projectRoot: root,
      targets: [target],
      messagePeers: {},
      reloadTargets: 'stale',
      inspectorEvaluate: (expression) => (RELOAD_CALL.test(expression) ? 'sent' : undefined),
      ...stubOptions,
    });
    try {
      const started = Date.now();
      const result = await executeAgentCliAsync(
        root,
        [
          'runtime:reload',
          `--${platform}`,
          '--method',
          'runtime',
          '--dev-server-url',
          stub.url,
          '--timeout',
          '10s',
          '--json',
          '--no-followups',
        ],
        { reject: false, env }
      );
      return {
        result,
        report: JSON.parse(result.stdout) as ReloadReport,
        elapsedMs: Date.now() - started,
        xcrunCalls,
      };
    } finally {
      await stub.close();
    }
  }

  it.each(['ios', 'android'] as const)(
    'passes the reason SDK 58 requires and proves the reload on the same page id (%s)',
    async (platform) => {
      const { result, report } = await reloadAsync(platform);
      expect(result.exitCode, result.all).toBe(0);
      expect(report).toMatchObject({
        reloaded: true,
        method: 'runtime',
        verifiedBy: 'debugger-context-replaced',
      });
      expect(report.attempts.map((attempt) => attempt.method)).toEqual(['runtime']);
    }
  );

  it('keeps the whole proof window when the target probe is slow', async () => {
    // Three own targets that never answer the probe cost the selector about 6 s.
    const stale = [0, 1, 2].map((each) =>
      runtimeTarget(`stale${each}`, { deviceName: SIMULATOR_NAME, appId: 'dev.example.app' })
    );
    const { result, report } = await reloadAsync('ios', {
      targets: [
        ...stale,
        runtimeTarget('ios', { deviceName: SIMULATOR_NAME, appId: 'dev.example.app' }),
      ],
      inspectorEvaluate: (expression, device) =>
        device.startsWith('stale') ? NO_ANSWER : RELOAD_CALL.test(expression) ? 'sent' : undefined,
    });
    expect(result.exitCode, result.all).toBe(0);
    expect(report.verifiedBy).toBe('debugger-context-replaced');
  });

  it('fails at once for an app with no expo global', async () => {
    const { result, report, elapsedMs } = await reloadAsync('ios', {
      inspectorEvaluate: (expression) =>
        RELOAD_CALL.test(expression) ? 'no-expo-global' : undefined,
    });
    expect(result.exitCode, result.all).toBe(20);
    expect(report.method).toBeNull();
    expect(report.attempts).toEqual([
      expect.objectContaining({ method: 'runtime', ok: false, delivered: false }),
    ]);
    expect(report.attempts[0]!.reason).toContain('no "expo" global');
    // Not the 5 s proof window: an app with nothing to call is known after one answer.
    expect(elapsedMs).toBeLessThan(5000);
  });

  it('names a runtime with no debugger, as Expo Go for Android has, and calls nothing', async () => {
    const { result, report } = await reloadAsync('android', { inspectorSocket: 'no-debugger' });
    expect(result.exitCode, result.all).toBe(20);
    expect(report.attempts).toEqual([
      expect.objectContaining({ method: 'runtime', ok: false, delivered: false }),
    ]);
    expect(report.attempts[0]!.reason).toContain('"method not found" to Runtime.evaluate');
  });

  it('tells a person to relaunch, not to broadcast, when the app has no expo global', async () => {
    const { root, env, target } = await onPlatformAsync('ios');
    const stub = await startStubDevServerAsync({
      projectRoot: root,
      targets: [target],
      messagePeers: {},
      reloadTargets: 'stale',
      inspectorEvaluate: (expression) =>
        RELOAD_CALL.test(expression) ? 'no-expo-global' : undefined,
    });
    try {
      const result = await executeAgentCliAsync(
        root,
        [
          'runtime:reload',
          '--ios',
          '--method',
          'runtime',
          '--dev-server-url',
          stub.url,
          '--no-followups',
        ],
        { reject: false, env }
      );
      expect(result.exitCode, result.all).toBe(20);
      expect(result.all).toContain('--method runtime did not reload it');
      expect(result.all).not.toContain('the broadcast');
    } finally {
      await stub.close();
    }
  });

  // @ref llp/0005-runtime-loop-tools.rfc.md §A loaded app
  // iOS only: the proof reads the context on its open session and does not read the platform.
  it('does not prove a reload by a context with no bundle', async () => {
    const noBundle = appRuntime({});
    const { result, report } = await reloadAsync('ios', {
      inspectorEvaluate: (expression) =>
        RELOAD_CALL.test(expression) ? 'sent' : noBundle.evaluate(expression),
    });
    expect(result.exitCode, result.all).toBe(22);
    expect(report.attempts).toEqual([
      expect.objectContaining({ method: 'runtime', ok: false, delivered: true }),
    ]);
    expect(report.attempts[0]!.reason).toContain('no JavaScript bundle');
  });

  // Each real reload takes this path: the new context answers before its bundle runs.
  it('proves a reload when the new context runs a bundle after it answered that none ran', async () => {
    let runtime = appRuntime({ __r() {} });
    const { result, report } = await reloadAsync('ios', {
      inspectorEvaluate: (expression) => {
        if (!RELOAD_CALL.test(expression)) return runtime.evaluate(expression);
        runtime = appRuntime({}, { loadedAfterAsks: 1 });
        return 'sent';
      },
    });
    expect(result.exitCode, result.all).toBe(0);
    expect(report.verifiedBy).toBe('debugger-context-replaced');
    expect(runtime.answers()).toContain('bundle:none');
  });

  // iOS only: the lost answer is decided in the driver, which does not read the platform.
  it('reports a lost answer as delivered, waits for a bundle, and never relaunches', async () => {
    const { result, report, xcrunCalls } = await reloadAsync('ios', {
      inspectorEvaluate: (expression) => (RELOAD_CALL.test(expression) ? NO_ANSWER : undefined),
    });
    expect(result.exitCode, result.all).toBe(22);
    expect(report.method).toBe('runtime');
    expect(report.attempts).toEqual([
      expect.objectContaining({ method: 'runtime', ok: false, delivered: true }),
    ]);
    expect(report.bundlesAfterReload.observed).toBe(false);
    expect(xcrunCalls().filter((args) => args[1] === 'launch' || args[1] === 'terminate')).toEqual(
      []
    );
  });
});
