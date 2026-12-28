// @ref llp/0035-one-device-per-worktree.rfc.md §Readers
// A session that ended out of band still scopes the readers, because the binding is a file. The
// readers ask the EAS service only when no app of the session is on the dev server.
// @ref llp/0035-one-device-per-worktree.rfc.md §Lifecycle smoke
// On that session, smoke binds no local device.
import fs from 'node:fs';
import path from 'node:path';

import { PROGRAM_PREFIX } from '../../src/programName';
import { deviceFlags } from '../../src/runtime/appLoadedText';
import { runtimeTarget } from '../runtimeTargetFixtures';
import { startStubDevServerAsync } from '../stubDevServer';
import {
  installStubEasAsync,
  stubEasCommands,
  writeCloudBindingAsync,
  writeCloudSessionFileAsync,
} from '../stubEas';
import {
  executeAgentCliAsync,
  expoHomeOf,
  freePortAsync,
  holdLockForAsync,
  linkFixtureToEasAsync,
  setupFixtureAsync,
} from '../utils';
import {
  BOOTED_SIMULATOR,
  installStubAdbAsync,
  installStubEmulatorAsync,
  installStubXcrunAsync,
  killBoundEmulatorsAsync,
} from './installedAppStubs';
import { attachArgs, phaseOf, startedDevServerEnv } from './smokeFixtures';

const apps = {
  /** A stale app on the local simulator, on the same dev server. */
  local: runtimeTarget('local', { deviceName: BOOTED_SIMULATOR.name, appId: 'host.exp.Exponent' }),
  session: runtimeTarget('session', { deviceName: 'iPhone 17' }),
  androidSession: runtimeTarget('androidSession', {
    deviceName: 'sdk_gphone64_x86_64 - 15 - API 35',
    appId: 'host.exp.exponent',
  }),
};
type Platform = 'ios' | 'android';

async function setupAsync(platform: Platform, status: string) {
  const root = await fs.promises.realpath(await setupFixtureAsync('go-app'));
  await installStubEasAsync(root);
  await installStubXcrunAsync(root, { simulators: [BOOTED_SIMULATOR], bind: false });
  // A stub `adb` and `emulator` under a fake SDK, so a run that binds a local device uses no real
  // Android tool.
  const adb = await installStubAdbAsync(root, 'host.exp.exponent', { bound: false });
  await installStubEmulatorAsync(root);
  await writeCloudBindingAsync(expoHomeOf(root), root, { platform, id: 'A' });
  await writeCloudSessionFileAsync(root, 'A');
  const store = path.join(root, '.stub-sessions.json');
  fs.writeFileSync(
    store,
    JSON.stringify([
      {
        id: 'A',
        type: 'agent-device',
        platform: platform.toUpperCase(),
        status,
        createdAt: new Date().toISOString(),
      },
    ])
  );
  // The last `dev` opened its app on the session, as `dev --<platform> --eas` records.
  await fs.promises.mkdir(path.join(root, '.expo'), { recursive: true });
  await fs.promises.writeFile(
    path.join(root, '.expo', 'agent-cli-last-dev.json'),
    JSON.stringify({
      version: 1,
      platform,
      port: null,
      buildBackend: null,
      runTarget: null,
      deviceBackend: 'eas',
    })
  );
  return {
    root,
    env: { ...adb.env, AGENT_CLI_NO_DEVICE: '0', STUB_SIM_STORE: store, STUB_SIM_SESSIONS: '0' },
  };
}

