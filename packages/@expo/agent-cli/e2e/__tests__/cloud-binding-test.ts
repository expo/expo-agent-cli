// @ref llp/0035-one-device-per-worktree.rfc.md §EAS session binding
import fs from 'node:fs';
import path from 'node:path';
import { devClientConnectUrl } from '../../src/navigate/connectUrl';
import { guardedCloudArgs } from '../../src/device/cloudCommand';
import { readLastDevRequest } from '../../src/dev/lastRequest';
import type { Binding } from '../../src/deviceBinding/types';
import { easCliArgs, easCliInvocation } from '../../src/utils/easCli';
import { spawnSubprocessAsync } from '../../src/utils/subprocess';
import {
  cloudBindingFile,
  installStubEasAsync,
  readStubEasInvocations,
  stubEasArgs,
  stubEasCommands,
  writeCloudBindingAsync,
  writeCloudSessionFileAsync,
} from '../stubEas';
import {
  executeAgentCliAsync,
  getTemporaryPath,
  installStubFingerprintAsync,
  killAsync,
  readEvents,
  readStubExpoInvocations,
  setupFixtureAsync,
  spawnAgentCli,
  stubExpoEnv,
  waitForAsync,
  waitForDevLockAsync,
} from '../utils';
import { runtimeTarget } from '../runtimeTargetFixtures';
import { installStubXcrunAsync } from './installedAppStubs';

let machine: string;
let expoHome: string;
const projects: string[] = [];
beforeEach(async () => {
  machine = getTemporaryPath();
  expoHome = path.join(machine, 'expo-home');
  fs.mkdirSync(expoHome, { recursive: true });
});
afterEach(async () => {
  for (const root of projects.splice(0)) {
    await executeAgentCliAsync(root, ['dev:stop', '--eas', '--json'], {
      env: envFor(root),
      reject: false,
    });
  }
});
/**
 * The device name of the app on a session of each platform, as Metro lists it. An EAS Android
 * session runs an x86_64 image, so an arm64 emulator on this host does not claim its app.
 */
const SESSION_DEVICE = { ios: 'iPhone 17 Pro', android: 'sdk_gphone64_x86_64 - 15 - API 35' };

/** Empty answers of the dev server after an open: only a wait that polls again sees the app. */
const EMPTY_POLLS_AFTER_OPEN = '3';

