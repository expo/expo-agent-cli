import { startOrphanedDevServerAsync } from '../orphanedDevServer';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

import {
  bin,
  executeAgentCliAsync,
  expoHomeOf,
  freePortAsync,
  readDevLockAsync,
  readLastBuildFile,
  readStubExpoInvocations,
  setupFixtureAsync,
  stubExpoEnv,
  spawnAgentCli,
  collectOutput,
  waitForAsync,
  waitForDevLockAsync,
  waitForExitAsync,
} from '../utils';
import { installEnvFingerprintStubAsync } from './statusFixtures';
import {
  androidBindingFixture,
  BOOTED_SIMULATOR,
  EMULATOR_SERIAL,
  installStubAdbAsync,
  installStubXcrunAsync,
  SECOND_SIMULATOR,
  stubEmulatorStatePath,
} from './installedAppStubs';

const HASH = 'af'.repeat(20);
const APP_ID = 'dev.e2e.shared';

async function setupAsync(
  platform: 'ios' | 'android',
  { home, peer = false }: { home?: string; peer?: boolean } = {}
) {
  const root = await setupFixtureAsync('dev-client-app');
  await installEnvFingerprintStubAsync(root);
  const simulator = peer ? SECOND_SIMULATOR : BOOTED_SIMULATOR;
  const xcrun = await installStubXcrunAsync(root, {
    simulators: platform === 'ios' ? [simulator] : [],
  });
  const adb = await installStubAdbAsync(root, APP_ID, { bound: false, attached: !peer });
  const serial = peer ? 'emulator-5556' : EMULATOR_SERIAL;
  if (platform === 'android') {
    await fs.writeFile(stubEmulatorStatePath(root), `${serial}\n`);
    await androidBindingFixture(root, serial);
  }
  const expoHome = home ?? expoHomeOf(root);
  const ownBindings = path.join(expoHomeOf(root), 'agent-cli', 'bindings');
  if (home) {
    await fs.cp(ownBindings, path.join(home, 'agent-cli', 'bindings'), { recursive: true });
  }
  const env = {
    ...stubExpoEnv(root),
    ...adb.env,
    __UNSAFE_EXPO_HOME_DIRECTORY: expoHome,
    AGENT_CLI_NO_DEVICE: '0',
    STUB_FINGERPRINT_HASH: HASH,
  };
  return {
    root,
    env,
    calls: platform === 'ios' ? xcrun.calls : adb.calls,
    id: platform === 'ios' ? simulator.udid : serial,
  };
}

const platforms =
  process.platform === 'darwin' ? (['ios', 'android'] as const) : (['android'] as const);

