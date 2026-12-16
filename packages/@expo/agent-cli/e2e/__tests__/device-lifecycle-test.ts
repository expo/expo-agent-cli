// @ref llp/0035-one-device-per-worktree.rfc.md §Release
// Two worktrees share one machine registry and simctl, through the published bin.
import fs from 'node:fs';
import path from 'node:path';

import { createdSimulatorName } from '../../src/deviceBinding/choose';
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
    'creates one simulator per worktree, keeps it on stop, and parks it on release',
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
      expect(JSON.parse(kept.stdout).devices).toEqual([
        expect.objectContaining({ id: first.runDevice, released: null }),
      ]);
      expect(readXcrun().some((args) => args[1] === 'shutdown')).toBe(false);
      const stopped = await executeAgentCliAsync(
        projects[0]!,
        ['dev:stop', '--release', '--json'],
        {
          env: envFor(projects[0]!),
        }
      );
      // This CLI booted the simulator, so the stop shuts it down before it gives the binding back.
      expect(JSON.parse(stopped.stdout).devices).toEqual([
        expect.objectContaining({
          id: first.runDevice,
          backend: 'local-ios',
          platform: 'ios',
          released: true,
          shutDown: true,
          reason: null,
        }),
      ]);
      expect(readXcrun().filter((args) => args[0] === 'simctl' && args[1] === 'shutdown')).toEqual([
        ['simctl', 'shutdown', first.runDevice],
      ]);
      expect(bindings()).toHaveLength(2);
      expect(
        Date.parse(bindings().find((b) => b.projectRoot === first.projectRoot)!.expiresAt)
      ).toBeLessThanOrEqual(Date.now());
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
      const directory = path.join(expoHome, 'agent-cli', 'bindings');
      /** The whole machine again: the first run deletes one simulator and parks another. */
      async function seedAsync() {
        await installStubXcrunAsync(machine, {
          simulators: [...bound, ...loose, { udid: 'SIM-HUMAN', name: 'iPhone 17' }],
        });
        await fs.promises.mkdir(directory, { recursive: true });
        for (const root of [roots.busy, roots.idle]) fs.mkdirSync(root, { recursive: true });
        for (const { udid, name, root, expiresIn } of bound) {
          const binding: Binding = {
            version: 1,
            device: { backend: 'local-ios', platform: 'ios', udid, name, origin: 'created' },
            projectRoot: root,
            boundAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + expiresIn).toISOString(),
          };
          fs.writeFileSync(
            path.join(directory, `${digestOf(root)}-ios-local-ios.json`),
            JSON.stringify(binding)
          );
        }
      }
      const env = envFor(projectRoot);

      await seedAsync();
      const text = await executeAgentCliAsync(projectRoot, ['dev:stop', '--release'], { env });
      expect(text.exitCode).toBe(0);
      const lines = text.stdout.split('\n');
      const first = lines.findIndex((line) => line.startsWith('Simulators'));
      expect(lines.slice(first, first + 12)).toEqual([
        'Simulators 6 named "agent-cli": 1 deleted, 1 in use, 2 kept for a worktree, 2 that no worktree uses',
        '  Deleted. The worktree no longer exists:',
        `    agent-cli 325a2145  ${roots.deleted}`,
        '  Kept. A worktree uses it now:',
        `    agent-cli 91d0b3f2  ${roots.busy}`,
        '  Kept for this worktree. "dev" starts it again:',
        `    ${bound[0]!.name}  idle for less than 1 hour`,
        '  Kept. The worktree still exists and does not use it now. To remove one, delete its worktree, then run "dev:stop --release" again:',
        `    agent-cli 0b7d41c2  ${roots.idle}  idle for 203 hours`,
        '  Kept. No worktree uses these, and the CLI does not delete them. To delete them, run:',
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
        verdicts: [
          { ...named, kind: 'deleted', udid: 'SIM-DELETED', projectRoot: roots.deleted },
          { ...named, kind: 'parked', udid: 'SIM-OWN', projectRoot: own, own: true, idleHours: 0 },
          { ...named, kind: 'in-use', udid: 'SIM-BUSY', projectRoot: roots.busy, own: false },
          {
            ...named,
            kind: 'parked',
            udid: 'SIM-IDLE',
            projectRoot: roots.idle,
            own: false,
            idleHours: 203,
          },
          ...loose.map(({ udid }) => ({
            ...named,
            kind: 'unbound',
            udid,
            state: 'Shutdown',
            deleteCommand: `xcrun simctl delete ${udid}`,
          })),
        ],
      });
      // The CLI deletes only the simulator of the deleted worktree.
      expect(readXcrun().filter((args) => args[1] === 'delete')).toEqual([
        ['simctl', 'delete', 'SIM-DELETED'],
        ['simctl', 'delete', 'SIM-DELETED'],
      ]);
      expect(bindings().map((binding) => binding.projectRoot)).not.toContain(roots.deleted);
    }
  );
});
