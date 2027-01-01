// @ref llp/0005-runtime-loop-tools.rfc.md §Cloud simulator
//
// `@expo/agent-cli navigate --eas` end to end, against a stub `eas` bin installed the way npm installs a
// real one. Nothing here touches EAS: no account, no session, no billing.
//
// This file exists because of what the unit tests **cannot** claim. The argv is pinned there, in
// `src/device/__tests__/cloudSimulator-test.ts`, and every one of those invocations is [inferred] —
// built from documented syntax and never run against a live service, because the machine this was
// written on is signed out. What is pinned *here* is the other half: that the argv the module
// builds is the argv a whole `@expo/agent-cli` process actually spawns, in order, with the session's
// platform on it — and that the three ways this fails without a session (none, signed out, a binary
// that is not the CLI) each produce their own exit code and their own sentence.

import fs from 'node:fs';
import path from 'node:path';

import {
  installStubEasAsync,
  stubEasArgs as easInvocations,
  cloudBindingFile,
  writeCloudBindingAsync,
  writeCloudSessionFileAsync as writeSessionFileAsync,
} from '../stubEas';
import {
  executeAgentCliAsync,
  expoHomeOf,
  holdDevLockAsync,
  holdLockForAsync,
  setupFixtureAsync,
  type ExecuteResult,
} from '../utils';
import { appRuntime, runtimeTarget } from '../runtimeTargetFixtures';
import { startStubDevServerAsync } from '../stubDevServer';
import { alertAnswer } from '../alertAnswers';
import { automationConnectUrl, expoGoConnectUrl } from '../../src/navigate/connectUrl';
import { AGENT_DEVICE_SPEC } from '../../src/device/cloudSimulator';
import { makeTarget } from '../../src/runtime/__tests__/targetSelectionFixtures';
import { BOOTED_SIMULATOR, bindingFixture, installStubXcrunAsync } from './installedAppStubs';

/** The link that loads the project in Expo Go on a session, through the stub tunnel. */
const EXPO_GO_LOAD_LINK = automationConnectUrl(expoGoConnectUrl('stub-tunnel.example'), true);

/** A debugger target that looks like Expo Go, which its app id alone places on iOS. */
const EXPO_GO_TARGET = {
  id: '1',
  appId: 'host.exp.Exponent',
  webSocketDebuggerUrl: 'ws://127.0.0.1:8081/inspector/debug?device=1&page=1',
};

/** [observed: `agent-device@0.22.21 … --json` with a daemon URL that no daemon answers] */
const DAEMON_UNAVAILABLE = {
  code: 'COMMAND_FAILED',
  message: 'Remote daemon is unavailable. Not dispatched.',
  details: { reason: 'remote_daemon_unavailable', dispatched: 'no' },
};

/** The system's prompt for a link, as the controller reports it on a device in German. */
const OPEN_PROMPT = alertAnswer('ios', {
  title: 'In „Expo Go“ öffnen?',
  buttons: ['Abbrechen', 'Öffnen'],
  isOpenPrompt: true,
});

/**
 * Copy a fixture and put the shared stub `eas` on its `PATH`, behind a stub package runner.
 *
 * The stub is `e2e/stubs/eas.js`; the `STUB_SIM_*` variables the tests below set are documented at
 * the top of it.
 */
async function setupAsync(fixtureName: string): Promise<string> {
  const projectRoot = await setupFixtureAsync(fixtureName);
  await installStubEasAsync(projectRoot);
  return await fs.promises.realpath(projectRoot);
}

/**
 * A worktree with a live local simulator binding and a live session binding that expires in five
 * minutes, whose last `dev` opened its app on the session.
 */
async function setupLastDevSessionAsync(
  platform: 'ios' | 'android' = 'ios',
  { fixtureName = 'go-app', app }: { fixtureName?: string; app?: 'expo-go' } = {}
): Promise<string> {
  const projectRoot = await setupAsync(fixtureName);
  await writeSessionFileAsync(projectRoot, 'sess-e2e');
  await installStubXcrunAsync(projectRoot, { simulators: [BOOTED_SIMULATOR] });
  await bindingFixture(projectRoot, BOOTED_SIMULATOR.udid);
  await writeCloudBindingAsync(expoHomeOf(projectRoot), projectRoot, {
    platform,
    id: 'sess-e2e',
    expiresAt: new Date(Date.now() + 5 * 60000).toISOString(),
    app,
  });
  await fs.promises.mkdir(path.join(projectRoot, '.expo'), { recursive: true });
  await fs.promises.writeFile(
    path.join(projectRoot, '.expo', 'agent-cli-last-dev.json'),
    JSON.stringify({
      version: 1,
      platform,
      port: null,
      buildBackend: null,
      runTarget: null,
      deviceBackend: 'eas',
    })
  );
  return projectRoot;
}

/** A dev server that holds this worktree's lock, advertising `manifestOrigin` when given. */
async function startLockedDevServerAsync(projectRoot: string, manifestOrigin?: string) {
  const stub = await startStubDevServerAsync({
    projectRoot,
    targets: [],
    messageSocket: 'none',
    manifestOrigin,
  });
  const releaseLock = await holdDevLockAsync(projectRoot, {
    url: stub.url,
    port: stub.port,
    pid: process.pid,
    startedAt: new Date().toISOString(),
    projectRoot,
  });
  return {
    async close() {
      await releaseLock();
      await stub.close();
    },
  };
}

/**
 * A `navigate --eas` run that reaches the device without a dev server.
 *
 * `--scheme` is what makes that possible: it produces a development build's `<scheme>://<route>`,
 * which carries no host, so there is nothing for the tunnel check to refuse and no dev server to
 * find. `--no-wait-attach` is the other half — nothing is connected to wait for.
 */
function navigateCloud(
  projectRoot: string,
  extraArgs: string[] = [],
  env: Record<string, string> = {}
): Promise<ExecuteResult> {
  return executeAgentCliAsync(
    projectRoot,
    [
      'navigate',
      '/notes',
      '--eas',
      '--scheme',
      'myapp',
      '--no-wait-attach',
      '--json',
      ...extraArgs,
    ],
    { env, reject: false }
  );
}