function envFor(root: string, platform: 'ios' | 'android' = 'ios') {
  return {
    ...stubExpoEnv(root),
    AGENT_CLI_NO_DEVICE: '0',
    __UNSAFE_EXPO_HOME_DIRECTORY: expoHome,
    STUB_SIM_STORE: path.join(machine, 'sessions.json'),
    STUB_SIM_SESSIONS: '0',
    // The app attaches once the session opens it, so `dev --wait-ready` finds it. Each open
    // reloads it, so its target id changes, as a reload's does.
    STUB_EXPO_TARGETS: JSON.stringify([
      runtimeTarget('session-app-{opens}', { deviceName: SESSION_DEVICE[platform] }),
    ]),
    STUB_EXPO_TARGETS_AFTER_EAS_OPEN: '1',
    STUB_EXPO_EMPTY_POLLS_AFTER_OPEN: EMPTY_POLLS_AFTER_OPEN,
  };
}
async function project(fixture = 'go-app') {
  const root = fs.realpathSync(await setupFixtureAsync(fixture));
  await installStubFingerprintAsync(root);
  await installStubEasAsync(root);
  // No local simulator: a booted one named like the session's device would claim its app.
  await installStubXcrunAsync(root, { bind: false });
  projects.push(root);
  return root;
}
function bindingFile(root: string, platform = 'ios') {
  return cloudBindingFile(expoHome, root, platform);
}
function readBinding(root: string, platform = 'ios'): Binding {
  return JSON.parse(fs.readFileSync(bindingFile(root, platform), 'utf8'));
}
function list(sessions: { id: string; platform?: string; status?: string }[]) {
  fs.writeFileSync(
    path.join(machine, 'sessions.json'),
    JSON.stringify(
      sessions.map((s) => ({
        type: 'agent-device',
        platform: 'IOS',
        status: 'IN_PROGRESS',
        createdAt: new Date().toISOString(),
        ...s,
      }))
    )
  );
}
function navigate(root: string, args: string[] = []) {
  return executeAgentCliAsync(
    root,
    ['navigate', '/notes', '--eas', '--scheme', 'myapp', '--no-wait-attach', '--json', ...args],
    { env: envFor(root), reject: false }
  );
}
it('two worktrees start and drive their own sessions; plain stop keeps a binding and EAS stop removes it', async () => {
  const first = await project();
  const second = await project();
  for (const [index, root] of [first, second].entries()) {
    const result = await executeAgentCliAsync(
      root,
      ['dev', '--ios', '--eas', '--detach', '--wait-ready', '--json'],
      {
        env: {
          ...envFor(root),
          STUB_SIM_START_ID: `own-${index}`,
          STUB_EXPO_DEV_SERVER_PORT: String(8751 + index),
          STUB_EXPO_LISTEN: '1',
          STUB_EXPO_DELAY_MS: '90000',
          STUB_EXPO_TUNNEL_HOST: 'cloud.tunnel.example',
          STUB_EXPO_TUNNEL_DELAY_MS: '100',
        },
        reject: false,
      }
    );
    expect(result.exitCode, result.stderr).toBe(0);
    await waitForAsync(() => fs.existsSync(bindingFile(root)), 15000);
    expect(readBinding(root).device).toMatchObject({ id: `own-${index}`, origin: 'started' });
    const opened = await navigate(root);
    expect(opened.exitCode, opened.stderr).toBe(0);
    expect(JSON.parse(opened.stdout).deviceId).toBe(`own-${index}`);
    expect(
      readStubEasInvocations(root)
        .filter((i) => i.executedSessionId)
        .every((i) => i.executedSessionId === `own-${index}`)
    ).toBe(true);
  }
  expect(stubEasArgs(second).filter((args) => args[0] === 'simulator')).toHaveLength(1);
  const beforeStatus = stubEasArgs(first).length;
  const status = await executeAgentCliAsync(first, ['status', '--json'], { env: envFor(first) });
  expect(JSON.parse(status.stdout).binding).toContainEqual(
    expect.objectContaining({ id: 'own-0', state: 'recorded' })
  );
  expect(stubEasArgs(first)).toHaveLength(beforeStatus);
  const kept = await executeAgentCliAsync(first, ['dev:stop', '--json'], { env: envFor(first) });
  expect(JSON.parse(kept.stdout).devices).toContainEqual(
    expect.objectContaining({
      id: 'own-0',
      released: null,
      reason: expect.stringContaining('recorded, not checked'),
    })
  );
  expect(fs.existsSync(bindingFile(first))).toBe(true);
  await executeAgentCliAsync(first, ['dev:stop', '--eas', '--json'], { env: envFor(first) });
  expect(fs.existsSync(bindingFile(first))).toBe(false);
  expect(readBinding(second).device).toMatchObject({ id: 'own-1' });
});
it.each(['ios', 'android'] as const)(
  'reconnects the preserved %s development-client session after Metro changes its tunnel',
  async (platform) => {
    const root = await project('dev-client-fresh-app');
    const configPath = path.join(root, 'app.json');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    config.expo.scheme = 'myapp';
    fs.writeFileSync(configPath, JSON.stringify(config));
    await writeCloudBindingAsync(expoHome, root, { id: 'preserved-session', platform });
    list([{ id: 'preserved-session', platform: platform.toUpperCase() }]);
    await writeCloudSessionFileAsync(root, 'preserved-session');
    const env = {
      ...envFor(root, platform),
      STUB_SIM_START_ID: 'preserved-session',
      STUB_EXPO_DEV_SERVER_PORT: platform === 'ios' ? '8754' : '8755',
      STUB_EXPO_LISTEN: '1',
      STUB_EXPO_DELAY_MS: '90000',
      STUB_EXPO_TUNNEL_DELAY_MS: '100',
      STUB_EAS_BUILDS: JSON.stringify([
        {
          id: 'matching-build',
          platform: platform.toUpperCase(),
          status: 'FINISHED',
          fingerprintHash: '0f1e2d3c4b5a69788796a5b4c3d2e1f001234567',
          buildProfile: 'development-simulator',
        },
      ]),
    };
    const devArgs = [
      'dev',
      `--${platform}`,
      '--eas',
      '--dev-client',
      '--detach',
      '--wait-ready',
      '--json',
    ];
    const initial = await executeAgentCliAsync(root, devArgs, {
      env: { ...env, STUB_EXPO_TUNNEL_HOST: 'old.tunnel.example' },
      reject: false,
    });
    expect(initial.exitCode, initial.stderr).toBe(0);
    await waitForAsync(() => readStubEasInvocations(root).some((i) => i.executedSessionId), 15000);
    const initialOpens = readStubEasInvocations(root).filter((i) => i.executedSessionId);
    expect(initialOpens).toHaveLength(1);
    expect(initialOpens[0]!.args).toContain(
      devClientConnectUrl('myapp', 'old.tunnel.example', 'tunnel', true)
    );
    const originalBinding = readBinding(root, platform);
    const stopped = await executeAgentCliAsync(root, ['dev:stop', '--json'], { env });
    expect(stopped.exitCode, stopped.stderr).toBe(0);
    expect(readBinding(root, platform).device).toMatchObject({ id: 'preserved-session' });
    expect(JSON.parse(stopped.stdout).followups.map((f: { id: string }) => f.id)).toContain(
      'stop-session'
    );

    const restarted = await executeAgentCliAsync(root, devArgs, {
      env: { ...env, STUB_EXPO_TUNNEL_HOST: 'new.tunnel.example' },
      reject: false,
    });
    expect(restarted.exitCode, restarted.stderr).toBe(0);
    const lastFollowup = JSON.parse(restarted.stdout).followups.at(-1);
    expect(lastFollowup.command).toContain('dev:stop --eas');
    expect(lastFollowup.why).toContain('preserved-session');
    await waitForAsync(
      () => readStubEasInvocations(root).filter((i) => i.executedSessionId).length === 2,
      15000
    );
    const opens = readStubEasInvocations(root).filter((i) => i.executedSessionId);
    expect(opens).toHaveLength(2);
    expect(opens.every((i) => i.executedSessionId === 'preserved-session')).toBe(true);
    expect(opens[1]!.args).toEqual([
      '__controller',
      'open',
      devClientConnectUrl('myapp', 'new.tunnel.example', 'tunnel', true),
      '--platform',
      platform,
      '--json',
    ]);
    expect(stubEasArgs(root).filter((args) => args[0] === 'simulator')).toHaveLength(0);
    expect(readBinding(root, platform)).toMatchObject({
      device: originalBinding.device,
      boundAt: originalBinding.boundAt,
    });
  }
);

