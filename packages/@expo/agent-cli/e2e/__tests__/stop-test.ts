// @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization
// @ref llp/0005-runtime-loop-tools.rfc.md §Stopping the app
//
// `dev:stop` signals a real process, and must signal the one the lock names and nothing else.
// `runtime:stop` runs a real device tool, and the property is the exact argv it hands it.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

import {
  executeAgentCliAsync,
  freePortAsync,
  holdDevLockAsync,
  killAsync,
  readDevLockAsync,
  readRunRecord,
  setupFixtureAsync,
  spawnAgentCli,
  stubExpoEnv,
  waitForAsync,
  waitForDevLockAsync,
} from '../utils';
import { startStubDevServerAsync } from '../stubDevServer';
import { BOOTED_SIMULATOR, installStubXcrunAsync, SIMULATOR_UDID } from './installedAppStubs';

const EXPO_GO_TARGET = {
  id: '1',
  appId: 'host.exp.Exponent',
  webSocketDebuggerUrl: 'ws://127.0.0.1:8081/inspector/debug?device=1&page=1',
};

/**
 * A process that stays alive and records the signal it was sent, behind a lock that names it on
 * port 59999, where nothing listens. The lock closes when the process exits, as a real dev
 * server's lock does.
 */
async function holdRecorderLockAsync(projectRoot: string) {
  const logPath = path.join(projectRoot, '.signal.log');
  const scriptPath = path.join(projectRoot, 'signal-recorder.js');
  await fs.promises.writeFile(
    scriptPath,
    [
      `const fs = require('fs');`,
      `for (const signal of ['SIGTERM', 'SIGINT']) {`,
      `  process.on(signal, () => {`,
      `    fs.writeFileSync(${JSON.stringify(logPath)}, signal);`,
      `    process.exit(0);`,
      `  });`,
      `}`,
      `setInterval(() => {}, 1000);`,
    ].join('\n')
  );
  const child = spawn(process.execPath, [scriptPath], { stdio: 'ignore' });
  await new Promise((resolve) => setTimeout(resolve, 300));
  const closeLock = await holdDevLockAsync(projectRoot, {
    url: 'http://127.0.0.1:59999',
    port: 59999,
    pid: child.pid!,
    startedAt: new Date().toISOString(),
    projectRoot,
  });
  let lockClosed = false;
  const releaseLock = () => {
    if (lockClosed) return;
    lockClosed = true;
    closeLock();
  };
  child.once('exit', releaseLock);
  return {
    pid: child.pid!,
    signalled: () => (fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : null),
    stop: () => {
      releaseLock();
      child.kill('SIGKILL');
    },
  };
}

