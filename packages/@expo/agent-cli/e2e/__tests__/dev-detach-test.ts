// @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization
//
// `dev --detach` through the published bin: the parent returns while the dev server it started
// runs on, that server's output lands in a file, and `dev:stop` takes the whole tree down.
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';

import { list as listSessions, tap } from '2g/api';

import { PORT_WATCH_TIMEOUT_MS } from '../../src/devLock/port';
import { needsHumanOf } from '../../src/needsHuman/error';
import { findNeedsHumanScenario } from '../../src/needsHuman/registry';
import { rerunDevCommand } from '../../src/plan/rerun';
import { devCommand } from '../../src/smoke/suggest';
import { formatNeedsHumanBlock } from '../../src/utils/errors';
import {
  collectOutput,
  executeAgentCliAsync,
  freePortAsync,
  holdDevLockAsync,
  killAsync,
  installStubFingerprintAsync,
  installStubPackageAsync,
  readDevLockAsync,
  readEvents,
  readStubExpoInvocations,
  setupFixtureAsync,
  spawnAgentCli,
  stubExpoEnv,
  waitForAsync,
  waitForDevLockAsync,
  waitForExitAsync,
} from '../utils';
import { DETACHED_LOG_PATH, cleanUpDetachedAsync, detachEnv, STUB_ALIVE_MS } from '../detachUtils';
import { appRuntime, expoGoRuntimeTarget } from '../runtimeTargetFixtures';
import { startStubDevServerAsync } from '../stubDevServer';
import {
  androidBindingFixture,
  BOOTED_SIMULATOR,
  bindingFixture,
  installStubAdbAsync,
  installStubXcrunAsync,
  stubEmulatorStatePath,
} from './installedAppStubs';

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const LAST_REQUEST = path.join('.expo', 'agent-cli-last-dev.json');

/** A stub dev server that serves and stays up. */
function servingEnv(projectRoot: string): Record<string, string> {
  return { ...stubExpoEnv(projectRoot), STUB_EXPO_LISTEN: '1', STUB_EXPO_DELAY_MS: STUB_ALIVE_MS };
}

async function holdPortAsync(holder: 'another project' | 'another program', otherRoot: string) {
  if (holder === 'another project') {
    const metro = await startStubDevServerAsync({ projectRoot: otherRoot });
    return { port: Number(new URL(metro.url).port), closeAsync: () => metro.close() };
  }
  const server = http.createServer((_request, response) => response.writeHead(404).end());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as net.AddressInfo).port,
    closeAsync: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** Hold a lock for this test process, as a dev server of this project on `port` would. */
function holdLockAsync(projectRoot: string, port: number, fields: Record<string, unknown> = {}) {
  return holdDevLockAsync(projectRoot, {
    url: `http://127.0.0.1:${port}`,
    port,
    pid: process.pid,
    projectRoot,
    startedAt: new Date().toISOString(),
    ...fields,
  });
}