describe.concurrent('@expo/agent-cli navigate --eas', () => {
  it(`opens the link through simulator:exec, with the session's own platform`, async () => {
    const projectRoot = await setupAsync('go-app');
    await writeSessionFileAsync(projectRoot, 'sess-e2e');

    const result = await executeAgentCliAsync(
      projectRoot,
      ['navigate', '/notes?id=1&tab=2', '--eas', '--scheme', 'myapp', '--no-wait-attach', '--json'],
      { reject: false }
    );

    expect(result.exitCode).toBe(0);

    // The whole point of this file: the argv a real process sent, in order. What is running is
    // listed first, and only then is the verb run.
    const invocations = easInvocations(projectRoot);
    expect(invocations[0]).toEqual([
      'simulator:list',
      '--status',
      'in-progress',
      '--status',
      'new',
      '--status',
      'queued',
      '--status',
      'starting',
      '--limit',
      '25',
      '--json',
      '--non-interactive',
    ]);
    expect(invocations[1]).toEqual([
      'simulator:exec',
      'npx',
      AGENT_DEVICE_SPEC,
      'open',
      'myapp://notes?id=1&tab=2',
      '--platform',
      'ios',
    ]);

    expect(JSON.parse(result.stdout)).toMatchObject({
      deviceBackend: 'cloud',
      platform: 'ios',
      deviceId: 'sess-e2e',
      url: 'myapp://notes?id=1&tab=2',
      command: `npx --yes eas-cli simulator:exec npx ${AGENT_DEVICE_SPEC} open 'myapp://notes?id=1&tab=2' --platform ios`,
    });
  });

  // A session is created for one platform and keeps it: the URL shape and the attach check both
  // differ, so the run follows the session rather than the host it is driven from.
  it(`follows the session's platform rather than this machine's default`, async () => {
    const projectRoot = await setupAsync('go-app');
    await writeSessionFileAsync(projectRoot, 'sess-e2e');

    const result = await navigateCloud(projectRoot, [], { STUB_SIM_PLATFORM: 'ANDROID' });

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      deviceBackend: 'cloud',
      platform: 'android',
    });
    // No `adb` anywhere: the device is not on this machine, so nothing is forwarded onto it.
    expect(JSON.parse(result.stdout).reversedPort).toBeNull();
  });

  it(`prints the sentence of the controller in text mode, not its JSON`, async () => {
    const projectRoot = await setupAsync('go-app');
    await writeSessionFileAsync(projectRoot, 'sess-e2e');

    const result = await executeAgentCliAsync(projectRoot, [
      'navigate',
      '/notes',
      '--eas',
      '--scheme',
      'myapp',
      '--no-wait-attach',
    ]);

    expect(result.stdout).toContain('Opened: myapp://notes');
    expect(result.stdout).not.toContain('"success"');
  });

  it(`says how to start a session when this project has none`, async () => {
    const projectRoot = await setupAsync('go-app');

    const result = await navigateCloud(projectRoot, [], { STUB_SIM_SESSIONS: '0' });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('No EAS Simulator session this CLI can drive is running');
    expect(result.stderr).toContain('@expo/agent-cli dev --ios --eas');
    // The listing, then the read-only availability question, and nothing that could start or bill
    // anything.
    expect(easInvocations(projectRoot)).toEqual([
      [
        'simulator:list',
        '--status',
        'in-progress',
        '--status',
        'new',
        '--status',
        'queued',
        '--status',
        'starting',
        '--limit',
        '25',
        '--json',
        '--non-interactive',
      ],
      ['simulator:availability', '--json', '--non-interactive'],
    ]);
  });

  // A listing alone does not authorize driving another worktree's session.
  it(`refuses an unbound session even when it is the only session listed`, async () => {
    const projectRoot = await setupAsync('go-app');
    const result = await navigateCloud(projectRoot);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('other worktrees');
    expect(easInvocations(projectRoot).map((args) => args[0])).toEqual(['simulator:list']);
  });

  // A running `serve-sim` session has no agent-device daemon in it. Saying "no session" would send
  // a reader to start a second billed one next to the one they are already paying for.
  it(`names the type when the only live session is one it cannot drive`, async () => {
    const projectRoot = await setupAsync('go-app');

    const result = await navigateCloud(projectRoot, [], { STUB_SIM_TYPE: 'serve-sim' });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('serve-sim');
    expect(result.stderr).toContain('agent-device');
  });

  it(`does not offer to start one on an account that cannot have it`, async () => {
    const projectRoot = await setupAsync('go-app');

    const result = await navigateCloud(projectRoot, [], {
      STUB_SIM_SESSIONS: '0',
      STUB_SIM_AVAILABLE: 'false',
    });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('not enabled on this account');
    expect(result.stderr).toContain('https://expo.dev/accounts/e2e-user/settings/billing');
    expect(result.stderr).not.toContain('simulator:start');
  });

  // Signed out is a person's step, not a broken command, and the exit code is the band an agent reads before it reads a word (llp/0010 §Exit codes).
  it(`exits 7 and names the login when nobody is signed in`, async () => {
    const projectRoot = await setupAsync('go-app');
    await writeSessionFileAsync(projectRoot, 'sess-e2e');

    const result = await navigateCloud(projectRoot, [], {
      STUB_SIM_GET_EXIT: '1',
      STUB_SIM_STDERR: 'An account is necessary for this.',
      STUB_EAS_WHOAMI: 'signed-out',
    });

    expect(result.exitCode).toBe(7);
    expect(result.stderr).toContain('@expo/agent-cli login');
    expect(result.stderr).toContain('EXPO_TOKEN');
  });

  // Quoting a Rust backtrace under "what the tool printed" claims the EAS CLI reported it, and a
  // reader then goes looking for a file the CLI never mentioned (`src/utils/wrapperCrash.ts`).
  it(`names the binary rather than quoting it when what ran was not the EAS CLI`, async () => {
    const projectRoot = await setupAsync('go-app');
    await writeSessionFileAsync(projectRoot, 'sess-e2e');

    const result = await navigateCloud(projectRoot, [], { STUB_SIM_CRASH: '1' });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('may not be the EAS CLI');
    expect(result.stderr).not.toContain('rust_begin_unwind');
    // Never "there is no session": a binary that did not run as the CLI established nothing, and
    // "start one" would start a second billed session next to one that may be up.
    expect(result.stderr).not.toContain('simulator:start');
  });

  it(`reports a session that has ended, without claiming there never was one`, async () => {
    const projectRoot = await setupAsync('go-app');
    await writeSessionFileAsync(projectRoot, 'sess-e2e');

    const result = await navigateCloud(projectRoot, [], { STUB_SIM_STATUS: 'STOPPED' });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('sess-e2e');
    expect(result.stderr).toContain('has ended');
    expect(result.stderr).toContain('@expo/agent-cli dev --ios --eas');
  });

  it(`explains a verb that did not reach the controller, and how to check the session`, async () => {
    const projectRoot = await setupAsync('go-app');
    await writeSessionFileAsync(projectRoot, 'sess-e2e');

    const result = await navigateCloud(projectRoot, [], { STUB_SIM_EXEC_EXIT: '1' });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('Remote daemon is unavailable');
    expect(result.stderr).toContain('npx --yes eas-cli simulator:list --status in-progress');
  });

  // @ref llp/0005-runtime-loop-tools.rfc.md §Cloud simulator — When a verb fails.
  it.each([
    {
      name: 'navigate, and no daemon answers',
      args: ['navigate', '/notes', '--scheme', 'myapp', '--no-wait-attach'],
      controllerError: DAEMON_UNAVAILABLE,
      code: 'CLOUD_SIMULATOR_COMMAND_FAILED',
      controller: { reason: 'remote_daemon_unavailable', dispatched: 'no' },
    },
    {
      name: 'navigate, and no app has the scheme',
      args: ['navigate', '/notes', '--scheme', 'myapp', '--no-wait-attach'],
      controllerError: { code: 'COMMAND_FAILED', message: 'Device failed to open myapp://notes.' },
      code: 'CLOUD_SIMULATOR_COMMAND_FAILED',
      controller: { reason: null, dispatched: null },
    },
    {
      name: 'runtime:stop, and no daemon answers',
      args: ['runtime:stop', '--app-id', 'host.exp.Exponent'],
      controllerError: DAEMON_UNAVAILABLE,
      code: 'DEVICE_STOP_REFUSED',
      controller: { reason: 'remote_daemon_unavailable', dispatched: 'no' },
    },
  ])(
    `reports the error of the controller: $name`,
    async ({ args, controllerError, code, controller }) => {
      const projectRoot = await setupAsync('go-app');
      await writeSessionFileAsync(projectRoot, 'sess-e2e');

      const result = await executeAgentCliAsync(projectRoot, [...args, '--eas', '--json'], {
        reject: false,
        env: { STUB_SIM_CONTROLLER_ERROR: JSON.stringify(controllerError) },
      });

      expect(result.exitCode, result.all).toBe(1);
      const { error } = JSON.parse(result.stdout);
      expect(error.code).toBe(code);
      expect(error.data.controller).toMatchObject({
        code: 'COMMAND_FAILED',
        message: controllerError.message,
        ...controller,
      });
      expect(error.message).toContain(controllerError.message);
      expect(error.message.includes('it sent no command to the device')).toBe(
        controller.dispatched === 'no'
      );
    }
  );

  // @ref llp/0005-runtime-loop-tools.rfc.md §Cloud simulator — S10.
  //
  // The link went to the system, the system asked "Open in 'Expo Go'?", and on an unattended cloud
  // device nothing answered it — so `attached` was false for a reason that had nothing to do with
  // the app [observed — live run, 2026-08-26; again live cloud, 2026-08-27, 60.9 s]. The dialog
  // is one this command's own open produced, so this command answers it, and only it: the alert is
  // **read first**, and accepted only when the controller marks it as that prompt.
  it(`answers the open-in-app dialog its own link raised, and then looks again`, async () => {
    const projectRoot = await setupAsync('go-app');
    await writeSessionFileAsync(projectRoot, 'sess-e2e');
    const stub = await startStubDevServerAsync({
      targets: [],
      projectRoot,
      manifestOrigin: 'https://stub-tunnel.example',
    });
    const releaseLock = await holdDevLockAsync(projectRoot, {
      url: stub.url,
      port: stub.port,
      pid: process.pid,
      startedAt: new Date().toISOString(),
      projectRoot,
    });
    try {
      const result = await executeAgentCliAsync(
        projectRoot,
        ['navigate', '/', '--eas', '--attach-timeout', '2s', '--json', '--no-followups'],
        {
          reject: false,
          env: { STUB_SIM_ALERT: OPEN_PROMPT },
        }
      );

      const verbs = easInvocations(projectRoot)
        .filter((argv) => argv[0] === 'simulator:exec')
        .map((argv) => argv.slice(3));
      // Read before acted on: the order is the guarantee, not a nicety.
      expect(verbs).toContainEqual(['alert', 'get']);
      expect(verbs).toContainEqual(['alert', 'accept']);
      expect(verbs.findIndex((v) => v[1] === 'get')).toBeLessThan(
        verbs.findIndex((v) => v[1] === 'accept')
      );

      const report = JSON.parse(result.stdout);
      // Nothing ever attaches to this stub, so the outcome is still the honest 22 — what changed is
      // that the report now says the dialog was in the way and was answered.
      expect(report.attachAlert).toMatchObject({ found: true, accepted: true });
      expect(result.stderr).toContain('In „Expo Go“ öffnen?');
    } finally {
      await releaseLock();
      await stub.close();
    }
  });

  // The wait after the accept starts after the first wait's budget ran out, and it still asks the
  // device tools about the app that appears in it.
  it(`counts the app that attaches after the dialog is accepted`, async () => {
    const projectRoot = await setupAsync('go-app');
    await writeSessionFileAsync(projectRoot, 'sess-e2e');
    await installStubXcrunAsync(projectRoot, { simulators: [BOOTED_SIMULATOR] });
    const accepted = () =>
      easInvocations(projectRoot).some((argv) => argv.slice(3).join(' ') === 'alert accept');
    const stub = await startStubDevServerAsync({
      targets: () =>
        accepted() ? [{ id: '1', appId: 'host.exp.Exponent', deviceName: 'iPhone 17' }] : [],
      projectRoot,
      manifestOrigin: 'https://stub-tunnel.example',
    });
    const releaseLock = await holdDevLockAsync(projectRoot, {
      url: stub.url,
      port: stub.port,
      pid: process.pid,
      startedAt: new Date().toISOString(),
      projectRoot,
    });
    try {
      const result = await executeAgentCliAsync(
        projectRoot,
        ['navigate', '/', '--eas', '--attach-timeout', '2s', '--json', '--no-followups'],
        {
          reject: false,
          env: { STUB_SIM_ALERT: OPEN_PROMPT },
        }
      );

      expect(result.exitCode, result.all).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({
        attached: true,
        attachAlert: { found: true, accepted: true },
      });
    } finally {
      await releaseLock();
      await stub.close();
    }
  });

  // The other half, and the one that keeps this inside llp/0008: an alert this command did not
  // cause is not this command's to answer, also when its text has the app name and the word "open".
  it.each([
    ['the device has no alert', undefined, { found: false, accepted: false }],
    [
      'the alert is not the prompt of the system',
      alertAnswer('ios', {
        title: '“Expo Go” Would Like to Open Your Photos',
        buttons: ['Don’t Allow', 'OK'],
      }),
      {
        found: true,
        accepted: false,
        reason: expect.stringContaining('“Expo Go” Would Like to Open Your Photos'),
      },
    ],
    [
      'the alert has the form of Android',
      alertAnswer('android', {
        title: 'Open with',
        message: 'Expo Go',
        buttons: ['Just once', 'Always'],
      }),
      { found: true, accepted: false, reason: expect.stringContaining('Open with') },
    ],
  ])(`accepts nothing when %s`, async (_, alert, attachAlert) => {
    const projectRoot = await setupAsync('go-app');
    await writeSessionFileAsync(projectRoot, 'sess-e2e');
    const stub = await startStubDevServerAsync({
      targets: [],
      projectRoot,
      manifestOrigin: 'https://stub-tunnel.example',
    });
    const releaseLock = await holdDevLockAsync(projectRoot, {
      url: stub.url,
      port: stub.port,
      pid: process.pid,
      startedAt: new Date().toISOString(),
      projectRoot,
    });
    try {
      const result = await executeAgentCliAsync(
        projectRoot,
        ['navigate', '/', '--eas', '--attach-timeout', '2s', '--json', '--no-followups'],
        { reject: false, env: alert == null ? {} : { STUB_SIM_ALERT: alert } }
      );

      const verbs = easInvocations(projectRoot)
        .filter((argv) => argv[0] === 'simulator:exec')
        .map((argv) => argv.slice(3));
      expect(verbs).toContainEqual(['alert', 'get']);
      expect(verbs).not.toContainEqual(['alert', 'accept']);
      expect(JSON.parse(result.stdout).attachAlert).toMatchObject(attachAlert);
    } finally {
      await releaseLock();
      await stub.close();
    }
  });

  // A cloud simulator is on EAS's network, so a loopback host in the link resolves to a machine in
  // a datacenter. Refused before anything opens, rather than opened onto an error screen.
  it(`refuses a dev server only this machine can reach`, async () => {
    const projectRoot = await setupAsync('go-app');
    await writeSessionFileAsync(projectRoot, 'sess-e2e');
    // A dev server that genuinely answers, on this machine's loopback: the refusal has to be about
    // where the dev server *is*, not about it being down, which is a different failure entirely.
    const devServer = await startStubDevServerAsync({ projectRoot });

    const result = await executeAgentCliAsync(
      projectRoot,
      ['navigate', '/', '--eas', '--dev-server-url', devServer.url, '--no-wait-attach'],
      { reject: false }
    );
    await devServer.close();

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/tunnel|reachable from this machine/);
    // Nothing was opened: the check is before the verb, so no `simulator:exec` was ever spawned.
    expect(easInvocations(projectRoot).some((argv) => argv[0] === 'simulator:exec')).toBe(false);
  });
});