it('reopens an ended session using the matching EAS build when the native project is fresh', async () => {
  const root = await project('dev-client-fresh-app');
  const started = await executeAgentCliAsync(
    root,
    ['dev', '--ios', '--eas', '--no-open', '--detach', '--wait-ready', '--json'],
    {
      env: {
        ...envFor(root),
        STUB_EXPO_DEV_SERVER_PORT: '8753',
        STUB_EXPO_LISTEN: '1',
        STUB_EXPO_DELAY_MS: '90000',
        STUB_EXPO_TUNNEL_HOST: 'cloud.tunnel.example',
        STUB_EXPO_TUNNEL_DELAY_MS: '100',
      },
      reject: false,
    }
  );
  expect(started.exitCode, started.stderr).toBe(0);
  await writeCloudBindingAsync(expoHome, root, { id: 'ended' });
  list([{ id: 'ended', status: 'STOPPED' }]);
  await writeCloudSessionFileAsync(root, 'ended');
  const reopened = await executeAgentCliAsync(
    root,
    ['dev', '--ios', '--eas', '--detach', '--json'],
    {
      env: {
        ...envFor(root),
        STUB_SIM_START_ID: 'replacement',
        STUB_EAS_BUILDS: JSON.stringify([
          {
            id: 'matching-build',
            platform: 'IOS',
            status: 'FINISHED',
            fingerprintHash: '0f1e2d3c4b5a69788796a5b4c3d2e1f001234567',
            buildProfile: 'development-simulator',
          },
        ]),
      },
      reject: false,
    }
  );
  expect(reopened.exitCode, reopened.stderr).toBe(0);
  expect(readBinding(root).device).toMatchObject({ id: 'replacement', origin: 'started' });
  const args = stubEasArgs(root);
  expect(args.find((a) => a[0] === 'simulator')).toEqual(
    expect.arrayContaining(['--build-id', 'matching-build'])
  );
  expect(args.some((a) => a[0] === 'build')).toBe(false);
});
// @ref llp/0035-one-device-per-worktree.rfc.md §Preserved sessions
// The stub build carries no fingerprint, so `build:list` never matches it: a build whose profile
// environment changes the app config looks the same to this CLI.
it.each([
  ['ios', 8780],
  ['android', 8781],
] as const)(
  'refuses an %s session whose app is older than the project, and reuses it after a revert',
  async (platform, port) => {
    const root = await project('dev-client-fresh-app');
    const configPath = path.join(root, 'app.json');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    config.expo.scheme = 'myapp';
    const builtConfig = JSON.stringify(config);
    config.expo.name = 'Edited';
    const editedConfig = JSON.stringify(config);
    fs.writeFileSync(configPath, builtConfig);
    const env = {
      ...envFor(root, platform),
      STUB_FINGERPRINT_HASH_FROM_PROJECT: '1',
      STUB_EAS_BUILD_DELAY_MS: '5000',
      STUB_EXPO_DEV_SERVER_PORT: String(port),
      STUB_EXPO_LISTEN: '1',
      STUB_EXPO_DELAY_MS: '90000',
      STUB_EXPO_TUNNEL_HOST: 'cloud.tunnel.example',
    };
    const args = ['dev', `--${platform}`, '--eas', '--detach', '--json', '--no-fingerprint-cache'];
    const dev = (...flags: string[]) =>
      executeAgentCliAsync(root, [...args, ...flags], { env, reject: false });
    const planJsonAsync = async (flags: string[], extra: Record<string, string> = {}) => {
      const planArgs = args.filter((arg) => arg !== '--detach');
      const planned = await executeAgentCliAsync(root, [...planArgs, '--plan', ...flags], {
        env: { ...env, ...extra },
      });
      return JSON.parse(planned.stdout);
    };
    const planAsync = async (...flags: string[]) => {
      const { steps, devServerPort, followups } = await planJsonAsync(flags);
      return {
        steps: steps.map(({ argv }: { argv: string[] }) => argv.slice(0, 2).join(' ')),
        rebuild: devServerPort.rebuild,
        next: followups[0].command,
      };
    };

    const building = await dev();
    expect(JSON.parse(building.stdout)).toMatchObject({ phase: 'building' });
    expect(await waitForAsync(() => stubEasCommands(root).includes('build'), 20_000)).toBe(true);
    fs.writeFileSync(configPath, editedConfig);

    const expectRefused = async (code: string, ...flags: string[]) => {
      const before = stubEasCommands(root).length;
      const refused = await dev(...flags);
      expect(refused.exitCode, refused.stdout).toBe(20);
      expect(JSON.parse(refused.stdout).error).toMatchObject({
        code,
        message: expect.stringContaining('keeps the app it started with'),
        suggestedCommand: `npx @expo/agent-cli dev:stop --eas && npx @expo/agent-cli ${[...args, ...flags].join(' ')}`,
      });
      return stubEasCommands(root).slice(before);
    };
    const readsOnly = (commands: string[]) =>
      commands.filter((name) => !['build:list', 'simulator:list', 'simulator:get'].includes(name));

    // Follows the first run until that run bound its session.
    await expectRefused('DEV_SERVER_RUNNING', '--wait-ready');
    if (platform === 'android') {
      // The first run sends its own open to a new Android session after it bound the session.
      const opened = () => stubEasCommands(root).includes('simulator:exec');
      expect(await waitForAsync(opened, 15_000)).toBe(true);
    }
    const { device } = readBinding(root, platform);
    const sessionId = device.backend === 'cloud' && device.id;

    expect(readsOnly(await expectRefused('DEV_SERVER_RUNNING'))).toEqual([]);
    expect(readBinding(root, platform).device).toEqual(device);
    // The plan judges the session by the same record as the refusal.
    const restart = args.filter((arg) => arg !== '--detach').join(' ');
    expect(await planAsync()).toEqual({
      steps: ['eas build', 'expo start'],
      rebuild: 'proven',
      next: `npx @expo/agent-cli dev:stop --eas && npx @expo/agent-cli ${restart} --detach --wait-ready`,
    });
    // With the session gone, a run needs a build for a new one, and no build matches.
    const store = fs.readFileSync(env.STUB_SIM_STORE, 'utf8');
    fs.writeFileSync(env.STUB_SIM_STORE, '[]');
    expect(await planAsync()).toMatchObject({
      steps: ['eas build', 'expo start'],
      rebuild: 'likely',
    });
    // A run that opens nothing reuses the server, with or without a session.
    const reusesServer = {
      steps: [],
      rebuild: 'none',
      next: `npx @expo/agent-cli smoke --${platform} --eas`,
    };
    expect(await planAsync('--no-open')).toEqual(reusesServer);
    expect((await dev('--no-open')).exitCode).toBe(0);
    fs.writeFileSync(env.STUB_SIM_STORE, store);
    // A session that cannot be read proves nothing, and the plan names the cause.
    const unlisted = await planJsonAsync([], {
      STUB_SIM_GET_EXIT: '1',
      STUB_SIM_STDERR: 'Expected --status to be one of: new, in-progress',
    });
    const file = bindingFile(root, platform);
    const bound = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, '{');
    const unbound = await planJsonAsync([]);
    fs.writeFileSync(file, bound);
    for (const [plan, cause] of [
      [unlisted, 'Expected --status'],
      [unbound, file],
    ]) {
      expect(plan).toMatchObject({ steps: [], devServerPort: { rebuild: 'none' } });
      expect(plan.reasons).toContainEqual(expect.stringContaining(cause));
    }

    fs.writeFileSync(configPath, builtConfig);
    // No EAS build matches the fingerprint here either, and the app is current.
    expect(await planAsync()).toEqual(reusesServer);
    const fresh = await dev();
    expect(fresh.exitCode, fresh.stdout).toBe(0);
    expect(JSON.parse(fresh.stdout)).toMatchObject({
      alreadyRunning: true,
      pid: JSON.parse(building.stdout).pid,
      eas: { sessionId },
    });

    // A plain stop keeps the session, so a new run must refuse before it pays for a build.
    await executeAgentCliAsync(root, ['dev:stop', '--json'], { env });
    fs.writeFileSync(configPath, editedConfig);
    expect(readsOnly(await expectRefused('DEVICE_UNAVAILABLE', '--wait-ready'))).toEqual([]);
    const before = stubEasCommands(root).length;
    // Without --eas, the run belongs to the session of the last `dev`.
    for (const flags of [['--eas'], []]) {
      const smoke = await executeAgentCliAsync(
        root,
        ['smoke', `--${platform}`, ...flags, '--json'],
        { env, reject: false }
      );
      expect(smoke.exitCode, smoke.stdout).toBe(22);
      const report = JSON.parse(smoke.stdout);
      expect(report).toMatchObject({ outcome: 'inconclusive', appMismatchKind: 'stale-build' });
      expect(report.followups.map((followup: { command: string }) => followup.command)).toEqual([
        expect.stringMatching(new RegExp(`dev:stop --eas && .* dev --${platform} --eas`)),
      ]);
    }
    expect(readsOnly(stubEasCommands(root).slice(before))).toEqual([]);
    expect(readBinding(root, platform).device).toEqual(device);

    // An ended session is not reused, so its old app stops nothing.
    list([{ id: String(sessionId), platform: platform.toUpperCase(), status: 'STOPPED' }]);
    const replaced = await dev();
    expect(replaced.exitCode, replaced.stdout).toBe(0);
    expect(JSON.parse(replaced.stdout)).toMatchObject({ phase: 'building' });
  }
);

