// @ref llp/0004-smart-start-and-project-state.rfc.md §A busy port
// A `dev` run holds the lock's address from its start, and says nothing while it plans. A run that
// starts meanwhile waits, with no request recorded and no device bound, for the holder to name its
// run or to end.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

import {
  collectOutput,
  devLockAddress,
  executeAgentCliAsync,
  expoHomeOf,
  freePortAsync,
  installStubBinAsync,
  killAsync,
  readProjectFile,
  readStubExpoInvocations,
  setupFixtureAsync,
  spawnAgentCli,
  waitForAsync,
  waitForDevLockAsync,
  waitForExitAsync,
} from '../utils';
import { DETACHED_LOG_PATH } from '../detachUtils';
import {
  installStubAdbAsync,
  installStubEmulatorAsync,
  installStubXcrunAsync,
  killBoundEmulatorsAsync,
} from './installedAppStubs';

/** A `fingerprint` bin that holds the first run that reaches it in its planning. */
async function gatePlanningAsync(projectRoot: string) {
  const reached = path.join(projectRoot, 'planning-reached');
  const open = path.join(projectRoot, 'planning-open');
  const script = path.join(projectRoot, 'gated-fingerprint.js');
  fs.writeFileSync(
    script,
    `const fs = require('node:fs');
try {
  fs.writeFileSync(${JSON.stringify(reached)}, '', { flag: 'wx' });
} catch {
  process.exit(1);
}
(function wait() {
  if (fs.existsSync(${JSON.stringify(open)})) process.exit(1);
  setTimeout(wait, 20);
})();
`
  );
  await installStubBinAsync(path.join(projectRoot, 'node_modules', '.bin'), 'fingerprint', script);
  return {
    reachedAsync: () => waitForAsync(() => fs.existsSync(reached), 30_000),
    open: () => fs.writeFileSync(open, ''),
  };
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Devices on, with stub tools that list no device: a run that binds one must make it. */
async function setupDevicesAsync(projectRoot: string) {
  const xcrun = await installStubXcrunAsync(projectRoot);
  const adb = await installStubAdbAsync(projectRoot, 'host.exp.exponent', { attached: false });
  const emulator = await installStubEmulatorAsync(projectRoot);
  const bindings = path.join(expoHomeOf(projectRoot), 'agent-cli', 'bindings');
  return {
    env: { ...adb.env, AGENT_CLI_NO_DEVICE: '0' },
    made: () => ({
      simulators: xcrun.calls().filter((args) => args[1] === 'create'),
      emulators: emulator.calls().filter((args) => args.includes('-ports')),
      bindings: fs.existsSync(bindings) ? fs.readdirSync(bindings) : [],
    }),
  };
}

function lastRequest(projectRoot: string): unknown {
  return JSON.parse(
    fs.readFileSync(path.join(projectRoot, '.expo', 'agent-cli-last-dev.json'), 'utf8')
  );
}

/** Start `dev`, and resolve once the run says that it waits for the run that plans. */
async function startWaitingRunAsync(
  projectRoot: string,
  args: string[],
  env: Record<string, string> = {}
) {
  const child = spawnAgentCli(projectRoot, ['dev', ...args, '--local', '--no-open', '--json'], {
    env,
  });
  const output = collectOutput(child);
  const exit = waitForExitAsync(child, output);
  // The run says it on its own stderr. A `--detach` run relays it from the log of its child, which
  // is a log of that child's own, never the log of the run that it waits for.
  const waits = () => output.stderr.includes('This run waits');
  expect(await waitForAsync(waits, 30_000), output.all).toBe(true);
  expect(child.exitCode).toBeNull();
  const said = detachedLogs(projectRoot);
  return { child, exit, detachedChild: Number(/^Detached dev run, pid (\d+)\./m.exec(said)?.[1]) };
}

/** What every detached log of the project holds: the project's log, and each child's own log. */
function detachedLogs(projectRoot: string): string {
  const dir = path.join(projectRoot, path.dirname(DETACHED_LOG_PATH));
  return detachedLogNames(projectRoot)
    .map((name) => fs.readFileSync(path.join(dir, name), 'utf8'))
    .join('');
}

/** The detached logs of the project. The `expo` CLI keeps its own logs in the same directory. */
function detachedLogNames(projectRoot: string): string[] {
  const dir = path.join(projectRoot, path.dirname(DETACHED_LOG_PATH));
  const stem = path.basename(DETACHED_LOG_PATH, '.log');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((name) => name.startsWith(`${stem}.`));
}

/** Whether a process accepts a connection at the lock's address. */
function acceptsAsync(address: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect(address);
    socket.once('connect', () => resolve(true)).once('error', () => resolve(false));
    socket.once('close', () => socket.destroy());
  });
}

