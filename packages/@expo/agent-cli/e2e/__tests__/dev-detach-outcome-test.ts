// @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization
// @ref llp/0026-dev-owns-the-open.rfc.md §A failed open
//
// What `dev --detach` reports when its run does not reach a loaded app. The run says what it does
// on the lock, so the command that waits ends with the cause, and each command that it names works.
import fs from 'node:fs';
import path from 'node:path';

import { cleanUpDetachedAsync, detachEnv, easRunEnv } from '../detachUtils';
import { expoGoRuntimeTarget } from '../runtimeTargetFixtures';
import { installStubEasAsync, stubEasArgs, writeCloudSessionFileAsync } from '../stubEas';
import {
  executeAgentCliAsync,
  expoHomeOf,
  freePortAsync,
  killAsync,
  readStubExpoInvocations,
  setupFixtureAsync,
  spawnAgentCli,
  waitForDevLockAsync,
} from '../utils';
import {
  BOOTED_SIMULATOR,
  installStubDevicesAsync,
  installStubXcrunAsync,
  killBoundEmulatorsAsync,
  openRefusedPath,
} from './installedAppStubs';
import { installStubNpxAsync } from './smokeFixtures';

// `dev` binds an iOS simulator on macOS only.
const LOCAL_PLATFORMS = (['ios', 'android'] as const).filter(
  (platform) => platform !== 'ios' || process.platform === 'darwin'
);

let projectRoot: string;
beforeEach(async () => {
  projectRoot = await setupFixtureAsync('go-app');
});
afterEach(async () => {
  await cleanUpDetachedAsync(projectRoot);
  await killBoundEmulatorsAsync(expoHomeOf(projectRoot));
});

/** The stub tools of both platforms and no device, and a dev server that serves. */
async function setupLocalAsync(options?: Parameters<typeof installStubDevicesAsync>[1]) {
  const devices = await installStubDevicesAsync(projectRoot, options);
  // The run installs Expo Go on a device that has none, and `npx expo-go` downloads it.
  await installStubNpxAsync(projectRoot);
  const env: Record<string, string> = {
    ...detachEnv(projectRoot, await freePortAsync()),
    ...devices.env,
    STUB_EXPO_LISTEN: '1',
  };
  return { devices, env };
}

async function runJsonAsync(args: string[], env: Record<string, string>) {
  const result = await executeAgentCliAsync(projectRoot, [...args, '--json'], {
    env,
    reject: false,
  });
  return { ...result, report: JSON.parse(result.stdout) };
}

/** The arguments of a command that the CLI suggested, for the run of that command. */
function argsOf(command: string): string[] {
  expect(command).toMatch(/^npx @expo\/agent-cli /);
  return command.split(' ').slice(2);
}

/** A body that Metro answers for an import of a file that is not there, colors included. */
async function breakBundleAsync(): Promise<string> {
  const file = path.join(projectRoot, 'bundle-error.json');
  const message = [
    `Unable to resolve module ./missing from ${projectRoot}/App.js: `,
    '',
    'None of these files exist:',
    '  * missing(.ios.ts|.native.ts|.ts)',
    "\u001b[0m\u001b[31m\u001b[1m>\u001b[22m\u001b[39m\u001b[90m 3 |\u001b[39m import './missing';\u001b[0m",
  ].join('\n');
  await fs.promises.writeFile(
    file,
    JSON.stringify({
      originModulePath: `${projectRoot}/App.js`,
      targetModuleName: './missing',
      message,
      type: 'UnableToResolveError',
      errors: [{ description: message }],
    })
  );
  return file;
}