it.concurrent.each(platforms)(
  'reuses one %s build across projects and follows it after a timeout',
  async (platform) => {
    const owner = await setupAsync(platform);
    const peer = await setupAsync(platform, { home: expoHomeOf(owner.root), peer: true });
    const asset = path.join(owner.root, platform === 'ios' ? 'My App.app' : 'My App.apk');
    if (platform === 'ios') await fs.mkdir(asset);
    await fs.writeFile(platform === 'ios' ? path.join(asset, 'executable') : asset, 'artifact');
    const args = ['dev', `--${platform}`, '--local', '--no-open', '--json'];
    const gate = path.join(owner.root, '.build-finished');
    const build = executeAgentCliAsync(owner.root, args, {
      env: {
        ...owner.env,
        STUB_EXPO_BUILD_GATE: gate,
        STUB_EXPO_BUILD_ARTIFACT: asset,
      },
    });
    try {
      expect(
        await waitForAsync(
          () =>
            readStubExpoInvocations(owner.root).some(({ args }) => args[0] === `run:${platform}`),
          30_000
        )
      ).toBe(true);
      const timeout = await executeAgentCliAsync(peer.root, args, {
        env: { ...peer.env, AGENT_CLI_DETACH_BUILD_TIMEOUT_MS: '1' },
        reject: false,
      });
      expect(timeout.exitCode).toBe(22);
      expect(timeout.stderr).toContain('Waiting for another worktree');

      // No `--no-open`: a command follows only a build that opens the app.
      const detachArgs = ['dev', `--${platform}`, '--local', '--detach', '--json'];
      try {
        const started = await executeAgentCliAsync(peer.root, detachArgs, { env: peer.env });
        expect(JSON.parse(started.stdout).phase).toBe('building');
        // The check of the lock's owner can be slow, so the short budget starts after it.
        expect(
          await waitForAsync(
            async () => (await readDevLockAsync(peer.root))?.sharedBuildWaiting === true,
            30_000
          )
        ).toBe(true);
        const detached = await executeAgentCliAsync(peer.root, [...detachArgs, '--wait-ready'], {
          env: { ...peer.env, AGENT_CLI_DETACH_BUILD_TIMEOUT_MS: '500' },
          reject: false,
        });
        expect(detached.exitCode, detached.all).toBe(22);
        expect(JSON.parse(detached.stdout).error.code).toBe('SHARED_BUILD_TIMEOUT');
        expect(detached.stderr.match(/Waiting for another worktree/g)).toHaveLength(1);
      } finally {
        await executeAgentCliAsync(peer.root, ['dev:stop', '--json'], {
          env: peer.env,
          reject: false,
        });
      }

      const retry = spawnAgentCli(peer.root, args, { env: peer.env });
      const output = collectOutput(retry);
      const result = waitForExitAsync(retry, output);
      try {
        expect(
          await waitForAsync(() => output.stderr.includes('Waiting for another worktree'), 30_000)
        ).toBe(true);
      } finally {
        await fs.writeFile(gate, '');
      }
      const reuse = await result;
      expect(reuse.exitCode, reuse.all).toBe(0);
      const steps = JSON.parse(reuse.stdout).steps;
      expect(steps.map(({ id }: { id: string }) => id)).toEqual(['install-stored-build', 'start']);
      expect(readStubExpoInvocations(peer.root).map(({ args }) => args[0])).not.toContain(
        `run:${platform}`
      );
      expect(peer.calls()).toContainEqual(steps[0].argv.slice(1));
      expect(steps[0].argv).toContain(peer.id);
      expect(readLastBuildFile(peer.root)).toMatchObject({ [platform]: { hash: HASH } });

      const observer = await setupAsync(platform, { home: expoHomeOf(owner.root), peer: true });
      const preview = await executeAgentCliAsync(observer.root, [...args, '--plan'], {
        env: observer.env,
      });
      expect(JSON.parse(preview.stdout).steps[0].id).toBe('install-stored-build');
      expect
        .soft(JSON.parse(preview.stdout).reasons)
        .toContain('The dev server port is picked again when the plan runs.');
      if (process.platform !== 'win32') {
        const orphan = await startOrphanedDevServerAsync(observer.root, 'web');
        try {
          const plan = await executeAgentCliAsync(observer.root, [...args, '--plan'], {
            env: observer.env,
          });
          expect(JSON.parse(plan.stdout).reasons).toContainEqual(
            expect.stringContaining(`The run stops it and takes port ${orphan.port}`)
          );
        } finally {
          orphan.cleanup();
        }
      }
      const status = await executeAgentCliAsync(observer.root, ['status', '--json'], {
        env: observer.env,
      });
      expect(JSON.parse(status.stdout).freshness.localBuilds).toMatchObject({
        bytes: 8,
        platforms: expect.arrayContaining([{ platform, state: 'stored' }]),
      });
      const servingEnv = { ...observer.env, STUB_EXPO_LISTEN: '1', STUB_EXPO_DELAY_MS: '120000' };
      const port = await freePortAsync();
      await executeAgentCliAsync(
        observer.root,
        ['dev', '--web', '--port', String(port), '--detach', '--json'],
        { env: servingEnv }
      );

      try {
        const refusal = await executeAgentCliAsync(observer.root, args, {
          env: servingEnv,
          reject: false,
        });
        expect(refusal.exitCode).toBe(20);
        expect(JSON.parse(refusal.stdout).error.message).toContain(
          'a stored local development build matches'
        );
        const runningPreview = await executeAgentCliAsync(observer.root, [...args, '--plan'], {
          env: servingEnv,
        });
        expect(JSON.parse(runningPreview.stdout).followups[0].why).toContain(
          'installs the stored development build'
        );
      } finally {
        await executeAgentCliAsync(observer.root, ['dev:stop', '--json'], { env: servingEnv });
      }

      if (process.platform !== 'win32') {
        const signalFile = path.join(observer.root, '.install-signal');
        const installing = spawnAgentCli(observer.root, args, {
          env: { ...observer.env, STUB_INSTALL_SIGNAL_FILE: signalFile },
        });
        const ended = waitForExitAsync(installing, collectOutput(installing));
        try {
          expect(
            await waitForAsync(
              async () => (await fs.readFile(signalFile, 'utf8').catch(() => '')) === 'started',
              10000
            )
          ).toBe(true);
        } finally {
          await executeAgentCliAsync(observer.root, ['dev:stop', '--json'], {
            env: observer.env,
            reject: false,
          });
          await ended;
        }
        expect(await fs.readFile(signalFile, 'utf8')).toBe('stopped');
        expect(readLastBuildFile(observer.root)).toBeNull();
      }
      for (const [stopped, said] of [
        [{ STUB_INSTALL_KILLED: '1' }, 'no artifact path'],
        [
          { STUB_INSTALL_ERROR: 'INSTALL_FAILED_INSUFFICIENT_STORAGE' },
          'INSTALL_FAILED_INSUFFICIENT_STORAGE',
        ],
      ] as const) {
        await fs.rm(path.join(observer.root, '.expo', 'agent-cli-last-build.json'), {
          force: true,
        });
        const fallback = await executeAgentCliAsync(observer.root, args, {
          env: { ...observer.env, ...stopped },
        });
        expect(fallback.stderr).toContain(said);
        expect(
          JSON.parse(fallback.stdout).steps.some((step: { id: string }) => step.id === 'run')
        ).toBe(true);
      }
    } finally {
      await fs.writeFile(gate, '');
      await build;
    }
  }
);

