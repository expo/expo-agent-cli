// @ref llp/0004-smart-start-and-project-state.rfc.md §Plan contract
//
// `plan-test.ts` covers which plan each fixture state produces. This file covers what runs: the
// order of the `expo` invocations, the stop on the first failing step, and the build record.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

import {
  clearStubFingerprintInvocations,
  collectOutput,
  executeAgentCliAsync,
  hostPath,
  installStubBinAsync,
  installStubFingerprintAsync,
  killAsync,
  pathEnvVars,
  readDevLockAsync,
  readStubExpoInvocations,
  readStubFingerprintInvocations,
  setupFixtureAsync,
  spawnAgentCli,
  waitForAsync,
  waitForDevLockAsync,
  waitForExitAsync,
  expoHomeOf,
  readLastBuildFile,
  readEvents,
  freePortAsync,
  installStubPackageAsync,
} from '../utils';
import { runtimeTarget } from '../runtimeTargetFixtures';
import {
  EMULATOR_NAME,
  installStubAdbAsync,
  installStubEmulatorAsync,
  installStubXcrunAsync,
  killBoundEmulatorsAsync,
} from './installedAppStubs';

/** The `--port` that `dev` puts on every step that serves. Its value is whatever this machine has free. */
const PORT_ARGS = ['--port', expect.stringMatching(/^\d+$/)];

/** The hash the stub `@expo/fingerprint` bin of `dev-client-fresh-app` prints by default. */
const RECORDED_HASH = '0f1e2d3c4b5a69788796a5b4c3d2e1f001234567';

/** A hash no build was made from, so the fixture reads as stale and gets rebuilt. */
const CHANGED_HASH = 'b1c2d3e4f5061728394a5b6c7d8e9f0011223344';

const APP_ID = 'com.example.devclientfreshapp';

async function setupAsync(fixtureName: string): Promise<string> {
  const projectRoot = await setupFixtureAsync(fixtureName);
  await installStubFingerprintAsync(projectRoot);
  return projectRoot;
}

/** A checked-in `ios/` and no `expo-dev-client`: the plan is the one step `run:ios`, which serves. */
async function setupServingBuildAsync(): Promise<string> {
  const projectRoot = await setupAsync('dev-client-fresh-app');
  await fs.promises.mkdir(path.join(projectRoot, 'ios'), { recursive: true });
  await fs.promises.writeFile(path.join(projectRoot, 'ios', 'Podfile'), '');
  await editJsonAsync(path.join(projectRoot, 'package.json'), (pkg) => {
    delete pkg.dependencies['expo-dev-client'];
  });
  return projectRoot;
}

function invocationArgs(projectRoot: string): string[][] {
  return readStubExpoInvocations(projectRoot).map((invocation) => invocation.args);
}

function startInvocations(projectRoot: string) {
  return readStubExpoInvocations(projectRoot).filter(({ args }) => args[0] === 'start');
}

function startPlanEvents(
  eventsFile: string
): { mode: string; steps: { id: string; argv: string[] }[] }[] {
  return readEvents(eventsFile).filter((entry) => entry._e === 'cli:start_plan');
}

async function editJsonAsync(file: string, edit: (json: any) => void): Promise<void> {
  const json = JSON.parse(await fs.promises.readFile(file, 'utf8'));
  edit(json);
  await fs.promises.writeFile(file, JSON.stringify(json, null, 2));
}

async function waitForLockPhaseAsync(projectRoot: string, phase: string, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  let lock = await readDevLockAsync(projectRoot);
  while (lock?.phase !== phase && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    lock = await readDevLockAsync(projectRoot);
  }
  return lock;
}

/** No record names the build, so `status` does not call it fresh and the plan builds again. */
async function expectBuildStillNeededAsync(projectRoot: string, platform: 'ios' | 'android') {
  const env = { STUB_FINGERPRINT_HASH: CHANGED_HASH };
  const status = await executeAgentCliAsync(projectRoot, ['status', '--json'], { env });
  const report = JSON.parse(status.stdout);
  expect(
    report.freshness.platforms.find((entry: { platform: string }) => entry.platform === platform)
      .state
  ).not.toBe('fresh');
  const next = await executeAgentCliAsync(
    projectRoot,
    ['dev', `--${platform}`, '--local', '--plan', '--json'],
    { env }
  );
  expect(JSON.parse(next.stdout).steps.map(({ argv }: { argv: string[] }) => argv[1])).toContain(
    `run:${platform}`
  );
}

/** Every binding of one kind (`-ios-local-ios.json`, `-android-local-android.json`) by its root. */
function readBindings(home: string, suffix: string): Record<string, any> {
  const dir = path.join(home, 'agent-cli', 'bindings');
  const bindings: Record<string, any> = {};
  for (const name of fs.readdirSync(dir).filter((entry) => entry.endsWith(suffix))) {
    const binding = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
    bindings[binding.projectRoot] = binding;
  }
  return bindings;
}