describe('dev --detach, when the run does not reach a loaded app', () => {
  it.each(LOCAL_PLATFORMS)(
    'ends with the error of an %s device that fails after the budget of the dev server',
    async (platform) => {
      const { env } = await setupLocalAsync({ bootFailsAfterMs: 2500 });

      const { exitCode, all, stderr, report } = await runJsonAsync(
        ['dev', `--${platform}`, '--local', '--detach'],
        { ...env, AGENT_CLI_DETACH_TIMEOUT_MS: '500' }
      );

      expect(exitCode, all).toBe(20);
      expect(report.error).toMatchObject({
        code: 'DEVICE_UNAVAILABLE',
        message: expect.stringMatching(/did not boot[\s\S]*\nHow: [\s\S]*\nLog: /),
        data: { reason: 'boot-failed' },
      });
      expect(stderr).toContain('The detached run gets its device ready.');
    }
  );

  it.each(LOCAL_PLATFORMS)(
    'dev:stop finds and stops an %s run that --timeout left before its dev server',
    async (platform) => {
      const { env } = await setupLocalAsync({ bootFailsAfterMs: 20_000 });

      const started = await runJsonAsync(
        ['dev', `--${platform}`, '--local', '--detach', '--wait-ready', '--timeout', '2s'],
        env
      );

      expect(started.exitCode, started.all).toBe(22);
      const { error } = started.report;
      expect(error.code).toBe('DEV_DETACH_STILL_PLANNING');
      expect(error.message).toContain('"npx @expo/agent-cli dev:stop" stops the run.');
      const status = await runJsonAsync(['status'], env);
      expect(status.report.devServer, status.all).toMatchObject({
        running: false,
        run: { phase: 'planning', pid: error.data.pid, url: null },
      });
      const stopped = await runJsonAsync(['dev:stop'], env);
      expect(stopped.exitCode, stopped.all).toBe(0);
      expect(stopped.report).toMatchObject({
        stopped: true,
        pid: error.data.pid,
        port: null,
        processStillRunning: false,
      });
      const commands = readStubExpoInvocations(projectRoot).map(({ args }) => args[0]);
      expect(commands).not.toContain('start');
    }
  );

  it.each(LOCAL_PLATFORMS)(
    '--wait-ready names the refused open of the %s app, and the command it names opens the app',
    async (platform) => {
      const { devices, env } = await setupLocalAsync();
      await fs.promises.writeFile(openRefusedPath(projectRoot), '');
      const startedAt = Date.now();

      const { exitCode, all, report } = await runJsonAsync(
        ['dev', `--${platform}`, '--local', '--detach', '--wait-ready'],
        env
      );

      expect(exitCode, all).toBe(20);
      expect(Date.now() - startedAt).toBeLessThan(30_000);
      expect(report.error).toMatchObject({
        code: 'DEV_APP_NOT_OPENED',
        message: expect.stringMatching(/was not opened on the \w+ device: [^\n]+[^.]\.\nWhy: /),
        suggestedCommand: `npx @expo/agent-cli navigate / --${platform}`,
      });

      const refused = devices.opens().length;
      await fs.promises.rm(openRefusedPath(projectRoot));
      // No app attaches to the stub dev server, so the open is all that the command can do here.
      const opened = await runJsonAsync(
        [...argsOf(report.error.suggestedCommand), '--no-wait-attach'],
        env
      );
      expect(opened.exitCode, opened.all).toBe(0);
      expect(devices.opens()).toHaveLength(refused + 1);
    }
  );

  it.each(LOCAL_PLATFORMS)(
    '--wait-ready finds the %s app that attaches some seconds after a refused open',
    async (platform) => {
      const { env } = await setupLocalAsync();
      // The name of the simulator places the app on it.
      await installStubXcrunAsync(projectRoot, { simulators: [BOOTED_SIMULATOR] });
      await fs.promises.writeFile(openRefusedPath(projectRoot), '');

      const { exitCode, all, report } = await runJsonAsync(
        ['dev', `--${platform}`, '--local', '--detach', '--wait-ready'],
        {
          ...env,
          STUB_EXPO_TARGETS: JSON.stringify([expoGoRuntimeTarget(platform)]),
          STUB_EXPO_TARGETS_DELAY_MS: '6000',
        }
      );

      expect(exitCode, all).toBe(0);
      expect(report.app).toMatchObject({ attached: true });
    }
  );

  it.each([...LOCAL_PLATFORMS, 'web'] as const)(
    '--wait-ready ends with the error of the bundler when the %s bundle does not compile',
    async (platform) => {
      const { env } = await setupLocalAsync();
      const startedAt = Date.now();

      const { exitCode, all, report } = await runJsonAsync(
        ['dev', `--${platform}`, '--local', '--detach', '--wait-ready'],
        {
          ...env,
          STUB_EXPO_BUNDLE_ERROR: await breakBundleAsync(),
          STUB_EXPO_WEB_PAGE: '<script src="/index.bundle?platform=web"></script>',
        }
      );

      expect(exitCode, all).toBe(20);
      expect(Date.now() - startedAt).toBeLessThan(30_000);
      expect(report.error).toMatchObject({
        code: 'DEV_BUNDLE_FAILED',
        message: expect.stringMatching(
          /BEGIN UNTRUSTED[\s\S]*Unable to resolve module \.\/missing from \S+App\.js[\s\S]*> 3 \| import '\.\/missing';/
        ),
        suggestedCommand: `npx @expo/agent-cli ${platform === 'web' ? 'smoke' : 'navigate /'} --${platform}`,
        data: { type: 'UnableToResolveError', platform },
      });
    }
  );

  describe('--wait-ready on a web page whose bundle still compiles', () => {
    const waitReady = ['dev', '--web', '--detach', '--wait-ready'];
    const slowPageEnvAsync = async () => ({
      ...detachEnv(projectRoot, await freePortAsync()),
      STUB_EXPO_LISTEN: '1',
      STUB_EXPO_BUNDLE_DELAY_MS: '60000',
      STUB_EXPO_WEB_PAGE: '<script src="/index.bundle?platform=web"></script>',
    });

    it('ends as a timeout at --timeout, and the dev server stays up', async () => {
      const env = await slowPageEnvAsync();

      const { exitCode, all, report } = await runJsonAsync([...waitReady, '--timeout', '6s'], env);

      expect(exitCode, all).toBe(22);
      expect(report.error).toMatchObject({
        code: 'DEV_DETACH_NOT_READY',
        message: expect.stringMatching(/web bundle of this project did not compile within \d+ ms/),
        suggestedCommand: 'npx @expo/agent-cli smoke --web',
      });
      const status = await runJsonAsync(['status'], env);
      expect(status.report.devServer).toMatchObject({ running: true });
    });

    it('ends with the end of the run when dev:stop stops it', async () => {
      const env = await slowPageEnvAsync();
      const started = runJsonAsync(waitReady, env);
      await vi.waitFor(
        async () => {
          const { report } = await runJsonAsync(['status'], env);
          expect(report.devServer).toMatchObject({ running: true });
        },
        { timeout: 20_000 }
      );
      // The wait for the bundle starts after the readiness answer that `status` got too.
      await new Promise((resolve) => setTimeout(resolve, 1500));

      const stopped = await runJsonAsync(['dev:stop'], env);

      expect(stopped.report).toMatchObject({ stopped: true });
      const { exitCode, all, report } = await started;
      expect(exitCode, all).toBe(20);
      expect(report.error).toMatchObject({
        code: 'DEV_DETACH_DIED',
        message: expect.stringContaining(`(pid ${stopped.report.pid}) exited`),
      });
    });
  });

  it('status names the run until its dev server answers', async () => {
    const gate = path.join(projectRoot, 'listen');
    const port = await freePortAsync();
    const env = {
      ...detachEnv(projectRoot, port),
      STUB_EXPO_DELAY_MS: '60000',
      STUB_EXPO_LISTEN: '1',
      STUB_EXPO_LISTEN_GATE: gate,
      // The real `expo start` answers /status before its port report reaches the lock.
      STUB_EXPO_NO_PORT_REPORT: '1',
    };
    const child = spawnAgentCli(projectRoot, ['dev', '--web', '--port', String(port)], { env });
    try {
      await waitForDevLockAsync(projectRoot);

      const url = `http://127.0.0.1:${port}`;
      const [starting, text] = await Promise.all([
        runJsonAsync(['status'], env),
        executeAgentCliAsync(projectRoot, ['status'], { env }),
      ]);
      expect(starting.report.devServer, starting.all).toMatchObject({
        running: false,
        run: { phase: 'starting', pid: child.pid, url },
      });
      expect(starting.report.next.command).toBe('npx @expo/agent-cli status');
      expect(text.stdout).toMatch(
        new RegExp(`^dev server +starting · pid ${child.pid} \\(${url}\\)$`, 'm')
      );

      await fs.promises.writeFile(gate, '');
      await vi.waitFor(
        async () => {
          const { report } = await runJsonAsync(['status'], env);
          expect(report.devServer).toMatchObject({ running: true });
          expect(report.devServer).not.toHaveProperty('run');
        },
        { timeout: 20_000 }
      );
    } finally {
      await killAsync(child);
    }
  });

  // Windows has no mode bit that stops a write to a directory.
  it.skipIf(process.platform === 'win32')(
    'names the directory of its log when it cannot write there',
    async () => {
      const expoDir = path.join(projectRoot, '.expo');
      await fs.promises.mkdir(expoDir, { recursive: true });
      await fs.promises.chmod(expoDir, 0o555);

      const { exitCode, all, report } = await runJsonAsync(
        ['dev', '--web', '--detach'],
        detachEnv(projectRoot, await freePortAsync())
      ).finally(() => fs.promises.chmod(expoDir, 0o755));

      expect(exitCode, all).toBe(7);
      expect(report.error).toMatchObject({
        code: 'DEV_LOGS_UNWRITABLE',
        message: expect.stringContaining(path.join('.expo', 'dev', 'logs')),
        data: { reason: 'unwritable' },
      });
    }
  );

  // On Windows `dev:stop` ends the process tree of the run, and its emulator is in that tree.
  it.skipIf(process.platform === 'win32').each(LOCAL_PLATFORMS)(
    'says whether the run made the %s device or reused it',
    async (platform) => {
      const made = platform === 'ios' ? 'created' : 'spawned';
      const { env } = await setupLocalAsync();
      const args = ['dev', `--${platform}`, '--local', '--no-open', '--detach'];

      const first = await runJsonAsync(args, env);
      expect(first.report.device, first.all).toMatchObject({ platform, action: made });
      await runJsonAsync(['dev:stop'], env);

      const second = await executeAgentCliAsync(projectRoot, args, { env });
      expect(second.stdout).toMatch(
        new RegExp(`^Device +.+ \\(${first.report.device.id}\\) · reused$`, 'm')
      );
    }
  );
});