/** `dev --android --local --no-open` with a terminal on each stream, which the run captures nothing of. */
function runInTerminalAsync(root: string, env: Record<string, string>) {
  const child = spawn(
    '/usr/bin/script',
    ['-q', '/dev/null', process.execPath, bin, 'dev', '--android', '--local', '--no-open'],
    {
      cwd: root,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...env, CI: '0' },
    }
  );
  return waitForExitAsync(child, collectOutput(child));
}

// @ref llp/0004-smart-start-and-project-state.rfc.md §Decision table
it.skipIf(process.platform !== 'darwin')(
  'records the build when the launch in a terminal fails after the install, and goes on to serve',
  async () => {
    const { root, env } = await setupAsync('android');

    const result = await runInTerminalAsync(root, { ...env, STUB_EXPO_RUN_LAUNCH_FAILS: '1' });

    expect(result.exitCode, result.all).toBe(0);
    expect(readLastBuildFile(root)).toMatchObject({ android: { hash: HASH } });
    expect(readStubExpoInvocations(root).map(({ args, isTTY }) => [args[0], isTTY])).toEqual([
      ['prebuild', true],
      ['run:android', true],
      ['start', true],
    ]);
  }
);

// `@expo/cli` 57 sends no install event and exits 0 when it is stopped. An older build of the app can
// be on the device. Without expo-dev-client, one step builds, serves and installs, in that order.
it.skipIf(process.platform !== 'darwin').each([
  { during: 'the build', devClient: true, recorded: false, exitCode: 143 },
  { during: 'the build', devClient: false, recorded: false, exitCode: 143 },
  { during: 'serving', devClient: false, recorded: true, exitCode: 0 },
])(
  'an Expo CLI without install events, stopped during $during in a terminal: devClient=$devClient, recorded=$recorded, exit $exitCode',
  async ({ devClient, recorded, exitCode }) => {
    const { root, env } = await setupAsync('android');
    if (!devClient) {
      const file = path.join(root, 'package.json');
      const pkg = JSON.parse(await fs.readFile(file, 'utf8'));
      delete pkg.dependencies['expo-dev-client'];
      await fs.writeFile(file, JSON.stringify(pkg));
      await fs.mkdir(path.join(root, 'android'), { recursive: true });
      await fs.writeFile(path.join(root, 'android', 'build.gradle'), '');
    }
    const gate = path.join(root, '.interactive-build');
    if (recorded) await fs.writeFile(gate, '');
    const ended = runInTerminalAsync(root, {
      ...env,
      STUB_EXPO_NO_EVENTS: '1',
      STUB_EXPO_LISTEN: '1',
      STUB_EXPO_DELAY_MS: '60000',
      STUB_EXPO_BUILD_GATE: gate,
    });
    try {
      expect(
        await waitForAsync(
          async () =>
            readStubExpoInvocations(root).some(({ args }) => args[0] === 'run:android') &&
            (!recorded || (await waitForDevLockAsync(root))?.phase === 'serving'),
          15000
        )
      ).toBe(true);
    } finally {
      await executeAgentCliAsync(root, ['dev:stop'], { env, reject: false });
    }
    const { all, exitCode: code } = await ended;
    expect(code, all).toBe(exitCode);
    if (recorded) expect(readLastBuildFile(root), all).toMatchObject({ android: { hash: HASH } });
    else expect(readLastBuildFile(root), all).toBeNull();
  }
);

