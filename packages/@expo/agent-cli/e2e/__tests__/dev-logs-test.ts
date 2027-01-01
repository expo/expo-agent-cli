// @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization
//
// `dev:logs` through the published bin: what a detached dev server printed, read back from its log.
import fs from 'node:fs';
import path from 'node:path';

import { devCommand, smokeCommand } from '../../src/smoke/suggest';
import {
  collectOutput,
  executeAgentCliAsync,
  freePortAsync,
  installStubFingerprintAsync,
  killAsync,
  readStubExpoInvocations,
  setupFixtureAsync,
  spawnAgentCli,
  stubExpoEnv,
  waitForAsync,
  waitForDevLockAsync,
  waitForExitAsync,
} from '../utils';
import { DETACHED_LOG_PATH, cleanUpDetachedAsync, detachEnv } from '../detachUtils';
import { answersStatusAsync } from '../orphanedDevServer';

describe('@expo/agent-cli dev:logs', () => {
  it('reads what the detached dev server printed, and fences it as untrusted in the human report', async () => {
    const projectRoot = await setupFixtureAsync('go-app');

    try {
      await executeAgentCliAsync(projectRoot, ['dev', '--ios', '--detach', '--json'], {
        env: detachEnv(projectRoot, 8394),
      });
      // The child writes the file, and the stub prints its start line as soon as it runs.
      await waitForAsync(
        () =>
          (fs.readFileSync(path.join(projectRoot, DETACHED_LOG_PATH), 'utf8') || '').includes(
            'stub_expo_start'
          ),
        5000
      );

      const result = await executeAgentCliAsync(projectRoot, ['dev:logs', '--json'], {
        env: stubExpoEnv(projectRoot),
      });

      expect(result.exitCode).toBe(0);
      const report = JSON.parse(result.stdout);
      expect(report.logFile).toContain(DETACHED_LOG_PATH);
      expect(report.lines.join('\n')).toContain('stub_expo_start');
      expect(report.devServer).toMatchObject({ port: 8394 });

      const human = await executeAgentCliAsync(projectRoot, ['dev:logs'], {
        env: stubExpoEnv(projectRoot),
      });

      expect(human.stdout).toContain('BEGIN UNTRUSTED APP OUTPUT');
      expect(human.stdout).toContain('END UNTRUSTED APP OUTPUT');
    } finally {
      await cleanUpDetachedAsync(projectRoot);
    }
  });

  it.each(['android', 'ios'] as const)(
    'reports the current detached %s build step and keeps suggestions on its platform',
    async (platform) => {
      const projectRoot = await setupFixtureAsync('dev-client-app');
      await installStubFingerprintAsync(projectRoot);
      const port = await freePortAsync();
      const gates = fs.mkdtempSync(path.join(projectRoot, 'build-gates-'));
      const env = { ...detachEnv(projectRoot, port), STUB_EXPO_BUILD_GATES: gates };
      const release = (step: 'prebuild' | 'run') => fs.writeFileSync(path.join(gates, step), '');
      const logs = (args: string[] = []) =>
        executeAgentCliAsync(projectRoot, ['dev:logs', ...args], { env });
      const waitForStep = (command: string) =>
        waitForAsync(
          () => readStubExpoInvocations(projectRoot).some(({ args }) => args[0] === command),
          15_000
        );

      try {
        const started = await executeAgentCliAsync(
          projectRoot,
          ['dev', `--${platform}`, '--local', '--port', String(port), '--detach', '--json'],
          { env }
        );
        const { pid } = JSON.parse(started.stdout);
        expect(await waitForStep('prebuild')).toBe(true);
        const prebuild = await logs(['--tail', '1']);
        expect(prebuild.stdout).toContain('prebuild, step 1 of 3');
        expect(prebuild.all).not.toContain('no longer running');

        release('prebuild');
        expect(await waitForStep(`run:${platform}`)).toBe(true);
        const building = JSON.parse((await logs(['--json'])).stdout);
        expect(building.devServer).toBeNull();
        expect(building.devRun).toEqual({
          phase: 'building',
          pid,
          step: { name: `run:${platform}`, index: 2, total: 3 },
        });
        expect(building.followups).toEqual([]);

        release('run');
        expect(await waitForStep('start')).toBe(true);
        const serving = JSON.parse((await logs(['--json'])).stdout);
        expect(serving.devRun).toBeNull();
        expect(serving.devServer).toMatchObject({ pid, port });
        expect(serving.followups[0].command).toBe(smokeCommand(platform));
      } finally {
        release('prebuild');
        release('run');
        await cleanUpDetachedAsync(projectRoot);
      }

      const stopped = JSON.parse((await logs(['--json'])).stdout);
      expect(stopped.devServer).toBeNull();
      expect(stopped.devRun).toBeNull();
      expect(stopped.followups[0].command).toBe(devCommand(platform, '--detach --wait-ready'));
    },
    45_000
  );

  it.each([
    { command: 'dev', flags: ['--web'] },
    { command: 'start', flags: [] },
  ])(
    'shows no log of an earlier run while $command runs in a terminal, nor after it',
    async ({ command, flags }) => {
      const projectRoot = await setupFixtureAsync('go-app');
      const detachedPort = await freePortAsync();
      const logs = async () => {
        const result = await executeAgentCliAsync(projectRoot, ['dev:logs', '--json'], {
          reject: false,
        });
        return { exitCode: result.exitCode, ...JSON.parse(result.stdout) };
      };
      const detachAsync = () =>
        executeAgentCliAsync(projectRoot, ['dev', '--web', '--detach', '--json'], {
          env: { ...detachEnv(projectRoot, detachedPort), STUB_EXPO_LISTEN: '1' },
        });
      const spawnInTerminal = (port: number) =>
        spawnAgentCli(projectRoot, [command, ...flags, '--port', String(port)], {
          env: { ...stubExpoEnv(projectRoot), STUB_EXPO_LISTEN: '1', STUB_EXPO_DELAY_MS: '20000' },
        });
      const port = await freePortAsync();
      let run: ReturnType<typeof spawnAgentCli> | null = null;

      try {
        await detachAsync();
        expect((await logs()).exitCode).toBe(0);
        // Another run beside the live server, which keeps the project's lock and its log.
        run = spawnInTerminal(port);
        if (command === 'start') {
          expect(await waitForAsync(() => answersStatusAsync(port), 15_000)).toBe(true);
        } else {
          await waitForExitAsync(run, collectOutput(run));
        }
        expect((await logs()).devServer).toMatchObject({ port: detachedPort });
        await killAsync(run);
        await cleanUpDetachedAsync(projectRoot);

        run = spawnInTerminal(port);
        expect(await waitForDevLockAsync(projectRoot)).toMatchObject({ pid: run.pid, port });
        const serving = await logs();
        expect(serving.error).toMatchObject({
          code: 'NO_DEV_LOG',
          message: expect.stringContaining('in the terminal it is running in'),
        });
        await killAsync(run);
        const stopped = await logs();
        expect(stopped.error).toMatchObject({
          code: 'NO_DEV_LOG',
          message: expect.stringContaining('in the terminal that ran it'),
        });
      } finally {
        if (run) await killAsync(run);
        await cleanUpDetachedAsync(projectRoot);
      }
    },
    45_000
  );

  // @ref llp/0005-runtime-loop-tools.rfc.md §Where a device reaches the dev server
  //
  // `Waiting on <tunnel>` is what `expo start` prints for a tunnelled run [observed — live,
  // 2026-08-25], and that URL is the only address a device off this machine can use.
  describe('the address a device reaches', () => {
    async function writeLogAsync(projectRoot: string, lines: string[]): Promise<void> {
      const logPath = path.join(projectRoot, DETACHED_LOG_PATH);
      await fs.promises.mkdir(path.dirname(logPath), { recursive: true });
      await fs.promises.writeFile(logPath, lines.join('\n') + '\n');
    }

    // The tunnel line is near the top, so the address is read over the whole file, not the tail.
    it('caps the read at --tail lines, says how many there are, and still names the tunnel above them', async () => {
      const projectRoot = await setupFixtureAsync('go-app');
      await writeLogAsync(projectRoot, [
        'Waiting on http://znakdiwe5j2n5o0.boltexpo.dev',
        ...Array.from({ length: 39 }, (_, index) => `line ${index + 2}`),
      ]);

      const result = await executeAgentCliAsync(projectRoot, ['dev:logs', '--tail', '3', '--json']);

      const report = JSON.parse(result.stdout);
      expect(report).toMatchObject({
        lines: ['line 38', 'line 39', 'line 40'],
        totalLines: 40,
        truncated: true,
        // Nothing is running, so the log is what the last detached run left.
        devServer: null,
      });
      expect(report.advertised).toEqual({
        url: 'http://znakdiwe5j2n5o0.boltexpo.dev',
        hostType: 'tunnel',
      });
    });

    it('reports a local run as local, so nothing claims a tunnel that is not there', async () => {
      const projectRoot = await setupFixtureAsync('go-app');
      await writeLogAsync(projectRoot, [
        'Using src/app as the root directory for Expo Router.',
        'Waiting on http://localhost:8081',
      ]);

      const result = await executeAgentCliAsync(projectRoot, ['dev:logs', '--json']);

      expect(JSON.parse(result.stdout).advertised).toEqual({
        url: 'http://localhost:8081',
        hostType: 'localhost',
      });
    });
  });

  it('exits 1 and says how to get one when the project has no log', async () => {
    const projectRoot = await setupFixtureAsync('go-app');

    const result = await executeAgentCliAsync(projectRoot, ['dev:logs', '--json'], {
      reject: false,
    });

    expect(result.exitCode).toBe(1);
    const { error } = JSON.parse(result.stdout);
    expect(error.code).toBe('NO_DEV_LOG');
    expect(error.suggestedCommand).toBe(
      `npx @expo/agent-cli dev --${process.platform === 'darwin' ? 'ios' : 'android'} --detach --wait-ready`
    );
  });

  it('appears in the top-level help, next to the command that writes it', async () => {
    const projectRoot = await setupFixtureAsync('go-app');

    const result = await executeAgentCliAsync(projectRoot, ['--help']);

    expect(result.all).toContain('dev:logs');
    expect(result.all).toContain('dev blocks this terminal');
  });
});