describe('@expo/agent-cli dev', () => {
  it('documents the plan flags in `dev:run --help`, and not the flags that moved off `start`', async () => {
    const projectRoot = await setupAsync('go-app');
    const result = await executeAgentCliAsync(projectRoot, ['dev:run', '--help']);

    expect(result.exitCode).toBe(0);
    expect(result.all).toContain('--plan');
    expect(result.all).toContain('--detach');
    expect(result.all).toContain('npx @expo/agent-cli start');
    expect(result.all).not.toContain('--smart');
    expect(result.all).not.toContain('--passthrough');
  });

  // The bare name runs `dev:run`, so the group listing (llp/0010 §Registry rules) is followed by
  // that action's options.
  it('lists the actions of the group for `dev --help`, then the default action’s options', async () => {
    const projectRoot = await setupAsync('go-app');
    const result = await executeAgentCliAsync(projectRoot, ['dev', '--help']);

    expect(result.exitCode).toBe(0);
    expect(result.all).toContain('dev:run');
    expect(result.all).toContain('dev:logs');
    expect(result.all).toContain('npx @expo/agent-cli dev runs dev:run');
    expect(result.all).toContain('--plan');
    expect(result.all).toContain('--port');
    expect(result.all.indexOf('dev:logs')).toBeLessThan(result.all.indexOf('--plan'));
  });

  describe('dev-client-app — a plan of two steps', () => {
    // @ref llp/0008-guardrails.rfc.md §The plan is announced, not negotiated
    it('prints the plan, then runs prebuild and the native build unasked, and records no build without a fingerprint', async () => {
      const projectRoot = await setupAsync('dev-client-app');
      const result = await executeAgentCliAsync(projectRoot, ['dev', '--ios', '--local']);

      expect(result.exitCode).toBe(0);
      expect(result.all).not.toContain('Run this plan?');
      expect(result.all).not.toContain('Nothing ran');
      expect(invocationArgs(projectRoot)).toEqual([
        ['prebuild', '--platform', 'ios'],
        ['run:ios', '--no-bundler'],
        ['start', '--dev-client', ...PORT_ARGS],
      ]);
      // The stub announces itself on stdout, which the plan shares.
      const planAt = result.stdout.indexOf('Smart start plan');
      expect(planAt).toBeGreaterThanOrEqual(0);
      expect(result.stdout.indexOf('stub_expo_start')).toBeGreaterThan(planAt);
      // This fixture ships no fingerprint CLI, so there is no hash to record the build against.
      expect(readLastBuildFile(projectRoot)).toBeNull();
    });

    // @ref llp/0010-agent-conventions.rfc.md §Needs-human protocol
    // `CI=1` also turns Metro's file watcher off, so the dev-server step must not get it. Prompts
    // still fail fast because a captured child never has a TTY.
    it('tells prebuild it is CI, and leaves the dev-server step alone', async () => {
      const projectRoot = await setupAsync('dev-client-app');

      await executeAgentCliAsync(projectRoot, ['dev', '--ios', '--local'], {
        env: { CI: undefined },
      });

      const [prebuild, run, start] = readStubExpoInvocations(projectRoot);
      expect(prebuild!.args).toEqual(['prebuild', '--platform', 'ios']);
      expect(prebuild!.ci).toBe('1');
      expect(run!.args).toEqual(['run:ios', '--no-bundler']);
      expect(run!.ci).toBe('1');
      expect(start!.args).toEqual(['start', '--dev-client', ...PORT_ARGS]);
      expect(start!.ci).toBeNull();
      expect([prebuild, run, start].map((step) => step!.isTTY)).toEqual([false, false, false]);
    });

    // @ref llp/0004-smart-start-and-project-state.rfc.md §Dev-server lock — another project's dev
    // server that answers on the port during the build and then leaves does not keep the lock
    // `building` after this project's Metro serves there.
    it.each(['ios', 'android'] as const)(
      'says building on the lock while run:%s compiles, and serving once Metro answers',
      async (platform) => {
        const projectRoot = await setupAsync('bare-app');
        const port = await freePortAsync();
        const child = spawnAgentCli(
          projectRoot,
          ['dev', `--${platform}`, '--local', '--port', String(port)],
          {
            env: {
              STUB_EXPO_LISTEN: '1',
              STUB_EXPO_BUILD_GATE: path.join(projectRoot, 'finish-build'),
              STUB_EXPO_DELAY_MS: '30000',
            },
          }
        );
        const foreign = http.createServer((_request, response) => {
          response.writeHead(200, { 'x-react-native-project-root': '/another/project' });
          response.end('packager-status:running');
        });
        try {
          expect(
            await waitForAsync(
              () => invocationArgs(projectRoot).some((args) => args[0] === `run:${platform}`),
              30_000
            )
          ).toBe(true);
          // A busy port stops a run that names it, so the foreign server binds after the lock.
          const building = { pid: child.pid, port, phase: 'building' };
          expect(await waitForDevLockAsync(projectRoot, 10_000)).toMatchObject(building);
          await new Promise<void>((resolve) => foreign.listen(port, '127.0.0.1', resolve));
          await new Promise((resolve) => setTimeout(resolve, 1500));
          expect(await readDevLockAsync(projectRoot)).toMatchObject(building);
          await new Promise((resolve) => foreign.close(resolve));
          fs.writeFileSync(path.join(projectRoot, 'finish-build'), '');

          expect(await waitForLockPhaseAsync(projectRoot, 'serving', 20_000)).toMatchObject({
            pid: child.pid,
            port,
            phase: 'serving',
          });
          const inspected = await executeAgentCliAsync(projectRoot, [
            'inspect:build-log',
            `--${platform}`,
            '--last',
            '--json',
          ]);
          expect(JSON.parse(inspected.stdout).logTail).toContain(
            platform === 'ios' ? 'Build Succeeded' : 'BUILD SUCCESSFUL'
          );
        } finally {
          foreign.close();
          await killAsync(child);
        }
      }
    );

    // @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization — a signal ends the step it
    // reaches, and the run starts no later step.
    it.skipIf(process.platform === 'win32').each(['ios', 'android'] as const)(
      'stops after the %s prebuild that SIGTERM ended, and starts no later step',
      async (platform) => {
        const projectRoot = await setupAsync('dev-client-app');
        const child = spawnAgentCli(projectRoot, ['dev', `--${platform}`, '--local'], {
          env: { STUB_EXPO_DELAY_MS: '30000' },
        });
        const output = collectOutput(child);
        const exited = waitForExitAsync(child, output);
        try {
          expect(
            await waitForAsync(
              () => invocationArgs(projectRoot).some((args) => args[0] === 'prebuild'),
              30_000
            )
          ).toBe(true);
          child.kill('SIGTERM');
          const result = await exited;

          expect(result.exitCode, result.all).toBe(143);
          expect(result.stderr).toContain('The dev run stopped on SIGTERM');
          expect(invocationArgs(projectRoot).map((args) => args[0])).toEqual(['prebuild']);
        } finally {
          await killAsync(child);
        }
      }
    );

    // @ref llp/0004-smart-start-and-project-state.rfc.md §Dev-server lock — `serving` comes from
    // /status alone, so a port report the run cannot read does not hold the lock at `building`.
    it.each(['ios', 'android'] as const)(
      'says serving once Metro answers after run:%s, with no port report',
      async (platform) => {
        const projectRoot = await setupAsync('bare-app');
        const port = String(await freePortAsync());
        const child = spawnAgentCli(
          projectRoot,
          ['dev', `--${platform}`, '--local', '--port', port],
          {
            env: {
              STUB_EXPO_LISTEN: '1',
              STUB_EXPO_NO_PORT_REPORT: '1',
              STUB_EXPO_BUILD_GATE: path.join(projectRoot, 'finish-build'),
              STUB_EXPO_DELAY_MS: '30000',
            },
          }
        );
        try {
          expect(await waitForDevLockAsync(projectRoot, 10_000)).toMatchObject({
            phase: 'building',
          });
          fs.writeFileSync(path.join(projectRoot, 'finish-build'), '');
          // Well inside the 20 s port watch, which the poll does not wait for.
          expect(await waitForLockPhaseAsync(projectRoot, 'serving', 10_000)).toMatchObject({
            pid: child.pid,
            port: Number(port),
            phase: 'serving',
            portReported: false,
          });
        } finally {
          await killAsync(child);
        }
      }
    );

    it('stops at the first failing step and forwards its exit code', async () => {
      const projectRoot = await setupAsync('dev-client-app');
      const result = await executeAgentCliAsync(projectRoot, ['dev', '--ios', '--local'], {
        env: { STUB_EXPO_EXIT_CODE: '3' },
        reject: false,
      });

      expect(result.exitCode).toBe(3);
      expect(invocationArgs(projectRoot)).toEqual([['prebuild', '--platform', 'ios']]);
    });

    // @ref llp/0005-runtime-loop-tools.rfc.md §Pointing an app at this dev server
    // The connect URL names the port the dev-server step serves on (llp/0004 §A busy port).
    it('names the port the plan will really serve on', async () => {
      const projectRoot = await setupAsync('dev-client-app');
      const result = await executeAgentCliAsync(projectRoot, [
        'dev',
        '--ios',
        '--local',
        '--port',
        '8901',
      ]);

      expect(result.stderr).not.toContain('were not passed on');
      expect(readStubExpoInvocations(projectRoot).at(-1)!.args).toEqual([
        'start',
        '--dev-client',
        '--port',
        '8901',
      ]);
      const connectLine = result.all.split('\n').find((line) => line.includes('__expo_url='));
      expect(connectLine).toBeDefined();
      expect(connectLine).toContain('8901');
    });

    it('passes the expo start options to the dev server of a plan that builds', async () => {
      const projectRoot = await setupAsync('dev-client-app');
      const result = await executeAgentCliAsync(projectRoot, [
        'dev',
        '--ios',
        '--local',
        '--plan',
        '--json',
        '--tunnel',
      ]);

      expect(result.stderr).not.toContain('were not passed on');
      expect(JSON.parse(result.stdout).steps.at(-1).argv).toEqual([
        'expo',
        'start',
        '--dev-client',
        '--tunnel',
        ...PORT_ARGS,
      ]);
    });
  });

  describe('dev-client-fresh-app — a rebuild after the native surface changed', () => {
    it('records the built fingerprint, keeping the other platform', async () => {
      const projectRoot = await setupAsync('dev-client-fresh-app');
      const result = await executeAgentCliAsync(projectRoot, ['dev', '--ios', '--local'], {
        env: { STUB_FINGERPRINT_HASH: CHANGED_HASH },
      });

      expect(result.exitCode).toBe(0);
      expect(invocationArgs(projectRoot)).toEqual([
        ['prebuild', '--platform', 'ios'],
        ['run:ios', '--no-bundler'],
        ['start', '--dev-client', ...PORT_ARGS],
      ]);
      // The built platform gets the v2 record with sources (llp/0011 §The record has to hold the
      // sources). The other keeps its meaning: a bare hash string reads as `sources: null`.
      expect(readLastBuildFile(projectRoot)).toEqual({
        ios: { hash: CHANGED_HASH, sources: [] },
        android: { hash: RECORDED_HASH, sources: null },
      });
    });

    // @ref llp/0004-smart-start-and-project-state.rfc.md §Decision table
    // The build step runs without a bundler, so a launch failure after the install does not stop
    // the run: the dev-server step opens the app, and the next plan does not build again.
    it('records the build when the launch after it failed, and goes on to serve', async () => {
      const projectRoot = await setupAsync('dev-client-fresh-app');
      const env = { STUB_FINGERPRINT_HASH: CHANGED_HASH, STUB_EXPO_RUN_LAUNCH_FAILS: '1' };

      const built = await executeAgentCliAsync(projectRoot, ['dev', '--ios', '--local'], {
        env,
        reject: false,
      });

      expect(built.exitCode, built.all).toBe(0);
      expect(invocationArgs(projectRoot)).toEqual([
        ['prebuild', '--platform', 'ios'],
        ['run:ios', '--no-bundler'],
        ['start', '--dev-client', ...PORT_ARGS],
      ]);
      expect(readLastBuildFile(projectRoot)).toMatchObject({
        ios: { hash: CHANGED_HASH },
      });
      expect(built.stderr).toContain('most likely the launch');

      const next = await executeAgentCliAsync(projectRoot, ['dev', '--plan', '--ios', '--json'], {
        env,
      });
      expect(next.exitCode).toBe(0);
      expect(JSON.parse(next.stdout).steps.map((step: { argv: string[] }) => step.argv)).toEqual([
        ['expo', 'start', '--dev-client', ...PORT_ARGS],
      ]);
    });

    // @ref llp/0004-smart-start-and-project-state.rfc.md §Risks — Risk 9. An app without
    // `expo-dev-client` builds and serves in one step, so a launch failure ends the run. The app is
    // on the device by then, so the build is recorded and the failure says so.
    it('records the build of a serving run step whose launch failed, and says so', async () => {
      const projectRoot = await setupServingBuildAsync();

      const result = await executeAgentCliAsync(projectRoot, ['dev', '--ios', '--local'], {
        env: { STUB_FINGERPRINT_HASH: CHANGED_HASH, STUB_EXPO_RUN_LAUNCH_FAILS: '1' },
        reject: false,
      });

      expect(result.exitCode, result.all).toBe(1);
      expect(invocationArgs(projectRoot)).toEqual([['run:ios', ...PORT_ARGS]]);
      expect(readLastBuildFile(projectRoot)).toMatchObject({ ios: { hash: CHANGED_HASH } });
      expect(result.stderr).toContain(
        'the app it built is installed on the device, so that build is recorded'
      );
      // The build did not fail, so its log is not where the answer is.
      expect(result.stderr).not.toContain('inspect:build-log');
    });

    // @ref llp/0004-smart-start-and-project-state.rfc.md §Decision table — the Expo CLI prints
    // `› Installing` before it installs, and it ends with exit 0 on a signal, so neither the text
    // nor the exit code is an install.
    it.each(['ios', 'android'] as const)(
      'stops when the %s install fails after its text, and the next plan builds again',
      async (platform) => {
        const projectRoot = await setupAsync('dev-client-fresh-app');
        const env = { STUB_FINGERPRINT_HASH: CHANGED_HASH, STUB_EXPO_INSTALL_FAILS: '1' };

        const result = await executeAgentCliAsync(
          projectRoot,
          ['dev', `--${platform}`, '--local'],
          {
            env,
            reject: false,
          }
        );

        expect(result.exitCode, result.all).toBe(1);
        expect(result.stdout).toContain('› Installing');
        expect(result.stderr).toContain('simctl install exited with non-zero code: 1');
        expect(invocationArgs(projectRoot)).toEqual([
          ['prebuild', '--platform', platform],
          [`run:${platform}`, '--no-bundler'],
        ]);
        await expectBuildStillNeededAsync(projectRoot, platform);
      }
    );

    it.each([
      ['a build before a dev server', () => setupAsync('dev-client-fresh-app'), '--no-bundler'],
      ['a build that also serves', setupServingBuildAsync, '--port'],
    ])('stops when %s is stopped before the install', async (_case, setupProjectAsync, flag) => {
      const projectRoot = await setupProjectAsync();
      const child = spawnAgentCli(projectRoot, ['dev', '--ios', '--local'], {
        env: {
          STUB_FINGERPRINT_HASH: CHANGED_HASH,
          STUB_EXPO_LISTEN: '1',
          STUB_EXPO_DELAY_MS: '60000',
          STUB_EXPO_BUILD_GATE: path.join(projectRoot, '.never'),
        },
      });
      const output = collectOutput(child);
      const ended = waitForExitAsync(child, output);
      const build = () => readStubExpoInvocations(projectRoot).find(({ args }) => args[1] === flag);
      try {
        expect(await waitForAsync(() => build() != null, 30_000), output.all).toBe(true);
        // The signal can come before the stub installed its handler; both ends are "exit 0" here.
        // Windows has no signals: the process ends with exit 1, as a failed build does.
        process.kill(build()!.pid, 'SIGTERM');
        const result = await ended;

        expect(result.exitCode, result.all).toBe(1);
        expect(result.stderr).toContain(
          process.platform === 'win32' ? 'exited 1' : 'ended before it installed the app'
        );
        expect(startInvocations(projectRoot)).toEqual([]);
        await expectBuildStillNeededAsync(projectRoot, 'ios');
      } finally {
        await killAsync(child);
      }
    });

    it('records the build of a serving run step while its dev server runs', async () => {
      const projectRoot = await setupServingBuildAsync();
      const child = spawnAgentCli(projectRoot, ['dev', '--ios', '--local'], {
        env: {
          STUB_FINGERPRINT_HASH: CHANGED_HASH,
          STUB_EXPO_LISTEN: '1',
          STUB_EXPO_DELAY_MS: '60000',
        },
      });
      const output = collectOutput(child);
      try {
        expect(await waitForLockPhaseAsync(projectRoot, 'serving', 30_000)).toMatchObject({
          phase: 'serving',
        });
        const recorded = () =>
          (readLastBuildFile(projectRoot) as { ios: { hash?: string } }).ios.hash === CHANGED_HASH;
        expect(await waitForAsync(recorded, 10_000), output.all).toBe(true);
      } finally {
        await killAsync(child);
      }
    });

    // `@expo/cli` 57 sends no install event, so its text and its exit code are all there is.
    it.each([
      ['records', { STUB_EXPO_RUN_LAUNCH_FAILS: '1' }, 0, CHANGED_HASH],
      ['records nothing for', { STUB_EXPO_EXIT_CODE: '1' }, 1, RECORDED_HASH],
    ])('%s a build of an Expo CLI without install events', async (_case, knob, exitCode, hash) => {
      const projectRoot = await setupAsync('dev-client-fresh-app');
      await fs.promises.mkdir(path.join(projectRoot, 'ios'), { recursive: true });
      await fs.promises.writeFile(path.join(projectRoot, 'ios', 'Podfile'), '');

      const result = await executeAgentCliAsync(projectRoot, ['dev', '--ios', '--local'], {
        env: { STUB_FINGERPRINT_HASH: CHANGED_HASH, STUB_EXPO_NO_EVENTS: '1', ...knob },
        reject: false,
      });

      expect(result.exitCode, result.all).toBe(exitCode);
      const { ios } = readLastBuildFile(projectRoot) as { ios: { hash: string } | string };
      expect(typeof ios === 'string' ? ios : ios.hash).toBe(hash);
    });

    // `Build Succeeded` alone records nothing. A checked-in `ios/` makes `run:ios` the first step.
    it('records no build for a step that failed before it installed anything', async () => {
      const projectRoot = await setupAsync('dev-client-fresh-app');
      await fs.promises.mkdir(path.join(projectRoot, 'ios'), { recursive: true });
      await fs.promises.writeFile(path.join(projectRoot, 'ios', 'Podfile'), '');

      const result = await executeAgentCliAsync(projectRoot, ['dev', '--ios', '--local'], {
        env: {
          STUB_FINGERPRINT_HASH: CHANGED_HASH,
          STUB_EXPO_EXIT_CODE: '1',
          STUB_EXPO_STDERR: '› Build Succeeded\nerror: code signing',
        },
        reject: false,
      });

      expect(result.exitCode).toBe(1);
      expect(invocationArgs(projectRoot)).toEqual([['run:ios', '--no-bundler']]);
      expect(readLastBuildFile(projectRoot)).toEqual({
        ios: RECORDED_HASH,
        android: RECORDED_HASH,
      });
    });

    // @ref llp/0023-fingerprint-caching.rfc.md §What invalidates an answer — a prebuild creates
    // `ios/`, which no pinned file of the cache stamps, so the cache goes after every step that ran.
    it.each([
      ['forgets the fingerprint cache after its steps ran', '0', false],
      ['keeps the fingerprint cache when a step failed', '3', true],
    ])('%s', async (_case, exitCode, kept) => {
      const projectRoot = await setupAsync('dev-client-fresh-app');
      await executeAgentCliAsync(projectRoot, ['dev', '--ios', '--local'], {
        env: { STUB_FINGERPRINT_HASH: CHANGED_HASH, STUB_EXPO_EXIT_CODE: exitCode },
        reject: false,
      });

      expect(fs.existsSync(path.join(projectRoot, '.expo', 'agent-cli-fingerprint.json'))).toBe(
        kept
      );
    });

    // @ref llp/0023-fingerprint-caching.rfc.md — a cache hit and a measurement print the same
    // hash, so the stub's spawn count is the proof.
    it.each([
      ['reads the fingerprint cache that the plan before it wrote', [], 0],
      [
        'measures the fingerprint again under --no-fingerprint-cache',
        ['--no-fingerprint-cache'],
        1,
      ],
    ])('%s', async (_case, flags, spawns) => {
      const projectRoot = await setupAsync('dev-client-fresh-app');
      const plan = ['dev', '--plan', '--ios', '--local', '--json'];
      await executeAgentCliAsync(projectRoot, plan);
      expect(readStubFingerprintInvocations(projectRoot)).toHaveLength(1);
      clearStubFingerprintInvocations(projectRoot);

      await executeAgentCliAsync(projectRoot, [...plan, ...flags]);

      expect(readStubFingerprintInvocations(projectRoot)).toHaveLength(spawns);
    });

    it('runs only the dev server when the recorded build still matches', async () => {
      const projectRoot = await setupAsync('dev-client-fresh-app');
      const result = await executeAgentCliAsync(projectRoot, ['dev', '--ios', '--local']);

      expect(result.exitCode).toBe(0);
      // No platform flag: the open is this command's own act (llp/0026).
      expect(invocationArgs(projectRoot)).toEqual([['start', '--dev-client', ...PORT_ARGS]]);
      expect(readLastBuildFile(projectRoot)).toEqual({
        ios: RECORDED_HASH,
        android: RECORDED_HASH,
      });
    });
  });

  // @ref llp/0004-smart-start-and-project-state.rfc.md §A stale build is two questions
  //
  // The stub fingerprint hashes the app config, eas.json and package.json here and emits a source
  // per file and per dependency, so the whole chain runs through the published bundle: build,
  // record with sources, edit, re-fingerprint, diff, classify, plan.
  describe('the plan after the project changes', () => {
    const HASH_FROM_PROJECT = { STUB_FINGERPRINT_HASH_FROM_PROJECT: '1' };
    const SERVE = [['expo', 'start', '--dev-client', ...PORT_ARGS]];
    const BUILD = [['expo', 'run:ios', '--no-bundler'], ...SERVE];
    const PREBUILD_AND_BUILD = [['expo', 'prebuild', '--platform', 'ios'], ...BUILD];

    const editAppConfig = (projectRoot: string, edit: (expo: any) => void) =>
      editJsonAsync(path.join(projectRoot, 'app.json'), (config) => edit(config.expo));
    const editDependencies = (
      projectRoot: string,
      edit: (dependencies: Record<string, string>) => Record<string, string>
    ) =>
      editJsonAsync(path.join(projectRoot, 'package.json'), (json) => {
        json.dependencies = edit(json.dependencies);
      });
    const changeBundleIdentifier = (projectRoot: string) =>
      editAppConfig(projectRoot, (expo) => {
        expo.ios = { ...expo.ios, bundleIdentifier: 'com.example.changed' };
      });
    const installObserve = (projectRoot: string) =>
      installStubPackageAsync(projectRoot, 'expo-observe', '~57.0.19');

    it.each<[string, (projectRoot: string) => Promise<void>, string | null, unknown[]]>([
      ['starts the dev server and nothing else while nothing changed', async () => {}, null, SERVE],
      [
        'prebuilds and builds again after the app config changed, because the project is CNG',
        changeBundleIdentifier,
        null,
        PREBUILD_AND_BUILD,
      ],
      [
        'starts only the dev server when a JS file changed',
        (projectRoot) =>
          fs.promises.writeFile(
            path.join(projectRoot, 'index.js'),
            'console.log("edited: the fingerprint does not read JS");\n'
          ),
        'dev-client-fresh',
        SERVE,
      ],
      [
        'builds without prebuilding when only eas.json changed',
        (projectRoot) =>
          fs.promises.writeFile(
            path.join(projectRoot, 'eas.json'),
            JSON.stringify({ build: { development: { developmentClient: true } } }, null, 2)
          ),
        'dev-client-rebuild',
        BUILD,
      ],
      // @ref ../../src/impact/classify §sourceNeedsPrebuild. `expo-observe` ships no config plugin
      // [observed — 57.0.19, 2026-09-07], so a prebuild would write nothing different.
      [
        'builds without prebuilding after a native module was installed',
        installObserve,
        'dev-client-rebuild',
        BUILD,
      ],
      [
        'builds without prebuilding after a native module was removed',
        (projectRoot) =>
          editDependencies(projectRoot, ({ 'expo-camera': _removed, ...rest }) => rest),
        'dev-client-rebuild',
        BUILD,
      ],
      // The prebuild template travels with the SDK, so moved versions change the native project.
      [
        'prebuilds after the installed versions moved, which is what an SDK upgrade looks like',
        (projectRoot) =>
          editDependencies(projectRoot, (dependencies) =>
            Object.fromEntries(Object.keys(dependencies).map((name) => [name, '99.0.0']))
          ),
        'dev-client-stale',
        PREBUILD_AND_BUILD,
      ],
      // @ref ../../src/impact/classify §TEMPLATE_PACKAGES
      [
        'prebuilds after the expo package itself was upgraded',
        (projectRoot) =>
          editDependencies(projectRoot, (dependencies) => ({ ...dependencies, expo: '55.0.0' })),
        null,
        PREBUILD_AND_BUILD,
      ],
      // A package that needs generated code is named in the app config, which demands a prebuild.
      [
        'prebuilds when the installed module came with an app config change',
        async (projectRoot) => {
          await installObserve(projectRoot);
          await editAppConfig(projectRoot, (expo) => {
            expo.plugins = ['expo-observe'];
          });
        },
        null,
        PREBUILD_AND_BUILD,
      ],
      [
        'builds without a prebuild on a bare project, whose native directories are checked in',
        async (projectRoot) => {
          await fs.promises.mkdir(path.join(projectRoot, 'ios'), { recursive: true });
          await fs.promises.writeFile(
            path.join(projectRoot, 'ios', 'Podfile'),
            "platform :ios, '15.1'\n"
          );
          await changeBundleIdentifier(projectRoot);
        },
        null,
        BUILD,
      ],
    ])('%s', async (_case, edit, rule, steps) => {
      const projectRoot = await setupAsync('dev-client-fresh-app');
      const built = await executeAgentCliAsync(projectRoot, ['dev', '--ios', '--local'], {
        env: HASH_FROM_PROJECT,
      });
      expect(built.exitCode).toBe(0);

      await edit(projectRoot);

      // `--local` pins the backend, so a CI box with no Xcode does not route the rebuild to EAS.
      const result = await executeAgentCliAsync(
        projectRoot,
        ['dev', '--plan', '--ios', '--local', '--json'],
        { env: HASH_FROM_PROJECT }
      );
      expect(result.exitCode).toBe(0);
      const plan = JSON.parse(result.stdout);
      if (rule) {
        expect(plan.rule).toBe(rule);
      }
      expect(plan.steps.map((step: { argv: string[] }) => step.argv)).toEqual(steps);
    });
  });

  // @ref llp/0010-agent-conventions.rfc.md §The `--json` error envelope, §Needs-human protocol
  describe('a run with no terminal', () => {
    // @ref llp/0012-build-explain.rfc.md §What ships — `dev-client-fresh-app` builds in a step of
    // its own; `bare-app` has no expo-dev-client, so its `run:<platform>` is the dev-server step.
    it.each([
      { platform: 'ios', fixture: 'dev-client-fresh-app' },
      { platform: 'android', fixture: 'dev-client-fresh-app' },
      { platform: 'ios', fixture: 'bare-app' },
      { platform: 'android', fixture: 'bare-app' },
    ] as const)(
      'keeps the log of a failed $platform build in $fixture for inspect:build-log --last',
      async ({ platform, fixture }) => {
        const projectRoot = await setupAsync(fixture);
        const nativeDir = path.join(projectRoot, platform);
        await fs.promises.mkdir(nativeDir, { recursive: true });
        await fs.promises.writeFile(
          path.join(nativeDir, platform === 'ios' ? 'Podfile' : 'build.gradle'),
          ''
        );
        const logPath = path.join(projectRoot, '.expo', 'dev', 'logs', `build-${platform}.log`);
        await fs.promises.mkdir(path.dirname(logPath), { recursive: true });
        await fs.promises.writeFile(logPath, 'an older build\n');

        const result = await executeAgentCliAsync(
          projectRoot,
          ['dev', `--${platform}`, '--local', '--json'],
          {
            env: {
              STUB_FINGERPRINT_HASH: CHANGED_HASH,
              STUB_EXPO_EXIT_CODE: '1',
              STUB_EXPO_STDOUT: '› Compiling the app',
              STUB_EXPO_STDERR: 'error: no such module',
            },
            reject: false,
          }
        );

        expect(result.exitCode, result.all).toBe(1);
        expect(invocationArgs(projectRoot).map((args) => args[0])).toEqual([`run:${platform}`]);
        const { error } = JSON.parse(result.stdout);
        expect(error).toMatchObject({
          code: 'PLAN_STEP_FAILED',
          suggestedCommand: `npx @expo/agent-cli inspect:build-log --${platform} --last`,
        });
        const log = fs.readFileSync(logPath, 'utf8');
        expect(log).not.toContain('an older build');
        expect(log).toContain('› Compiling the app');
        expect(log).toContain('error: no such module');

        const explained = await executeAgentCliAsync(projectRoot, [
          'inspect:build-log',
          `--${platform}`,
          '--last',
          '--json',
        ]);
        expect(JSON.parse(explained.stdout).errorLines).toContainEqual(
          expect.objectContaining({ text: 'error: no such module' })
        );
      }
    );

    it.each(['bare-app', 'dev-client-fresh-app'] as const)(
      'omits the --last hint when the failed build log cannot be saved in %s',
      async (fixture) => {
        const projectRoot = await setupAsync(fixture);
        const nativeDir = path.join(projectRoot, 'ios');
        await fs.promises.mkdir(nativeDir, { recursive: true });
        await fs.promises.writeFile(path.join(nativeDir, 'Podfile'), '');
        await fs.promises.mkdir(path.join(projectRoot, '.expo', 'dev', 'logs', 'build-ios.log'), {
          recursive: true,
        });

        const result = await executeAgentCliAsync(
          projectRoot,
          ['dev', '--ios', '--local', '--json'],
          {
            env: {
              STUB_FINGERPRINT_HASH: CHANGED_HASH,
              STUB_EXPO_EXIT_CODE: '1',
              STUB_EXPO_STDERR: 'error: no such module',
            },
            reject: false,
          }
        );

        expect(result.exitCode, result.all).toBe(1);
        expect(invocationArgs(projectRoot).map((args) => args[0])).toEqual(['run:ios']);
        const { error } = JSON.parse(result.stdout);
        expect(error.code).toBe('PLAN_STEP_FAILED');
        expect(error.suggestedCommand).toContain('run:ios');
        expect(error.message).not.toContain('--last');
      }
    );

    /** The Expo CLI's non-interactive stop on a question only a person can answer. */
    const NEEDS_INPUT =
      "Input is required, but 'npx expo' is in non-interactive mode.\nRequired input:\n> Which development build would you like to use?";

    it('prints exactly one JSON object, with no subprocess output after it', async () => {
      const projectRoot = await setupAsync('go-app');

      const result = await executeAgentCliAsync(projectRoot, ['dev', '--ios', '--json']);

      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ target: 'expo-go', rule: 'expo-go' });
      expect(result.stdout).not.toContain('stub_expo_start');
    });

    it('exits 7 with the handoff when the Expo CLI needs an answer, in --json and in human mode', async () => {
      const projectRoot = await setupAsync('go-app');
      const eventsFile = path.join(projectRoot, 'events.jsonl');
      const env = { STUB_EXPO_EXIT_CODE: '1', STUB_EXPO_STDERR: NEEDS_INPUT };

      const result = await executeAgentCliAsync(projectRoot, ['dev', '--ios', '--json'], {
        env: { ...env, LOG_EVENTS: eventsFile },
        reject: false,
      });

      expect(result.exitCode).toBe(7);
      expect(result.stderr).toContain('Needs a human   expo-prompt');
      expect(result.stderr).toContain('run the command above in a terminal once and answer it');
      expect(JSON.parse(result.stdout).error).toMatchObject({
        code: 'EXPO_NEEDS_INPUT',
        needsHuman: { scenario: 'expo-prompt' },
      });
      expect(readEvents(eventsFile).find((entry) => entry._e === 'cli:needs_human')).toMatchObject({
        scenario: 'expo-prompt',
      });

      const human = await executeAgentCliAsync(projectRoot, ['dev', '--ios'], {
        env,
        reject: false,
      });

      expect(human.exitCode).toBe(7);
      expect(human.stderr).toContain('Needs a human   expo-prompt');
      // The tool's own output still reaches the terminal as it arrives.
      expect(human.stdout).toContain('stub_expo_start');
    });

    // `expo start --ios` drives Simulator.app through AppleScript, and a Mac with no Automation
    // grant ends the whole process with Node's 7, dev server included.
    it('exits 7 with the Automation handoff when macOS refused the Expo CLI', async () => {
      const projectRoot = await setupAsync('go-app');

      const result = await executeAgentCliAsync(projectRoot, ['dev', '--ios', '--json'], {
        env: {
          STUB_EXPO_EXIT_CODE: '7',
          STUB_EXPO_STDERR:
            'Error: osascript -e tell app "System Events" to count processes whose name is "Simulator" exited with non-zero code: 1',
        },
        reject: false,
      });

      expect(result.exitCode).toBe(7);
      const { error } = JSON.parse(result.stdout);
      expect(error).toMatchObject({
        code: 'MACOS_AUTOMATION_REQUIRED',
        needsHuman: { scenario: 'macos-automation', detectedBy: 'exit-signature' },
      });
      expect(error.message).toContain('nothing is listening for this project now');
      expect(error.message).toContain('npx @expo/agent-cli dev --ios --detach');
      expect(error.message).toContain('simctl openurl');
    });

    // @ref llp/0004-smart-start-and-project-state.rfc.md §A busy port — the pre-resolved port is a
    // hint, the retry is the guarantee.
    it.each([
      [
        'starts on a free port it picks when the port is busy and none was named',
        8180,
        'STUB_EXPO_PORT_BUSY',
      ],
      [
        'retries on the next free port when Metro could not bind the port it was given',
        8290,
        'STUB_EXPO_EADDRINUSE_PORT',
      ],
    ])('%s', async (_case, port, stubVar) => {
      const projectRoot = await setupAsync('go-app');

      const result = await executeAgentCliAsync(projectRoot, ['dev', '--ios', '--json'], {
        env: { RCT_METRO_PORT: String(port), [stubVar]: String(port) },
        reject: false,
      });

      expect(result.exitCode, result.all).toBe(0);
      expect(result.stderr).toContain(`Port ${port} was taken before the dev server bound it`);
      const starts = startInvocations(projectRoot);
      expect(starts).toHaveLength(2);
      expect(starts[0]!.args).toEqual(['start', '--go', '--port', String(port)]);
      expect(starts[1]!.args.slice(0, 3)).toEqual(['start', '--go', '--port']);
      expect(starts[1]!.args.filter((arg) => arg === '--port')).toHaveLength(1);
      const picked = Number(starts[1]!.args.at(-1));
      expect(picked).toBeGreaterThan(port);
      const report = JSON.parse(result.stdout);
      expect(report).toMatchObject({ target: 'expo-go' });
      expect(report.devServerPort).toEqual({ port: picked, movedFrom: port, state: 'picked' });
      expect(report.steps.at(-1).argv).toEqual(['expo', ...starts[1]!.args]);
    });

    // The suggestion is the caller's own command with a free port: an `--eas` run told to run
    // without `--eas` would plan a different build.
    it("fails the plan when the retry lost its port too, and suggests the caller's own command", async () => {
      const projectRoot = await setupAsync('go-app');

      const result = await executeAgentCliAsync(
        projectRoot,
        ['dev', '--ios', '--clear', '--tunnel', '--json', '--', '--max-workers', '2'],
        {
          env: {
            RCT_METRO_PORT: '8180',
            STUB_EXPO_PORT_BUSY: '8180',
            STUB_EXPO_EADDRINUSE_PORT: '8181',
          },
          reject: false,
        }
      );

      expect(result.exitCode, result.all).toBe(20);
      const { error } = JSON.parse(result.stdout);
      expect(error).toMatchObject({ code: 'PORT_TAKEN_AFTER_RETRY', needsHuman: null });
      expect(error.message).toContain('exited 1');
      expect(error.message).toContain('asked for port 8180');
      expect(error.message).toContain('moved it to port 8181');
      expect(error.suggestedCommand).toMatch(
        / dev --ios --clear --tunnel --json --port \d+ --detach --wait-ready -- --max-workers 2$/
      );
      const starts = startInvocations(projectRoot);
      expect(starts.map(({ args }) => args.at(-1))).toEqual(['2', '2']);
      expect(starts[1]!.args).toContain('8181');
    });

    it.each(['ios', 'android'])(
      'reports a readable log when the port becomes busy during run:%s',
      async (platform) => {
        const projectRoot = await setupAsync('bare-app');
        const port = String(await freePortAsync());
        const result = await executeAgentCliAsync(
          projectRoot,
          ['dev', `--${platform}`, '--local', '--detach', '--wait-ready', '--port', port, '--json'],
          { env: { STUB_EXPO_BUILD_DELAY_MS: '2000', STUB_EXPO_PORT_BUSY: port }, reject: false }
        );
        const { error } = JSON.parse(result.stdout);
        expect(error.code, result.all).toBe('PORT_IN_USE');
        const log = /^Log: (.+)$/m.exec(error.message)?.[1];
        expect(log).toBeDefined();
        expect(fs.readFileSync(log!, 'utf8')).toContain(`Port "${port}" became busy`);
      }
    );

    it.each([
      [
        'wait-ready on a plan',
        ['--ios', '--eas', '--plan', '--port', '8180', '--wait-ready'],
        1,
        'BAD_ARGS',
        / dev --ios --eas --plan --port 8180 --json$/,
        0,
      ],
      [
        'missing detach',
        ['--ios', '--eas', '--port', '8180', '--wait-ready'],
        1,
        'BAD_ARGS',
        / dev --ios --eas --port 8180 --wait-ready --json --detach$/,
        0,
      ],
      [
        'named port in foreground',
        ['-i', '--local', '--port=8180'],
        20,
        'PORT_IN_USE',
        / dev --ios --local --json --port (?!8180\b)\d+$/,
        1,
      ],
      [
        'named port in background',
        ['--android', '--local', '-p', '8180', '--detach', '--wait-ready'],
        20,
        'PORT_IN_USE',
        / dev --android --local --detach --wait-ready --json --port (?!8180\b)\d+$/,
        1,
      ],
    ])(
      'suggests a retry for %s with the caller’s other options',
      async (_case, flags, exitCode, code, retry, starts) => {
        const projectRoot = await setupAsync('go-app');

        const result = await executeAgentCliAsync(projectRoot, ['dev', ...flags, '--json'], {
          env: { STUB_EXPO_PORT_BUSY: '8180' },
          reject: false,
        });

        expect(result.exitCode, result.all).toBe(exitCode);
        const { error } = JSON.parse(result.stdout);
        expect(error).toMatchObject({
          code,
          needsHuman: null,
          suggestedCommand: expect.stringMatching(retry),
        });
        expect(error.message).toContain(error.suggestedCommand);
        expect(result.stderr).toContain(`Try: ${error.suggestedCommand}`);
        expect(startInvocations(projectRoot)).toHaveLength(starts);
      }
    );

    // @ref llp/0010-agent-conventions.rfc.md §Exit codes
    it('reports a failed step as a failure, and names no dev server', async () => {
      const projectRoot = await setupAsync('go-app');

      const env = { STUB_EXPO_EXIT_CODE: '9', STUB_EXPO_STDERR: 'stub step detail' };
      const result = await executeAgentCliAsync(projectRoot, ['dev', '--ios', '--json'], {
        env,
        reject: false,
      });

      expect(result.exitCode).toBe(9);
      const payload = JSON.parse(result.stdout);
      expect(payload).toMatchObject({
        error: { code: 'PLAN_STEP_FAILED', needsHuman: null },
      });
      expect(payload.steps).toBeUndefined();
      expect(payload.followups).toBeUndefined();
      expect(result.stdout).not.toContain('exp://');
      // Captured output is quoted under --json only; in human mode it already showed.
      expect(payload.error.message).toMatch(/What the tool printed:\n(.*\n)*stub step detail/);
      const human = await executeAgentCliAsync(projectRoot, ['dev', '--ios'], {
        env,
        reject: false,
      });
      expect(human.exitCode).toBe(9);
      expect(human.stderr).not.toContain('What the tool printed');
    });
  });

  // @ref llp/0010-agent-conventions.rfc.md §The `--json` error envelope
  describe('an option neither CLI has', () => {
    // The harness sets AGENT_CLI_NO_DEVICE=1, so the `--ios --device` row is the devices-off refusal.
    it.each([
      ['refuses an unknown option', ['--json', '--bogus'], '--bogus', 'dev --help'],
      [
        'refuses --device on a --web run, which binds no local device',
        ['--web', '--device', 'X', '--json'],
        '--web serves the app to a browser',
        'dev --web --json --detach --wait-ready',
      ],
      [
        'refuses --device on an --ios run with devices off, which binds no local device',
        ['--ios', '--device', 'X', '--json'],
        'AGENT_CLI_NO_DEVICE=1 turns every device off',
        'dev --ios --json --detach --wait-ready',
      ],
    ])(
      '%s, before anything runs, with the --json envelope',
      async (_case, flags, why, suggested) => {
        const projectRoot = await setupAsync('go-app');

        const result = await executeAgentCliAsync(projectRoot, ['dev', ...flags], {
          reject: false,
        });

        expect(result.exitCode).toBe(1);
        const { error } = JSON.parse(result.stdout);
        expect(error.code).toBe('BAD_ARGS');
        expect(error.message).toContain(why);
        expect(error.suggestedCommand).toBe(`npx @expo/agent-cli ${suggested}`);
        expect(invocationArgs(projectRoot)).toEqual([]);
      }
    );

    it('still accepts the options expo start owns', async () => {
      const projectRoot = await setupAsync('go-app');

      const result = await executeAgentCliAsync(
        projectRoot,
        ['dev', '--ios', '--json', '--go', '--offline', '--clear'],
        { reject: false }
      );

      expect(result.exitCode).toBe(0);
      const start = invocationArgs(projectRoot).find((args) => args[0] === 'start');
      expect(start).toEqual(expect.arrayContaining(['--offline', '--clear']));
    });
  });

  // @ref llp/0005-runtime-loop-tools.rfc.md §Where a device reaches the dev server
  //
  // `assertKnownDevFlags` is a list a flag has to be on, so a dropped `--tunnel` would turn a
  // working command into `unknown or unexpected option`. A tunnelled run names no LAN URL: the
  // device the flag is for is not on this network.
  describe('--tunnel', () => {
    it.each([
      ['forwards --tunnel to the expo start step', ['--tunnel', '--go'], ['--tunnel']],
      [
        'forwards --host tunnel too, which is the option --tunnel sets',
        ['--host', 'tunnel'],
        ['--host', 'tunnel'],
      ],
    ])('%s, and never names the LAN URL in the follow-ups', async (_case, flags, forwarded) => {
      const projectRoot = await setupAsync('go-app');

      const result = await executeAgentCliAsync(projectRoot, ['dev', '--ios', '--json', ...flags], {
        env: { STUB_EXPO_DEV_SERVER_PORT: '8081' },
      });

      expect(result.exitCode).toBe(0);
      // `--go` appears once: the plan's own step already carries it.
      expect(invocationArgs(projectRoot)).toEqual([['start', '--go', ...forwarded, ...PORT_ARGS]]);
      const followups = JSON.parse(result.stdout).followups as { id: string; command: string }[];
      expect(followups.some((followup) => followup.command.startsWith('exp://'))).toBe(false);
      expect(followups.map((followup) => followup.id)).toContain('real-device-tunnel');
    });
  });

  describe('--port', () => {
    it('forwards the port to the dev server and names it in the follow-ups', async () => {
      const projectRoot = await setupAsync('go-app');

      const result = await executeAgentCliAsync(
        projectRoot,
        ['dev', '--ios', '--json', '--port', '8124'],
        { env: { STUB_EXPO_DEV_SERVER_PORT: '8124' } }
      );

      expect(result.exitCode).toBe(0);
      expect(invocationArgs(projectRoot)).toEqual([['start', '--go', '--port', '8124']]);
      const followups = JSON.parse(result.stdout).followups as { command: string }[];
      expect(followups.some((followup) => followup.command.endsWith(':8124'))).toBe(true);
    });

    // @ref llp/0009-smart-followups.rfc.md §Examples per command — the web ladder: no
    // `runtime:errors` (no debugger attaches from a browser) and no `eas build:configure`.
    it('leads a web run with the site URL and the check that proves it compiles', async () => {
      const projectRoot = await setupAsync('go-app');

      const result = await executeAgentCliAsync(
        projectRoot,
        ['dev', '--json', '--web', '--port', '8124'],
        {
          env: { STUB_EXPO_DEV_SERVER_PORT: '8124' },
        }
      );

      expect(result.exitCode).toBe(0);
      const followups = JSON.parse(result.stdout).followups as { id: string; command: string }[];
      expect(followups.map((followup) => followup.id)).toEqual([
        'web-url',
        'web-smoke',
        'deploy-web',
      ]);
      expect(followups[0]!.command).toBe('http://localhost:8124');
      expect(result.stdout).not.toContain('eas build:configure');
      expect(invocationArgs(projectRoot)).toEqual([['start', '--web', '--port', '8124']]);
    });

    it('rejects a value that is not a port, before anything runs', async () => {
      const projectRoot = await setupAsync('go-app');

      const result = await executeAgentCliAsync(projectRoot, ['dev', '--port', 'abc'], {
        reject: false,
      });

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('--port must be a port number');
      expect(invocationArgs(projectRoot)).toEqual([]);
    });
  });

  describe('go-app — a plan of one step', () => {
    it.each([
      ['starts the dev server for Expo Go', [], true],
      [
        'prints no Suggested next section under --no-followups, and keeps the flag off expo',
        ['--no-followups'],
        false,
      ],
    ])('%s', async (_case, flags, followups) => {
      const projectRoot = await setupAsync('go-app');
      const result = await executeAgentCliAsync(projectRoot, ['dev', '--ios', ...flags]);

      expect(result.exitCode).toBe(0);
      expect(invocationArgs(projectRoot)).toEqual([['start', '--go', ...PORT_ARGS]]);
      expect(result.stdout).toContain('stub_expo_dev_server_ready');
      expect(result.stdout.includes('Suggested next:')).toBe(followups);
      // Only a detached child names its pid first.
      expect(result.all).not.toContain('Detached dev run');
    });

    // @ref llp/0004-smart-start-and-project-state.rfc.md §Dev-server lock — the dev-server step is
    // the wrapper `start` uses, so a `dev` run is findable exactly like a `start` run.
    it('publishes the dev server it started on the project lock', async () => {
      const projectRoot = await setupAsync('go-app');
      const child = spawnAgentCli(projectRoot, ['dev', '--ios'], {
        env: { STUB_EXPO_DELAY_MS: '30000', STUB_EXPO_DEV_SERVER_PORT: '8088' },
      });
      try {
        expect(await waitForDevLockAsync(projectRoot)).toMatchObject({
          url: 'http://127.0.0.1:8088',
          port: 8088,
          pid: child.pid,
        });
      } finally {
        await killAsync(child);
      }

      expect(await readDevLockAsync(projectRoot)).toBeNull();
    });
  });

  // @ref llp/0004-smart-start-and-project-state.rfc.md §A current build is not an installed app
  //
  // A matching fingerprint says nothing about where the build is, so the plan asks a device and
  // installs first when the answer is "not here". The one block in this tier that turns
  // `AGENT_CLI_NO_DEVICE` off. `adb`, `emulator` and `xcrun` are stubs, and `ANDROID_HOME` points
  // at a stub SDK (llp/0002 §Tier 0). The first case spawns and binds a stub emulator instance
  // (llp/0035 §Android boot); the others use the attached one.
  describe('dev-client-install — the build is current and the device has not got it', () => {
    const SERIAL = 'emulator-5554';
    const INSTALL_STEP = ['run:android', '--no-bundler', '--device', SERIAL];

    const roots: string[] = [];
    afterEach(async () => {
      for (const root of roots.splice(0)) {
        await killBoundEmulatorsAsync(expoHomeOf(root));
      }
    });

    /**
     * The fixture with an Android application id, so the probe has a name to look for, and a
     * device layer whose instance has not got the app (`pm path` exits 1).
     */
    async function setupInstallAsync({ spawn = false }: { spawn?: boolean } = {}): Promise<{
      projectRoot: string;
      env: Record<string, string>;
    }> {
      const projectRoot = await setupAsync('dev-client-fresh-app');
      await editJsonAsync(path.join(projectRoot, 'app.json'), (config) => {
        config.expo.android = { ...config.expo.android, package: APP_ID };
      });
      roots.push(projectRoot);
      const stubBin = path.join(projectRoot, '.stub-bin');
      await fs.promises.mkdir(stubBin, { recursive: true });
      const adb = await installStubAdbAsync(projectRoot, APP_ID, { attached: !spawn });
      await installStubEmulatorAsync(projectRoot);

      // No simulators, so the probe cannot reach the iOS devices of the host.
      const xcrunScript = path.join(stubBin, 'xcrun-stub.js');
      await fs.promises.writeFile(
        xcrunScript,
        [
          `const args = process.argv.slice(2);`,
          `if (args[1] === 'list') { process.stdout.write(JSON.stringify({ devices: {} })); }`,
          `process.exit(0);`,
        ].join('\n')
      );
      await installStubBinAsync(stubBin, 'xcrun', xcrunScript);

      // The install is planned only where Gradle could run it (@ref src/plan/resolveAsync), and
      // `JAVA_HOME` is what the probe asks first. `java -version` writes to stderr.
      const jdk = path.join(projectRoot, '.stub-jdk');
      const javaScript = path.join(stubBin, 'java-stub.js');
      await fs.promises.writeFile(
        javaScript,
        `process.stderr.write('openjdk version "17.0.11" 2026-04-16\\n');\nprocess.exit(0);\n`
      );
      await installStubBinAsync(path.join(jdk, 'bin'), 'java', javaScript);

      return {
        projectRoot,
        env: { ...adb.env, JAVA_HOME: jdk, AGENT_CLI_NO_DEVICE: '', STUB_ADB_INSTALLED: '0' },
      };
    }

    function emulatorCalls(projectRoot: string): string[][] {
      const file = path.join(projectRoot, '.emulator-calls.jsonl');
      return fs.existsSync(file)
        ? fs
            .readFileSync(file, 'utf8')
            .split(/\r?\n/)
            .filter(Boolean)
            .map((line) => JSON.parse(line))
        : [];
    }

    it('spawns a read-only instance, binds it, and installs the recorded build onto it before it serves', async () => {
      const { projectRoot, env } = await setupInstallAsync({ spawn: true });

      const result = await executeAgentCliAsync(projectRoot, ['dev', '--android', '--local'], {
        env,
      });

      expect(result.exitCode).toBe(0);
      // `--no-bundler` because the dev server is the next step, `--device` because the answer
      // that planned the install was about that instance.
      expect(invocationArgs(projectRoot)).toEqual([
        INSTALL_STEP,
        ['start', '--dev-client', ...PORT_ARGS],
      ]);
      // llp/0035 Decision 2: one read-only instance of the one AVD, on the first free port.
      expect(emulatorCalls(projectRoot)).toEqual([
        ['-list-avds'],
        ['-avd', EMULATOR_NAME, '-ports', '5554,5555', '-no-snapshot-save', '-read-only'],
      ]);
      const binding = readBindings(expoHomeOf(projectRoot), '-android-local-android.json')[
        fs.realpathSync.native(projectRoot)
      ];
      expect(binding.device).toMatchObject({
        serial: SERIAL,
        origin: {
          kind: 'spawned',
          avd: EMULATOR_NAME,
          port: 5554,
          emulatorPid: expect.any(Number),
        },
      });
      // The instance outlives the run: it is this worktree's device until it is let go of.
      expect(() => process.kill(binding.device.origin.emulatorPid, 0)).not.toThrow();
      // Nothing was compiled, so the record still names the build the plan was made from.
      expect(readLastBuildFile(projectRoot)).toMatchObject({
        android: { hash: RECORDED_HASH },
      });
    });

    // `expo run:*` installs and then launches, and the launch is what fails on a Mac without the
    // Automation grant. The dev server deep-links into the app itself, so the plan goes on.
    it('keeps going when the install put the app on the device and the launch failed', async () => {
      const { projectRoot, env } = await setupInstallAsync();

      const result = await executeAgentCliAsync(projectRoot, ['dev', '--android', '--local'], {
        env: { ...env, STUB_EXPO_RUN_LAUNCH_FAILS: '1' },
      });

      expect(result.exitCode).toBe(0);
      expect(result.all).toContain('most likely the launch');
      expect(invocationArgs(projectRoot)).toEqual([
        INSTALL_STEP,
        ['start', '--dev-client', ...PORT_ARGS],
      ]);
    });

    // `@expo/cli` 57 prints its install line before the install, and exits 0 when a signal stops it.
    it('records no build of an Expo CLI without install events, when the device does not have the app', async () => {
      const { projectRoot, env } = await setupInstallAsync();

      const result = await executeAgentCliAsync(projectRoot, ['dev', '--android', '--local'], {
        env: { ...env, STUB_FINGERPRINT_HASH: CHANGED_HASH, STUB_EXPO_NO_EVENTS: '1' },
        reject: false,
      });

      expect(result.exitCode, result.all).toBe(1);
      expect(result.stdout).toContain('› Installing');
      expect(result.stderr).toContain('ended before it installed the app');
      expect(readLastBuildFile(projectRoot)).toMatchObject({ android: RECORDED_HASH });
    });

    // @ref llp/0004-smart-start-and-project-state.rfc.md §A native change beside a running dev server
    it('names the restart that installs the app, when the device lost it beside the own server', async () => {
      const { projectRoot, env } = await setupInstallAsync();
      const port = await freePortAsync();
      await fs.promises.writeFile(
        path.join(projectRoot, '.expo', 'agent-cli-last-dev.json'),
        JSON.stringify({
          version: 1,
          platform: 'android',
          port,
          buildBackend: 'local',
          runTarget: null,
        })
      );
      const serving = { ...env, STUB_EXPO_LISTEN: '1', STUB_EXPO_DELAY_MS: '60000' };
      const server = spawnAgentCli(projectRoot, ['start', '--port', String(port)], {
        env: serving,
      });
      const dev = ['dev', '--android', '--local', '--json'];
      const restart = `npx @expo/agent-cli dev:stop && npx @expo/agent-cli dev --android --local`;
      try {
        expect(await waitForDevLockAsync(projectRoot)).toMatchObject({ port });

        const refused = await executeAgentCliAsync(projectRoot, dev, { env, reject: false });
        expect(refused.exitCode, refused.all).toBe(20);
        expect(JSON.parse(refused.stdout).error).toMatchObject({
          data: { rebuild: 'missing' },
          suggestedCommand: `${restart} --json --detach --wait-ready`,
        });

        const planned = await executeAgentCliAsync(projectRoot, [...dev, '--plan'], { env });
        const plan = JSON.parse(planned.stdout);
        expect(plan.steps.map((step: { id: string }) => step.id)).toEqual(['install', 'start']);
        expect(plan.followups).toEqual([
          expect.objectContaining({ command: `${restart} --json --detach --wait-ready` }),
        ]);

        const status = await executeAgentCliAsync(projectRoot, ['status', '--json'], { env });
        const { next } = JSON.parse(status.stdout);
        expect(next.command).toBe(`${restart} --port ${port} --detach --wait-ready`);
        expect(next.why).toContain('is not installed on the android device');

        for (const command of next.command.split(' && ')) {
          await executeAgentCliAsync(projectRoot, command.split(' ').slice(2), {
            env: { ...serving, AGENT_CLI_DEV_APP_WAIT_MS: '100' },
            reject: false,
          });
        }
        // `status` runs `expo whoami` and `expo config` too.
        const ran = invocationArgs(projectRoot).filter(([name]) => /^(run:|start)/.test(name!));
        expect(ran.slice(1)).toEqual([
          INSTALL_STEP,
          ['start', '--dev-client', '--port', String(port)],
        ]);
      } finally {
        await executeAgentCliAsync(projectRoot, ['dev:stop'], { env, reject: false });
        await killAsync(server);
      }
    });

    // @ref llp/0004-smart-start-and-project-state.rfc.md §Dev-server lock — the install step
    // serves nothing (`--no-bundler`), so the lock says `building` until the step that serves.
    it('says building on the lock while the install runs, and serving when it serves', async () => {
      const { projectRoot, env } = await setupInstallAsync();
      const child = spawnAgentCli(projectRoot, ['dev', '--android', '--local'], {
        env: {
          ...env,
          STUB_EXPO_BUILD_GATE: path.join(projectRoot, 'finish-build'),
          STUB_EXPO_DELAY_MS: '5000',
          STUB_EXPO_DEV_SERVER_PORT: '8097',
        },
      });

      try {
        // The step records itself before it waits for the gate.
        expect(
          await waitForAsync(
            () => invocationArgs(projectRoot).some((args) => args[0] === 'run:android'),
            30_000
          )
        ).toBe(true);
        expect(await readDevLockAsync(projectRoot)).toMatchObject({
          pid: child.pid,
          phase: 'building',
        });

        fs.writeFileSync(path.join(projectRoot, 'finish-build'), '');
        expect(await waitForLockPhaseAsync(projectRoot, 'serving', 30_000)).toMatchObject({
          phase: 'serving',
          url: 'http://127.0.0.1:8097',
          port: 8097,
          pid: child.pid,
        });
      } finally {
        await killAsync(child);
      }
    });

    it('reports a detached install plan as serving once the app is on the device', async () => {
      const { projectRoot, env } = await setupInstallAsync();

      const result = await executeAgentCliAsync(
        projectRoot,
        ['dev', '--android', '--local', '--detach', '--wait-ready', '--json'],
        {
          env: {
            ...env,
            STUB_EXPO_LISTEN: '1',
            // A `run:android` row that failed its launch, above a dev server that serves.
            STUB_EXPO_RUN_LAUNCH_FAILS: '1',
            STUB_EXPO_DELAY_MS: '20000',
            STUB_EXPO_DEV_SERVER_PORT: '8098',
            // The app on the bound emulator, which `--wait-ready` waits for.
            STUB_EXPO_TARGETS: JSON.stringify([
              runtimeTarget('emulator-app', {
                appId: APP_ID,
                deviceName: 'sdk_gphone64_arm64 - 15 - API 35',
              }),
            ]),
          },
          reject: false,
        }
      );

      try {
        expect(result.exitCode).toBe(0);
        expect(JSON.parse(result.stdout)).toMatchObject({ port: 8098, phase: 'serving' });
      } finally {
        await executeAgentCliAsync(projectRoot, ['dev:stop', '--json'], { reject: false });
      }
    });
  });

  // @ref llp/0035-one-device-per-worktree.rfc.md §How `dev` uses it
  //
  // Two worktrees share one stub `simctl` and one registry. Each `dev --ios` creates its own
  // simulator, binds it, boots it with `bootstatus -b`, and pins `run:ios` to it.
  describe.skipIf(process.platform !== 'darwin')('two worktrees, two simulators', () => {
    it('binds a simulator of its own to each worktree and builds onto it', async () => {
      const [first, second] = await Promise.all([
        setupAsync('dev-client-app'),
        setupAsync('dev-client-app'),
      ]);
      const { binDir, calls: readXcrun } = await installStubXcrunAsync(first!);
      const home = expoHomeOf(first);
      const env = {
        ...pathEnvVars(`${binDir}${path.delimiter}${hostPath()}`),
        __UNSAFE_EXPO_HOME_DIRECTORY: home,
        AGENT_CLI_NO_DEVICE: '0',
      };

      const results = await Promise.all(
        [first!, second!].map((root) =>
          executeAgentCliAsync(root, ['dev', '--ios', '--local'], { env })
        )
      );

      expect(results.map((result) => result.exitCode)).toEqual([0, 0]);
      const bindings = readBindings(home, '-ios-local-ios.json');
      const udids = [first!, second!].map(
        (root) => bindings[fs.realpathSync.native(root)]!.device.udid
      );
      expect(udids).toEqual(expect.arrayContaining(['E2E-CREATED-1', 'E2E-CREATED-2']));
      expect(new Set(udids).size).toBe(2);
      for (const [index, root] of [first!, second!].entries()) {
        expect(invocationArgs(root)).toEqual([
          ['prebuild', '--platform', 'ios'],
          ['run:ios', '--no-bundler', '--device', udids[index]],
          ['start', '--dev-client', ...PORT_ARGS],
        ]);
      }
      const booted = readXcrun()
        .filter((argv) => argv[1] === 'bootstatus')
        .map((argv) => argv[2]);
      expect(new Set(booted)).toEqual(new Set(udids));
      expect(readXcrun().every((argv) => argv[1] !== 'bootstatus' || argv.includes('-b'))).toBe(
        true
      );
      expect(readXcrun().some((argv) => argv[1] === 'boot')).toBe(false);
    });
  });

  // @ref llp/0035-one-device-per-worktree.rfc.md §Android boot
  //
  // Two worktrees share one stub `adb` and `emulator` and one registry. Each `dev --android`
  // spawns its own read-only instance of the one AVD on the next free even console port, binds
  // its serial and pid, and pins its build to that serial.
  describe('two worktrees, two emulator instances', () => {
    let home: string | null = null;
    afterEach(async () => {
      if (home) {
        await killBoundEmulatorsAsync(home);
        home = null;
      }
    });

    it('spawns an instance of its own for each worktree, on 5554 and 5556, and builds onto it', async () => {
      const [first, second] = await Promise.all([
        setupAsync('dev-client-app'),
        setupAsync('dev-client-app'),
      ]);
      const adb = await installStubAdbAsync(first!, APP_ID, { attached: false });
      await installStubEmulatorAsync(first!);
      home = expoHomeOf(first);
      const env = { ...adb.env, AGENT_CLI_NO_DEVICE: '0' };

      const eventsOf = (root: string) => path.join(root, 'events.jsonl');

      // @ref llp/0035-one-device-per-worktree.rfc.md §How `dev` uses it — `--plan` only inspects.
      const unbound = await executeAgentCliAsync(
        first!,
        ['dev', '--android', '--local', '--plan', '--json'],
        { env: { ...env, LOG_EVENTS: eventsOf(first!) } }
      );
      expect(JSON.parse(unbound.stdout).reasons).toContain(
        'The run will reuse or start an emulator instance for this worktree, and pin the build steps to it.'
      );
      expect(fs.existsSync(path.join(home, 'agent-cli', 'bindings'))).toBe(false);
      expect(startPlanEvents(eventsOf(first!)).map((event) => event.mode)).toEqual(['plan']);
      fs.rmSync(eventsOf(first!));

      const results = await Promise.all(
        [first!, second!].map((root) =>
          executeAgentCliAsync(root, ['dev', '--android', '--local'], {
            env: { ...env, LOG_EVENTS: eventsOf(root) },
          })
        )
      );

      expect(results.map((result) => result.exitCode)).toEqual([0, 0]);
      const bindings = readBindings(home, '-android-local-android.json');
      const ports = [first!, second!].map(
        (root) => bindings[fs.realpathSync.native(root)]!.device.origin.port
      );
      expect(ports).toEqual(expect.arrayContaining([5554, 5556]));
      for (const [index, root] of [first!, second!].entries()) {
        const pinned = ['run:android', '--no-bundler', '--device', `emulator-${ports[index]}`];
        expect(invocationArgs(root)).toEqual([
          ['prebuild', '--platform', 'android'],
          pinned,
          ['start', '--dev-client', ...PORT_ARGS],
        ]);
        // The plan the run announced is the pinned one, not the one from before the bind.
        const [announced, ...more] = startPlanEvents(eventsOf(root));
        expect(more).toEqual([]);
        expect(announced!.mode).toBe('smart');
        expect(announced!.steps.find((step) => step.id === 'run')!.argv).toEqual([
          'expo',
          ...pinned,
        ]);
      }

      // The own binding pins the plan whether its instance is up or still booting (`offline`).
      const serial = `emulator-${ports[0]}`;
      for (const state of [{}, { STUB_ADB_OFFLINE: serial }]) {
        const bound = await executeAgentCliAsync(
          first!,
          ['dev', '--android', '--local', '--plan', '--json'],
          { env: { ...env, ...state } }
        );
        const run = JSON.parse(bound.stdout).steps.find(
          (step: { id: string }) => step.id === 'run'
        );
        expect(run.argv).toEqual(['expo', 'run:android', '--no-bundler', '--device', serial]);
      }
      expect(Object.keys(readBindings(home, '-android-local-android.json'))).toHaveLength(2);
    });
  });
});