// @ref llp/0005-runtime-loop-tools.rfc.md §Which app a run reads — `--eas` with no platform.
describe('@expo/agent-cli runtime:reload --eas with no platform', () => {
  // A booted local simulator exists only on macOS.
  it.skipIf(process.platform !== 'darwin')(
    `reloads the session's app, not the app on a booted local simulator`,
    async () => {
      const projectRoot = await setupAsync('dev-client-app');
      await writeSessionFileAsync(projectRoot, 'sess-e2e');
      await installStubXcrunAsync(projectRoot, { simulators: [BOOTED_SIMULATOR] });
      const evaluated: string[] = [];
      const stub = await startStubDevServerAsync({
        targets: [
          makeTarget({
            id: 'local',
            appId: 'host.exp.Exponent',
            deviceName: BOOTED_SIMULATOR.name,
            webSocketDebuggerUrl: 'ws://127.0.0.1:1/inspector/debug?device=local&page=1',
            reactNative: { capabilities: { nativePageReloads: true }, logicalDeviceId: 'local' },
          }),
          makeTarget({
            id: 'session',
            appId: 'com.example.demo',
            deviceName: 'iPhone 17',
            webSocketDebuggerUrl: 'ws://127.0.0.1:1/inspector/debug?device=session&page=1',
            reactNative: { capabilities: { nativePageReloads: true }, logicalDeviceId: 'session' },
          }),
        ],
        projectRoot,
        inspectorEvaluate: (expression, device) => {
          if (expression.includes('reloadAppAsync')) evaluated.push(device);
          return undefined;
        },
      });
      try {
        const result = await executeAgentCliAsync(
          projectRoot,
          [
            'runtime:reload',
            '--eas',
            '--method',
            'runtime',
            '--dev-server-url',
            stub.url,
            '--timeout',
            '2s',
            '--json',
            '--no-followups',
          ],
          { reject: false }
        );
        expect(new Set(evaluated), result.all).toEqual(new Set(['session']));
      } finally {
        await stub.close();
      }
    }
  );

  // A relaunched session app comes back under its page id, and the local app's iOS bundle cannot
  // prove it, so nothing can arrive: the run says so at once instead of waiting out --timeout.
  it.skipIf(process.platform !== 'darwin')(
    `does not wait out --timeout after a cloud relaunch that nothing can prove`,
    async () => {
      const projectRoot = await setupAsync('go-app');
      await writeSessionFileAsync(projectRoot, 'sess-e2e');
      await installStubXcrunAsync(projectRoot, { simulators: [BOOTED_SIMULATOR] });
      const stub = await startStubDevServerAsync({
        targets: [
          makeTarget({
            id: 'local',
            appId: 'host.exp.Exponent',
            deviceName: BOOTED_SIMULATOR.name,
          }),
          makeTarget({ id: 'session', appId: 'host.exp.Exponent', deviceName: 'iPhone 17' }),
        ],
        projectRoot,
        messageSocket: 'none',
        manifestOrigin: 'https://stub-tunnel.example',
      });
      const releaseLock = await holdDevLockAsync(projectRoot, {
        url: stub.url,
        port: stub.port,
        pid: process.pid,
        startedAt: new Date().toISOString(),
        projectRoot,
      });
      try {
        const started = Date.now();
        const result = await executeAgentCliAsync(
          projectRoot,
          ['runtime:reload', '--eas', '--ios', '--method', 'device', '--timeout', '10s', '--json'],
          { reject: false }
        );
        const elapsed = Date.now() - started;
        const report = JSON.parse(result.stdout);
        expect(report.attempts.at(-1), result.all).toMatchObject({ method: 'device', ok: true });
        expect(result.exitCode).toBe(22);
        expect(elapsed).toBeLessThan(8000);
      } finally {
        await releaseLock();
        await stub.close();
      }
    }
  );
});