/** A holder that accepts each connection and says nothing about its run. */
async function holdSilentLockAsync(projectRoot: string): Promise<() => void> {
  const address = devLockAddress(projectRoot);
  fs.mkdirSync(path.dirname(address), { recursive: true });
  fs.rmSync(address, { force: true });
  const server = net.createServer((socket) => socket.end());
  await new Promise<void>((resolve) => server.listen(address, resolve));
  return () => {
    server.close();
    fs.rmSync(address, { force: true });
  };
}

describe('a dev run that starts while another dev run plans', () => {
  const roots: string[] = [];
  afterEach(async () => {
    for (const root of roots.splice(0)) {
      await killBoundEmulatorsAsync(expoHomeOf(root));
    }
  });

  it.each([
    { platform: 'ios', detach: [] },
    { platform: 'android', detach: [] },
    { platform: 'ios', detach: ['--detach'] },
    { platform: 'android', detach: ['--detach'] },
  ])(
    'makes no device and records no request for dev --$platform $detach, and stops it on the run that serves',
    async ({ platform, detach }) => {
      const projectRoot = await setupFixtureAsync('go-app');
      roots.push(projectRoot);
      const devices = await setupDevicesAsync(projectRoot);
      const gate = await gatePlanningAsync(projectRoot);
      const port = await freePortAsync();
      const first = spawnAgentCli(
        projectRoot,
        ['dev', '--web', '--no-open', '--port', String(port)],
        { env: { STUB_EXPO_LISTEN: '1', STUB_EXPO_DELAY_MS: '60000' } }
      );
      let second: Awaited<ReturnType<typeof startWaitingRunAsync>> | null = null;
      try {
        await gate.reachedAsync();
        second = await startWaitingRunAsync(projectRoot, [`--${platform}`, ...detach], devices.env);

        gate.open();
        const stopped = await second.exit;

        expect(stopped.exitCode, stopped.all).toBe(20);
        expect(JSON.parse(stopped.stdout).error).toMatchObject({
          code: 'DEV_SERVER_RUNNING',
          data: { port, pid: first.pid },
        });
        if (detach.length) {
          const child = second.detachedChild;
          await waitForAsync(() => !isAlive(child), 10_000);
          expect(isAlive(child)).toBe(false);
        }
        expect(devices.made()).toEqual({ simulators: [], emulators: [], bindings: [] });
        expect(lastRequest(projectRoot)).toMatchObject({ platform: 'web', port });
        // The losing run can exit before the winner's Expo subprocess has logged its argv.
        expect(
          await waitForAsync(() => readStubExpoInvocations(projectRoot).length > 0, 5000)
        ).toBe(true);
        expect(readStubExpoInvocations(projectRoot).map(({ args }) => args[0])).toEqual(['start']);
        expect(await waitForDevLockAsync(projectRoot)).toMatchObject({ pid: first.pid, port });
      } finally {
        gate.open();
        if (second) await killAsync(second.child);
        await killAsync(first);
      }
    }
  );

  // Port 8081 is busy, so the plan of the run that serves moves its port. Its parent reads the move
  // from the project's log, which a run that waits must leave alone.
  it('keeps the log of the run that serves when two dev --detach runs start together', async () => {
    const projectRoot = await setupFixtureAsync('go-app');
    const gate = await gatePlanningAsync(projectRoot);
    const busy = net.createServer();
    await new Promise<void>((resolve) => {
      busy.once('error', () => resolve());
      busy.listen(8081, () => resolve());
    });
    const env = { STUB_EXPO_LISTEN: '1', STUB_EXPO_DELAY_MS: '60000' };
    const first = executeAgentCliAsync(
      projectRoot,
      ['dev', '--web', '--no-open', '--detach', '--json'],
      { env, reject: false }
    );
    let second: Awaited<ReturnType<typeof startWaitingRunAsync>> | null = null;
    try {
      await gate.reachedAsync();
      const logs = await executeAgentCliAsync(projectRoot, ['dev:logs', '--json']);
      expect(JSON.parse(logs.stdout)).toMatchObject({
        devRun: { phase: 'preparing' },
        devServer: null,
        followups: [],
      });
      second = await startWaitingRunAsync(projectRoot, ['--web', '--detach'], env);

      gate.open();

      const served = JSON.parse((await first).stdout);
      expect((await second.exit).exitCode).toBe(20);
      expect(served.portMoved).toEqual({ from: 8081, to: served.port, keptFor: null });
      const log = readProjectFile(projectRoot, DETACHED_LOG_PATH) ?? '';
      expect(log.split('\n')[0]).toBe(`Detached dev run, pid ${served.pid}.`);
      expect(log).not.toContain('This run waits');
      // The run that waited leaves no log of its own behind.
      expect(detachedLogNames(projectRoot)).toEqual([path.basename(DETACHED_LOG_PATH)]);
    } finally {
      gate.open();
      if (busy.listening) busy.close();
      if (second) await killAsync(second.child);
      await executeAgentCliAsync(projectRoot, ['dev:stop', '--json'], { reject: false });
    }
  });

  it('goes on once the run that plans is refused', async () => {
    const projectRoot = await setupFixtureAsync('go-app');
    const gate = await gatePlanningAsync(projectRoot);
    const busy = net.createServer();
    await new Promise<void>((resolve) => busy.listen(0, resolve));
    const port = (busy.address() as net.AddressInfo).port;
    const first = executeAgentCliAsync(
      projectRoot,
      ['dev', '--web', '--no-open', '--port', String(port), '--json'],
      { reject: false }
    );
    let second: Awaited<ReturnType<typeof startWaitingRunAsync>> | null = null;
    try {
      await gate.reachedAsync();
      second = await startWaitingRunAsync(projectRoot, ['--ios']);

      gate.open();

      expect(JSON.parse((await first).stdout).error).toMatchObject({ code: 'PORT_IN_USE' });
      const ran = await second.exit;
      expect(ran.exitCode, ran.all).toBe(0);
      expect(lastRequest(projectRoot)).toMatchObject({ platform: 'ios', port: null });
    } finally {
      gate.open();
      busy.close();
      if (second) await killAsync(second.child);
    }
  });

  // The run that waited takes the project's log. The refused run's report must still be about its
  // own child (ENG-29669).
  it('reports a refused dev --detach run from the log of its own child', async () => {
    const projectRoot = await setupFixtureAsync('go-app');
    const gate = await gatePlanningAsync(projectRoot);
    const busy = net.createServer();
    await new Promise<void>((resolve) => busy.listen(0, resolve));
    const busyPort = (busy.address() as net.AddressInfo).port;
    const env = { STUB_EXPO_LISTEN: '1', STUB_EXPO_DELAY_MS: '60000' };
    const first = executeAgentCliAsync(
      projectRoot,
      ['dev', '--web', '--no-open', '--port', String(busyPort), '--detach', '--json'],
      { env, reject: false }
    );
    let second: Awaited<ReturnType<typeof startWaitingRunAsync>> | null = null;
    try {
      await gate.reachedAsync();
      second = await startWaitingRunAsync(projectRoot, ['--web', '--detach'], env);

      gate.open();

      const served = await second.exit;
      expect(served.exitCode, served.all).toBe(0);
      const refused = await first;
      expect(refused.exitCode, refused.all).toBe(20);
      const { error } = JSON.parse(refused.stdout);
      expect(error.code).toBe('PORT_IN_USE');
      expect(error.message).toContain(`Port ${busyPort} is taken`);
      expect(error.suggestedCommand).toMatch(/ dev --web --no-open --detach --json --port \d+$/);
      expect(error.suggestedCommand).not.toContain(`--port ${busyPort}`);
      const winningPid = JSON.parse(served.stdout).pid;
      const winningLog = readProjectFile(projectRoot, DETACHED_LOG_PATH);
      expect(winningLog).toContain(`Detached dev run, pid ${winningPid}.`);
      const failedLog = /Log: ([^\n]+\.log)/.exec(error.message)?.[1];
      expect(failedLog).toBeDefined();
      // By name: the CLI prints the real path of the project.
      expect(path.basename(failedLog!)).not.toBe(path.basename(DETACHED_LOG_PATH));
      expect(fs.readFileSync(failedLog!, 'utf8')).toContain(`Port ${busyPort} is taken`);
    } finally {
      gate.open();
      busy.close();
      if (second) await killAsync(second.child);
      await executeAgentCliAsync(projectRoot, ['dev:stop', '--json'], { reject: false });
    }
  });

  // A `--detach` parent waits the whole budget for its child, so the child's wait must end first.
  it.each([{ detach: [] }, { detach: ['--detach'] }])(
    'stops dev $detach with DEV_LOCK_HELD on a holder that never names its run',
    async ({ detach }) => {
      const projectRoot = await setupFixtureAsync('go-app');
      const release = await holdSilentLockAsync(projectRoot);
      try {
        const result = await executeAgentCliAsync(
          projectRoot,
          ['dev', '--ios', '--local', '--no-open', ...detach, '--json'],
          { env: { AGENT_CLI_DETACH_TIMEOUT_MS: '4000' }, reject: false }
        );

        expect(result.exitCode, result.all).toBe(20);
        expect(JSON.parse(result.stdout).error).toMatchObject({
          code: 'DEV_LOCK_HELD',
          message: expect.stringContaining('named no dev server for 2 s'),
          suggestedCommand: 'npx @expo/agent-cli status',
        });
        expect(readProjectFile(projectRoot, '.expo', 'agent-cli-last-dev.json')).toBeNull();
      } finally {
        release();
      }
    }
  );

  // The test plays the next run: it holds the address in silence from the moment the old run lets go.
  it('lets dev:stop report its run stopped while the next run plans', async () => {
    const projectRoot = await setupFixtureAsync('go-app');
    const first = spawnAgentCli(
      projectRoot,
      ['dev', '--web', '--no-open', '--port', String(await freePortAsync())],
      { env: { STUB_EXPO_LISTEN: '1', STUB_EXPO_DELAY_MS: '60000' } }
    );
    let release = () => {};
    try {
      expect(await waitForDevLockAsync(projectRoot)).toMatchObject({ pid: first.pid });
      const stop = executeAgentCliAsync(projectRoot, ['dev:stop', '--json'], { reject: false });
      await waitForAsync(async () => !(await acceptsAsync(devLockAddress(projectRoot))), 15_000, 5);
      release = await holdSilentLockAsync(projectRoot);

      const result = await stop;

      expect(result.exitCode, result.all).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({
        stopped: true,
        pid: first.pid,
        processStillRunning: false,
      });
    } finally {
      release();
      await killAsync(first);
    }
  });
});
