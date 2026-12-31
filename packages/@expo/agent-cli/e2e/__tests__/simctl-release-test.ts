// @ref llp/0035-one-device-per-worktree.rfc.md §Retire
// The other suites stub `simctl`. This one asks the real tool, so it is opt-in: it creates two
// simulators and deletes them.
import { execFileSync } from 'node:child_process';

import { parseSimulators } from '../../src/device/simulators';
import { parseNewestIosRuntime } from '../../src/deviceBinding/ios';
import { executeAgentCliAsync, setupFixtureAsync } from '../utils';
import { bindingFixture } from './installedAppStubs';

const simctlIt = process.env.AGENT_CLI_LIVE_SIMCTL === '1' ? it : it.skip;

const simctl = (...args: string[]) =>
  execFileSync('xcrun', ['simctl', ...args], { encoding: 'utf8' }).trim();
const listed = (udid: string) =>
  parseSimulators(simctl('list', 'devices', '-j'))!.find((simulator) => simulator.udid === udid);

const created: string[] = [];
afterEach(() => {
  for (const udid of created.splice(0)) if (listed(udid)) simctl('delete', udid);
});

simctlIt(
  'dev:stop --release deletes a booted simulator, and keeps one that a person renamed',
  async () => {
    const { identifier, deviceType } = parseNewestIosRuntime(simctl('list', 'runtimes', '-j'))!;
    async function boundAsync(name: string) {
      const udid = simctl('create', name, deviceType, identifier);
      created.push(udid);
      const projectRoot = await setupFixtureAsync('go-app');
      await bindingFixture(projectRoot, udid, name);
      const releaseAsync = async () => {
        const { stdout } = await executeAgentCliAsync(
          projectRoot,
          ['dev:stop', '--release', '--json'],
          { env: { AGENT_CLI_NO_DEVICE: '0' } }
        );
        return JSON.parse(stdout).devices;
      };
      return { udid, releaseAsync };
    }

    const booted = await boundAsync('agent-cli 00000001');
    simctl('boot', booted.udid);
    // The 7 day limit reads this field, and no Apple document names it.
    expect(listed(booted.udid)!.lastBootedAt).toBeGreaterThan(Date.now() - 600_000);
    expect(await booted.releaseAsync()).toMatchObject([{ released: true, shutDown: true }]);
    expect(listed(booted.udid)).toBeUndefined();

    const renamed = await boundAsync('agent-cli 00000002');
    simctl('rename', renamed.udid, 'My demo phone');
    expect(await renamed.releaseAsync()).toMatchObject([{ released: true, shutDown: false }]);
    expect(listed(renamed.udid)).toMatchObject({ name: 'My demo phone' });
  },
  300_000
);