it.each([
  ['ios', 8817],
  ['android', 8818],
] as const)(
  'refuses an %s Expo Go session that the project outgrew while the session started',
  async (platform, port) => {
    const root = await project();
    const env = {
      ...envFor(root, platform),
      STUB_SIM_START_DELAY_MS: '8000',
      STUB_EXPO_DEV_SERVER_PORT: String(port),
      STUB_EXPO_LISTEN: '1',
      STUB_EXPO_DELAY_MS: '90000',
      STUB_EXPO_TUNNEL_HOST: 'cloud.tunnel.example',
    };
    const args = ['dev', `--${platform}`, '--eas', '--detach', '--json'];
    await executeAgentCliAsync(root, args, { env });
    expect(await waitForAsync(() => stubEasCommands(root).includes('simulator'), 20_000)).toBe(
      true
    );
    const manifest = path.join(root, 'package.json');
    const packageJson = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    packageJson.dependencies['expo-dev-client'] = '6.0.0';
    fs.writeFileSync(manifest, JSON.stringify(packageJson));
    const installed = path.join('node_modules', 'expo-dev-client');
    fs.cpSync(
      path.join(import.meta.dirname, '../fixtures/dev-client-fresh-app', installed),
      path.join(root, installed),
      { recursive: true }
    );

    const refused = await executeAgentCliAsync(root, [...args, '--wait-ready'], {
      env,
      reject: false,
    });
    expect(refused.exitCode, refused.stdout).toBe(20);
    expect(readBinding(root, platform).device).toMatchObject({ app: 'expo-go' });
    expect(JSON.parse(refused.stdout).error).toMatchObject({
      code: 'DEV_SERVER_RUNNING',
      suggestedCommand: expect.stringContaining('dev:stop --eas && '),
    });
  }
);