// @ref llp/0005-runtime-loop-tools.rfc.md §Which app a run reads — `--eas` with no platform.
describe('@expo/agent-cli runtime:reload --eas with apps nothing claims', () => {
  const unclaimed = (id: string, deviceName: string) =>
    makeTarget({
      id,
      appId: 'com.example.demo',
      deviceName,
      webSocketDebuggerUrl: `ws://127.0.0.1:1/inspector/debug?device=${id}&page=1`,
      reactNative: { capabilities: { nativePageReloads: true }, logicalDeviceId: id },
    });

  it.each([
    { name: 'no platform', flags: [], apps: ['iPhone 17', 'iPad Air'] },
    { name: '--ios', flags: ['--ios'], apps: ['iPhone 17', 'iPad Air'] },
    { name: '--android', flags: ['--android'], apps: ['iPhone 17'] },
  ])(`reads neither unclaimed app with $name`, async ({ flags, apps }) => {
    const projectRoot = await setupAsync('dev-client-app');
    await writeSessionFileAsync(projectRoot, 'sess-e2e');
    await installStubXcrunAsync(projectRoot, { simulators: [BOOTED_SIMULATOR] });
    const evaluated: string[] = [];
    const stub = await startStubDevServerAsync({
      targets: apps.map((name, index) => unclaimed(String(index + 1), name)),
      projectRoot,
      inspectorEvaluate: (expression, device) => {
        if (expression.includes('reloadAppAsync')) evaluated.push(device);
        return undefined;
      },
    });
    try {
      const result = await executeAgentCliAsync(
        projectRoot,
        [
          'runtime:reload',
          '--eas',
          ...flags,
          '--method',
          'runtime',
          '--dev-server-url',
          stub.url,
          '--timeout',
          '2s',
          '--json',
          '--no-followups',
        ],
        { reject: false }
      );
      expect(evaluated, result.all).toEqual([]);
      expect(result.exitCode).not.toBe(0);
    } finally {
      await stub.close();
    }
  });
});

describe('@expo/agent-cli runtime:stop --eas', () => {
  // The controller's `close <app-id>` ends the named app and leaves the billed machine up. The
  // pinned argv is the point: `--shutdown` would tear down the session, and `simulator:stop` would
  // end it outright — neither of which is what this command was asked to do.
  it(`closes the named app on the session, and never the session itself`, async () => {
    const projectRoot = await setupAsync('go-app');
    await writeSessionFileAsync(projectRoot, 'sess-e2e');

    const result = await executeAgentCliAsync(
      projectRoot,
      ['runtime:stop', '--eas', '--app-id', 'host.exp.Exponent', '--json', '--no-followups'],
      { reject: false }
    );

    expect(result.exitCode).toBe(0);
    const report = JSON.parse(result.stdout);
    expect(report).toMatchObject({
      stopped: true,
      deviceBackend: 'cloud',
      deviceId: 'sess-e2e',
      bundleId: 'host.exp.Exponent',
      command: `npx --yes eas-cli simulator:exec npx ${AGENT_DEVICE_SPEC} close host.exp.Exponent`,
    });
    // The live finding, held at the process boundary: `close` reports success for any id, so this
    // command must not claim the app it named had been running (llp/0005 §Cloud simulator).
    // Null, never true.
    expect(report.wasRunning).toBeNull();

    const invocations = easInvocations(projectRoot);
    expect(invocations[invocations.length - 1]).toEqual([
      'simulator:exec',
      'npx',
      AGENT_DEVICE_SPEC,
      'close',
      'host.exp.Exponent',
    ]);
    expect(invocations.some((argv) => argv.includes('--shutdown'))).toBe(false);
    expect(invocations.some((argv) => argv[0] === 'simulator:stop')).toBe(false);
  });

  // `--eas` is the only way a stop reaches a session: a machine with no local device is told it
  // has none rather than quietly handed a device that bills by the minute.
  it(`never reaches for a session that was not named`, async () => {
    const projectRoot = await setupAsync('go-app');
    await writeSessionFileAsync(projectRoot, 'sess-e2e');

    // Whether this machine has a booted simulator is not this test's business; that no `eas` was
    // ever spawned is.
    await executeAgentCliAsync(projectRoot, ['runtime:stop', '--ios'], { reject: false });

    expect(easInvocations(projectRoot)).toEqual([]);
  });

  // @ref llp/0035-one-device-per-worktree.rfc.md §Readers — the last `dev` opened its app on the
  // session, so a stop acts on the device that the readers read, beside a live local binding.
  it.skipIf(process.platform !== 'darwin')(
    `stops the app on the session that the last dev opened, beside a live local binding`,
    async () => {
      const projectRoot = await setupAsync('go-app');
      await writeSessionFileAsync(projectRoot, 'sess-e2e');
      await installStubXcrunAsync(projectRoot, { simulators: [BOOTED_SIMULATOR] });
      await bindingFixture(projectRoot, BOOTED_SIMULATOR.udid);
      await writeCloudBindingAsync(expoHomeOf(projectRoot), projectRoot, {
        platform: 'ios',
        id: 'sess-e2e',
      });
      await fs.promises.mkdir(path.join(projectRoot, '.expo'), { recursive: true });
      await fs.promises.writeFile(
        path.join(projectRoot, '.expo', 'agent-cli-last-dev.json'),
        JSON.stringify({
          version: 1,
          platform: 'ios',
          port: null,
          buildBackend: null,
          runTarget: null,
          deviceBackend: 'eas',
        })
      );

      const result = await executeAgentCliAsync(
        projectRoot,
        ['runtime:stop', '--ios', '--app-id', 'host.exp.Exponent', '--json', '--no-followups'],
        { reject: false, env: { AGENT_CLI_NO_DEVICE: '0' } }
      );

      expect(result.exitCode, result.all).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({
        deviceBackend: 'cloud',
        deviceId: 'sess-e2e',
      });
    }
  );

  it.skipIf(process.platform !== 'darwin')(
    `renews the lease of the session that the last dev opened`,
    async () => {
      const projectRoot = await setupLastDevSessionAsync();
      const bindingPath = cloudBindingFile(expoHomeOf(projectRoot), projectRoot);
      const before = JSON.parse(await fs.promises.readFile(bindingPath, 'utf8')).expiresAt;

      const result = await executeAgentCliAsync(
        projectRoot,
        ['runtime:stop', '--ios', '--app-id', 'host.exp.Exponent', '--json', '--no-followups'],
        { reject: false, env: { AGENT_CLI_NO_DEVICE: '0' } }
      );

      expect(result.exitCode, result.all).toBe(0);
      const after = JSON.parse(await fs.promises.readFile(bindingPath, 'utf8')).expiresAt;
      expect(Date.parse(after)).toBeGreaterThan(Date.parse(before));
    }
  );

  it.skipIf(process.platform !== 'darwin')(
    `refuses when the last-dev session is gone, and does not fall through to the local simulator`,
    async () => {
      const projectRoot = await setupLastDevSessionAsync();

      const result = await executeAgentCliAsync(
        projectRoot,
        ['runtime:stop', '--ios', '--app-id', 'host.exp.Exponent', '--json', '--no-followups'],
        { reject: false, env: { AGENT_CLI_NO_DEVICE: '0', STUB_SIM_SESSIONS: '0' } }
      );

      expect(result.exitCode, result.all).not.toBe(0);
      expect(result.all).toContain('ended');
      expect(result.all).not.toContain('"deviceBackend":"local-ios"');
    }
  );

  it.skipIf(process.platform !== 'darwin')(
    `runtime:reload --method device passes the gone last-dev session's refusal through`,
    async () => {
      const projectRoot = await setupLastDevSessionAsync();
      const server = await startLockedDevServerAsync(projectRoot, 'https://stub-tunnel.example');
      try {
        const result = await executeAgentCliAsync(
          projectRoot,
          [
            'runtime:reload',
            '--ios',
            '--method',
            'device',
            '--timeout',
            '2s',
            '--json',
            '--no-followups',
          ],
          { reject: false, env: { AGENT_CLI_NO_DEVICE: '0', STUB_SIM_SESSIONS: '0' } }
        );

        expect(result.exitCode, result.all).not.toBe(0);
        expect(result.all).toContain('ended');
        expect(result.all).not.toContain('runtime:reload --ios --eas');
      } finally {
        await server.close();
      }
    }
  );

  // @ref llp/0035-one-device-per-worktree.rfc.md §Readers — navigate drives the session that the
  // last dev opened, without --eas, and renews its lease as --eas does.
  it.skipIf(process.platform !== 'darwin')(
    `navigate drives the session that the last dev opened, and renews its lease`,
    async () => {
      const projectRoot = await setupLastDevSessionAsync();
      const bindingPath = cloudBindingFile(expoHomeOf(projectRoot), projectRoot);
      const before = JSON.parse(await fs.promises.readFile(bindingPath, 'utf8')).expiresAt;

      const result = await executeAgentCliAsync(
        projectRoot,
        ['navigate', '/notes', '--ios', '--scheme', 'myapp', '--no-wait-attach', '--json'],
        { reject: false, env: { AGENT_CLI_NO_DEVICE: '0' } }
      );

      expect(result.exitCode, result.all).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({
        deviceBackend: 'cloud',
        deviceId: 'sess-e2e',
        url: 'myapp://notes',
      });
      const execs = easInvocations(projectRoot).filter((argv) => argv[0] === 'simulator:exec');
      expect(execs.map((argv) => argv.slice(3, 5))).toEqual([['open', 'myapp://notes']]);
      const after = JSON.parse(await fs.promises.readFile(bindingPath, 'utf8')).expiresAt;
      expect(Date.parse(after)).toBeGreaterThan(Date.parse(before));
    }
  );

  it(`says how to start a session when --eas finds none`, async () => {
    const projectRoot = await setupAsync('go-app');

    const result = await executeAgentCliAsync(projectRoot, ['runtime:stop', '--eas'], {
      reject: false,
      env: { STUB_SIM_SESSIONS: '0' },
    });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('@expo/agent-cli dev --ios --eas');
    expect(easInvocations(projectRoot).some((argv) => argv[0] === 'simulator:exec')).toBe(false);
  });
});