// @ref llp/0004-smart-start-and-project-state.rfc.md §Dev-server lock — the phase table.
describe('beside a run that has no dev server yet', () => {
  it.each(
    LOCAL_PLATFORMS.flatMap((platform) =>
      (['planning', 'building'] as const).flatMap((phase) =>
        (['detached', 'in a terminal'] as const).map((start) => ({ platform, phase, start }))
      )
    )
  )(
    'each command names the $phase $platform run that is $start, and a command that shows it',
    async ({ platform, phase, start }) => {
      const building = phase === 'building';
      if (building) projectRoot = await setupFixtureAsync('bare-app');
      const { env } = await setupLocalAsync(building ? {} : { bootFailsAfterMs: 20_000 });
      env.STUB_EXPO_BUILD_GATE = path.join(projectRoot, 'never');
      const args = ['dev', `--${platform}`, '--local'];
      const run = spawnAgentCli(
        projectRoot,
        start === 'detached' ? [...args, '--detach', '--wait-ready'] : args,
        { env }
      );
      try {
        const own = await vi.waitFor(
          async () => {
            const { report } = await runJsonAsync(['status'], env);
            expect(report.devServer.run).toMatchObject({ phase });
            return report.devServer.run;
          },
          { timeout: 20_000 }
        );
        const commands = [['navigate', '/', `--${platform}`], ['runtime:errors']];
        if (building) commands.push(args);

        for (const command of commands) {
          const { all, report } = await runJsonAsync(command, env);
          expect(report.error, all).toMatchObject({
            code: command === args ? 'DEV_SERVER_RUNNING' : 'NO_DEV_SERVER',
            message: expect.stringMatching(
              new RegExp(`dev run \\(pid ${own.pid}\\) is ${building ? 'building' : 'starting'}`)
            ),
            suggestedCommand: `npx @expo/agent-cli ${start === 'detached' ? 'dev:logs' : 'status'}`,
          });
          const next = await runJsonAsync(argsOf(report.error.suggestedCommand), env);
          expect(next.exitCode, next.all).toBe(0);
          expect(next.report.devRun ?? next.report.devServer.run).toMatchObject({ pid: own.pid });
        }
      } finally {
        await cleanUpDetachedAsync(projectRoot);
        await killAsync(run);
      }
    }
  );
});