describe('@expo/agent-cli dev:stop', () => {
  it('signals the process the lock names', async () => {
    const projectRoot = await setupFixtureAsync('go-app');
    const recorder = await holdRecorderLockAsync(projectRoot);

    try {
      // The wait ends when the lock stops answering, and the lock closes when the recorder exits.
      const result = await executeAgentCliAsync(projectRoot, ['dev:stop', '--json'], {
        env: stubExpoEnv(projectRoot),
      });

      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({
        stopped: true,
        pid: recorder.pid,
        port: 59999,
        url: 'http://127.0.0.1:59999',
        lockHeld: true,
        signal: 'SIGTERM',
        forced: false,
        reason: null,
        detail: null,
      });
      if (process.platform === 'win32') {
        // taskkill /F is TerminateProcess. POSIX signal handlers never run.
        expect(recorder.signalled()).toBeNull();
        expect(() => process.kill(recorder.pid, 0)).toThrow();
      } else {
        expect(recorder.signalled()).toBe('SIGTERM');
      }
    } finally {
      recorder.stop();
    }
  });

  // @ref llp/0010-agent-conventions.rfc.md §Exit codes — a second stop must not read as a failure.
  it('exits 0 when nothing was running, prints one JSON object with a stable set of keys, and says so without a red "Stopped no"', async () => {
    const projectRoot = await setupFixtureAsync('go-app');

    const result = await executeAgentCliAsync(projectRoot, ['dev:stop', '--json']);

    expect(result.exitCode).toBe(0);
    const report = JSON.parse(result.stdout);
    expect(Object.keys(report).sort()).toEqual([
      'detail',
      'deviceError',
      'devices',
      'easPlatform',
      'followups',
      'forceRefusedBy',
      'forced',
      'lockHeld',
      'pid',
      'port',
      'portStillAnswering',
      'processStillRunning',
      'reaped',
      'reason',
      'signal',
      'simulators',
      'stopped',
      'untracked',
      'url',
      'waitedMs',
    ]);
    expect(report).toMatchObject({
      stopped: false,
      pid: null,
      lockHeld: false,
      reason: 'not-running',
      // No lock and no port: nothing was measured.
      processStillRunning: null,
      portStillAnswering: null,
      detail: expect.stringContaining('no dev server a killed run of this project left was found'),
    });

    // No port was looked at: the line says what was checked, not that nothing runs.
    const text = await executeAgentCliAsync(projectRoot, ['dev:stop']);
    expect(text.exitCode).toBe(0);
    expect(text.stdout).toContain('No dev-server lock answered');
    expect(text.stdout).not.toContain('Stopped');
    // A port that was looked at and is quiet is a dev server that is not running.
    const quiet = await executeAgentCliAsync(projectRoot, [
      'dev:stop',
      '--port',
      String(await freePortAsync()),
    ]);
    expect(quiet.stdout).toContain('Dev server not running');
  });

  // A second project's dev server on the port is the ordinary case: reported, not killed.
  it('reports a dev server it did not start, and leaves it running', async () => {
    const projectRoot = await setupFixtureAsync('go-app');
    const stub = await startStubDevServerAsync({ targets: [EXPO_GO_TARGET] });

    try {
      const result = await executeAgentCliAsync(
        projectRoot,
        ['dev:stop', '--port', String(stub.port), '--json'],
        { reject: false }
      );

      expect(result.exitCode).toBe(20);
      const report = JSON.parse(result.stdout);
      expect(report).toMatchObject({
        stopped: false,
        lockHeld: false,
        reason: 'foreign-dev-server',
        portStillAnswering: true,
      });
      if (report.pid != null) {
        expect(report.processStillRunning).toBe(true);
        expect(report.detail).toContain(String(report.pid));
      }
      expect(report.detail).toContain('no lock answers for it');
      expect((await fetch(`${stub.url}/status`)).ok).toBe(true);
    } finally {
      await stub.close();
    }
  });

  // @ref llp/0021-honest-reports.rfc.md §How they show up
  it('leaves the lock alone when --port names a different port', async () => {
    const projectRoot = await setupFixtureAsync('go-app');
    const recorder = await holdRecorderLockAsync(projectRoot);
    const stranger = await startStubDevServerAsync({ targets: [EXPO_GO_TARGET] });

    try {
      const result = await executeAgentCliAsync(
        projectRoot,
        ['dev:stop', '--port', String(stranger.port), '--json'],
        { env: stubExpoEnv(projectRoot), reject: false }
      );

      expect(result.exitCode).toBe(20);
      const report = JSON.parse(result.stdout);
      expect(report).toMatchObject({
        stopped: false,
        port: stranger.port,
        lockHeld: false,
        reason: 'foreign-dev-server',
      });
      // The lock's own dev server is named, so a mistyped port is recoverable.
      expect(report.detail).toContain('59999');
      expect(report.pid).not.toBe(recorder.pid);
      expect(recorder.signalled()).toBeNull();
      expect((await fetch(`${stranger.url}/status`)).ok).toBe(true);
    } finally {
      recorder.stop();
      await stranger.close();
    }
  });

  // @ref llp/0021-honest-reports.rfc.md §How they show up
  it('does not claim a busy port is quiet', async () => {
    const projectRoot = await setupFixtureAsync('go-app');
    const server = net.createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as net.AddressInfo).port;

    try {
      const result = await executeAgentCliAsync(
        projectRoot,
        ['dev:stop', '--port', String(port), '--json'],
        { reject: false }
      );

      expect(result.exitCode).toBe(20);
      const report = JSON.parse(result.stdout);
      expect(report).toMatchObject({ stopped: false, reason: 'foreign-dev-server' });
      expect(report.detail).toContain(`no Expo dev server answered on port ${port}`);
      expect(report.detail).not.toContain('nothing is listening');
      expect(server.listening).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('@expo/agent-cli runtime:stop', () => {
  /** A booted stub simulator and a stub dev server with `targets` connected. */
  async function runtimeStopAsync(
    args: string[],
    {
      runningAppIds,
      targets = [EXPO_GO_TARGET],
    }: { runningAppIds?: string[]; targets?: object[] } = {}
  ) {
    const projectRoot = await setupFixtureAsync('go-app');
    const xcrun = await installStubXcrunAsync(projectRoot, {
      simulators: [BOOTED_SIMULATOR],
      ...(runningAppIds && { runningAppIds }),
    });
    const stub = await startStubDevServerAsync({ targets });
    try {
      const result = await executeAgentCliAsync(
        projectRoot,
        ['runtime:stop', '--ios', ...args, '--json', '--dev-server-url', stub.url],
        { env: stubExpoEnv(projectRoot), reject: false }
      );
      return { result, report: JSON.parse(result.stdout), xcrunCalls: xcrun.calls() };
    } finally {
      await stub.close();
    }
  }

  // The named id was running, so a connected app with another id is not a mismatch: a device can
  // run more than one app.
  it.each([
    {
      name: 'the connected app',
      appIdArgs: [],
      bundleId: 'host.exp.Exponent',
      expected: {
        bundleIdSource: 'dev-server',
        platform: 'ios',
        deviceId: SIMULATOR_UDID,
        // The stop was on the iOS simulator, so the way back is too.
        followups: [
          {
            id: 'navigate',
            command: 'npx @expo/agent-cli navigate / --ios',
            why: expect.any(String),
          },
        ],
      },
    },
    {
      name: 'the id --app-id names',
      appIdArgs: ['--app-id', 'com.example.other'],
      bundleId: 'com.example.other',
      expected: { bundleIdSource: 'flag' },
    },
  ])('terminates $name on the booted simulator', async ({ appIdArgs, bundleId, expected }) => {
    const { result, report, xcrunCalls } = await runtimeStopAsync(appIdArgs);

    expect(result.exitCode).toBe(0);
    expect(Object.keys(report).sort()).toEqual([
      'appIdMismatch',
      'bundleId',
      'bundleIdReason',
      'bundleIdSource',
      'command',
      'connectedAppIds',
      'deviceBackend',
      'deviceId',
      'followups',
      'platform',
      'stopped',
      'wasRunning',
    ]);
    expect(report).toMatchObject({
      stopped: true,
      wasRunning: true,
      appIdMismatch: false,
      bundleId,
      ...expected,
    });
    expect(xcrunCalls).toContainEqual(['simctl', 'terminate', SIMULATOR_UDID, bundleId]);
  });

  // @ref llp/0005-runtime-loop-tools.rfc.md §Stopping the app
  // A device tool that refuses, and a dev server that reports some other app.
  it('exits 20 when --app-id names an app that is not the one connected', async () => {
    const { result, report, xcrunCalls } = await runtimeStopAsync(
      ['--app-id', 'host.exp.Exponent2'],
      { runningAppIds: ['host.exp.Exponent'] }
    );

    expect(result.exitCode).toBe(20);
    expect(report).toMatchObject({
      wasRunning: false,
      bundleId: 'host.exp.Exponent2',
      connectedAppIds: ['host.exp.Exponent'],
      appIdMismatch: true,
      // Only the corrected command: `navigate /` would start an app while the other one runs.
      followups: [
        {
          id: 'stop-connected-app',
          command: 'npx @expo/agent-cli runtime:stop --app-id host.exp.Exponent',
          why: expect.any(String),
        },
      ],
    });
    // The flag is still obeyed, and the disagreement is reported rather than silently corrected.
    expect(xcrunCalls).toContainEqual([
      'simctl',
      'terminate',
      SIMULATOR_UDID,
      'host.exp.Exponent2',
    ]);
    expect(result.stderr).toContain('runtime:stop --app-id host.exp.Exponent');
  });

  // A repeat stop stays a success. With nothing connected, a named id that is not running is not
  // a mismatch either.
  it.each([
    { name: 'no --app-id', appIdArgs: [] },
    { name: 'an --app-id that is not running', appIdArgs: ['--app-id', 'host.exp.Exponent2'] },
  ])('stays at 0 for a repeat stop with nothing connected ($name)', async ({ appIdArgs }) => {
    const { result, report } = await runtimeStopAsync(appIdArgs, {
      runningAppIds: [],
      targets: [],
    });

    expect(result.exitCode).toBe(0);
    expect(report).toMatchObject({
      stopped: true,
      wasRunning: false,
      appIdMismatch: false,
      connectedAppIds: [],
    });
  });
});

describe('@expo/agent-cli dev:stop and runtime:stop', () => {
  it.each([
    [['dev:stop', '8081'], '--port 8081'],
    [['runtime:stop', 'com.example.demo'], '--app-id com.example.demo'],
  ])('%j refuses a bare value and names the flag that takes one', async (args, flag) => {
    const projectRoot = await setupFixtureAsync('go-app');

    const result = await executeAgentCliAsync(projectRoot, [...args, '--json'], { reject: false });

    expect(result.exitCode).toBe(1);
    const { error } = JSON.parse(result.stdout);
    expect(error.code).toBe('BAD_ARGS');
    expect(error.message).toContain(flag);
  });

  it('advertises both stop commands in the top-level help', async () => {
    const projectRoot = await setupFixtureAsync('go-app');

    const result = await executeAgentCliAsync(projectRoot, ['--help']);

    expect(result.all).toContain('runtime:stop');
    expect(result.all).toContain('dev:stop');
  });
});

/** The pid listening on `port`, by `lsof`. */
function findPortListenerPid(port: number): number {
  const out = execFileSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], {
    encoding: 'utf8',
  });
  return Number(out.trim().split('\n')[0]);
}

async function answersStatusAsync(port: number): Promise<boolean> {
  try {
    return (await fetch(`http://127.0.0.1:${port}/status`)).ok;
  } catch {
    return false;
  }
}

function killGroup(pid: number) {
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // The group is already gone.
  }
}

/**
 * A foreground `dev` whose CLI process gets SIGKILL. Its `expo start` child keeps serving the port
 * with no lock. Only the CLI pid is signalled, never its process group.
 */
async function startOrphanedDevServerAsync(
  projectRoot: string
): Promise<{ port: number; cleanup(): void }> {
  const port = await freePortAsync();
  // A named port, as a person passes it: Metro reports its port only to the CLI that dies.
  const child = spawnAgentCli(projectRoot, ['dev', '--ios', '--port', String(port)], {
    env: { STUB_EXPO_LISTEN: '1', STUB_EXPO_DELAY_MS: '120000' },
  });
  const cleanup = () => killGroup(child.pid!);
  try {
    expect(await waitForDevLockAsync(projectRoot)).toMatchObject({ port, pid: child.pid });
    // The run notes which process listens once Metro answers.
    await waitForAsync(() => readRunRecord(projectRoot) != null, 5000);
    expect(readRunRecord(projectRoot)).toEqual({
      version: 1,
      pid: child.pid,
      port,
      serverPid: expect.any(Number),
    });
    const exited = new Promise((resolve) => child.once('exit', resolve));
    process.kill(child.pid!, 'SIGKILL');
    await exited;
    expect(await readDevLockAsync(projectRoot)).toBeNull();
    expect(await answersStatusAsync(port)).toBe(true);
    return { port, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}

// @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization
describe.skipIf(process.platform === 'win32')('after a SIGKILL of a foreground dev', () => {
  it.each([
    ['with no flags', []],
    ['with --port on its port', ['--port']],
  ])(
    'dev:stop stops the dev server it left with no lock, without --force, %s',
    async (_, flags) => {
      const projectRoot = await setupFixtureAsync('go-app');
      const orphan = await startOrphanedDevServerAsync(projectRoot);
      const args = flags.flatMap((flag) => [flag, String(orphan.port)]);

      try {
        const status = await executeAgentCliAsync(projectRoot, ['status', '--json'], {
          reject: false,
        });
        expect(JSON.parse(status.stdout).devServer).toMatchObject({
          running: true,
          ownerEnded: true,
        });
        const result = await executeAgentCliAsync(projectRoot, ['dev:stop', ...args, '--json'], {
          reject: false,
        });

        expect(JSON.parse(result.stdout)).toMatchObject({
          stopped: true,
          port: orphan.port,
          lockHeld: false,
          forced: false,
          untracked: true,
          reason: null,
          detail: null,
          processStillRunning: false,
          portStillAnswering: false,
        });
        expect(result.exitCode).toBe(0);
        expect(await answersStatusAsync(orphan.port)).toBe(false);
        expect(readRunRecord(projectRoot)).toBeNull();
      } finally {
        orphan.cleanup();
      }
    },
    60_000
  );

  // A run that died with its own Metro leaves its record. A person then starts Metro by hand on
  // that port: another process, so not the run's orphan.
  it('leaves a dev server started by hand running, as dev:stop and dev did before', async () => {
    const projectRoot = await setupFixtureAsync('go-app');
    const { port, cleanup } = await startOrphanedDevServerAsync(projectRoot);
    process.kill(findPortListenerPid(port), 'SIGKILL');
    cleanup();
    expect(await waitForAsync(async () => !(await answersStatusAsync(port)), 5000)).toBe(true);
    expect(readRunRecord(projectRoot)).toMatchObject({ port });
    const byHand = spawn(
      process.execPath,
      [path.join(projectRoot, 'node_modules/expo/bin/cli'), 'start', '--port', String(port)],
      {
        cwd: projectRoot,
        // No agent-cli parent to report a port to, as for a person's own `expo start`.
        env: {
          ...process.env,
          STUB_EXPO_LISTEN: '1',
          STUB_EXPO_DELAY_MS: '120000',
          STUB_EXPO_NO_PORT_REPORT: '1',
        },
        stdio: 'ignore',
      }
    );

    try {
      expect(await waitForAsync(() => answersStatusAsync(port), 5000)).toBe(true);
      // Status finds it on the port of the last dev request, and says nothing owns it only for an orphan.
      const status = await executeAgentCliAsync(projectRoot, ['status', '--json'], {
        reject: false,
      });
      const devServer = JSON.parse(status.stdout).devServer;
      expect(devServer).toMatchObject({ running: true, projectRootMatched: true });
      expect(devServer.ownerEnded).toBeUndefined();
      const stop = await executeAgentCliAsync(projectRoot, ['dev:stop', '--json'], {
        reject: false,
      });
      expect(JSON.parse(stop.stdout)).toMatchObject({ stopped: false, reason: 'not-running' });
      // No port was looked at, so the text claims nothing about the server that is up.
      const stopText = await executeAgentCliAsync(projectRoot, ['dev:stop'], { reject: false });
      expect(stopText.stdout).not.toContain('Dev server not running');
      expect(stopText.stdout).toContain('pass --port');
      const named = await executeAgentCliAsync(
        projectRoot,
        ['dev:stop', '--port', String(port), '--json'],
        { reject: false }
      );
      expect(JSON.parse(named.stdout)).toMatchObject({
        stopped: false,
        untracked: false,
        reason: 'foreign-dev-server',
      });
      const dev = await executeAgentCliAsync(
        projectRoot,
        ['dev', '--ios', '--port', String(port), '--json'],
        { env: stubExpoEnv(projectRoot), reject: false }
      );
      expect(JSON.parse(dev.stdout).error.code).toBe('PORT_IN_USE');
      expect(await answersStatusAsync(port)).toBe(true);
    } finally {
      byHand.kill('SIGKILL');
    }
  }, 60_000);

  // `npx expo start --localhost` listens on [::1] only, so a run's own Metro can take the same port
  // on 127.0.0.1 beside it [observed — macOS]. Two listeners prove neither, so nothing is recorded.
  it.skipIf(process.platform !== 'darwin')(
    'never takes a hand-started dev server on [::1] for the run that served beside it',
    async () => {
      const projectRoot = await setupFixtureAsync('go-app');
      const port = await freePortAsync();
      const byHand = spawn(
        process.execPath,
        [
          '-e',
          `require('http').createServer((_, res) => {
            res.writeHead(200, { 'X-React-Native-Project-Root': encodeURI(${JSON.stringify(projectRoot)}) });
            res.end('packager-status:running');
          }).listen(${port}, 'localhost');`,
        ],
        { stdio: 'ignore' }
      );
      const child = spawnAgentCli(projectRoot, ['dev', '--ios', '--port', String(port)], {
        env: { STUB_EXPO_LISTEN: '1', STUB_EXPO_DELAY_MS: '120000' },
      });

      try {
        expect(await waitForDevLockAsync(projectRoot, 30_000)).toMatchObject({ port });
        expect(await waitForAsync(() => answersStatusAsync(port), 5000)).toBe(true);
        // A record would have landed by now.
        await waitForAsync(() => readRunRecord(projectRoot) != null, 5000);
        const exited = new Promise((resolve) => child.once('exit', resolve));
        process.kill(child.pid!, 'SIGKILL');
        await exited;

        const stop = await executeAgentCliAsync(projectRoot, ['dev:stop', '--json'], {
          reject: false,
        });

        expect(JSON.parse(stop.stdout)).toMatchObject({ stopped: false, untracked: false });
        expect(() => process.kill(byHand.pid!, 0)).not.toThrow();
      } finally {
        killGroup(child.pid!);
        byHand.kill('SIGKILL');
      }
    },
    60_000
  );

  // A run that refuses leaves the dev server it would have replaced: here its named --port is busy.
  it('a dev that refuses leaves that server running', async () => {
    const projectRoot = await setupFixtureAsync('go-app');
    const orphan = await startOrphanedDevServerAsync(projectRoot);
    const busy = net.createServer();
    await new Promise<void>((resolve) => busy.listen(0, '127.0.0.1', resolve));
    const busyPort = (busy.address() as net.AddressInfo).port;

    try {
      const dev = await executeAgentCliAsync(
        projectRoot,
        ['dev', '--ios', '--port', String(busyPort), '--json'],
        { env: stubExpoEnv(projectRoot), reject: false }
      );

      expect(JSON.parse(dev.stdout).error.code).toBe('PORT_IN_USE');
      expect(await answersStatusAsync(orphan.port)).toBe(true);
    } finally {
      busy.close();
      orphan.cleanup();
    }
  }, 60_000);

  it('the next dev stops that server and takes its port, with no second dev server', async () => {
    const projectRoot = await setupFixtureAsync('go-app');
    const orphan = await startOrphanedDevServerAsync(projectRoot);
    const orphanPid = findPortListenerPid(orphan.port);
    const rerun = spawnAgentCli(projectRoot, ['dev', '--ios'], {
      env: { STUB_EXPO_LISTEN: '1', STUB_EXPO_DELAY_MS: '120000' },
    });

    try {
      expect(await waitForDevLockAsync(projectRoot, 30_000)).toMatchObject({
        port: orphan.port,
        pid: rerun.pid,
      });
      expect(() => process.kill(orphanPid, 0)).toThrow();
    } finally {
      await killAsync(rerun);
      orphan.cleanup();
    }
  }, 60_000);
});