// The two remaining `--eas` commands. `navigate` and `runtime:stop` above had suites; these two
// take the same flag, walk the same ladder through `resolveDeviceAsync`, and had none — so the
// cloud half of `smoke` and of `runtime:reload` was reachable only by running it against a real
// billed session. What is asked here is the same three questions: which binary was spawned, with
// which argv, and what a run with no session is told.
describe.concurrent('@expo/agent-cli smoke --eas', () => {
  // The device-dependent phases go to the session rather than to this machine's tools. The local
  // half of this is `smoke-test.ts` ("hands xcrun simctl io the udid and the path"), and the two
  // have to be checked separately because they cross different process boundaries.
  it(`photographs the session through its controller, never the local simulator`, async () => {
    const projectRoot = await setupAsync('go-app');
    await writeSessionFileAsync(projectRoot, 'sess-e2e');
    // The stub has to name *this* project: a dev server serving another one makes `smoke` skip
    // every phase after `bundler-ready`, and the device phase is the one under test.
    const stub = await startStubDevServerAsync({ targets: [], projectRoot });
    try {
      await executeAgentCliAsync(
        projectRoot,
        ['smoke', '--ios', '--eas', '--dev-server-url', stub.url, '--json', '--timeout', '2s'],
        { reject: false }
      );

      const invocations = easInvocations(projectRoot);
      // The session was looked up: this is the cloud ladder rather than the local one.
      expect(invocations.some((argv) => argv[0] === 'simulator:list')).toBe(true);
    } finally {
      await stub.close();
    }
  });

  // @ref llp/0021-honest-reports.rfc.md §The rules — F96, the first live-cloud run.
  //
  // The dev server here advertises a **tunnel** origin in its manifest, and no `--dev-server-url` is
  // passed: this is exactly the shape of the live run where `navigate --print-url` reported
  // `hostType: tunnel` over `exp://agent-cli-live-8500.tuft.host/--/?` and `smoke --eas` refused
  // `exp://127.0.0.1:8500/--/?` as unreachable, three minutes apart, against the same dev server.
  // What the gate opens has to be the host the dev server advertised, not the port it listens on.
  it(`opens the host the dev server advertised, not the loopback it listens on`, async () => {
    const projectRoot = await setupAsync('go-app');
    await writeSessionFileAsync(projectRoot, 'sess-e2e');
    const stub = await startStubDevServerAsync({
      targets: [],
      projectRoot,
      manifestOrigin: 'https://stub-tunnel.example',
    });
    // The lock is what makes this project's own dev server discoverable, so the gate finds the URL
    // rather than being handed one — the case `--dev-server-url` is deliberately not.
    const releaseLock = await holdDevLockAsync(projectRoot, {
      url: stub.url,
      port: stub.port,
      pid: process.pid,
      startedAt: new Date().toISOString(),
      projectRoot,
    });
    try {
      const result = await executeAgentCliAsync(
        projectRoot,
        ['smoke', '--eas', '--ios', '--json', '--timeout', '4s', '--no-followups'],
        { reject: false }
      );

      // Not the tool failure a loopback host produces: that refusal is correct about the URL it was
      // given and wrong about which URL this run should have built.
      expect(JSON.parse(result.stdout).error?.code).not.toBe(
        'CLOUD_SIMULATOR_UNREACHABLE_DEV_SERVER'
      );
      const opens = easInvocations(projectRoot).filter(
        (argv) => argv[0] === 'simulator:exec' && argv.includes('open')
      );
      expect(opens).not.toHaveLength(0);
      expect(opens[0]).toContain(EXPO_GO_LOAD_LINK);
    } finally {
      await releaseLock();
      await stub.close();
    }
  });

  // A gate must not pass on a device it never found. `--eas` is `required` for `smoke`'s device
  // phases, so an account with no session is told so rather than quietly falling back here.
  it(`reports the missing session rather than falling back to this machine`, async () => {
    const projectRoot = await setupAsync('go-app');
    const stub = await startStubDevServerAsync({
      targets: [],
      projectRoot,
      manifestOrigin: 'https://stub-tunnel.example',
    });
    try {
      const result = await executeAgentCliAsync(
        projectRoot,
        ['smoke', '--ios', '--eas', '--dev-server-url', stub.url, '--json', '--timeout', '2s'],
        // No session on the account, and the one this run starts never becomes ready.
        { reject: false, env: { STUB_SIM_SESSIONS: '0', STUB_SIM_START_EXIT: '1' } }
      );

      // Whatever the outcome code, the report is one parseable object and it never claims a pass.
      expect(result.exitCode).not.toBe(0);
      expect(() => JSON.parse(result.stdout)).not.toThrow();
      const report = JSON.parse(result.stdout);
      expect(report.ok).toBe(false);
      // What failed is the session start itself, named by the command that ran it.
      const start = report.phases.find((phase: { id: string }) => phase.id === 'start-session');
      expect(start).toMatchObject({ status: 'failed' });
      expect(start.reason).toContain('simulator --platform ios');
      // The phase that could not run says which device it could not find.
      const app = report.phases.find((phase: { id: string }) => phase.id === 'app');
      expect(app.reason).toContain('EAS Simulator session');
      expect(report.deviceBackend).toBeNull();
      // And the ladder stays on the backend this run asked for: a suggestion that dropped
      // `--eas` would send a host that reached for the cloud to a device it may not have.
      for (const followup of report.followups as { command: string }[]) {
        if (/@expo\/agent-cli (smoke|navigate)\b/.test(followup.command)) {
          expect(followup.command).toContain('--eas');
        }
      }
      // No verb was sent to a session that does not exist.
      expect(easInvocations(projectRoot).some((argv) => argv[0] === 'simulator:exec')).toBe(false);
    } finally {
      await stub.close();
    }
  });
});

