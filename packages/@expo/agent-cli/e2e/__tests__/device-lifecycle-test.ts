// @ref llp/0035-one-device-per-worktree.rfc.md §Release
// Two worktrees share one machine registry and simctl, through the published bin.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

import { parseSimulators } from '../../src/device/simulators';
import { createdSimulatorName } from '../../src/deviceBinding/choose';
import { parseNewestIosRuntime } from '../../src/deviceBinding/ios';
import { deviceStatePath } from '../../src/deviceBinding/lease';
import { digestOf } from '../../src/devLock/address';
import { canonicalizeExistingPath as canonicalRoot } from '../../src/utils/dir';
import type { Binding } from '../../src/deviceBinding/types';
import {
  executeAgentCliAsync,
  getTemporaryPath,
  pathEnvVars,
  readStubExpoInvocations,
  setupFixtureAsync,
  stubExpoEnv,
} from '../utils';
import { installStubXcrunAsync } from './installedAppStubs';

const SIMULATORS = [
  { udid: 'E2E-CLAIM-SIM-A', name: 'iPhone 17' },
  { udid: 'E2E-CLAIM-SIM-B', name: 'iPhone 17 Pro' },
];

describe('device lifecycle across two worktrees', () => {
  let machine: string;
  let expoHome: string;
  let xcrunBin: string;
  let readXcrun: () => string[][];
  const projects: string[] = [];

  beforeEach(async () => {
    // One machine: one stub simctl whose boots both projects see, and one registry.
    machine = getTemporaryPath();
    expoHome = path.join(machine, 'expo-home');
    await fs.promises.mkdir(expoHome, { recursive: true });
    const xcrun = await installStubXcrunAsync(machine, { simulators: SIMULATORS });
    xcrunBin = xcrun.binDir;
    readXcrun = xcrun.calls;
  });

  afterEach(async () => {
    for (const projectRoot of projects.splice(0)) {
      await executeAgentCliAsync(projectRoot, ['dev:stop', '--release', '--json'], {
        env: envFor(projectRoot),
        reject: false,
      });
    }
  });

  function envFor(projectRoot: string): Record<string, string> {
    const { PATH: withExpo = '' } = stubExpoEnv(projectRoot);
    return {
      ...pathEnvVars(`${xcrunBin}${path.delimiter}${withExpo}`),
      __UNSAFE_EXPO_HOME_DIRECTORY: expoHome,
      // This test is about the device, so the harness switch that keeps runs off devices is off;
      // the only device tool here is the stub above.
      AGENT_CLI_NO_DEVICE: '0',
    };
  }

  function bindings(): Binding[] {
    const directory = path.join(expoHome, 'agent-cli', 'bindings');
    return fs.existsSync(directory)
      ? fs
          .readdirSync(directory)
          .filter((name) => name.endsWith('.json'))
          .map((name) => JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8')))
      : [];
  }

  function writeCreatedBinding(options: {
    udid: string;
    name: string;
    root: string;
    expiresIn: number;
  }): void {
    const { udid, name, root, expiresIn } = options;
    const binding: Binding = {
      version: 1,
      device: { backend: 'local-ios', platform: 'ios', udid, name, origin: 'created' },
      projectRoot: root,
      boundAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + expiresIn).toISOString(),
    };
    const directory = path.join(expoHome, 'agent-cli', 'bindings');
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(
      path.join(directory, `${digestOf(root)}-ios-local-ios.json`),
      JSON.stringify(binding)
    );
  }

  function simulators(): { udid: string; name: string; state: string }[] {
    return JSON.parse(fs.readFileSync(path.join(machine, '.xcrun-simulators.json'), 'utf8'));
  }

  /** `dev --ios` in a new project; the device its build step was pinned to, and its root. */
  async function devAsync(): Promise<{ projectRoot: string; runDevice: string | undefined }> {
    const projectRoot = await setupFixtureAsync('dev-client-fresh-app');
    projects.push(projectRoot);
    // The exit code is the stub build's business; the binding is made before the build runs.
    await executeAgentCliAsync(projectRoot, ['dev', '--ios', '--json'], {
      env: envFor(projectRoot),
      reject: false,
    });
    const run = readStubExpoInvocations(projectRoot).find(({ args }) => args[0] === 'run:ios');
    return {
      projectRoot: canonicalRoot(projectRoot),
      runDevice: run?.args[run.args.indexOf('--device') + 1],
    };
  }

  // Off macOS the toolchain probe settles iOS as impossible, so the plan never runs `expo run:ios`.
  it.skipIf(process.platform !== 'darwin')(
    'creates one simulator per worktree, keeps it on stop, and deletes it on release',
    async () => {
      const first = await devAsync();
      const second = await devAsync();

      const byRoot = new Map(
        bindings().map((binding) => [
          binding.projectRoot,
          binding.device.backend === 'local-ios' ? binding.device.udid : null,
        ])
      );
      expect(byRoot.get(first.projectRoot)).toBe(first.runDevice);
      expect(byRoot.get(second.projectRoot)).toBe(second.runDevice);
      expect(first.runDevice).toBeDefined();
      expect(first.runDevice).not.toBe(second.runDevice);
      expect(
        readXcrun()
          .filter((args) => args[0] === 'simctl' && args[1] === 'bootstatus')
          .map((args) => args[2])
          .sort()
      ).toEqual([first.runDevice, second.runDevice].sort());

      const status = await executeAgentCliAsync(projects[0]!, ['status', '--json'], {
        env: envFor(projects[0]!),
      });
      expect(JSON.parse(status.stdout).binding).toEqual([
        expect.objectContaining({ id: first.runDevice, origin: 'created', state: 'up' }),
      ]);
      const plan = await executeAgentCliAsync(
        projects[1]!,
        ['dev', '--ios', '--local', '--plan', '--device', first.runDevice!, '--json'],
        { env: envFor(projects[1]!) }
      );
      expect(plan.exitCode).toBe(0);
      expect(JSON.parse(plan.stdout)).toMatchObject({
        explicitDevice: {
          refuses: true,
          summary: expect.stringContaining(`is bound to the worktree ${first.projectRoot}`),
          how: 'npx @expo/agent-cli dev --ios --local --json --detach --wait-ready',
        },
        followups: expect.arrayContaining([
          expect.objectContaining({
            id: 'device-refusal',
            command: 'npx @expo/agent-cli dev --ios --local --json --detach --wait-ready',
          }),
        ]),
      });
      expect(JSON.parse(plan.stdout).followups.map(({ id }: { id: string }) => id)).not.toContain(
        'dev'
      );
      expect(bindings()).toHaveLength(2);

      const kept = await executeAgentCliAsync(projects[0]!, ['dev:stop', '--json'], {
        env: envFor(projects[0]!),
      });
      const [device] = JSON.parse(kept.stdout).devices;
      expect(device).toMatchObject({ id: first.runDevice, released: null });
      expect(simulators()).toContainEqual(
        expect.objectContaining({ udid: first.runDevice, state: 'Booted' })
      );

      // The caller runs the command that the reason names.
      const command = /use npx @expo\/agent-cli (.+) to delete it$/.exec(device.reason)![1]!;
      const stopped = await executeAgentCliAsync(projects[0]!, command.split(' '), {
        env: envFor(projects[0]!),
      });
      expect(stopped.stdout).toContain(
        `Released ${device.name}: deleted; the next "npx @expo/agent-cli dev" creates a new one`
      );
      expect(simulators().map(({ udid }) => udid)).toEqual([
        ...SIMULATORS.map(({ udid }) => udid),
        second.runDevice,
      ]);
      expect(
        readXcrun()
          .filter(([, verb]) => verb === 'shutdown' || verb === 'delete')
          .map((args) => args.slice(1))
      ).toEqual([
        ['shutdown', first.runDevice],
        ['delete', first.runDevice],
      ]);
      expect(bindings().map((binding) => binding.projectRoot)).toEqual([second.projectRoot]);
    }
  );

  // @ref llp/0035-one-device-per-worktree.rfc.md §Lifecycle output
  // The detached child's acquisition lines go to its log, so the parent names the device itself.
  it.skipIf(process.platform !== 'darwin')('names the bound device when dev detaches', async () => {
    const projectRoot = await setupFixtureAsync('go-app');
    projects.push(projectRoot);
    const env = {
      ...envFor(projectRoot),
      STUB_EXPO_DELAY_MS: '20000',
      STUB_EXPO_DEV_SERVER_PORT: '8396',
    };

    // `--no-open`: opening the app would install Expo Go on the stub simulator.
    const started = await executeAgentCliAsync(
      projectRoot,
      ['dev', '--ios', '--detach', '--no-open', '--json'],
      { env }
    );
    const [binding] = bindings();
    expect(binding?.device.backend).toBe('local-ios');
    const { name, udid } = binding!.device as { name: string; udid: string };
    expect(JSON.parse(started.stdout).device).toEqual(
      expect.objectContaining({ platform: 'ios', id: udid, name, origin: 'created' })
    );

    await executeAgentCliAsync(projectRoot, ['dev:stop'], { env });
    const reused = await executeAgentCliAsync(
      projectRoot,
      ['dev', '--ios', '--detach', '--no-open'],
      { env }
    );
    expect(reused.stdout).toContain(`Device       ${name} (${udid}) · created`);
  });

  // @ref llp/0035-one-device-per-worktree.rfc.md §Idle limit
  it.skipIf(process.platform !== 'darwin').each([
    { name: 'deletes it and says so in the foreground', flags: [], deleted: true },
    { name: 'deletes it and says so when it detaches', flags: ['--detach'], deleted: true },
    { name: 'keeps the one that --device names', flags: ['--device', 'SIM-IDLE'], deleted: false },
    { name: 'keeps it for a --plan', flags: ['--plan'], deleted: false },
  ])("dev beside another worktree's idle simulator $name", async ({ flags, deleted }) => {
    const idle = { udid: 'SIM-IDLE', name: 'agent-cli 0b7d41c2' };
    const root = path.join(canonicalRoot(machine), 'idle-worktree');
    fs.mkdirSync(root);
    await installStubXcrunAsync(machine, { simulators: [idle] });
    writeCreatedBinding({ ...idle, root, expiresIn: -8 * 24 * 3_600_000 });
    const projectRoot = await setupFixtureAsync('go-app');
    projects.push(projectRoot);

    const { stderr } = await executeAgentCliAsync(
      projectRoot,
      ['dev', '--ios', '--no-open', ...flags],
      { env: { ...envFor(projectRoot), STUB_EXPO_DEV_SERVER_PORT: '8397' }, reject: false }
    );

    const line = `Deleted simulator ${idle.name}: its worktree ${root} did not use it for 7 days.`;
    expect(stderr.includes(line), stderr).toBe(deleted);
    expect(simulators().some(({ udid }) => udid === idle.udid)).toBe(!deleted);
  });

  // @ref llp/0035-one-device-per-worktree.rfc.md §Reap
  // @ref llp/0035-one-device-per-worktree.rfc.md §Simulator report
  it.skipIf(process.platform !== 'darwin')(
    'dev:stop --release deletes the simulator of a deleted worktree and says what it did with every agent-cli simulator',
    async () => {
      const projectRoot = await setupFixtureAsync('go-app');
      projects.push(projectRoot);
      const own = canonicalRoot(projectRoot);
      const roots = {
        deleted: path.join(canonicalRoot(machine), 'deleted-worktree'),
        busy: path.join(canonicalRoot(machine), 'busy-worktree'),
        idle: path.join(canonicalRoot(machine), 'idle-worktree'),
      };
      const hour = 3_600_000;
      const bound = [
        { udid: 'SIM-OWN', name: createdSimulatorName(digestOf(own)), root: own, expiresIn: hour },
        { udid: 'SIM-DELETED', name: 'agent-cli 325a2145', root: roots.deleted, expiresIn: hour },
        { udid: 'SIM-BUSY', name: 'agent-cli 91d0b3f2', root: roots.busy, expiresIn: hour },
        {
          udid: 'SIM-IDLE',
          name: 'agent-cli 0b7d41c2',
          root: roots.idle,
          expiresIn: -203.5 * hour,
        },
      ];
      const loose = [
        { udid: 'SIM-LOOSE-1', name: 'agent-cli 1f0c2a6e' },
        // The same name as a bound simulator: the udid decides, never the name.
        { udid: 'SIM-LOOSE-2', name: 'agent-cli 91d0b3f2' },
      ];
      /** The whole machine again: the first run deletes two simulators. */
      async function seedAsync() {
        await installStubXcrunAsync(machine, {
          simulators: [...bound, ...loose, { udid: 'SIM-HUMAN', name: 'iPhone 17' }],
        });
        for (const root of [roots.busy, roots.idle]) fs.mkdirSync(root, { recursive: true });
        bound.forEach(writeCreatedBinding);
      }
      const env = envFor(projectRoot);

      await seedAsync();
      const text = await executeAgentCliAsync(projectRoot, ['dev:stop', '--release'], { env });
      expect(text.exitCode).toBe(0);
      expect(text.stderr).toContain(
        `Deleted simulator agent-cli 325a2145: its worktree ${roots.deleted} no longer exists.`
      );
      const lines = text.stdout.split('\n');
      const first = lines.findIndex((line) => line.startsWith('Simulators'));
      expect(lines.slice(first, first + 5)).toEqual([
        'Simulators: 4 named "agent-cli" remain. 2 bound to a worktree, 2 bound to no worktree',
        '  "npx @expo/agent-cli dev --ios" deletes a bound simulator when its worktree no longer exists or did not use it for 7 days.',
        '  Not deleted. No worktree uses these, and the CLI does not delete them. To delete them, run:',
        '    xcrun simctl delete SIM-LOOSE-1',
        '    xcrun simctl delete SIM-LOOSE-2',
      ]);

      await seedAsync();
      const stopped = await executeAgentCliAsync(projectRoot, ['dev:stop', '--release', '--json'], {
        env,
      });
      expect(stopped.exitCode).toBe(0);
      const report = JSON.parse(stopped.stdout);
      expect(report.reaped).toEqual([
        expect.objectContaining({
          id: 'SIM-DELETED',
          backend: 'local-ios',
          released: true,
          shutDown: true,
          reason: 'deleted-worktree',
          projectRoot: roots.deleted,
          devServerCleanup: 'not-checked',
        }),
      ]);
      const named = { name: expect.stringMatching(/^agent-cli /) };
      expect(report.simulators).toEqual({
        error: null,
        unreadableFiles: [],
        verdicts: [
          { ...named, kind: 'in-use', udid: 'SIM-BUSY', projectRoot: roots.busy },
          { ...named, kind: 'parked', udid: 'SIM-IDLE', projectRoot: roots.idle, idleHours: 203 },
          ...loose.map(({ udid }) => ({
            ...named,
            kind: 'unbound',
            udid,
            deleteCommand: `xcrun simctl delete ${udid}`,
          })),
        ],
      });
      const deleted = ['SIM-OWN', 'SIM-DELETED'];
      expect(readXcrun().flatMap(([, verb, udid]) => (verb === 'delete' ? [udid] : []))).toEqual([
        ...deleted,
        ...deleted,
      ]);
      expect(
        bindings()
          .map((binding) => binding.projectRoot)
          .sort()
      ).toEqual([roots.busy, roots.idle].sort());
    }
  );

  // @ref llp/0035-one-device-per-worktree.rfc.md §Retire
  // No stub here: this proves what the real `simctl` does. It makes simulators and deletes them, so
  // a developer's Mac runs it only with the variable.
  const realSimctl =
    process.platform === 'darwin' && !!(process.env.CI || process.env.AGENT_CLI_LIVE_SIMCTL);
  describe.skipIf(!realSimctl)('with the real simctl', () => {
    const made: string[] = [];
    const simctl = (...args: string[]) =>
      execFileSync('xcrun', ['simctl', ...args], { encoding: 'utf8' }).trim();
    const listed = (udid: string) =>
      parseSimulators(simctl('list', 'devices', '-j'))!.find((each) => each.udid === udid);

    afterEach(() => {
      for (const udid of made.splice(0)) if (listed(udid)) simctl('delete', udid);
    });

    /** A real simulator that `dev` made for `root`, as its record says. */
    function makeSimulator(name: string, root: string, expiresIn: number): string {
      const { identifier, deviceType } = parseNewestIosRuntime(simctl('list', 'runtimes', '-j'))!;
      const udid = simctl('create', name, deviceType, identifier);
      made.push(udid);
      fs.mkdirSync(root, { recursive: true });
      writeCreatedBinding({ udid, name, root, expiresIn });
      return udid;
    }

    const runAsync = (projectRoot: string, args: string[]) =>
      executeAgentCliAsync(projectRoot, args, {
        env: { __UNSAFE_EXPO_HOME_DIRECTORY: expoHome, AGENT_CLI_NO_DEVICE: '0' },
        reject: false,
      });

    it('dev:stop --release deletes a booted simulator, and keeps one that a person renamed', async () => {
      const root = canonicalRoot(await setupFixtureAsync('go-app'));
      const releaseAsync = async () =>
        JSON.parse((await runAsync(root, ['dev:stop', '--release', '--json'])).stdout).devices;

      const booted = makeSimulator('agent-cli 00000001', root, 3_600_000);
      simctl('boot', booted);
      expect(await releaseAsync()).toMatchObject([{ released: true, shutDown: true }]);
      expect(listed(booted)).toBeUndefined();

      const renamed = makeSimulator('agent-cli 00000002', root, 3_600_000);
      simctl('rename', renamed, 'My demo phone');
      expect(await releaseAsync()).toMatchObject([{ released: true, shutDown: false }]);
      expect(listed(renamed)).toMatchObject({ name: 'My demo phone' });
    }, 300_000);

    // TEMPORARY: facts for the review of this pull request. The next commit removes it.
    it('PROBE', async () => {
      const facts: string[] = [];
      const timed = (label: string, work: () => unknown) => {
        const from = Date.now();
        let said = '';
        try {
          said = String(work() ?? '').slice(0, 300);
        } catch (error) {
          said = `threw ${(error as { status?: number }).status}: ${String((error as { stderr?: string }).stderr).slice(0, 300)}`;
        }
        facts.push(`${label}: ${Date.now() - from} ms ${said}`);
      };
      const root = path.join(canonicalRoot(machine), 'probe');
      const [a, b] = ['agent-cli 0000000a', 'agent-cli 0000000b'].map((name) =>
        makeSimulator(name, root, 0)
      ) as [string, string];
      const old = new Date(Date.now() - 8 * 24 * 3_600_000);
      const dates = (label: string) => {
        for (const [name, udid] of Object.entries({ a, b })) {
          const ageMs = Math.round(Date.now() - fs.statSync(deviceStatePath(udid)).mtimeMs);
          facts.push(`${label} ${name}: plist age ${ageMs} ms, ${JSON.stringify(listed(udid))}`);
        }
      };
      const sleepAsync = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
      fs.utimesSync(deviceStatePath(b), old, old);
      dates('created, b aged 8 days');
      timed('boot a', () => simctl('boot', a));
      dates('a booted');
      timed('bootstatus a', () => void simctl('bootstatus', a));
      await sleepAsync(3000);
      fs.utimesSync(deviceStatePath(a), old, old);
      await sleepAsync(3000);
      dates('a runs, a aged 8 days');
      timed('kill the service', () =>
        execFileSync('killall', ['-9', 'com.apple.CoreSimulator.CoreSimulatorService'])
      );
      await sleepAsync(3000);
      timed('list after the kill', () => void listed(a));
      dates('service restarted');
      timed('shutdown a', () => simctl('shutdown', a));
      dates('a shut down');
      timed('plist', () =>
        execFileSync('plutil', ['-p', deviceStatePath(a)], { encoding: 'utf8' })
      );
      timed('disk use of a', () =>
        execFileSync('du', ['-sk', path.dirname(deviceStatePath(a))], { encoding: 'utf8' })
      );
      timed('delete a, which ran', () => simctl('delete', a));
      timed('delete b, never booted', () => simctl('delete', b));
      timed('delete a again', () => simctl('delete', a));
      timed('xcode', () => execFileSync('xcodebuild', ['-version'], { encoding: 'utf8' }));
      fs.writeSync(2, `\nPROBE FACTS\n${facts.join('\n')}\n`);
    }, 600_000);

    // @ref llp/0035-one-device-per-worktree.rfc.md §Idle limit
    it('dev --ios deletes an idle simulator, and keeps one that stopped today', async () => {
      const age = -8 * 24 * 3_600_000;
      const date = new Date(Date.now() + age);
      const [idle, used] = ['agent-cli 00000003', 'agent-cli 00000004'].map((name) => {
        const udid = makeSimulator(name, path.join(canonicalRoot(machine), name), age);
        fs.utimesSync(deviceStatePath(udid), date, date);
        return udid;
      }) as [string, string];
      // The limit reads these two dates, and no Apple document names them.
      const second = 1000;
      const boot = Date.now() - second;
      simctl('boot', used);
      expect(listed(used)!.lastBootedAt).toBeGreaterThan(boot);
      const stop = Date.now() - second;
      simctl('shutdown', used);
      expect(fs.statSync(deviceStatePath(used)).mtimeMs).toBeGreaterThan(stop);

      // A taken port stops `dev` after the deletes, and before it makes a simulator of its own.
      const server = net.createServer().listen(0);
      await new Promise((resolve) => server.once('listening', resolve));
      const { port } = server.address() as net.AddressInfo;
      const { stderr } = await runAsync(await setupFixtureAsync('go-app'), [
        'dev',
        '--ios',
        '--no-open',
        '--port',
        String(port),
      ]);
      server.close();

      expect(stderr).toContain('Deleted simulator agent-cli 00000003: ');
      expect(listed(idle)).toBeUndefined();
      expect(listed(used)).toMatchObject({ state: 'Shutdown' });
      expect(bindings()).toMatchObject([{ device: { udid: used } }]);
    }, 300_000);
  });
});