// The tunnel never comes up here, so the child's session start stays in progress.
it.each(['ios', 'android'] as const)(
  'a plan beside an %s session start in progress suggests a restart only for an old app',
  async (platform) => {
    const root = await project('dev-client-fresh-app');
    // Not the fingerprint of the build that the fixture records.
    const fingerprintHash = 'feedfacefeedfacefeedfacefeedfacefeedface';
    const env = {
      ...envFor(root, platform),
      STUB_FINGERPRINT_HASH: fingerprintHash,
      STUB_EXPO_LISTEN: '1',
      STUB_EXPO_DELAY_MS: '60000',
      STUB_EXPO_TUNNEL_HOST: 'cloud.tunnel.example',
      STUB_EXPO_TUNNEL_DELAY_MS: '60000',
    };
    const builds = JSON.stringify([
      {
        id: 'matching-build',
        platform: platform.toUpperCase(),
        status: 'FINISHED',
        fingerprintHash,
        buildProfile: 'development-simulator',
      },
    ]);
    const started = await executeAgentCliAsync(
      root,
      ['dev', `--${platform}`, '--eas', '--detach', '--json'],
      { env: { ...env, STUB_EAS_BUILDS: builds } }
    );
    expect(started.exitCode, started.stderr).toBe(0);

    // The build list has no match for this call, as with a profile that changes the fingerprint.
    const planAsync = async () =>
      JSON.parse(
        (
          await executeAgentCliAsync(root, ['dev', `--${platform}`, '--eas', '--plan', '--json'], {
            env,
          })
        ).stdout
      );
    expect(await planAsync()).toMatchObject({
      steps: [],
      devServerPort: { phase: 'serving', rebuild: 'none' },
    });

    // A start that reuses the session of an earlier run keeps the app of that session.
    list([{ id: 'kept', platform: platform.toUpperCase() }]);
    await writeCloudBindingAsync(expoHome, root, {
      id: 'kept',
      platform,
      app: { fingerprint: 'old' },
    });
    expect(await planAsync()).toMatchObject({
      devServerPort: { phase: 'serving', rebuild: 'proven' },
    });
  }
);

it('an expired binding only permits a fresh dotenv session', async () => {
  const root = await project();
  await writeCloudBindingAsync(expoHome, root, { id: 'A' });
  const expired = { ...readBinding(root), expiresAt: '2000-01-01T00:00:00.000Z' };
  const before = JSON.stringify(expired);
  fs.writeFileSync(bindingFile(root), before);
  list([{ id: 'A' }, { id: 'B' }]);
  await writeCloudSessionFileAsync(root, 'B');
  const result = await navigate(root, ['--ios']);
  expect(result.exitCode, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout).deviceId).toBe('B');
  expect(
    readStubEasInvocations(root)
      .filter((i) => i.executedSessionId)
      .map((i) => i.executedSessionId)
  ).toEqual(['B']);
  expect(fs.readFileSync(bindingFile(root), 'utf8')).toBe(before);
});
it('a session the dotenv does not name is refused with dev:stop --eas, which ends both', async () => {
  const root = await project();
  await writeCloudBindingAsync(expoHome, root, { id: 'ios-A' });
  await writeCloudBindingAsync(expoHome, root, { id: 'android-B', platform: 'android' });
  list([{ id: 'ios-A' }, { id: 'android-B', platform: 'ANDROID' }]);
  await writeCloudSessionFileAsync(root, 'android-B');
  const refused = await navigate(root, ['--ios']);
  expect(refused.exitCode).not.toBe(0);
  const { error } = JSON.parse(refused.stdout);
  expect(error.code).toBe('CLOUD_SESSION_MISMATCH');
  expect(error.suggestedCommand).toContain('dev:stop --eas');
  expect(error.data).toEqual({ selectedSessionId: 'ios-A', loadedSessionId: 'android-B' });
  expect(readStubEasInvocations(root).filter((i) => i.executedSessionId)).toEqual([]);
  await executeAgentCliAsync(root, ['dev:stop', '--eas', '--json'], { env: envFor(root) });
  expect(fs.existsSync(bindingFile(root))).toBe(false);
  expect(fs.existsSync(bindingFile(root, 'android'))).toBe(false);
  const stops = stubEasArgs(root)
    .filter((args) => args[0] === 'simulator:stop')
    .flat();
  expect(stops).toEqual(expect.arrayContaining(['ios-A', 'android-B']));
  expect(fs.readFileSync(path.join(root, '.env.eas-simulator'), 'utf8')).not.toContain('=');
});
it.each([
  ['ios', 'android', 'an Android'],
  ['android', 'ios', 'an iOS'],
] as const)(
  'a plan for %s previews the refusal beside a %s session',
  async (wanted, active, label) => {
    const root = await project();
    const id = 'existing-session';
    await writeCloudBindingAsync(expoHome, root, { id, platform: active });
    list([{ id, platform: active.toUpperCase() }]);
    await writeCloudSessionFileAsync(root, id);
    const binding = readBinding(root, active);
    const dotenvPath = path.join(root, '.env.eas-simulator');
    const dotenv = fs.readFileSync(dotenvPath, 'utf8');
    const flags = ['dev', `--${wanted}`, '--eas'];
    const eventsFile = path.join(root, 'events.jsonl');
    const result = await executeAgentCliAsync(root, [...flags, '--plan', '--json'], {
      env: { ...envFor(root), LOG_EVENTS: eventsFile },
    });
    const plan = JSON.parse(result.stdout);
    expect(plan.reasons.join('\n')).toContain(`session ${id} is ${label} session`);
    expect(plan.steps).toEqual([]);
    expect(plan.devServerPort).toBeUndefined();
    expect(readEvents(eventsFile).find((event) => event._e === 'cli:start_plan')).toMatchObject({
      mode: 'plan',
      steps: [],
      reasons: plan.reasons,
    });
    expect(plan.followups.map((followup: { command: string }) => followup.command)).toEqual([
      'npx @expo/agent-cli dev:stop --eas',
    ]);
    expect(
      stubEasArgs(root)
        .map(([verb]) => verb)
        .filter((verb) => verb?.startsWith('simulator'))
    ).toEqual(['simulator:list']);
    expect(readBinding(root, active)).toEqual(binding);
    expect(fs.readFileSync(dotenvPath, 'utf8')).toBe(dotenv);
  }
);