describe.concurrent('@expo/agent-cli runtime:reload --eas', () => {
  it('reports an inner agent-device install failure without blaming the EAS installation', async () => {
    const projectRoot = await setupAsync('go-app');
    await writeSessionFileAsync(projectRoot, 'sess-e2e');
    const stub = await startStubDevServerAsync({
      projectRoot,
      targets: [],
      messageSocket: 'none',
      manifestOrigin: 'https://stub-tunnel.example',
    });
    const releaseLock = await holdDevLockAsync(projectRoot, {
      url: stub.url,
      port: stub.port,
      pid: process.pid,
      startedAt: new Date().toISOString(),
      projectRoot,
    });
    try {
      const result = await executeAgentCliAsync(
        projectRoot,
        ['runtime:reload', '--eas', '--json', '--no-followups'],
        {
          reject: false,
          env: {
            STUB_SIM_EXEC_EXIT: '1',
            STUB_SIM_STDERR:
              'npm warn exec The following package was not found and will be installed: agent-device@latest',
          },
        }
      );
      expect(result.exitCode).toBe(20);
      const report = JSON.parse(result.stdout);
      const attempt = report.attempts.find((item: { method: string }) => item.method === 'device');
      expect(attempt.ok).toBe(false);
      expect(attempt.reason).toContain('installation output for "agent-device@latest"');
      expect(attempt.reason).not.toContain('failed to deliver the eas CLI');
      expect(result.stdout + result.stderr).not.toContain('install --save-dev');
      expect(
        easInvocations(projectRoot).filter((args) => args[0] === 'simulator:exec')
      ).toHaveLength(1);
    } finally {
      await releaseLock();
      await stub.close();
    }
  });

  // @ref llp/0005-runtime-loop-tools.rfc.md §Cloud simulator — wave 19.
  //
  // The reload on a cloud session is **two** controller verbs, and this is where the argv leaving a
  // whole process is pinned: restart the app with no URL on the launch, then open the link that
  // loads the project. The first half is what keeps Expo Go alive (a cold launch carrying a dev-server URL
  // died on its own updates database, live), and neither half is `close` — the verb that ends the
  // controller's own session and left a billed session empty (S12).
  it(`restarts the app and then opens the link that loads the project, and never closes it`, async () => {
    const projectRoot = await setupAsync('go-app');
    await writeSessionFileAsync(projectRoot, 'sess-e2e');
    // A dev server advertising a **tunnel** origin in its manifest, which is the one address a
    // cloud session can use. The lock is what makes this project's own dev server discoverable, so
    // the run reads the advertised host rather than being handed one.
    const stub = await startStubDevServerAsync({
      projectRoot,
      targets: [],
      messageSocket: 'none',
      manifestOrigin: 'https://stub-tunnel.example',
    });
    const releaseLock = await holdDevLockAsync(projectRoot, {
      url: stub.url,
      port: stub.port,
      pid: process.pid,
      startedAt: new Date().toISOString(),
      projectRoot,
    });
    try {
      const result = await executeAgentCliAsync(
        projectRoot,
        ['runtime:reload', '--eas', '--timeout', '2s', '--json', '--no-followups'],
        { reject: false }
      );

      const report = JSON.parse(result.stdout);
      expect(report.url).toBe(EXPO_GO_LOAD_LINK);
      expect(report.attempts.map((attempt: { method: string }) => attempt.method)).toEqual([
        'dev-server',
        'device',
      ]);
      expect(report.method).toBe('device');
      // Nothing watched the dev server's output — this project has no captured log — so the reload
      // is unproved and says so, rather than being taken from a verb that exited 0.
      expect(report.verifiedBy).toBeNull();
      expect(report.reloaded).toBe(false);
      // Watched and not seen: this project has a captured dev server log, and the stub never
      // writes a `Bundled` line into it.
      expect(report.bundlesAfterReload.observed).toBe(false);
      // The manifest names a tunnel host; the bundle check asks this stub, so it compiles here.
      expect(report.bundle).toMatchObject({ checked: true, ok: true });
      expect(new URL(report.bundle.url).origin).toBe(new URL(stub.url).origin);
      expect(result.exitCode).toBe(22);

      const execs = easInvocations(projectRoot).filter((argv) => argv[0] === 'simulator:exec');
      expect(execs).toHaveLength(2);
      // The restart: the app id, `--relaunch`, and no URL anywhere on it.
      expect(execs[0]!.slice(3)).toEqual([
        'open',
        'host.exp.Exponent',
        '--platform',
        'ios',
        '--relaunch',
      ]);
      // Then the link, into the app that is now running.
      expect(execs[1]!.slice(3)).toEqual(['open', EXPO_GO_LOAD_LINK, '--platform', 'ios']);
      const invocations = easInvocations(projectRoot);
      expect(invocations.some((argv) => argv[0] === 'simulator:list')).toBe(true);
      // Never `close`, never `--shutdown`, never the session itself.
      expect(invocations.some((argv) => argv.includes('close'))).toBe(false);
      expect(invocations.some((argv) => argv.includes('--shutdown'))).toBe(false);
      expect(invocations.some((argv) => argv[0] === 'simulator:stop')).toBe(false);
    } finally {
      await releaseLock();
      await stub.close();
    }
  });

  // @ref llp/0035-one-device-per-worktree.rfc.md §Use — the last `dev` opened its app on the
  // session, so a reload without `--eas` takes the cloud reload: no `close`, a relaunch, a link.
  it.skipIf(process.platform !== 'darwin')(
    `reloads the session that the last dev opened with the cloud verbs, without --eas`,
    async () => {
      const projectRoot = await setupLastDevSessionAsync();
      const server = await startLockedDevServerAsync(projectRoot, 'https://stub-tunnel.example');
      try {
        const result = await executeAgentCliAsync(
          projectRoot,
          ['runtime:reload', '--ios', '--timeout', '2s', '--json', '--no-followups'],
          { reject: false, env: { AGENT_CLI_NO_DEVICE: '0' } }
        );
        expect(JSON.parse(result.stdout).url, result.all).toBe(EXPO_GO_LOAD_LINK);
        const execs = easInvocations(projectRoot).filter((argv) => argv[0] === 'simulator:exec');
        expect(execs[0]?.slice(3)).toEqual([
          'open',
          'host.exp.Exponent',
          '--platform',
          'ios',
          '--relaunch',
        ]);
        expect(execs[1]?.slice(3, 5)).toEqual(['open', EXPO_GO_LOAD_LINK]);
        expect(easInvocations(projectRoot).some((argv) => argv.includes('close'))).toBe(false);
      } finally {
        await server.close();
      }
    }
  );

  it.skipIf(process.platform !== 'darwin')(
    `refuses the last-dev session before touching the app when the dev server is not tunnelled`,
    async () => {
      const projectRoot = await setupLastDevSessionAsync();
      const server = await startLockedDevServerAsync(projectRoot);
      try {
        const result = await executeAgentCliAsync(
          projectRoot,
          ['runtime:reload', '--ios', '--timeout', '2s', '--json', '--no-followups'],
          { reject: false, env: { AGENT_CLI_NO_DEVICE: '0' } }
        );
        const execs = easInvocations(projectRoot).filter((argv) => argv[0] === 'simulator:exec');
        expect(execs, result.all).toEqual([]);
        expect(result.all).toContain('tunnel');
      } finally {
        await server.close();
      }
    }
  );

  it.skipIf(process.platform !== 'darwin')(
    `names the last-dev session's platform and --eas in the tunnel refusal, with no platform flag`,
    async () => {
      const projectRoot = await setupLastDevSessionAsync('android');
      const server = await startLockedDevServerAsync(projectRoot);
      try {
        const result = await executeAgentCliAsync(
          projectRoot,
          ['runtime:reload', '--method', 'device', '--timeout', '2s', '--json', '--no-followups'],
          { reject: false, env: { AGENT_CLI_NO_DEVICE: '0', STUB_SIM_PLATFORM: 'ANDROID' } }
        );
        const execs = easInvocations(projectRoot).filter((argv) => argv[0] === 'simulator:exec');
        expect(execs, result.all).toEqual([]);
        expect(result.all).toContain('@expo/agent-cli dev --android --eas --detach');
      } finally {
        await server.close();
      }
    }
  );

  // @ref llp/0005-runtime-loop-tools.rfc.md §What proves a reload. An EAS session lives and dies
  // with the foreground `dev --eas` that started it, so with no captured log the How line gives no
  // restart advice: stopping that dev server or detaching a local one would end or miss the session.
  it(`gives no restart advice when the project has no captured dev server log`, async () => {
    const projectRoot = await setupAsync('go-app');
    await writeSessionFileAsync(projectRoot, 'sess-e2e');
    const stub = await startStubDevServerAsync({
      projectRoot,
      targets: [],
      messageSocket: 'none',
      manifestOrigin: 'https://stub-tunnel.example',
    });
    const releaseLock = await holdDevLockAsync(projectRoot, {
      url: stub.url,
      port: stub.port,
      pid: process.pid,
      startedAt: new Date().toISOString(),
      projectRoot,
    });
    try {
      const result = await executeAgentCliAsync(
        projectRoot,
        ['runtime:reload', '--eas', '--timeout', '2s', '--no-followups'],
        { reject: false }
      );

      expect(result.exitCode).toBe(22);
      expect(result.stderr).toContain('no detached dev server log');
      expect(result.stderr).toContain('--timeout');
      expect(result.stderr).not.toContain('dev --detach');
      expect(result.stderr).not.toContain('stop the dev server');
    } finally {
      await releaseLock();
      await stub.close();
    }
  });

  // @ref llp/0005 §Cloud simulator. The refusal comes **before** the device is
  // touched, which is the other half of the S12 fix: a run that restarts the app and only then
  // finds the URL unusable is how a billed session was left with nothing on it.
  it(`refuses a dev server the session cannot reach, before any verb`, async () => {
    const projectRoot = await setupAsync('go-app');
    await writeSessionFileAsync(projectRoot, 'sess-e2e');
    const stub = await startStubDevServerAsync({ targets: [], messageSocket: 'none' });
    try {
      const result = await executeAgentCliAsync(
        projectRoot,
        [
          'runtime:reload',
          '--eas',
          '--dev-server-url',
          stub.url,
          '--timeout',
          '2s',
          '--json',
          '--no-followups',
        ],
        { reject: false }
      );

      expect(result.exitCode).toBe(1);
      expect(JSON.parse(result.stdout).error.code).toBe('CLOUD_SIMULATOR_UNREACHABLE_DEV_SERVER');
      // The platform of the session, and not the default of this machine.
      expect(result.stderr).toContain('dev --ios --detach --tunnel');
      expect(easInvocations(projectRoot).some((argv) => argv[0] === 'simulator:exec')).toBe(false);
    } finally {
      await stub.close();
    }
  });

  it(`says how to start a session when --eas finds none`, async () => {
    const projectRoot = await setupAsync('go-app');
    const stub = await startStubDevServerAsync({
      projectRoot,
      targets: [],
      messageSocket: 'none',
      manifestOrigin: 'https://stub-tunnel.example',
    });
    const releaseLock = await holdDevLockAsync(projectRoot, {
      url: stub.url,
      port: stub.port,
      pid: process.pid,
      startedAt: new Date().toISOString(),
      projectRoot,
    });
    try {
      const result = await executeAgentCliAsync(
        projectRoot,
        ['runtime:reload', '--eas', '--timeout', '2s', '--json', '--no-followups'],
        { reject: false, env: { STUB_SIM_SESSIONS: '0' } }
      );

      // Nothing was attempted, so this is the missing device rather than a failed reload: exit 1
      // with the whole of what to do about it, and never a report claiming a reload.
      expect(result.exitCode, result.all).toBe(1);
      const envelope = JSON.parse(result.stdout);
      expect(envelope.error.code, result.all).toBe('NO_CLOUD_SIMULATOR_SESSION');
      expect(envelope.error.message).toContain('npx @expo/agent-cli dev --ios --eas');
      expect(envelope.reloaded).toBeUndefined();
      // And no verb was sent to a session that does not exist.
      expect(easInvocations(projectRoot).some((argv) => argv[0] === 'simulator:exec')).toBe(false);
    } finally {
      await releaseLock();
      await stub.close();
    }
  });
});

