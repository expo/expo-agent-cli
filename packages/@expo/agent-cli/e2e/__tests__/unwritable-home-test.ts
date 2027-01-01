// @ref llp/0035-one-device-per-worktree.rfc.md §Unwritable registry
// An agent sandbox often lets a command read the Expo home and not write it. `chmod` gives the same
// answer on POSIX, except to root; Windows ignores the mode of a directory.
import fs from 'node:fs';
import path from 'node:path';

import { appRuntime, runtimeTarget } from '../runtimeTargetFixtures';
import { startStubDevServerAsync } from '../stubDevServer';
import {
  cloudBindingFile,
  installStubEasAsync,
  stubEasArgs,
  stubEasCommands,
  writeCloudBindingAsync,
} from '../stubEas';
import {
  executeAgentCliAsync,
  expoHomeOf,
  freePortAsync,
  getTemporaryPath,
  installStubFingerprintAsync,
  setupFixtureAsync,
} from '../utils';
import {
  EMULATOR_SERIAL,
  installStubAdbAsync,
  installStubEmulatorAsync,
  installStubXcrunAsync,
} from './installedAppStubs';
import { attachArgs } from './smokeFixtures';

const SESSION = '01a160c1';
const APP_ID = 'host.exp.exponent';
const homes: string[] = [];

afterEach(() => homes.splice(0).forEach((home) => setMode(home, 0o755)));

function setMode(home: string, mode: number) {
  const registry = path.join(home, 'agent-cli', 'bindings');
  const directories = [home, path.dirname(registry), registry];
  fs.chmodSync(home, 0o755);
  for (const directory of directories.filter((each) => fs.existsSync(each)).reverse()) {
    fs.chmodSync(directory, mode);
  }
}

async function setupAsync({ bound = false, noDevice = '0' } = {}) {
  const root = fs.realpathSync(await setupFixtureAsync('go-app'));
  await installStubFingerprintAsync(root);
  await installStubEasAsync(root);
  await installStubXcrunAsync(root, { bind: false });
  const adb = await installStubAdbAsync(root, APP_ID, { bound });
  const home = expoHomeOf(root);
  fs.mkdirSync(home, { recursive: true });
  const runAsync = (args: string[], { mode = 0o555, env = {} } = {}) => {
    homes.push(home);
    setMode(home, mode);
    return executeAgentCliAsync(root, args, {
      reject: false,
      env: { ...adb.env, AGENT_CLI_NO_DEVICE: noDevice, ...env },
    });
  };
  return { root, home, runAsync };
}

