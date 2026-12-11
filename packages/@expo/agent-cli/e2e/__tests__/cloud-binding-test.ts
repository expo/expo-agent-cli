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
  writeCloudBindingAsync,
  writeCloudSessionFileAsync,
} from '../stubEas';
import {
  executeAgentCliAsync,
  getTemporaryPath,
  installStubFingerprintAsync,
  readEvents,
  readStubExpoInvocations,
  setupFixtureAsync,
  stubExpoEnv,
  waitForAsync,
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
    expect(plan.easBuild).toBeUndefined();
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

it.each([
  { tunnel: '', code: 'DEVICE_UNAVAILABLE', stop: 'dev:stop', reason: 'has no tunnel' },
  {
    tunnel: 'cloud.tunnel.example',
    code: 'CLOUD_SIMULATOR_PLATFORM_MISMATCH',
    stop: 'dev:stop --eas',
    reason: 'is an iOS session',
  },
])('a plan beside a serving Metro previews $code', async ({ tunnel, code, stop, reason }) => {
  const root = await project('dev-client-fresh-app');
  const id = 'parked-ios';
  await writeCloudBindingAsync(expoHome, root, { id });
  list([{ id }]);
  await writeCloudSessionFileAsync(root, id);
  const env = {
    ...envFor(root),
    STUB_EXPO_LISTEN: '1',
    STUB_EXPO_DELAY_MS: '90000',
    STUB_EXPO_TUNNEL_HOST: tunnel,
    STUB_FINGERPRINT_HASH: 'b1c2d3e4f5061728394a5b6c7d8e9f0011223344',
  };
  await executeAgentCliAsync(
    root,
    ['dev', '--web', '--no-open', '--detach', '--wait-ready', '--json'],
    { env }
  );
  const flags = ['dev', '--android', '--eas', '--go', '--json'];
  const result = await executeAgentCliAsync(root, [...flags, '--detach'], { env, reject: false });
  const { error } = JSON.parse(result.stdout);
  expect(error.code).toBe(code);
  expect(error.suggestedCommand).toBe(`npx @expo/agent-cli ${stop}`);

  const before = stubEasArgs(root).length;
  const preview = await executeAgentCliAsync(root, [...flags, '--plan', '--no-fingerprint-cache'], {
    env,
  });
  const plan = JSON.parse(preview.stdout);
  expect(
    stubEasArgs(root)
      .slice(before)
      .map(([command]) => command)
  ).toEqual(['simulator:list']);
  expect(plan.reasons.join('\n')).toContain(reason);
  expect(plan.reasons).toContain('--go asked for Expo Go.');
  expect(plan.reasons.join('\n')).toContain('Expo Go cannot run this project');
  expect(plan.reasons.join('\n')).not.toContain('the plan is a development build');
  expect(plan.target).toBe('dev-client');
  expect(plan.rule).toBe('eas-open-refused');
  expect(plan.steps).toEqual([]);
  expect(plan.followups.map((followup: { command: string }) => followup.command)).toEqual([
    error.suggestedCommand,
  ]);
});

it('does not advise ending the other session when the requested binding is unreadable', async () => {
  const root = await project();
  const id = 'bound-ios';
  await writeCloudBindingAsync(expoHome, root, { id });
  await writeCloudSessionFileAsync(root, id);
  fs.writeFileSync(bindingFile(root, 'android'), '{');
  list([{ id }]);
  const result = await executeAgentCliAsync(
    root,
    ['dev', '--android', '--eas', '--plan', '--json'],
    {
      env: envFor(root),
    }
  );
  const plan = JSON.parse(result.stdout);
  expect(plan.rule).not.toBe('eas-open-refused');
  expect(stubEasArgs(root).map(([command]) => command)).not.toContain('simulator:list');
});

it('a start for the other platform beside a bound session refuses and spawns nothing', async () => {
  const root = await project();
  await writeCloudBindingAsync(expoHome, root, { id: 's-ios' });
  list([{ id: 's-ios' }]);
  const result = await executeAgentCliAsync(
    root,
    ['dev', '--android', '--eas', '--detach', '--json'],
    {
      env: envFor(root),
      reject: false,
    }
  );
  expect(result.exitCode).not.toBe(0);
  const { error } = JSON.parse(result.stdout);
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
it('a failed start records the billed session, and dev:stop --eas stops it', async () => {
  const root = await project();
  const result = await executeAgentCliAsync(root, ['dev', '--ios', '--eas', '--detach', '--json'], {
    env: {
      ...envFor(root),
      STUB_SIM_START_EXIT: '1',
      STUB_SIM_START_ID: 'billed',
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
