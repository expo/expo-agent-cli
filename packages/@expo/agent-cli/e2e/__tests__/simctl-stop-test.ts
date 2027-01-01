// @ref llp/0035-one-device-per-worktree.rfc.md §Retire
// @ref llp/0035-one-device-per-worktree.rfc.md §Idle limit
//
// No stub `simctl` here: this proves what the real one does to real simulators. A developer's Mac
// runs it only with the variable. The macOS job of CI selects this file by the `stop-test` in its
// name and this describe by its first words, and `shard-weights.json` makes it start last, because
// a boot slows each test beside it.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';

import { parseSimulators } from '../../src/device/simulators';
import { parseNewestIosRuntime } from '../../src/deviceBinding/ios';
import { deviceStatePath } from '../../src/deviceBinding/lease';
import { executeAgentCliAsync, expoHomeOf, getTemporaryPath, setupFixtureAsync } from '../utils';
import { bindingFixture } from './installedAppStubs';

const realSimctl =
  process.platform === 'darwin' && !!(process.env.CI || process.env.AGENT_CLI_LIVE_SIMCTL);

const DAY_MS = 24 * 3_600_000;

/** `simctl list` can wait for a boot to end, longer than the CLI waits for the list: use `bootstatus`. */
const simctl = (...args: string[]) =>
  execFileSync('xcrun', ['simctl', ...args], { encoding: 'utf8' }).trim();
const listed = (udid: string) =>
  parseSimulators(simctl('list', 'devices', '-j'))!.find((simulator) => simulator.udid === udid);

describe.skipIf(!realSimctl)('two worktrees, two simulators with the real simctl', () => {
  const made: string[] = [];
  afterEach(() => {
    for (const udid of made.splice(0)) if (listed(udid)) simctl('delete', udid);
  }, 300_000);

  /** A simulator that `dev` made for `projectRoot` and that nobody used for 8 days. */
  async function makeIdleSimulatorAsync(projectRoot: string, name: string): Promise<string> {
    const { identifier, deviceType } = parseNewestIosRuntime(simctl('list', 'runtimes', '-j'))!;
    const udid = simctl('create', name, deviceType, identifier);
    made.push(udid);
    const lastUse = new Date(Date.now() - 8 * DAY_MS);
    fs.utimesSync(deviceStatePath(udid), lastUse, lastUse);
    await bindingFixture(projectRoot, udid, name, lastUse.toISOString());
    return udid;
  }

  it('dev deletes the idle one and keeps the one that ran today, and dev:stop --release deletes that one', async () => {
    const expoHome = getTemporaryPath();
    fs.mkdirSync(expoHome, { recursive: true });
    const [idleRoot, usedRoot, devRoot] = (await Promise.all(
      [0, 1, 2].map(async () => {
        const projectRoot = await setupFixtureAsync('go-app');
        fs.symlinkSync(expoHome, expoHomeOf(projectRoot));
        return projectRoot;
      })
    )) as [string, string, string];
    const runAsync = (projectRoot: string, ...args: string[]) =>
      executeAgentCliAsync(projectRoot, args, { env: { AGENT_CLI_NO_DEVICE: '0' }, reject: false });
    const releaseAsync = async () =>
      JSON.parse((await runAsync(usedRoot, 'dev:stop', '--release', '--json')).stdout).devices;

    const idle = await makeIdleSimulatorAsync(idleRoot, 'agent-cli 00000001');
    const used = await makeIdleSimulatorAsync(usedRoot, 'agent-cli 00000002');
    // The 7 day limit reads these two dates, and no Apple document names them.
    const beforeBoot = Date.now() - 1000;
    simctl('bootstatus', used, '-b');
    expect(listed(used)!.lastBootedAt).toBeGreaterThan(beforeBoot);
    const beforeShutdown = Date.now() - 1000;
    simctl('shutdown', used);
    expect(fs.statSync(deviceStatePath(used)).mtimeMs).toBeGreaterThan(beforeShutdown);

    // A taken port stops `dev` after the deletes, and before it makes a simulator of its own.
    const server = net.createServer().listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    const { port } = server.address() as net.AddressInfo;
    const dev = await runAsync(devRoot, 'dev', '--ios', '--no-open', '--port', String(port));
    server.close();
    expect(dev.stderr).toContain('Deleted simulator agent-cli 00000001: ');
    expect(listed(idle)).toBeUndefined();
    expect(listed(used)).toMatchObject({ state: 'Shutdown' });

    simctl('bootstatus', used, '-b');
    expect(await releaseAsync()).toMatchObject([{ released: true, shutDown: true }]);
    expect(listed(used)).toBeUndefined();

    const renamed = await makeIdleSimulatorAsync(usedRoot, 'agent-cli 00000003');
    simctl('rename', renamed, 'My demo phone');
    expect(await releaseAsync()).toMatchObject([{ released: true, shutDown: false }]);
    expect(listed(renamed)).toMatchObject({ name: 'My demo phone' });
  }, 600_000);
});