// @ref llp/0027-everything-on-eas.rfc.md §smoke
describe.concurrent('@expo/agent-cli smoke --eas brings its own session', () => {
  it(`starts a session with Expo Go and the tunnelled URL when none is up, finds it, and ends it by id`, async () => {
    const projectRoot = await setupAsync('go-app');
    const stub = await startStubDevServerAsync({
      targets: [runtimeTarget('1', EXPO_GO_TARGET)],
      inspectorEvaluate: appRuntime({ __r() {} }).evaluate,
      projectRoot,
      manifestOrigin: 'https://stub-tunnel.example',
    });
    const releaseLock = await holdDevLockAsync(projectRoot, {
      url: stub.url,
      port: stub.port,
      pid: process.pid,
      startedAt: new Date().toISOString(),
      projectRoot,
    });
    try {
      const result = await executeAgentCliAsync(
        projectRoot,
        [
          'smoke',
          '--eas',
          '--ios',
          '--json',
          '--timeout',
          '4s',
          '--window',
          '100ms',
          '--no-followups',
        ],
        // No session on the account — apart from the one this run is about to start, which the
        // stub remembers the way the service does.
        { reject: false, env: { STUB_SIM_SESSIONS: '0' } }
      );

      const report = JSON.parse(result.stdout);
      const phase = report.phases.find((entry: { id: string }) => entry.id === 'start-session');
      expect(phase).toMatchObject({ status: 'ok' });
      expect(phase.reason).toContain('started EAS Simulator session sess-e2e-started for this run');
      // A smoke run stops its own session, so it never tells the caller to.
      expect(result.stderr).toContain('This run will stop the session afterwards');
      expect(result.stderr).not.toContain('bills until');

      const invocations = easInvocations(projectRoot);
      const start = invocations.find((argv) => argv[0] === 'simulator')!;
      expect(start).toContain('--expo-go');
      const openUrl = new URL(start[start.indexOf('--open-url') + 1] ?? '');
      expect(openUrl.protocol).toBe('exp:');
      expect(openUrl.host).toBe('stub-tunnel.example');
      expect(openUrl.pathname).toBe('');
      expect(Object.fromEntries(openUrl.searchParams)).toEqual({
        __expo_disable_onboarding: '1',
        __expo_disable_fab: '1',
        __expo_disable_auto_launch: '1',
      });
      expect(start[start.indexOf('--name') + 1]).toContain('agent-cli smoke');
      // The session it started is the device the rest of the run drove…
      expect(report.deviceId).toBe('sess-e2e-started');
      expect(report.deviceBackend).toBe('cloud');
      // Expo Go on the session attached to the tunnelled dev server, so the run read an app.
      expect(report.phases.find((entry: { id: string }) => entry.id === 'app')).toMatchObject({
        status: 'ok',
      });
      expect(report.appsConnected).toBe(1);
      // …and the one it ended on the way out, by id and never bare.
      expect(invocations).toContainEqual([
        'simulator:stop',
        '--id',
        'sess-e2e-started',
        '--non-interactive',
      ]);
    } finally {
      await releaseLock();
      await stub.close();
    }
  });

  it(`reuses the session in progress and leaves it running`, async () => {
    const projectRoot = await setupAsync('go-app');
    await writeSessionFileAsync(projectRoot, 'sess-e2e');
    const stub = await startStubDevServerAsync({
      targets: [],
      projectRoot,
      manifestOrigin: 'https://stub-tunnel.example',
    });
    const releaseLock = await holdDevLockAsync(projectRoot, {
      url: stub.url,
      port: stub.port,
      pid: process.pid,
      startedAt: new Date().toISOString(),
      projectRoot,
    });
    try {
      const result = await executeAgentCliAsync(
        projectRoot,
        ['smoke', '--eas', '--ios', '--json', '--timeout', '4s', '--no-followups'],
        { reject: false }
      );

      const report = JSON.parse(result.stdout);
      const phase = report.phases.find((entry: { id: string }) => entry.id === 'start-session');
      expect(phase).toMatchObject({ status: 'ok' });
      expect(phase.reason).toContain('sess-e2e was already up');
      const invocations = easInvocations(projectRoot);
      expect(invocations.some((argv) => argv[0] === 'simulator')).toBe(false);
      expect(invocations.some((argv) => argv[0] === 'simulator:stop')).toBe(false);
    } finally {
      await releaseLock();
      await stub.close();
    }
  });

  it(`never compiles: a development build with nothing finished on EAS is a failed phase naming dev --eas`, async () => {
    const projectRoot = await setupAsync('dev-client-fresh-app');
    const stub = await startStubDevServerAsync({
      targets: [],
      projectRoot,
      manifestOrigin: 'https://stub-tunnel.example',
    });
    const releaseLock = await holdDevLockAsync(projectRoot, {
      url: stub.url,
      port: stub.port,
      pid: process.pid,
      startedAt: new Date().toISOString(),
      projectRoot,
    });
    try {
      const result = await executeAgentCliAsync(
        projectRoot,
        ['smoke', '--eas', '--ios', '--json', '--timeout', '4s', '--no-followups'],
        { reject: false, env: { STUB_SIM_SESSIONS: '0' } }
      );

      expect(result.exitCode).not.toBe(0);
      const report = JSON.parse(result.stdout);
      expect(report.ok).toBe(false);
      const phase = report.phases.find((entry: { id: string }) => entry.id === 'start-session');
      expect(phase).toMatchObject({ status: 'failed' });
      expect(phase.reason).toContain('npx @expo/agent-cli dev --ios --eas');
      const invocations = easInvocations(projectRoot);
      expect(invocations.some((argv) => argv[0] === 'build')).toBe(false);
      expect(invocations.some((argv) => argv[0] === 'simulator')).toBe(false);
    } finally {
      await releaseLock();
      await stub.close();
    }
  });

  // @ref llp/0005-runtime-loop-tools.rfc.md §Two mismatches, two next actions
  // Without --eas, the run reads the session that the last `dev` opened.
  it.skipIf(process.platform !== 'darwin').each([
    { name: 'without --eas', flags: [], app: 'expo-go' },
    { name: 'with --eas', flags: ['--eas'], app: 'expo-go' },
    { name: 'with no recorded app', flags: ['--eas'], app: undefined },
  ] as const)(`leaves Expo Go on the session, $name`, async ({ flags, app }) => {
    const projectRoot = await setupLastDevSessionAsync('ios', {
      fixtureName: 'dev-client-fresh-app',
      app,
    });
    const stub = await startStubDevServerAsync({
      targets: [runtimeTarget('1', { ...EXPO_GO_TARGET, deviceName: 'EAS iPhone' })],
      inspectorEvaluate: appRuntime({ __r() {} }).evaluate,
      projectRoot,
      manifestOrigin: 'https://stub-tunnel.example',
    });
    const release = await holdLockForAsync(projectRoot, stub);
    const runAsync = (args: string[]) =>
      executeAgentCliAsync(projectRoot, [...args, '--json'], {
        reject: false,
        env: { AGENT_CLI_NO_DEVICE: '0' },
      });
    try {
      const smoke = await runAsync([
        'smoke',
        '--ios',
        ...flags,
        '--no-screenshot',
        '--timeout',
        '4s',
        '--window',
        '100ms',
      ]);
      const report = JSON.parse(smoke.stdout);
      // The record proves that a new session is necessary. Without it, `dev` decides.
      expect(report.appMismatchKind, smoke.all).toBe(app ? 'stale-build' : 'expo-go-incompatible');
      expect(report.followups[0].command).toMatch(
        app
          ? /^npx @expo\/agent-cli dev:stop --eas && npx @expo\/agent-cli dev --ios --eas /
          : /^npx @expo\/agent-cli dev --ios --eas /
      );
    } finally {
      release();
      await stub.close();
    }
  });

  // @ref llp/0005-runtime-loop-tools.rfc.md §The gate installs the app, whichever app it is
  it(`installs nothing onto the session for a project with no app id`, async () => {
    const projectRoot = await fs.promises.realpath(await setupFixtureAsync('dev-client-fresh-app'));
    const npxLog = path.join(projectRoot, '.runner-calls.jsonl');
    await installStubEasAsync(projectRoot, { logFile: npxLog });
    await writeSessionFileAsync(projectRoot, 'sess-e2e');
    const stub = await startStubDevServerAsync({
      targets: [],
      projectRoot,
      manifestOrigin: 'https://stub-tunnel.example',
    });
    const releaseLock = await holdDevLockAsync(projectRoot, {
      url: stub.url,
      port: stub.port,
      pid: process.pid,
      startedAt: new Date().toISOString(),
      projectRoot,
    });
    try {
      const result = await executeAgentCliAsync(
        projectRoot,
        ['smoke', '--eas', '--ios', '--json', '--timeout', '2s', '--no-followups'],
        { reject: false }
      );

      const report = JSON.parse(result.stdout);
      expect(report.deviceBackend).toBe('cloud');
      expect(report.phases.some((entry: { id: string }) => entry.id === 'install-app')).toBe(false);
      const npxCalls = fs
        .readFileSync(npxLog, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line).args as string[]);
      expect(npxCalls.some((args) => args[0] === 'expo')).toBe(false);
    } finally {
      await releaseLock();
      await stub.close();
    }
  });
});