const cases: {
  command: string[];
  platform: Platform;
  status: 'STOPPED' | 'IN_PROGRESS';
  targets: (keyof typeof apps)[];
  exitCode: number;
  code: string | null;
}[] = [
  // Ended: every reader names the session and the command that binds a new one.
  {
    command: ['runtime:tree'],
    platform: 'ios',
    status: 'STOPPED',
    targets: [],
    exitCode: 20,
    code: 'NO_BOUND_DEVICE',
  },
  {
    command: ['runtime:tree'],
    platform: 'ios',
    status: 'STOPPED',
    targets: ['local'],
    exitCode: 20,
    code: 'NO_BOUND_DEVICE',
  },
  {
    command: ['runtime:errors'],
    platform: 'android',
    status: 'STOPPED',
    targets: [],
    exitCode: 20,
    code: 'NO_BOUND_DEVICE',
  },
  {
    command: ['runtime:reload'],
    platform: 'ios',
    status: 'STOPPED',
    targets: [],
    exitCode: 20,
    code: 'NO_BOUND_DEVICE',
  },
  {
    command: ['runtime:reload'],
    platform: 'android',
    status: 'STOPPED',
    targets: [],
    exitCode: 20,
    code: 'NO_BOUND_DEVICE',
  },
  // Up with no app: the readers keep their own answer.
  {
    command: ['runtime:tree'],
    platform: 'ios',
    status: 'IN_PROGRESS',
    targets: [],
    exitCode: 22,
    code: 'NO_APP_CONNECTED',
  },
  {
    command: ['runtime:errors'],
    platform: 'android',
    status: 'IN_PROGRESS',
    targets: [],
    exitCode: 22,
    code: 'NO_APP_CONNECTED',
  },
  // The session's app is here: the read asks the service nothing.
  {
    command: ['runtime:eval', '"read"'],
    platform: 'ios',
    status: 'STOPPED',
    targets: ['local', 'session'],
    exitCode: 0,
    code: null,
  },
  {
    command: ['runtime:eval', '"read"'],
    platform: 'android',
    status: 'STOPPED',
    targets: ['androidSession'],
    exitCode: 0,
    code: null,
  },
];

it.concurrent.each(cases)(
  '$command.0 on a $status $platform session with apps [$targets] exits $exitCode',
  async ({ command, platform, status, targets, exitCode, code }) => {
    const { root, env } = await setupAsync(platform, status);
    const server = await startStubDevServerAsync({
      projectRoot: root,
      targets: targets.map((id) => apps[id]),
      inspectorEvaluate: (expression) => (expression.includes('read') ? 'read' : undefined),
    });
    try {
      const result = await executeAgentCliAsync(
        root,
        [...command, '--dev-server-url', server.url, '--json'],
        { reject: false, env }
      );
      expect(result.exitCode, result.all).toBe(exitCode);
      if (code == null) {
        expect(stubEasCommands(root)).toEqual([]);
        return;
      }
      const { error } = JSON.parse(result.stdout);
      expect(error.code).toBe(code);
      if (code === 'NO_BOUND_DEVICE') {
        expect(error.message).toContain(`The bound ${platform} EAS session is ended.`);
        expect(error.suggestedCommand).toContain(`dev --${platform} --eas`);
      } else {
        const flags = deviceFlags({ platform, cloud: true });
        const navigate = `${PROGRAM_PREFIX} navigate /${flags}`;
        const printUrl = `${PROGRAM_PREFIX} navigate /${deviceFlags({ platform, cloud: false })} --print-url`;
        const how = error.message.split('\n').at(-1);
        expect(how).toContain(`"${navigate}"`);
        expect(how).toContain(`"${printUrl}"`);
        expect(how).toContain(`"${PROGRAM_PREFIX} smoke${flags}"`);
        expect(error.suggestedCommand).toBe(navigate);
        expect(error.data.platform).toBe(platform);
      }
    } finally {
      await server.close();
    }
  },
  60_000
);

// After the session of the last `dev` ends, `smoke` binds no local device in its boot or in the dev
// server it starts. The phase fails with the refusal.
it.each([
  { platform: 'ios', devServer: 'running', phase: 'boot-device' },
  { platform: 'android', devServer: 'running', phase: 'boot-device' },
  { platform: 'ios', devServer: 'none', phase: 'start-dev-server' },
  { platform: 'android', devServer: 'none', phase: 'start-dev-server' },
] as const)(
  'smoke --$platform on an ended session with dev server $devServer fails at $phase',
  async ({ platform, devServer, phase }) => {
    const { root, env } = await setupAsync(platform, 'STOPPED');
    const mode = await (devServer === 'running' ? attachModeAsync(root) : startModeAsync());
    try {
      const result = await executeAgentCliAsync(root, ['smoke', `--${platform}`, ...mode.args], {
        reject: false,
        env: { ...env, ...mode.env, AGENT_CLI_COLD_ATTACH_MS: '200' },
      });
      expect(result.exitCode, result.all).toBe(20);
      const report = JSON.parse(result.stdout);
      expect(report.phases, result.all).toBeDefined();
      const failed = phaseOf(report, phase);
      expect(failed.status).toBe('failed');
      expect(failed.reason).toContain(`The bound ${platform} EAS session is ended.`);
      expect(failed.reason).toContain(`dev --${platform} --eas`);
    } finally {
      await mode.close();
    }
  },
  60_000
);