// The first run leaves a tunnel in the detached log. A foreground run writes no log, so the log then
// names a tunnel that is gone.
it.each([
  {
    metro: 'with a tunnel',
    foreground: null,
    code: 'CLOUD_SIMULATOR_PLATFORM_MISMATCH',
    stop: 'dev:stop --eas',
    reason: 'is an iOS session',
    unasked: ['build:list'],
  },
  {
    metro: 'restarted in the foreground without its tunnel',
    foreground: ['--web', '--no-open', '--localhost'],
    code: 'DEVICE_UNAVAILABLE',
    stop: 'dev:stop',
    reason: 'has no tunnel',
    unasked: ['build:list', 'simulator:list'],
  },
  {
    metro: 'whose tunnel is still on its way to the other session',
    foreground: ['--ios', '--eas'],
    code: 'CLOUD_SIMULATOR_PLATFORM_MISMATCH',
    stop: 'dev:stop --eas',
    reason: 'is an iOS session',
    unasked: ['build:list'],
  },
])(
  'a plan and both runs give one refusal beside a Metro $metro',
  async ({ foreground, code, stop, reason, unasked }) => {
    const root = await project('dev-client-fresh-app');
    const id = 'parked-ios';
    await writeCloudBindingAsync(expoHome, root, { id });
    list([{ id }]);
    await writeCloudSessionFileAsync(root, id);
    const env = {
      ...envFor(root),
      STUB_EXPO_LISTEN: '1',
      STUB_EXPO_DELAY_MS: '90000',
      STUB_FINGERPRINT_HASH: 'b1c2d3e4f5061728394a5b6c7d8e9f0011223344',
    };
    const web = ['dev', '--web', '--no-open', '--json'];
    await executeAgentCliAsync(root, [...web, '--tunnel', '--detach', '--wait-ready'], {
      env: { ...env, STUB_EXPO_TUNNEL_HOST: 'cloud.tunnel.example' },
    });
    let metro: ReturnType<typeof spawnAgentCli> | undefined;
    try {
      if (foreground) {
        await executeAgentCliAsync(root, ['dev:stop', '--json'], { env });
        metro = spawnAgentCli(root, ['dev', ...foreground], { env });
        const lock = await waitForDevLockAsync(root);
        const answers = () =>
          fetch(`${lock?.url}/status`).then(
            ({ ok }) => ok,
            () => false
          );
        expect(await waitForAsync(answers, 15_000)).toBe(true);
      }
      const flags = ['dev', '--android', '--eas', '--go', '--json'];
      const before = stubEasArgs(root).length;
      const preview = await executeAgentCliAsync(
        root,
        [...flags, '--plan', '--no-fingerprint-cache'],
        { env }
      );
      const plan = JSON.parse(preview.stdout);
      const asked = stubEasArgs(root)
        .slice(before)
        .map(([command]) => command);
      for (const command of unasked) expect(asked).not.toContain(command);
      expect(plan).toMatchObject({ target: 'dev-client', rule: 'eas-open-refused', steps: [] });
      expect(plan.reasons.join('\n')).toContain(reason);
      expect(plan.reasons).toContain('--go asked for Expo Go.');
      expect(plan.reasons.join('\n')).toContain('Expo Go cannot run this project');

      const run = await executeAgentCliAsync(root, [...flags, '--detach'], { env, reject: false });
      const { error } = JSON.parse(run.stdout);
      expect(error).toMatchObject({
        code,
        suggestedCommand: `npx @expo/agent-cli ${stop}`,
      });
      expect(plan.reasons.join('\n')).toContain(error.message);
      const attached = await executeAgentCliAsync(root, flags, { env, reject: false });
      expect(JSON.parse(attached.stdout).error).toEqual(error);
      expect(plan.followups.map(({ command }: { command: string }) => command)).toEqual([
        error.suggestedCommand,
      ]);
    } finally {
      if (metro) await killAsync(metro);
    }
  }
);