describe('@expo/agent-cli dev --detach', () => {
  it('retains the Android request for status after stopping its server', async () => {
    const projectRoot = await setupFixtureAsync('go-app');
    const port = await freePortAsync();
    const env = { ...detachEnv(projectRoot, port), STUB_EXPO_LISTEN: '1' };
    const args = [
      '--android',
      '--local',
      '--go',
      '--port',
      String(port),
      '--detach',
      '--wait-ready',
    ];
    try {
      const started = await executeAgentCliAsync(projectRoot, ['dev', ...args, '--json'], {
        env,
        reject: false,
      });
      expect(started.exitCode, started.all).toBe(0);
      expect(
        JSON.parse(fs.readFileSync(path.join(projectRoot, LAST_REQUEST), 'utf8'))
      ).toMatchObject({ platform: 'android', port, buildBackend: 'local', runTarget: 'expo-go' });
      await cleanUpDetachedAsync(projectRoot);
      const status = await executeAgentCliAsync(projectRoot, ['status', '--json'], {
        env,
        reject: false,
      });
      expect(status.exitCode, status.all).toBe(0);
      const report = JSON.parse(status.stdout);
      expect(report.next.command).toBe(`npx @expo/agent-cli dev ${args.join(' ')}`);
      expect(report.devServer).toMatchObject({
        url: `http://127.0.0.1:${port}`,
        running: false,
        source: 'last-request',
      });
    } finally {
      await cleanUpDetachedAsync(projectRoot);
    }
  });

  // The last request names a port. Only the server there says whose it is.
  it.each([
    ['another project', 'default'],
    ['another program', 'last-request'],
  ] as const)(
    'reports no dev server on a port that %s holds, and next starts one',
    async (holder, source) => {
      const projectRoot = await setupFixtureAsync('go-app');
      const { port, closeAsync } = await holdPortAsync(
        holder,
        path.join(projectRoot, '..', 'other')
      );
      const env = servingEnv(projectRoot);
      const runAsync = (args: string[]) =>
        executeAgentCliAsync(projectRoot, args, { env, reject: false });
      const readStatusAsync = async () => JSON.parse((await runAsync(['status', '--json'])).stdout);
      try {
        const args = ['dev', '--android', '--local', '--go', '--detach', '--wait-ready'];
        const refused = await runAsync([...args, '--port', String(port), '--json']);
        expect(JSON.parse(refused.stdout).error.code, refused.all).toBe('PORT_IN_USE');

        const report = await readStatusAsync();
        expect(report.devServer).toMatchObject({ running: false, source });
        expect(report.next.command).toBe(`npx @expo/agent-cli ${args.join(' ')}`);

        const started = await runAsync(report.next.command.split(' ').slice(2));
        expect(started.exitCode, started.all).toBe(0);
        const { url, running } = (await readStatusAsync()).devServer;
        expect(running).toBe(true);
        expect(url).not.toBe(`http://127.0.0.1:${port}`);
      } finally {
        await cleanUpDetachedAsync(projectRoot);
        await closeAsync();
      }
    }
  );

  // @ref llp/0015-backend-selection-and-config.rfc.md §The run target
  it('serves Expo Go with --go in a bare project with expo-dev-client, and later links open Expo Go', async () => {
    const projectRoot = await setupFixtureAsync('go-app');
    await installStubPackageAsync(projectRoot, 'expo-dev-client', '6.0.0');
    await fs.promises.mkdir(path.join(projectRoot, 'ios'));
    await fs.promises.writeFile(path.join(projectRoot, 'ios', 'Podfile'), '');
    const port = await freePortAsync();
    const env = servingEnv(projectRoot);
    const runAsync = async (args: string[]) => {
      const result = await executeAgentCliAsync(projectRoot, [...args, '--json'], {
        env,
        reject: false,
      });
      expect(result.exitCode, result.all).toBe(0);
      return JSON.parse(result.stdout);
    };
    try {
      await runAsync(['dev', '--ios', '--go', '--port', String(port), '--detach', '--wait-ready']);
      expect(readStubExpoInvocations(projectRoot).map(({ args }) => args)).toEqual([
        ['start', '--go', '--port', String(port)],
      ]);

      expect(await runAsync(['navigate', '/', '--print-url'])).toMatchObject({
        url: expect.stringMatching(/^exp:/),
        connect: [{ target: 'expo-go' }],
      });
      expect((await runAsync(['status'])).devServer.openUrls).toMatchObject([
        { target: 'expo-go' },
      ]);
      expect((await runAsync(['dev:stop'])).followups).toContainEqual(
        expect.objectContaining({ id: 'dev', command: expect.stringMatching(/ --go$/) })
      );
    } finally {
      await cleanUpDetachedAsync(projectRoot);
    }
  });

  it.each(['foreign', 'hanging'] as const)(
    'refuses a repeat at once beside a %s status endpoint',
    async (answer) => {
      const projectRoot = await setupFixtureAsync('go-app');
      const previous = http.createServer((request, response) => {
        if (request.url !== '/status') {
          response.writeHead(404).end();
          return;
        }
        if (answer === 'foreign') {
          response.writeHead(200, {
            'X-React-Native-Project-Root': encodeURI(path.join(projectRoot, '..', 'sibling')),
          });
          response.end('packager-status:running');
        }
      });
      await new Promise<void>((resolve) => previous.listen(0, '127.0.0.1', resolve));
      const port = (previous.address() as net.AddressInfo).port;
      const release = await holdLockAsync(projectRoot, port);
      try {
        const result = await executeAgentCliAsync(
          projectRoot,
          ['dev', '--web', '--detach', '--wait-ready', '--json'],
          { env: stubExpoEnv(projectRoot), reject: false }
        );
        expect(result.exitCode, result.all).toBe(20);
        // One /status probe picks the phase: the endpoint does not answer for this project.
        expect(JSON.parse(result.stdout).error).toMatchObject({
          code: 'DEV_SERVER_RUNNING',
          data: { port, pid: process.pid, phase: 'starting' },
          suggestedCommand: 'npx @expo/agent-cli status',
        });
        expect(readStubExpoInvocations(projectRoot)).toEqual([]);
        expect(previous.listening).toBe(true);
      } finally {
        release();
        previous.closeAllConnections();
        await new Promise<void>((resolve) => previous.close(() => resolve()));
      }
    }
  );

  it('returns while the dev server it started keeps running, and dev:stop takes the whole tree', async () => {
    const projectRoot = await setupFixtureAsync('go-app');

    try {
      const result = await executeAgentCliAsync(
        projectRoot,
        ['dev', '--ios', '--detach', '--json'],
        { env: detachEnv(projectRoot, 8399) }
      );

      expect(result.exitCode).toBe(0);
      const report = JSON.parse(result.stdout);
      expect(Object.keys(report).sort()).toEqual([
        'alreadyRunning',
        'app',
        'device',
        'eas',
        'followups',
        'logFile',
        'phase',
        'pid',
        'port',
        'portMoved',
        'projectRootMatched',
        'ready',
        'tunnelUrl',
        'url',
        'waitedMs',
      ]);
      expect(report).toMatchObject({
        url: 'http://127.0.0.1:8399',
        port: 8399,
        portMoved: null,
        alreadyRunning: false,
        // `--wait-ready` was not asked for, so readiness is unknown rather than false.
        ready: null,
      });
      expect(report.pid).toBeGreaterThan(0);
      expect(report.logFile).toContain(DETACHED_LOG_PATH);
      // Line 1 of the child's log names the child, so a re-run can tell who wrote it.
      const log = await fs.promises.readFile(path.join(projectRoot, DETACHED_LOG_PATH), 'utf8');
      expect(log.split('\n')[0]).toBe(`Detached dev run, pid ${report.pid}.`);
      expect(isAlive(report.pid)).toBe(true);
      expect(await readDevLockAsync(projectRoot)).toMatchObject({ port: 8399, pid: report.pid });

      const stopped = await executeAgentCliAsync(projectRoot, ['dev:stop', '--json'], {
        env: stubExpoEnv(projectRoot),
      });

      expect(stopped.exitCode).toBe(0);
      expect(JSON.parse(stopped.stdout)).toMatchObject({
        stopped: true,
        pid: report.pid,
        port: 8399,
        lockHeld: true,
        signal: 'SIGTERM',
      });
      expect(await waitForAsync(() => !isAlive(report.pid), 5000)).toBe(true);
      expect(await readDevLockAsync(projectRoot)).toBeNull();
    } finally {
      await cleanUpDetachedAsync(projectRoot);
    }
  });

  // @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization
  // `@expo/cli` 58 reports its port only through `2g`. The command returns once that report
  // reaches the lock, not after the `PORT_WATCH_TIMEOUT_MS` fallback.
  it.each(['a 2g session of its own', 'the LOG_EVENTS file of the caller'] as const)(
    'returns once the dev server reports its port through 2g, and keeps its events in %s',
    async (destination) => {
      const projectRoot = await setupFixtureAsync('go-app');
      const port = await freePortAsync();
      const eventsFile = path.join(projectRoot, 'events.jsonl');
      const logEnv = destination === 'a 2g session of its own' ? {} : { LOG_EVENTS: eventsFile };
      try {
        const startedAt = Date.now();
        const result = await executeAgentCliAsync(
          projectRoot,
          ['dev', '--ios', '--detach', '--json'],
          { env: { ...detachEnv(projectRoot, port), ...logEnv } }
        );
        const elapsedMs = Date.now() - startedAt;

        expect(result.exitCode, result.all).toBe(0);
        const report = JSON.parse(result.stdout);
        expect(report.port).toBe(port);
        expect(elapsedMs).toBeLessThan(PORT_WATCH_TIMEOUT_MS - 5_000);

        const reported: number[] = [];
        if (destination === 'a 2g session of its own') {
          const session = (await listSessions()).find((s) => s.pid === report.pid);
          expect(session?.alive).toBe(true);
          for await (const entry of tap(session!.sessionDir, { filter: 'metro:instantiate' })) {
            reported.push(entry.port as number);
          }
        } else {
          for (const entry of readEvents(eventsFile)) {
            if (entry._e === 'metro:instantiate') reported.push(entry.port);
          }
        }
        expect(reported).toEqual([port]);
      } finally {
        await cleanUpDetachedAsync(projectRoot);
      }
    }
  );

  // @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization
  // `bare-app`'s plan is the single step `expo run:ios`, and a stub that never serves looks like a
  // compiler. The lock says `building`, so the detach reports at once, with the port to come.
  it('says the plan is building rather than that a dev server started', async () => {
    const projectRoot = await setupFixtureAsync('bare-app');
    await installStubFingerprintAsync(projectRoot);
    const port = await freePortAsync();

    try {
      const result = await executeAgentCliAsync(
        projectRoot,
        ['dev', '--detach', '--ios', '--local', '--json', '--port', String(port)],
        // Longer than the port watch, so the step still runs when the lock is published.
        { env: { ...stubExpoEnv(projectRoot), STUB_EXPO_DELAY_MS: '45000' } }
      );

      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({
        phase: 'building',
        ready: null,
        url: `http://127.0.0.1:${port}`,
      });
    } finally {
      await cleanUpDetachedAsync(projectRoot);
    }
  });

  it.each(['ios', 'android'] as const)(
    'reports a serving plan and refuses a %s repeat while it starts',
    async (platform) => {
      const projectRoot = await setupFixtureAsync('go-app');
      const args = ['dev', `--${platform}`, '--local', '--no-open', '--detach', '--json'];
      const env = detachEnv(projectRoot, 8397);

      try {
        const result = await executeAgentCliAsync(projectRoot, args, { env });

        expect(JSON.parse(result.stdout).phase).toBe('serving');
        const repeated = await executeAgentCliAsync(projectRoot, args, { env, reject: false });
        expect(repeated.exitCode, repeated.all).toBe(20);
        expect(JSON.parse(repeated.stdout).error).toMatchObject({
          code: 'DEV_SERVER_RUNNING',
          data: { phase: 'starting' },
          suggestedCommand: 'npx @expo/agent-cli status',
        });
      } finally {
        await cleanUpDetachedAsync(projectRoot);
      }
    }
  );

  // @ref llp/0004-smart-start-and-project-state.rfc.md §A busy port
  // The retry happens in the child, whose stderr goes to a log file, so the parent's report has
  // to say that the port moved.
  it('says on stdout, as JSON and as text, when a busy port moved the dev server', async () => {
    const projectRoot = await setupFixtureAsync('go-app');
    const env = {
      ...stubExpoEnv(projectRoot),
      STUB_EXPO_DELAY_MS: STUB_ALIVE_MS,
      // The port the plan picks, which the stub then refuses: the race the retry covers.
      RCT_METRO_PORT: '8180',
      STUB_EXPO_PORT_BUSY: '8180',
    };

    try {
      const result = await executeAgentCliAsync(
        projectRoot,
        ['dev', '--ios', '--detach', '--json'],
        {
          env,
          reject: false,
        }
      );

      expect(result.exitCode).toBe(0);
      const report = JSON.parse(result.stdout);
      expect(report.portMoved).toEqual({ from: 8180, to: report.port, keptFor: null });
      expect(report.port).not.toBe(8180);
      expect(await readDevLockAsync(projectRoot)).toMatchObject({ port: report.port });
      await cleanUpDetachedAsync(projectRoot);

      const text = await executeAgentCliAsync(projectRoot, ['dev', '--ios', '--detach'], {
        env,
        reject: false,
      });

      expect(text.stdout).toContain('moved · 8180 was busy, so it took');
    } finally {
      await cleanUpDetachedAsync(projectRoot);
    }
  });

  // @ref llp/0004-smart-start-and-project-state.rfc.md §Dependencies not installed
  it.each([
    { name: 'with its plan', holdsPort: false },
    { name: 'when the run ends before its plan', holdsPort: true },
  ])(
    'says one time on stderr that an installed version is not the declared one, $name',
    async ({ holdsPort }) => {
      const projectRoot = await setupFixtureAsync('go-app');
      const manifestPath = path.join(projectRoot, 'package.json');
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      manifest.dependencies['expo-camera'] = '~17.1.0';
      fs.writeFileSync(manifestPath, JSON.stringify(manifest));
      const holder = holdsPort ? await holdPortAsync('another program', projectRoot) : null;

      try {
        const result = await executeAgentCliAsync(
          projectRoot,
          [
            'dev',
            '--ios',
            '--detach',
            '--json',
            ...(holder ? ['--port', String(holder.port)] : []),
          ],
          { env: detachEnv(projectRoot, await freePortAsync()), reject: false }
        );

        expect(JSON.parse(result.stdout), result.all).toMatchObject(
          holder ? { error: { code: 'PORT_IN_USE' } } : { phase: 'serving' }
        );
        expect(
          result.stderr.match(
            /package\.json asks for expo-camera ~17\.1\.0, and node_modules has 17\.0\.0/g
          )
        ).toHaveLength(1);
      } finally {
        await holder?.closeAsync();
        await cleanUpDetachedAsync(projectRoot);
      }
    }
  );

  // @ref llp/0004-smart-start-and-project-state.rfc.md §A busy port
  // The port is picked before the plan runs and passed as `--port` to every step that serves.
  describe('a port another project holds', () => {
    /**
     * Hold a port on the unspecified address, dual-stack, the way Metro does. Every connection is
     * dropped: an unread socket never closes, so `close()` would never return.
     */
    async function holdDualStackAsync(port: number): Promise<net.Server | null> {
      const server = net.createServer((socket) => socket.destroy());
      return await new Promise((resolve) => {
        server.once('error', (error: NodeJS.ErrnoException) => {
          if (error.code === 'EAFNOSUPPORT') {
            server.once('error', () => resolve(null));
            server.listen({ port, host: '0.0.0.0' }, () => resolve(server));
            return;
          }
          // Already held by something else on this machine, which is the same precondition.
          resolve(null);
        });
        server.listen({ port, host: '::', ipv6Only: false }, () => resolve(server));
      });
    }

    it('runs the plan on the next free port and publishes that port', async () => {
      const projectRoot = await setupFixtureAsync('bare-app');
      await installStubFingerprintAsync(projectRoot);
      const held = await holdDualStackAsync(8081);
      const plan = async (...extra: string[]) =>
        JSON.parse(
          (
            await executeAgentCliAsync(
              projectRoot,
              ['dev', '--ios', '--local', '--plan', '--json', ...extra],
              { env: stubExpoEnv(projectRoot) }
            )
          ).stdout
        );

      try {
        expect((await plan()).devServerPort).toEqual({
          port: expect.any(Number),
          movedFrom: 8081,
          state: 'picked',
        });

        // A named port is a requirement: the plan says it is taken, and the run refuses it.
        expect(await plan('--port', '8081')).toMatchObject({
          devServerPort: { port: 8081, movedFrom: null, state: 'named', taken: true },
          reasons: expect.not.arrayContaining([
            'The dev server port is picked again when the plan runs.',
          ]),
        });
        const named = await executeAgentCliAsync(
          projectRoot,
          ['dev', '--ios', '--local', '--json', '--port', '8081'],
          { env: stubExpoEnv(projectRoot), reject: false }
        );
        expect(named.exitCode).toBe(20);
        expect(JSON.parse(named.stdout).error.code).toBe('PORT_IN_USE');

        const result = await executeAgentCliAsync(
          projectRoot,
          // The run builds first, so only --wait-ready waits for the port it serves on.
          ['dev', '--ios', '--local', '--detach', '--wait-ready', '--json'],
          { env: servingEnv(projectRoot), reject: false }
        );

        expect(result.exitCode, result.all).toBe(0);
        const report = JSON.parse(result.stdout);
        expect(report.port).not.toBe(8081);
        expect(report.portMoved).toEqual({ from: 8081, to: report.port, keptFor: null });
        expect(await readDevLockAsync(projectRoot)).toMatchObject({ port: report.port });
        expect(readStubExpoInvocations(projectRoot).map(({ args }) => args)).toEqual([
          ['run:ios', '--port', String(report.port)],
        ]);
        // Said once, by the plan, and not again by the step it moved.
        const log = await fs.promises.readFile(path.join(projectRoot, DETACHED_LOG_PATH), 'utf8');
        expect(log.split('Port 8081 is busy; the dev server uses').length).toBe(2);
      } finally {
        await cleanUpDetachedAsync(projectRoot);
        await new Promise((resolve) => (held ? held.close(resolve) : resolve(null)));
      }
    });

    // The plan moved off the held port, and the port it picked was taken before Metro bound it.
    it('reports the move from the port the caller expected when the plan moved and the retry moved again', async () => {
      const projectRoot = await setupFixtureAsync('go-app');
      const held = await holdDualStackAsync(8481);

      try {
        const result = await executeAgentCliAsync(
          projectRoot,
          ['dev', '--ios', '--detach', '--json'],
          {
            env: {
              ...servingEnv(projectRoot),
              RCT_METRO_PORT: '8481',
              STUB_EXPO_EADDRINUSE_PORT: '8482',
            },
            reject: false,
          }
        );

        expect(result.exitCode, result.all).toBe(0);
        const report = JSON.parse(result.stdout);
        expect(report.port).toBeGreaterThan(8482);
        expect(report.portMoved).toEqual({ from: 8481, to: report.port, keptFor: null });
        const starts = readStubExpoInvocations(projectRoot).filter(
          ({ args }) => args[0] === 'start'
        );
        expect(starts.map(({ args }) => args.at(-1))).toEqual(['8482', String(report.port)]);
      } finally {
        await cleanUpDetachedAsync(projectRoot);
        await new Promise((resolve) => (held ? held.close(resolve) : resolve(null)));
      }
    });

    // The race the probe cannot close: the port is taken while `expo run:ios` compiles.
    it('retries a run:* step whose port became busy while it compiled', async () => {
      const projectRoot = await setupFixtureAsync('bare-app');
      await installStubFingerprintAsync(projectRoot);

      try {
        const result = await executeAgentCliAsync(
          projectRoot,
          ['dev', '--ios', '--local', '--detach', '--wait-ready', '--json'],
          {
            env: {
              ...servingEnv(projectRoot),
              RCT_METRO_PORT: '8471',
              STUB_EXPO_PORT_BUSY: '8471',
            },
            reject: false,
          }
        );

        expect(result.exitCode, result.all).toBe(0);
        const report = JSON.parse(result.stdout);
        expect(report.port).not.toBe(8471);
        expect(report.portMoved).toEqual({ from: 8471, to: report.port, keptFor: null });
        expect(await readDevLockAsync(projectRoot)).toMatchObject({ port: report.port });
        expect(readStubExpoInvocations(projectRoot).map(({ args }) => args)).toEqual([
          ['run:ios', '--port', '8471'],
          ['run:ios', '--port', String(report.port)],
        ]);
      } finally {
        await cleanUpDetachedAsync(projectRoot);
      }
    });

    /** Devices on, with this worktree bound to a stub device of `platform`. */
    async function devicesOnAsync(
      projectRoot: string,
      platform: 'ios' | 'android'
    ): Promise<Record<string, string>> {
      if (platform === 'ios') {
        await installStubXcrunAsync(projectRoot, { simulators: [BOOTED_SIMULATOR] });
        await bindingFixture(projectRoot, BOOTED_SIMULATOR.udid);
        return { AGENT_CLI_NO_DEVICE: '0' };
      }
      const serial = 'emulator-5556';
      // Only the bound emulator, so its model names one device and places the app on it.
      const adb = await installStubAdbAsync(projectRoot, expoGoRuntimeTarget('android').appId, {
        attached: false,
      });
      await fs.promises.writeFile(stubEmulatorStatePath(projectRoot), `${serial}\n`);
      await androidBindingFixture(projectRoot, serial);
      await installStubXcrunAsync(projectRoot);
      return { ...adb.env, AGENT_CLI_NO_DEVICE: '0' };
    }

    // @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization
    // A plain detach of a run that builds reports at once, with the plan's port. A --wait-ready
    // repeat that runs out of build budget exits 22, and its next step follows the run.
    it.each(
      (
        [
          ['ios', 'android'],
          ['android', 'ios'],
        ] as const
      ).filter(([platform]) => platform !== 'ios' || process.platform === 'darwin')
    )(
      'reports a building %s run at once, refuses other repeats, and its 22 retry follows it to the app',
      async (platform, other) => {
        const projectRoot = await setupFixtureAsync('bare-app');
        await installStubFingerprintAsync(projectRoot);
        const runtime = await startStubDevServerAsync({
          projectRoot,
          targets: [],
          inspectorEvaluate: appRuntime({ __r() {} }).evaluate,
        });
        const target = expoGoRuntimeTarget(platform, {
          webSocketDebuggerUrl: `ws://127.0.0.1:${new URL(runtime.url).port}/inspector/debug?device=${platform}&page=1`,
        });
        const env: Record<string, string> = {
          ...servingEnv(projectRoot),
          ...(await devicesOnAsync(projectRoot, platform)),
          STUB_EXPO_TARGETS: JSON.stringify([target]),
          STUB_EXPO_DELAY_MS: '90000',
          RCT_METRO_PORT: '8473',
          STUB_EXPO_PORT_BUSY: '8473',
          STUB_EXPO_BUILD_GATE: path.join(projectRoot, 'finish-build'),
        };
        const follow = [`--${platform}`, '--local', '--detach', '--wait-ready', '--json'];

        try {
          // The default budget: on a busy runner the child can take seconds to publish its lock.
          const first = await executeAgentCliAsync(
            projectRoot,
            ['dev', `--${platform}`, '--local', '--detach', '--json'],
            { env, reject: false }
          );
          // Shorter than the build: the follow waits on the build budget, not this one.
          env.AGENT_CLI_DETACH_TIMEOUT_MS = '3000';
          expect(first.exitCode, first.all).toBe(0);
          expect(JSON.parse(first.stdout)).toMatchObject({ phase: 'building', ready: null });
          const logs = await executeAgentCliAsync(projectRoot, ['dev:logs', '--json'], { env });
          expect(JSON.parse(logs.stdout).followups[0].command).toBe(
            devCommand(platform, '--local --detach --wait-ready')
          );

          for (const args of [
            [`--${platform}`, '--local', '--detach', '--json'],
            [`--${other}`, '--local', '--detach', '--wait-ready', '--json'],
            [...follow, '--port', '9473'],
          ]) {
            const repeated = await executeAgentCliAsync(projectRoot, ['dev', ...args], {
              env,
              reject: false,
            });
            expect(repeated.exitCode, repeated.all).toBe(20);
            expect(JSON.parse(repeated.stdout).error).toMatchObject({
              code: 'DEV_SERVER_RUNNING',
              data: { phase: 'building' },
              suggestedCommand: 'npx @expo/agent-cli dev:logs',
            });
          }

          const expired = await executeAgentCliAsync(projectRoot, ['dev', ...follow], {
            env: { ...env, AGENT_CLI_DETACH_BUILD_TIMEOUT_MS: '1000' },
            reject: false,
          });
          expect(expired.exitCode, expired.all).toBe(22);
          expect(JSON.parse(expired.stdout).error).toMatchObject({
            code: 'DEV_DETACH_STILL_BUILDING',
            suggestedCommand: rerunDevCommand(platform, follow),
          });

          // A follower that names the planned port passes the first check, and is refused as soon
          // as the busy-port retry moves the run off that port.
          function startFollower(extra: string[]) {
            const child = spawnAgentCli(projectRoot, ['dev', ...follow, ...extra], { env });
            const output = collectOutput(child);
            return { output, result: waitForExitAsync(child, output) };
          }
          const anyPort = startFollower([]);
          const pinned = startFollower(['--port', '8473']);
          // Both followers print the log path once they have accepted the building lock.
          expect(
            await waitForAsync(
              () => [anyPort, pinned].every(({ output }) => output.stderr.includes('Log: ')),
              15_000
            )
          ).toBe(true);
          fs.writeFileSync(path.join(projectRoot, 'finish-build.busy'), '');
          // Keep the retry building until the pinned follower observes the port change.
          const portMoved = await pinned.result;
          fs.writeFileSync(path.join(projectRoot, 'finish-build'), '');
          const followed = await anyPort.result;
          expect(followed.exitCode, followed.all).toBe(0);
          expect(portMoved.exitCode, portMoved.all).toBe(20);
          expect(JSON.parse(portMoved.stdout).error).toMatchObject({
            code: 'DEV_SERVER_RUNNING',
            data: { phase: 'building', port: JSON.parse(followed.stdout).port },
          });
          const report = JSON.parse(followed.stdout);
          expect(report).toMatchObject({
            phase: 'serving',
            alreadyRunning: true,
            ready: true,
            app: { attached: true, loaded: true },
            pid: JSON.parse(first.stdout).pid,
          });
          expect(report.port).not.toBe(8473);
          expect(await readDevLockAsync(projectRoot)).toMatchObject({ port: report.port });
          // One run: the follow spawned no second plan.
          expect(
            readStubExpoInvocations(projectRoot).map(({ args }) => [
              args[0],
              args[args.indexOf('--port') + 1],
            ])
          ).toEqual([
            [`run:${platform}`, '8473'],
            [`run:${platform}`, String(report.port)],
          ]);
        } finally {
          await cleanUpDetachedAsync(projectRoot);
          await runtime.close();
        }
      }
    );

    // @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization — the log path comes
    // first. A --no-open run publishes no local open, so its retry would not follow.
    it.each([
      { timeout: [], buildBudgetMs: '5000' },
      { timeout: ['--timeout', '5s'], buildBudgetMs: '60000' },
    ])(
      'names its log and its plan while it waits, and dev:logs, not a retry, when a --no-open run is still building at its deadline ($timeout)',
      async ({ timeout, buildBudgetMs }) => {
        const projectRoot = await setupFixtureAsync('bare-app');
        await installStubFingerprintAsync(projectRoot);
        const env = {
          ...servingEnv(projectRoot),
          STUB_EXPO_BUILD_DELAY_MS: '15000',
          AGENT_CLI_DETACH_BUILD_TIMEOUT_MS: buildBudgetMs,
        };
        const logLine = `Log: ${path.join(fs.realpathSync.native(projectRoot), DETACHED_LOG_PATH)} (read it with "npx @expo/agent-cli dev:logs")`;
        try {
          const child = spawnAgentCli(
            projectRoot,
            [
              'dev',
              '--ios',
              '--local',
              '--no-open',
              '--detach',
              '--wait-ready',
              '--json',
              ...timeout,
            ],
            { env }
          );
          const output = collectOutput(child);
          expect(await waitForAsync(() => output.stderr.includes(logLine), 4000), output.all).toBe(
            true
          );
          // The plan says what the wait is for.
          expect(
            await waitForAsync(
              () => /Smart start plan[^]*expo run:ios/.test(output.stderr),
              10_000
            ),
            output.all
          ).toBe(true);
          expect(child.exitCode).toBeNull();
          expect(output.stdout).toBe('');

          const result = await waitForExitAsync(child, output);
          expect(result.exitCode, result.all).toBe(22);
          expect(JSON.parse(result.stdout).error).toMatchObject({
            code: 'DEV_DETACH_STILL_BUILDING',
            suggestedCommand: 'npx @expo/agent-cli dev:logs',
          });
        } finally {
          await cleanUpDetachedAsync(projectRoot);
        }
      }
    );
  });

  // @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization — the log path comes first.
  it.each([
    ['names the log of a detached build it follows', 'own', true],
    ['names no log beside a foreground build, whose run wrote none', 'other', false],
  ] as const)('%s', async (_name, logPid, named) => {
    const projectRoot = await setupFixtureAsync('bare-app');
    const logFile = path.join(projectRoot, DETACHED_LOG_PATH);
    await fs.promises.mkdir(path.dirname(logFile), { recursive: true });
    await fs.promises.writeFile(
      logFile,
      `Detached dev run, pid ${logPid === 'own' ? process.pid : process.pid + 1}.\n`
    );
    // The error names the planned port of the run, and another project can answer there.
    const foreign = http.createServer((_request, response) => {
      response.writeHead(200, { 'X-React-Native-Project-Root': '/another/project' }).end();
    });
    await new Promise<void>((resolve) => foreign.listen(0, '127.0.0.1', resolve));
    const { port } = foreign.address() as net.AddressInfo;
    const release = await holdLockAsync(projectRoot, port, {
      phase: 'building',
      localOpenPlatform: 'android',
    });
    try {
      const result = await executeAgentCliAsync(
        projectRoot,
        ['dev', '--android', '--local', '--detach', '--wait-ready', '--json'],
        {
          env: { ...stubExpoEnv(projectRoot), AGENT_CLI_DETACH_BUILD_TIMEOUT_MS: '1000' },
          reject: false,
        }
      );
      expect(JSON.parse(result.stdout).error.code, result.all).toBe('DEV_DETACH_STILL_BUILDING');
      expect(result.stderr.includes(`Log: ${fs.realpathSync.native(logFile)}`), result.all).toBe(
        named
      );
      expect(result.stderr).toContain(`another project answers on port ${port} now`);
    } finally {
      foreign.close();
      release();
    }
  });

  // @ref llp/0004-smart-start-and-project-state.rfc.md §A busy port
  // A second dev server could not hold the lock, so `status` and `dev:stop` could not see it.
  it.each([
    ['ios', 'android'],
    ['android', 'ios'],
  ] as const)(
    'refuses equivalent, changed and foreground repeats beside a ready local %s server, and plans no steps',
    async (platform, other) => {
      const projectRoot = await setupFixtureAsync('go-app');
      const port = await freePortAsync();
      const env = { ...detachEnv(projectRoot, port), STUB_EXPO_LISTEN: '1' };
      const args = [`--${platform}`, '--local', '--no-open', '--detach', '--json'];
      try {
        const first = await executeAgentCliAsync(projectRoot, ['dev', ...args, '--wait-ready'], {
          env,
        });
        const { pid } = JSON.parse(first.stdout);
        expect(JSON.parse(first.stdout)).toMatchObject({ ready: true, port });
        const startedBy = fs.readFileSync(path.join(projectRoot, LAST_REQUEST), 'utf8');

        // The suggested check is the caller's own platform, not the running server's.
        for (const [repeatPlatform, repeatArgs] of [
          [platform, args],
          [platform, [...args, '--wait-ready']],
          [platform, [...args, '--port', String(await freePortAsync()), '--', '--host', 'lan']],
          [platform, [`--${platform}`, '--json']],
          [other, [`--${other}`, '--json']],
        ] as const) {
          const repeated = await executeAgentCliAsync(projectRoot, ['dev', ...repeatArgs], {
            env,
            reject: false,
          });
          expect(repeated.exitCode, repeated.all).toBe(20);
          expect(JSON.parse(repeated.stdout).error).toMatchObject({
            code: 'DEV_SERVER_RUNNING',
            message: expect.stringMatching(
              /platform-specific file.*Metro config.*dev:stop.*run this command again/
            ),
            data: { port, pid, phase: 'serving' },
            suggestedCommand: `npx @expo/agent-cli smoke --${repeatPlatform}`,
          });
        }
        expect(
          readStubExpoInvocations(projectRoot).filter(({ args }) => args[0] === 'start')
        ).toHaveLength(1);
        // The recovery `status` reads is the request that started the running server.
        expect(fs.readFileSync(path.join(projectRoot, LAST_REQUEST), 'utf8')).toBe(startedBy);

        // Whatever the forwarded options make of the last step, the plan does none of them.
        const planned = await executeAgentCliAsync(
          projectRoot,
          ['dev', `--${platform}`, '--plan', '--json', '--', '--no-bundler'],
          { env: stubExpoEnv(projectRoot) }
        );

        expect(planned.exitCode).toBe(0);
        const plan = JSON.parse(planned.stdout);
        expect(plan).toMatchObject({
          steps: [],
          devServerPort: { port, state: 'running', phase: 'serving' },
        });
        expect(plan.reasons).toContainEqual(
          `This project's dev server is already running on port ${port} (pid ${pid}); the run stops instead of starting a second one.`
        );
        expect(plan.followups.map((followup: { id: string }) => followup.id)).toEqual([
          'dev-server-running',
        ]);
      } finally {
        await cleanUpDetachedAsync(projectRoot);
      }
    }
  );

  // @ref llp/0004-smart-start-and-project-state.rfc.md §A native change beside a running dev server
  // The project has no recorded build, so its plan builds. With `--go` it builds nothing, and the
  // running server is for a development build.
  it('names dev:stop and then dev, not smoke, when the plan builds or opens the other app beside the server', async () => {
    const projectRoot = await setupFixtureAsync('go-app');
    await installStubPackageAsync(projectRoot, 'expo-dev-client', '6.0.0');
    const port = await freePortAsync();
    const env = stubExpoEnv(projectRoot);
    const server = spawnAgentCli(projectRoot, ['start', '--port', String(port)], {
      env: { ...env, STUB_EXPO_LISTEN: '1', STUB_EXPO_DELAY_MS: '30000' },
    });

    try {
      expect(await waitForDevLockAsync(projectRoot)).toMatchObject({ port });
      for (const [flags, rebuild, step] of [
        // `--local`: a host that cannot build would take the EAS route, which no next step names.
        ['--ios --local', 'likely', 'run:ios'],
        ['--android --local', 'likely', 'run:android'],
        ['--ios --go', 'other-app', '--go'],
      ] as const) {
        const refused = await executeAgentCliAsync(
          projectRoot,
          ['dev', ...flags.split(' '), '--json'],
          { env, reject: false }
        );

        expect(refused.exitCode, refused.all).toBe(20);
        const { error } = JSON.parse(refused.stdout);
        expect(error).toMatchObject({
          code: 'DEV_SERVER_RUNNING',
          data: { port, phase: 'serving', rebuild },
          suggestedCommand: `npx @expo/agent-cli dev:stop && npx @expo/agent-cli dev ${flags} --json --detach --wait-ready`,
        });
        expect(error.message).not.toContain('smoke --');

        const planned = await executeAgentCliAsync(
          projectRoot,
          ['dev', ...flags.split(' '), '--json', '--plan'],
          { env }
        );
        expect(planned.exitCode, planned.stderr).toBe(0);
        const plan = JSON.parse(planned.stdout);
        expect(plan.steps).toContainEqual(
          expect.objectContaining({ argv: expect.arrayContaining(['expo', step]) })
        );
        expect(plan.followups).toEqual([
          expect.objectContaining({
            id: 'dev-server-restart',
            command: error.suggestedCommand,
          }),
        ]);
      }
    } finally {
      await killAsync(server);
    }
  });

  // @ref llp/0021-honest-reports.rfc.md §The rules
  // The run classified its stop and ended, so the parent ends with the run's own error, not ready.
  it.each([
    {
      // The run is gone before the parent reads its lock.
      name: 'an Expo CLI prompt at once',
      fixture: 'go-app',
      flags: ['--wait-ready'],
      env: {
        STUB_EXPO_DEV_SERVER_PORT: '8396',
        STUB_EXPO_EXIT_CODE: '1',
        STUB_EXPO_STDERR: "Input is required, but 'npx expo' is in non-interactive mode.",
      },
      scenario: 'expo-prompt',
    },
    {
      // The run dies inside the parent's tunnel wait.
      name: 'an Expo CLI prompt during the tunnel wait',
      fixture: 'go-app',
      flags: ['--tunnel'],
      env: {
        STUB_EXPO_DEV_SERVER_PORT: '8397',
        STUB_EXPO_DELAY_MS: '2500',
        STUB_EXPO_EXIT_CODE: '1',
        STUB_EXPO_STDERR: "Input is required, but 'npx expo' is in non-interactive mode.",
      },
      scenario: 'expo-prompt',
    },
    {
      // `run:ios` still launches through AppleScript, and the refusal lands 400 ms after the first
      // `/status` answer. The lock says `serving` by then, or still `building`: both hand on.
      name: 'a launch that dies just after its bundler answered',
      fixture: 'bare-app',
      flags: ['--wait-ready', '--local'],
      env: {
        STUB_EXPO_DEV_SERVER_PORT: '8393',
        STUB_EXPO_LISTEN: '1',
        STUB_EXPO_DELAY_MS: STUB_ALIVE_MS,
        STUB_EXPO_DIE_AFTER_STATUS_MS: '400',
      },
      scenario: 'macos-automation',
    },
    {
      // The same refusal with no `/status` answer before it, so the lock says `building` to the end.
      name: 'a launch that dies before its bundler answered',
      fixture: 'bare-app',
      flags: ['--wait-ready', '--local'],
      env: {
        STUB_EXPO_DEV_SERVER_PORT: '8395',
        STUB_EXPO_DELAY_MS: '1500',
        STUB_EXPO_EXIT_CODE: '1',
        STUB_EXPO_STDERR:
          'Error: osascript -e tell app "System Events" to count processes exited with non-zero code: 1',
      },
      scenario: 'macos-automation',
    },
  ])(
    'ends with the error of the run instead of reporting a dev server that has gone: $name',
    async ({ fixture, flags, env, scenario }) => {
      const projectRoot = await setupFixtureAsync(fixture);
      await installStubFingerprintAsync(projectRoot);

      try {
        const result = await executeAgentCliAsync(
          projectRoot,
          ['dev', '--ios', '--detach', ...flags, '--json'],
          { env: { ...stubExpoEnv(projectRoot), ...env }, reject: false }
        );

        // 7: the CLI worked, and what is left is a step only a person can finish.
        expect(
          result.exitCode,
          `${result.all}\nDetached child log:\n${await fs.promises
            .readFile(path.join(projectRoot, DETACHED_LOG_PATH), 'utf8')
            .catch(() => '(unavailable)')}`
        ).toBe(7);
        expect(JSON.parse(result.stdout).error.needsHuman).toMatchObject({
          scenario,
          detectedBy: 'exit-signature',
        });
      } finally {
        await cleanUpDetachedAsync(projectRoot);
      }
    }
  );

  // Build output is not the error of the run.
  it.each([
    {
      ends: 'fails',
      kill: false,
      env: { STUB_EXPO_DELAY_MS: '1500', STUB_EXPO_EXIT_CODE: '1' },
      code: 'PLAN_STEP_FAILED',
    },
    // A killed run leaves no error, and its output must not stand in for one.
    {
      ends: 'is killed',
      kill: true,
      env: { STUB_EXPO_DELAY_MS: '5000' },
      code: 'DEV_DETACH_FAILED',
    },
  ])(
    'reports a build that $ends as $code when its output holds a handoff block',
    async ({ kill, env, code }) => {
      const projectRoot = await setupFixtureAsync('bare-app');
      await installStubFingerprintAsync(projectRoot);
      const block = formatNeedsHumanBlock(
        needsHumanOf(findNeedsHumanScenario('expo-login')!, { detectedBy: 'exit-signature' })
      ).join('\n');
      const parent = spawnAgentCli(
        projectRoot,
        ['dev', '--ios', '--detach', '--wait-ready', '--local', '--json'],
        {
          env: {
            ...stubExpoEnv(projectRoot),
            STUB_EXPO_DEV_SERVER_PORT: '8398',
            STUB_EXPO_STDOUT: block,
            ...env,
          },
        }
      );
      const output = collectOutput(parent);

      try {
        if (kill) {
          const logFile = path.join(projectRoot, DETACHED_LOG_PATH);
          const printed = () =>
            fs.existsSync(logFile) && fs.readFileSync(logFile, 'utf8').includes(block);
          expect(await waitForAsync(printed, 30_000)).toBe(true);
          process.kill((await readDevLockAsync(projectRoot))!.pid, 'SIGKILL');
        }
        const result = await waitForExitAsync(parent, output);

        expect(result.exitCode, result.all).toBe(1);
        expect(JSON.parse(result.stdout).error).toMatchObject({ code, needsHuman: null });
      } finally {
        await killAsync(parent);
        await cleanUpDetachedAsync(projectRoot);
      }
    }
  );

  // The control for the grace window: a dev server that stays up still reports ready.
  it('still reports ready for a child that stays up', async () => {
    const projectRoot = await setupFixtureAsync('go-app');

    try {
      const result = await executeAgentCliAsync(
        projectRoot,
        ['dev', '--detach', '--wait-ready', '--ios', '--json'],
        {
          env: {
            ...servingEnv(projectRoot),
            STUB_EXPO_DEV_SERVER_PORT: '8392',
            STUB_EXPO_DIE_AFTER_STATUS_MS: '0',
          },
        }
      );

      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({
        port: 8392,
        ready: true,
        phase: 'serving',
      });
    } finally {
      await cleanUpDetachedAsync(projectRoot);
    }
  });

  it('rejects --wait-ready on its own, which would wait for nothing', async () => {
    const projectRoot = await setupFixtureAsync('go-app');

    const result = await executeAgentCliAsync(projectRoot, ['dev', '--wait-ready', '--json'], {
      reject: false,
    });

    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout).error.message).toContain('only means something with --detach');
  });

  it('says in --help that the plain command blocks and --detach does not', async () => {
    const projectRoot = await setupFixtureAsync('go-app');

    const result = await executeAgentCliAsync(projectRoot, ['dev:run', '--help']);

    expect(result.all).toContain('This command blocks');
    expect(result.all).toContain('--detach');
  });
});