describe('dev --eas --detach --wait-ready, when the open on the session fails', () => {
  it.each<{
    name: string;
    platform: 'ios' | 'android';
    env: Record<string, string>;
    /** The session that the worktree already has. */
    session: string | null;
    place: string;
    cause: string;
    suggested: string;
  }>([
    {
      name: 'no session started',
      platform: 'ios',
      env: {
        STUB_SIM_START_EXIT: '1',
        STUB_SIM_START_STDERR: 'Error: You have reached the limit of concurrent sessions.',
      },
      session: null,
      place: 'on an EAS Simulator session: ',
      cause: 'limit of concurrent sessions',
      suggested: 'npx @expo/agent-cli dev --ios --eas --detach --wait-ready --json',
    },
    {
      name: 'the session is up',
      platform: 'android',
      env: {
        STUB_SIM_SESSIONS: '1',
        STUB_SIM_PLATFORM: 'ANDROID',
        STUB_SIM_EXEC_EXIT: '1',
        STUB_SIM_STDERR: 'Remote daemon is unavailable.',
      },
      session: 'sess-e2e',
      place: 'on EAS Simulator session sess-e2e: ',
      cause: 'Remote daemon is unavailable',
      suggested: 'npx @expo/agent-cli navigate / --eas --android',
    },
  ])(
    'names the cause and a command that opens the app, when $name',
    async ({ platform, env: failure, session, place, cause, suggested }) => {
      await installStubEasAsync(projectRoot);
      // A simulator list that answers: without one, nothing says that the app is not on this machine.
      await installStubXcrunAsync(projectRoot, { bind: false });
      if (session) await writeCloudSessionFileAsync(projectRoot, session);
      const env = {
        ...easRunEnv(projectRoot, await freePortAsync()),
        STUB_EXPO_TARGETS: JSON.stringify([expoGoRuntimeTarget(platform)]),
      };

      const { exitCode, all, report } = await runJsonAsync(
        ['dev', `--${platform}`, '--eas', '--detach', '--wait-ready'],
        { ...env, ...failure }
      );

      expect(exitCode, all).toBe(20);
      const { code, message, suggestedCommand } = report.error;
      expect(code).toBe('DEV_APP_NOT_OPENED');
      expect(message).toContain(place);
      expect(message).toContain(cause);
      expect(message).not.toMatch(/\.\.|once a session is/);
      expect(suggestedCommand).toBe(suggested);

      const before = stubEasArgs(projectRoot).length;
      const again = await executeAgentCliAsync(projectRoot, argsOf(suggestedCommand), {
        env: {
          ...env,
          ...(session ? { STUB_SIM_SESSIONS: '1', STUB_SIM_PLATFORM: 'ANDROID' } : {}),
        },
        reject: false,
      });
      expect(again.exitCode, again.all).toBe(0);
      expect(stubEasArgs(projectRoot).slice(before)).toContainEqual(
        session
          ? expect.arrayContaining(['simulator:exec', 'open'])
          : expect.arrayContaining(['simulator', '--open-url'])
      );
    }
  );
});