describe.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'an Expo home that cannot be written',
  () => {
    // In a home that can be written, a lock that the command does not need leaves a directory.
    it.each([
      { flags: [], mode: 0o755 },
      { flags: ['--eas'], mode: 0o755 },
      { flags: ['--release'], mode: 0o555 },
    ])('dev:stop $flags with no record exits 0 and writes nothing', async ({ flags, mode }) => {
      const { home, runAsync } = await setupAsync();

      const result = await runAsync(['dev:stop', ...flags, '--json'], { mode });

      expect(result.exitCode, result.all).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ reaped: [], deviceError: null });
      expect(fs.readdirSync(home)).toEqual([]);
    });

    it('dev:stop keeps the session of a deleted worktree and names the command that stops it', async () => {
      const { root, home, runAsync } = await setupAsync();
      await writeCloudBindingAsync(home, getTemporaryPath(), { id: SESSION });

      const result = await runAsync(['dev:stop', '--json']);

      expect(result.exitCode, result.all).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({
        reaped: [
          {
            id: SESSION,
            released: null,
            shutDown: false,
            reason: expect.stringMatching(
              `^deleted-worktree: .* cannot be written .*\nHow: .* simulator:stop --id ${SESSION}"`
            ),
          },
        ],
        deviceError: null,
      });
      expect(result.stderr).toContain(`simulator:stop --id ${SESSION}`);
      expect(stubEasArgs(root)).toEqual([]);
    });

    it.each([
      { listed: 'lists', env: { STUB_SIM_ID: SESSION } },
      { listed: 'does not list', env: { STUB_SIM_SESSIONS: '0' } },
    ])('dev:stop --eas stops a session that EAS $listed, and its record stays', async ({ env }) => {
      const { root, home, runAsync } = await setupAsync();
      await writeCloudBindingAsync(home, root, { id: SESSION });

      const result = await runAsync(['dev:stop', '--eas', '--json'], { env });

      expect(result.exitCode, result.all).toBe(0);
      expect(stubEasArgs(root)).toContainEqual(
        expect.arrayContaining(['simulator:stop', '--id', SESSION])
      );
      expect(JSON.parse(result.stdout)).toMatchObject({
        devices: [
          {
            id: SESSION,
            released: null,
            shutDown: true,
            reason: expect.stringContaining('cannot be written'),
          },
        ],
        followups: expect.arrayContaining([
          expect.objectContaining({
            why: expect.stringContaining('is stopped, but its record stays'),
          }),
        ]),
      });
      expect(fs.existsSync(cloudBindingFile(home, root))).toBe(true);
    });

    it.each([
      { flags: [], noDevice: '0', hidden: 'home', mode: 0o000 },
      { flags: [], noDevice: '0', hidden: 'record', mode: 0o555 },
      { flags: ['--eas'], noDevice: '1', hidden: 'home', mode: 0o000 },
      { flags: ['--eas'], noDevice: '1', hidden: 'record', mode: 0o555 },
    ])(
      'dev:stop $flags says that it cannot read the record of a session in a hidden $hidden',
      async ({ flags, noDevice, mode }) => {
        const { root, home, runAsync } = await setupAsync({ noDevice });
        await writeCloudBindingAsync(home, root, { id: SESSION });
        fs.chmodSync(cloudBindingFile(home, root), 0o000);

        const result = await runAsync(['dev:stop', ...flags, '--json'], { mode });

        expect(result.exitCode, result.all).toBe(20);
        expect(JSON.parse(result.stdout).deviceError).toMatch(
          /^The binding file .* cannot be read \(EACCES\)\.\nHow: let this command read the files in/
        );
      }
    );

    it('does not say that no session runs, or that a record must be deleted, when it cannot read the record', async () => {
      const { root, home, runAsync } = await setupAsync({ bound: true });
      await writeCloudBindingAsync(home, root, { id: SESSION });

      const [stop, verb, status] = await Promise.all(
        [['dev:stop', '--eas'], ['runtime:stop', '--android'], ['status']].map((args) =>
          runAsync(args, { mode: 0o000, env: { STUB_SIM_ID: SESSION } })
        )
      );

      expect(stop!.stdout).toMatch(/^Session none known · .* cannot be read/m);
      expect(verb!.exitCode, verb!.all).toBe(7);
      expect(verb!.stderr).toMatch(
        /cannot be read \(EACCES\)\.\nHow: let this command read the files in/
      );
      expect(status!.stdout).toContain('cannot be read (EACCES). Let the CLI read it first.');
      for (const { all } of [stop!, verb!, status!])
        expect(all).not.toMatch(/rm -f|does not parse/);
    });

    it('dev:stop --release reports an own device that it cannot release', async () => {
      const { runAsync } = await setupAsync({ bound: true });

      const result = await runAsync(['dev:stop', '--release', '--json']);

      expect(result.exitCode, result.all).toBe(20);
      const report = JSON.parse(result.stdout);
      expect(report.devices).toMatchObject([{ id: EMULATOR_SERIAL, released: null }]);
      expect(report.deviceError).toContain('cannot be written');
    });

    it('dev:stop --release exits 0 when the device is already released', async () => {
      const { runAsync } = await setupAsync({ bound: true });
      await runAsync(['dev:stop', '--release'], { mode: 0o755 });

      const result = await runAsync(['dev:stop', '--release', '--json']);

      expect(result.exitCode, result.all).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({
        devices: [{ id: EMULATOR_SERIAL, released: true }],
        deviceError: null,
      });
    });

    it('runtime:stop drives the bound device and warns that its lease was not extended', async () => {
      const { runAsync } = await setupAsync({ bound: true });

      const result = await runAsync(['runtime:stop', '--android', '--json']);

      expect(result.exitCode, result.all).toBe(0);
      expect(result.stderr).toContain(`The lease on ${EMULATOR_SERIAL} was not extended`);
    });

    it('runtime:errors reads the app on the bound device', async () => {
      const { root, runAsync } = await setupAsync({ bound: true });
      const server = await startStubDevServerAsync({
        projectRoot: root,
        targets: [
          runtimeTarget('a', { deviceName: 'sdk_gphone64_arm64 - 15 - API 35', appId: APP_ID }),
        ],
        inspectorEvaluate: appRuntime({ __r() {} }).evaluate,
      });
      try {
        const result = await runAsync(
          `runtime:errors --android --dev-server-url ${server.url} --duration 200ms --json`.split(
            ' '
          )
        );

        expect(result.exitCode, result.all).toBe(0);
        expect(JSON.parse(result.stdout).runtimeReadable).toBe(true);
      } finally {
        await server.close();
      }
    });

    it('dev --eas serves, starts no session and says why', async () => {
      const { root, runAsync } = await setupAsync();

      const result = await runAsync(
        ['dev', '--ios', '--eas', '--port', String(await freePortAsync())],
        {
          env: {
            STUB_EXPO_LISTEN: '1',
            STUB_EXPO_DELAY_MS: '3000',
            STUB_EXPO_TUNNEL_HOST: 'stub-tunnel.example',
            STUB_SIM_SESSIONS: '0',
          },
        }
      );

      expect(result.stderr).toMatch(
        /The app was not opened on an EAS Simulator session\.\nThe device registry .* cannot be written \(EACCES\)\.\nWhy: .*\nHow: let this command write/
      );
      expect(result.stdout).toContain('stub_expo_dev_server_ready');
      expect(stubEasCommands(root)).not.toContain('simulator:start');
    });

    it.each([
      { flags: ['--android'], phase: 'boot-device' },
      { flags: ['--ios', '--eas'], phase: 'start-session' },
    ])('smoke $flags fails at $phase, with the refusal', async ({ flags, phase }) => {
      const { root, runAsync } = await setupAsync();
      await installStubEmulatorAsync(root);
      const server = await startStubDevServerAsync({ projectRoot: root });
      try {
        const result = await runAsync(
          ['smoke', ...flags, ...attachArgs(server.url), '--timeout', '5s'],
          { env: { STUB_SIM_SESSIONS: '0' } }
        );

        expect(result.exitCode, result.all).toBe(20);
        expect(JSON.parse(result.stdout).phases).toContainEqual(
          expect.objectContaining({
            id: phase,
            status: 'failed',
            reason: expect.stringMatching(/cannot be written \(EACCES\).* let this command write/),
          })
        );
        expect(stubEasCommands(root)).not.toContain('simulator:start');
      } finally {
        await server.close();
      }
    });

    it('dev refuses a device that it cannot record, and names a directory that exists or can be made', async () => {
      const { home, runAsync } = await setupAsync();

      const result = await runAsync(['dev', '--android', '--device', EMULATOR_SERIAL, '--json']);

      expect(result.exitCode, result.all).toBe(7);
      const { error } = JSON.parse(result.stdout);
      expect(error).toMatchObject({
        code: 'DEVICE_REGISTRY_UNWRITABLE',
        data: { reason: 'unwritable' },
      });
      expect(error.message.split('\n').at(-1)).toBe(
        `How: let this command write to ${path.join(home, 'agent-cli')}, then run it again.`
      );
    });
  }
);