it.each([
  {
    phase: 'building',
    other: 'is up, beside its own run that builds',
    run: 'android',
    listed: true,
  },
  {
    phase: 'serving',
    other: 'ended, beside a run that starts its session',
    run: 'ios',
    listed: false,
  },
] as const)(
  'a plan keeps the advice of a $phase run when the other session $other',
  async ({ phase, run, listed }) => {
    const root = await project(phase === 'building' ? 'dev-client-fresh-app' : 'go-app');
    const id = 'bound-android';
    await writeCloudBindingAsync(expoHome, root, { id, platform: 'android' });
    await writeCloudSessionFileAsync(root, id);
    list(listed ? [{ id, platform: 'ANDROID' }] : []);
    const env = {
      ...envFor(root),
      STUB_EXPO_LISTEN: '1',
      STUB_EXPO_DELAY_MS: '90000',
      STUB_EAS_BUILD_DELAY_MS: '60000',
      STUB_FINGERPRINT_HASH: 'b1c2d3e4f5061728394a5b6c7d8e9f0011223344',
    };
    const running = spawnAgentCli(root, ['dev', `--${run}`, '--eas'], { env });
    try {
      let plan: { rule: string; devServerPort?: { phase?: string } } | undefined;
      const reaches = async () => {
        const args = ['dev', '--ios', '--eas', '--plan', '--json'];
        plan = JSON.parse((await executeAgentCliAsync(root, args, { env })).stdout);
        return plan!.devServerPort?.phase === phase;
      };
      expect(await waitForAsync(reaches, 15_000)).toBe(true);
      expect(plan!.rule).not.toBe('eas-open-refused');
    } finally {
      await killAsync(running);
    }
  }
);