it.skipIf(process.platform !== 'darwin')(
  'keeps the terminal and native failure on an interactive miss',
  async () => {
    const { root, env } = await setupAsync('android');
    const gate = path.join(root, '.interactive-build');
    const peer = await setupAsync('android', { home: expoHomeOf(root), peer: true });
    const ended = runInTerminalAsync(root, {
      ...env,
      STUB_EXPO_TTY_FAIL: '1',
      STUB_EXPO_BUILD_GATE: gate,
    });
    try {
      expect(
        await waitForAsync(
          () => readStubExpoInvocations(root).some(({ args }) => args[0] === 'run:android'),
          15000
        )
      ).toBe(true);
      const waiting = await executeAgentCliAsync(
        peer.root,
        ['dev', '--android', '--local', '--no-open', '--json'],
        { env: { ...peer.env, AGENT_CLI_DETACH_BUILD_TIMEOUT_MS: '100' }, reject: false }
      );
      expect(waiting.exitCode).toBe(22);
      expect(JSON.parse(waiting.stdout).error.code).toBe('SHARED_BUILD_TIMEOUT');
    } finally {
      await fs.writeFile(gate, '');
      await ended;
    }
    const result = await ended;
    expect(result.stdout).toContain('native terminal: true,true,true');
    expect(readStubExpoInvocations(root).map(({ args }) => args[0])).not.toContain('start');
    expect(result.exitCode).toBe(1);
  }
);

it('reports normal build preparation after a detached waiter acquires the shared lock', async () => {
  const owner = await setupAsync('android');
  const peer = await setupAsync('android', { home: expoHomeOf(owner.root), peer: true });
  const asset = path.join(owner.root, 'build.apk');
  await fs.writeFile(asset, 'artifact');
  const gate = path.join(owner.root, '.finish-build');
  const published = path.join(
    expoHomeOf(owner.root),
    'agent-cli',
    'local-builds-v1',
    `android-${HASH}`
  );
  const args = ['dev', '--android', '--local', '--detach', '--json'];
  const build = executeAgentCliAsync(
    owner.root,
    ['dev', '--android', '--local', '--no-open', '--json'],
    { env: { ...owner.env, STUB_EXPO_BUILD_GATE: gate, STUB_EXPO_BUILD_ARTIFACT: asset } }
  );
  try {
    expect(
      await waitForAsync(
        () => readStubExpoInvocations(owner.root).some(({ args }) => args[0] === 'run:android'),
        15000
      )
    ).toBe(true);
    // The fingerprint holds the waiter in its preparation once the build of the owner is there.
    const waiter = await executeAgentCliAsync(peer.root, args, {
      env: { ...peer.env, STUB_FP_DELAY_IF_EXISTS: published, STUB_FP_DELAY_MS: '30000' },
    });
    expect(JSON.parse(waiter.stdout).phase).toBe('building');
    expect(
      await waitForAsync(
        async () => (await readDevLockAsync(peer.root))?.sharedBuildWaiting === true,
        15000
      )
    ).toBe(true);

    await fs.writeFile(gate, '');
    await build;
    expect(
      await waitForAsync(async () => {
        const lock = await readDevLockAsync(peer.root);
        return lock?.phase === 'building' && !lock.sharedBuildWaiting;
      }, 15000)
    ).toBe(true);
    // The build budget starts only now, so the time that the owner took cannot use it up.
    const result = await executeAgentCliAsync(peer.root, [...args, '--wait-ready'], {
      env: { ...peer.env, AGENT_CLI_DETACH_BUILD_TIMEOUT_MS: '500' },
      reject: false,
    });
    expect(result.exitCode, result.all).toBe(22);
    expect(JSON.parse(result.stdout).error.code).toBe('DEV_DETACH_STILL_BUILDING');
  } finally {
    await fs.writeFile(gate, '');
    await executeAgentCliAsync(peer.root, ['dev:stop', '--json'], { env: peer.env, reject: false });
    await build;
  }
});