// @ref llp/0027-everything-on-eas.rfc.md §dev:stop
describe('@expo/agent-cli dev:stop --eas', () => {
  it(`ends the session in progress by id, and reports it`, async () => {
    const projectRoot = await setupAsync('go-app');
    await writeSessionFileAsync(projectRoot, 'sess-e2e');

    const result = await executeAgentCliAsync(projectRoot, ['dev:stop', '--eas', '--json'], {
      reject: false,
    });

    expect(result.exitCode).toBe(0);
    const report = JSON.parse(result.stdout);
    expect(report.session).toEqual({
      id: 'sess-e2e',
      stopped: true,
      reason: null,
      platform: 'ios',
    });
    expect(easInvocations(projectRoot)).toContainEqual([
      'simulator:stop',
      '--id',
      'sess-e2e',
      '--non-interactive',
    ]);
  });

  it(`answers a project with no session, and stops nothing`, async () => {
    const projectRoot = await setupAsync('go-app');

    const result = await executeAgentCliAsync(projectRoot, ['dev:stop', '--eas', '--json'], {
      reject: false,
      env: { STUB_SIM_SESSIONS: '0' },
    });

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout).session).toEqual({
      id: null,
      stopped: false,
      reason: null,
      platform: null,
    });
    expect(easInvocations(projectRoot).some((argv) => argv[0] === 'simulator:stop')).toBe(false);
  });

  it(`touches no session without the flag`, async () => {
    const projectRoot = await setupAsync('go-app');
    await writeSessionFileAsync(projectRoot, 'sess-e2e');

    const result = await executeAgentCliAsync(projectRoot, ['dev:stop', '--json'], {
      reject: false,
    });

    expect(JSON.parse(result.stdout).session).toBeUndefined();
    expect(easInvocations(projectRoot)).toEqual([]);
  });
});

// @ref llp/0027-everything-on-eas.rfc.md §What EAS said
describe('an --eas command on a project EAS does not know', () => {
  it(`says the project is not linked, and names eas init`, async () => {
    const projectRoot = await setupFixtureAsync('go-app');
    await installStubEasAsync(projectRoot, { linked: false });

    const result = await executeAgentCliAsync(projectRoot, ['runtime:stop', '--eas', '--json'], {
      reject: false,
      env: {
        STUB_SIM_GET_EXIT: '1',
        STUB_SIM_STDERR: 'Set this project up first.',
      },
    });

    expect(result.exitCode).not.toBe(0);
    const envelope = JSON.parse(result.stdout);
    expect(envelope.error.message).toContain('not linked to an EAS project');
    expect(envelope.error.message).toContain('Set this project up first.');
    expect(envelope.error.suggestedCommand).toBe(
      'npx --yes eas-cli init --account e2e-user --non-interactive'
    );
  });
});

// @ref llp/0015-backend-selection-and-config.rfc.md §The device backend
describe('a project whose config puts the device on EAS', () => {
  async function setupOnEasAsync(): Promise<string> {
    const projectRoot = await setupAsync('go-app');
    const file = path.join(projectRoot, 'package.json');
    const packageJson = JSON.parse(await fs.promises.readFile(file, 'utf8'));
    packageJson.expo = { ...packageJson.expo, 'agent-cli': { deviceBackend: 'eas' } };
    await fs.promises.writeFile(file, JSON.stringify(packageJson, null, 2));
    await writeSessionFileAsync(projectRoot, 'sess-e2e');
    return projectRoot;
  }

  // The config moves what `dev` starts, not where these commands look (llp/0015 §The device backend).
  it(`should not reach the session from the config on runtime:stop`, async () => {
    const projectRoot = await setupOnEasAsync();

    await executeAgentCliAsync(projectRoot, ['runtime:stop', '--ios'], { reject: false });

    expect(easInvocations(projectRoot)).toEqual([]);
  });

  it(`should start no session from the config on navigate`, async () => {
    const projectRoot = await setupOnEasAsync();

    await executeAgentCliAsync(
      projectRoot,
      ['navigate', '/notes', '--ios', '--scheme', 'myapp', '--no-wait-attach', '--json'],
      { reject: false }
    );

    // The fallback rung may list and drive the session that is up; it never starts one.
    const verbs = easInvocations(projectRoot).map((argv) => argv[0]);
    expect(verbs).not.toContain('simulator');
    expect(verbs).not.toContain('simulator:start');
  });

  it(`should leave the session running on a plain dev:stop`, async () => {
    const projectRoot = await setupOnEasAsync();

    const result = await executeAgentCliAsync(projectRoot, ['dev:stop', '--json'], {
      reject: false,
    });

    expect(JSON.parse(result.stdout).session).toBeUndefined();
    expect(easInvocations(projectRoot)).toEqual([]);
  });
});