it('a start for the other platform beside a bound session refuses and spawns nothing', async () => {
  const root = await project();
  await writeCloudBindingAsync(expoHome, root, { id: 's-ios' });
  list([{ id: 's-ios' }]);
  const start = async (...flags: string[]) => {
    const result = await executeAgentCliAsync(
      root,
      ['dev', '--android', '--eas', '--json', ...flags],
      { env: envFor(root), reject: false }
    );
    expect(result.exitCode).not.toBe(0);
    return JSON.parse(result.stdout);
  };
  // Without the dotenv no command can drive the session, so the refusal offers none that uses it.
  expect((await start('--detach')).error.message).not.toContain('to use session');
  await writeCloudSessionFileAsync(root, 's-ios');
  const { error } = await start('--detach');
  expect((await start()).error).toEqual(error);
  expect(error.code).toBe('CLOUD_SIMULATOR_PLATFORM_MISMATCH');
  expect(error.suggestedCommand).toContain('dev:stop --eas');
  // No dev server runs yet, so the way to reuse the session is a detached start for its platform.
  expect(error.message).toContain('session s-ios is an iOS session');
  expect(error.message).toContain('dev --ios --eas --detach');
  expect(stubEasArgs(root).map((args) => args[0])).not.toContain('simulator');
  expect(readStubExpoInvocations(root).map((i) => i.args[0])).not.toContain('start');

  // A run that opens no app drives no session, so the one beside it is no reason to refuse.
  const noOpen = await executeAgentCliAsync(
    root,
    ['dev', '--android', '--eas', '--detach', '--no-open', '--json'],
    {
      env: {
        ...envFor(root),
        STUB_EXPO_DEV_SERVER_PORT: '8764',
        STUB_EXPO_TUNNEL_HOST: 'cloud.tunnel.example',
        STUB_EXPO_LISTEN: '1',
        STUB_EXPO_DELAY_MS: '90000',
      },
      reject: false,
    }
  );
  expect(noOpen.exitCode, noOpen.stderr).toBe(0);
  expect(readStubExpoInvocations(root).map((i) => i.args[0])).toContain('start');
});
it('round-trips guarded cloud target argv', async () => {
  const root = await project();
  const sessionId = 'argv-session';
  await writeCloudSessionFileAsync(root, sessionId);
  const env = envFor(root);
  const easCli = easCliInvocation(root, { env });
  expect(easCli).toMatchObject({ global: false, runner: 'npx' });

  const targetArgs = [
    'space value',
    'double"quote',
    'caret^value',
    '%PATH% value',
    'ampersand&value',
    'Unicode café 雪',
    'two\nlines',
  ];
  const target = [
    process.execPath,
    '-e',
    'process.stdout.write(JSON.stringify(process.argv.slice(1)))',
    ...targetArgs,
  ];
  const accepted = await spawnSubprocessAsync(
    easCli.command,
    easCliArgs(easCli, guardedCloudArgs(['simulator:exec', ...target], sessionId)),
    { cwd: root, env, timeoutMs: 60_000 }
  );
  const output = `stdout: ${accepted.stdout}\nstderr: ${accepted.stderr}`;
  expect(accepted.timedOut, output).toBeFalsy();
  expect(accepted.exitCode, output).toBe(0);
  // Only the stub eas writes this log, so the machine's own npx did not answer.
  expect(
    readStubEasInvocations(root).map(({ args }) => args[0]),
    output
  ).toEqual(['simulator:exec']);
  expect(JSON.parse(accepted.stdout)).toEqual(targetArgs);
});
// A STOPPED session is no longer listed as usable, so the probe asks for availability before it
// calls the session ended. Both calls are reads.
it.each([
  ['NEW', ['simulator:list']],
  ['STOPPED', ['simulator:list', 'simulator:availability']],
])('a %s bound session refuses without rewriting its binding', async (status, easCalls) => {
  const root = await project();
  await writeCloudBindingAsync(expoHome, root, { id: 'A' });
  list([{ id: 'A', status }, { id: 'foreign' }]);
  await writeCloudSessionFileAsync(root, 'A');
  const before = fs.readFileSync(bindingFile(root), 'utf8');
  const result = await navigate(root, ['--ios']);
  expect(result.exitCode, result.stderr + result.stdout).toBe(20);
  expect(JSON.parse(result.stdout).error.code).toBe('NO_BOUND_DEVICE');
  expect(fs.readFileSync(bindingFile(root), 'utf8')).toBe(before);
  expect(stubEasArgs(root).map((a) => a[0])).toEqual(easCalls);
});
it('an explicit stop failure keeps the binding for retry', async () => {
  const root = await project();
  await writeCloudBindingAsync(expoHome, root, { id: 'A' });
  list([{ id: 'A' }]);
  const result = await executeAgentCliAsync(root, ['dev:stop', '--eas', '--json'], {
    env: { ...envFor(root), STUB_SIM_STOP_EXIT: '1' },
    reject: false,
  });
  expect(result.exitCode).not.toBe(0);
  expect(JSON.parse(result.stdout).session).toMatchObject({
    id: 'A',
    stopped: false,
    reason: expect.stringContaining('exited 1: Stop refused'),
  });
  expect(readBinding(root).device).toMatchObject({ id: 'A' });
});
it('a failed start records the session that it left up, and dev:stop --eas stops it', async () => {
  const root = await project();
  const result = await executeAgentCliAsync(root, ['dev', '--ios', '--eas', '--detach', '--json'], {
    env: {
      ...envFor(root),
      STUB_SIM_START_EXIT: '1',
      STUB_SIM_START_ID: 'billed',
      STUB_SIM_START_LEAVES_SESSION: '1',
      STUB_EXPO_DEV_SERVER_PORT: '8761',
      STUB_EXPO_LISTEN: '1',
      STUB_EXPO_DELAY_MS: '90000',
      STUB_EXPO_TUNNEL_HOST: 'cloud.tunnel.example',
      STUB_EXPO_TUNNEL_DELAY_MS: '100',
    },
    reject: false,
  });
  expect(result.exitCode, result.stderr).toBe(0);
  await waitForAsync(() => fs.existsSync(bindingFile(root)), 15000);
  expect(readBinding(root).device).toMatchObject({ id: 'billed', origin: 'started' });
  expect(fs.readFileSync(path.join(root, '.env.eas-simulator'), 'utf8')).toContain(
    "EAS_SIMULATOR_SESSION_ID='billed'"
  );
  const stops = () => stubEasArgs(root).filter((args) => args[0] === 'simulator:stop');
  expect(stops()).toEqual([]);
  await executeAgentCliAsync(root, ['dev:stop', '--eas', '--json'], { env: envFor(root) });
  expect(stops()).toEqual([['simulator:stop', '--id', 'billed', '--non-interactive']]);
  expect(fs.existsSync(bindingFile(root))).toBe(false);
});
it('a re-run beside a child whose open finished reopens when the binding is gone', async () => {
  const root = await project();
  const run = (...flags: string[]) =>
    executeAgentCliAsync(root, ['dev', '--ios', '--eas', '--detach', '--wait-ready', ...flags], {
      env: {
        ...envFor(root),
        STUB_EXPO_DEV_SERVER_PORT: '8763',
        STUB_EXPO_LISTEN: '1',
        STUB_EXPO_DELAY_MS: '90000',
        STUB_EXPO_TUNNEL_HOST: 'cloud.tunnel.example',
        STUB_EXPO_TUNNEL_DELAY_MS: '100',
      },
      reject: false,
    });
  const opens = () =>
    readStubEasInvocations(root).filter((i) => i.executedSessionId && i.args.includes('open'));
  const first = await run('--json');
  expect(first.exitCode, first.stderr).toBe(0);
  await waitForAsync(() => fs.existsSync(bindingFile(root)), 15000);
  const id = 'sess-e2e-started';
  expect(readBinding(root).device).toMatchObject({ id });
  // The start opened the app itself, through its launch URL.
  expect(opens()).toEqual([]);
  fs.rmSync(bindingFile(root));

  const second = await run('--go');
  expect(second.exitCode, second.stderr).toBe(0);
  expect(readLastDevRequest(root)?.runTarget).toBe('expo-go');
  expect(second.stderr).not.toMatch(/Waiting up to .* for the EAS Simulator session/);
  expect(second.stdout).toContain(
    `This project already had a dev server; this run bound EAS Simulator session ${id}.`
  );
  expect(second.stdout).not.toContain('nothing was started');
  expect(readBinding(root).device).toMatchObject({ id });
  expect(opens().map((i) => i.executedSessionId)).toEqual([id]);
});
it('a dev run renews the expired binding of a session that is still listed, and opens the app on it', async () => {
  const root = await project();
  await writeCloudBindingAsync(expoHome, root, { id: 'A', expiresAt: '2000-01-01T00:00:00.000Z' });
  list([{ id: 'A' }]);
  await writeCloudSessionFileAsync(root, 'A');
  const result = await executeAgentCliAsync(
    root,
    ['dev', '--ios', '--eas', '--detach', '--wait-ready', '--json'],
    {
      env: {
        ...envFor(root),
        STUB_EXPO_DEV_SERVER_PORT: '8765',
        STUB_EXPO_LISTEN: '1',
        STUB_EXPO_DELAY_MS: '90000',
        STUB_EXPO_TUNNEL_HOST: 'cloud.tunnel.example',
        STUB_EXPO_TUNNEL_DELAY_MS: '100',
      },
      reject: false,
    }
  );
  expect(result.exitCode, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout).eas).toMatchObject({ sessionId: 'A' });
  await waitForAsync(() => readStubEasInvocations(root).some((i) => i.executedSessionId), 15000);
  expect(
    readStubEasInvocations(root)
      .filter((i) => i.executedSessionId)
      .map((i) => i.executedSessionId)
  ).toEqual(['A']);
  expect(stubEasArgs(root).map((args) => args[0])).not.toContain('simulator');
  expect(readBinding(root).device).toMatchObject({ id: 'A' });
  expect(Date.parse(readBinding(root).expiresAt)).toBeGreaterThan(Date.now());
});