const liveSmokeCases = [
  { sessionPlatform: 'android', smokePlatform: 'android' },
  ...(process.platform === 'darwin'
    ? ([
        { sessionPlatform: 'ios', smokePlatform: 'ios' },
        { sessionPlatform: 'android', smokePlatform: 'ios' },
        { sessionPlatform: 'ios', smokePlatform: 'android' },
      ] as const)
    : []),
] satisfies { sessionPlatform: Platform; smokePlatform: Platform }[];

it.each(liveSmokeCases)(
  'cold smoke --$smokePlatform preserves the last dev on a live $sessionPlatform EAS session',
  async ({ sessionPlatform, smokePlatform }) => {
    const { root, env } = await setupAsync(sessionPlatform, 'IN_PROGRESS');
    const lastDev = path.join(root, '.expo', 'agent-cli-last-dev.json');
    const saved = fs.readFileSync(lastDev, 'utf8');
    const mode = await startModeAsync();
    try {
      const result = await executeAgentCliAsync(
        root,
        ['smoke', `--${smokePlatform}`, ...mode.args],
        {
          reject: false,
          env: { ...env, ...mode.env, AGENT_CLI_COLD_ATTACH_MS: '200' },
        }
      );
      expect(JSON.parse(fs.readFileSync(lastDev, 'utf8'))).toEqual(JSON.parse(saved));
      const report = JSON.parse(result.stdout);
      const start = phaseOf(report, 'start-dev-server');
      if (smokePlatform === sessionPlatform) {
        expect(start.status, result.all).toBe('failed');
        expect(start.reason).toContain(`dev --${sessionPlatform} --eas`);
        const attach = await executeAgentCliAsync(
          root,
          ['smoke', `--${smokePlatform}`, '--no-start', ...mode.args],
          { reject: false, env: { ...env, ...mode.env } }
        );
        const reconnect = `npx @expo/agent-cli dev --${sessionPlatform} --eas --detach --wait-ready --port ${mode.port}`;
        for (const { followups } of [report, JSON.parse(attach.stdout)]) {
          expect(followups.map(({ command }: { command: string }) => command)).toEqual([reconnect]);
        }
      } else {
        expect(start.status, result.all).toBe('ok');
      }
    } finally {
      await mode.close();
      await killBoundEmulatorsAsync(expoHomeOf(root));
    }
  },
  60_000
);

it.each(['android', 'ios'] as const)(
  'cold smoke --%s --eas starts Metro and preserves the last EAS dev request',
  async (platform) => {
    const { root, env } = await setupAsync(platform, 'IN_PROGRESS');
    await linkFixtureToEasAsync(root);
    const lastDev = path.join(root, '.expo', 'agent-cli-last-dev.json');
    const saved = fs.readFileSync(lastDev, 'utf8');
    const mode = await startModeAsync();
    const result = await executeAgentCliAsync(
      root,
      ['smoke', `--${platform}`, '--eas', '--no-reload', ...mode.args],
      {
        reject: false,
        env: {
          ...env,
          ...mode.env,
          AGENT_CLI_COLD_ATTACH_MS: '200',
          STUB_EXPO_TUNNEL_HOST: 'abc.tunnel.example',
          STUB_EXPO_TARGETS: JSON.stringify([
            platform === 'android'
              ? apps.androidSession
              : { ...apps.session, appId: 'host.exp.Exponent' },
          ]),
        },
      }
    );
    const report = JSON.parse(result.stdout);
    expect(report.phases, result.all).toBeDefined();
    expect(phaseOf(report, 'start-dev-server').status, result.all).toBe('ok');
    expect(fs.readFileSync(lastDev, 'utf8')).toBe(saved);
  },
  60_000
);

/** Smoke attaches to a running stub dev server that holds the lock. */
async function attachModeAsync(root: string) {
  const server = await startStubDevServerAsync({ projectRoot: root, targets: [] });
  const release = await holdLockForAsync(root, server);
  return {
    args: attachArgs(server.url),
    env: {},
    close: async () => {
      release();
      await server.close();
    },
  };
}

/** Smoke starts its own dev server on a free port. */
async function startModeAsync() {
  const port = await freePortAsync();
  return {
    port,
    args: ['--port', String(port), '--json', '--no-screenshot'],
    env: startedDevServerEnv(port),
    close: async () => {},
  };
}
