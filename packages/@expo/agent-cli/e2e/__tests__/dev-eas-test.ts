// @ref llp/0015-backend-selection-and-config.rfc.md §Running an `eas` step
//
// What runs when the plan chose the cloud: the order of the invocations, the stop on a failing
// step, whether a build was recorded. `dev-test.ts` asks the same of the local route. The `eas` on
// `PATH` is the stub `e2e/stubs/eas.js`, which records every invocation.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

import { devClientConnectUrl } from '../../src/navigate/connectUrl';
import { STALE_TARGET_SETTLE_MS } from '../../src/runtime/appLoaded';
import {
  cloudBindingFile,
  installStubEasAsync,
  writeCloudSessionFileAsync,
  readStubEasInvocations,
  stubEasArgs as easInvocationArgs,
  STUB_EAS_SCRIPT,
} from '../stubEas';
import {
  executeAgentCliAsync,
  expoHomeOf,
  spawnAgentCli,
  collectOutput,
  waitForExitAsync,
  killAsync,
  installStubFingerprintAsync,
  readStubExpoInvocations,
  setupFixtureAsync,
  stubExpoEnv,
  waitForAsync,
  readLastBuildFile,
  readRunRecord,
  freePortAsync,
  waitForDevLockAsync,
} from '../utils';
import { runtimeTarget } from '../runtimeTargetFixtures';
import { installStubAdbAsync, installStubXcrunAsync } from './installedAppStubs';
import { installEnvFingerprintStubAsync } from './statusFixtures';

/** The `--port` that `dev` puts on every step that serves. Its value is whatever this machine has free. */
const PORT_ARGS = ['--port', expect.stringMatching(/^\d+$/)];

/** A dev server that reports no port, so the open on an EAS Simulator session is never asked for. */
const STEPS_ONLY_ENV = { env: { STUB_EXPO_NO_PORT_REPORT: '1' } };

async function setupAsync(
  fixtureName = 'dev-client-app',
  { easScript }: { easScript?: string } = {}
): Promise<string> {
  const projectRoot = await setupFixtureAsync(fixtureName);
  await installStubFingerprintAsync(projectRoot);
  await installStubEasAsync(projectRoot, { script: easScript });
  // No local simulator: a booted one named like the session's device would claim its app.
  await installStubXcrunAsync(projectRoot, { bind: false });
  return projectRoot;
}

/** The stub `eas`, with a `simulator` start that blocks for `ms` before it succeeds. */
async function slowSimulatorStartScriptAsync(ms: number): Promise<string> {
  const script = await fs.promises.readFile(STUB_EAS_SCRIPT, 'utf8');
  return script.replace(
    'const exitCode = Number(process.env.STUB_SIM_START_EXIT || 0);',
    `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${ms}); const exitCode = 0;`
  );
}

function expoInvocationArgs(projectRoot: string): string[][] {
  return readStubExpoInvocations(projectRoot).map((invocation) => invocation.args);
}

function easRan(projectRoot: string, verb: string): boolean {
  return easInvocationArgs(projectRoot).some((args) => args[0] === verb);
}

/** Rewrite a JSON file of the copied fixture with `update`. */
async function mergeJsonAsync(file: string, update: (json: any) => void): Promise<void> {
  const json = JSON.parse(await fs.promises.readFile(file, 'utf8'));
  update(json);
  await fs.promises.writeFile(file, JSON.stringify(json, null, 2));
}

async function writeAgentCliConfigAsync(projectRoot: string, config: unknown): Promise<void> {
  await mergeJsonAsync(path.join(projectRoot, 'package.json'), (json) => {
    json.expo = { ...json.expo, 'agent-cli': config };
  });
}

async function writeAppConfigAsync(projectRoot: string, expo: object): Promise<void> {
  await mergeJsonAsync(path.join(projectRoot, 'app.json'), (json) => {
    json.expo = { ...json.expo, ...expo };
  });
}

function easBuildArgs(platform: string, profile = 'development-simulator'): string[] {
  return ['build', '--platform', platform, '--profile', profile, '--non-interactive'];
}

function easBuildListArgs(platform: string): string[] {
  return [
    'build:list',
    '--platform',
    platform,
    '--build-profile',
    'development-simulator',
    '--status',
    'finished',
    '--limit',
    '1',
    '--json',
    '--non-interactive',
  ];
}

/** `STUB_EAS_BUILDS` with one finished simulator build. */
function finishedEasBuild(id: string, fingerprintHash: string, platform = 'ios'): string {
  return JSON.stringify([
    {
      id,
      platform: platform.toUpperCase(),
      status: 'FINISHED',
      fingerprintHash,
      buildProfile: 'development-simulator',
    },
  ]);
}

describe('@expo/agent-cli dev — the EAS route', () => {
  it('preserves malformed eas.json and stops before submitting a build', async () => {
    const projectRoot = await setupAsync();
    const file = path.join(projectRoot, 'eas.json');
    const contents = '{"build": {"production": {}}';
    await fs.promises.writeFile(file, contents);
    const result = await executeAgentCliAsync(projectRoot, ['dev', '--ios', '--eas', '--json'], {
      reject: false,
    });
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout).error.code).toBe('EAS_JSON_INVALID');
    expect(result.stderr).toContain('Fix eas.json and retry');
    expect(await fs.promises.readFile(file, 'utf8')).toBe(contents);
    expect(easRan(projectRoot, 'build')).toBe(false);
    expect(expoInvocationArgs(projectRoot).some((args) => args[0] === 'start')).toBe(false);
  });

  // @ref llp/0015-backend-selection-and-config.rfc.md §What the EAS route is made of
  // @ref llp/0027-everything-on-eas.rfc.md
  it.each([
    { platform: 'ios', easJson: false },
    { platform: 'ios', easJson: true },
    { platform: 'android', easJson: false },
  ])(
    'runs the $platform simulator build, names it, then starts a tunnelled dev server (eas.json: $easJson)',
    async ({ platform, easJson }) => {
      const projectRoot = await setupAsync();
      if (easJson) {
        await fs.promises.writeFile(
          path.join(projectRoot, 'eas.json'),
          JSON.stringify({ build: { development: { developmentClient: true } } }, null, 2)
        );
      }

      const result = await executeAgentCliAsync(
        projectRoot,
        ['dev', `--${platform}`, '--eas'],
        STEPS_ONLY_ENV
      );

      expect(result.exitCode).toBe(0);
      expect(easInvocationArgs(projectRoot)).toEqual([
        easBuildArgs(platform),
        easBuildListArgs(platform),
      ]);
      expect(expoInvocationArgs(projectRoot)).toEqual([
        ['config', '--json'],
        ['start', '--dev-client', '--tunnel', ...PORT_ARGS],
      ]);
    }
  );

  // @ref llp/0006-agent-native-cli-surface.rfc.md §Output contract
  // `recordBuildOf` ignores `eas` steps: a cloud build ends with an artifact nothing installed.
  it('prints one JSON object for a cloud run that succeeded, tells eas it is CI, and records no build', async () => {
    const projectRoot = await setupAsync();

    const result = await executeAgentCliAsync(projectRoot, ['dev', '--ios', '--eas', '--json']);

    expect(result.exitCode).toBe(0);
    const report = JSON.parse(result.stdout);
    // Only the build step runs on EAS; the dev server runs here.
    expect(
      report.steps.map((step: { id: string; runsOn: string | null }) => [step.id, step.runsOn])
    ).toEqual([
      ['eas-build', 'eas'],
      ['start', null],
    ]);
    expect(report.buildLocation).toMatchObject({
      runsOn: 'eas',
      platform: 'ios',
      selection: { runsOn: 'eas', source: 'flag' },
    });
    expect(result.stdout).not.toContain('stub_expo_start');
    const log = readStubEasInvocations(projectRoot);
    expect(log.length).toBeGreaterThan(0);
    expect(log.every((invocation) => invocation.ci === '1')).toBe(true);
    expect(readLastBuildFile(projectRoot)).toBeNull();
  });

  it.each([
    ['failing', { STUB_EAS_BUILD_EXIT: '3' }, 3],
    // Windows has no signals: `process.kill` ends the stub with exit 1.
    ['killed', { STUB_EAS_BUILD_KILLED: '1' }, process.platform === 'win32' ? 1 : 143],
  ])(
    'stops at a %s cloud build, forwards its exit code, and names the EAS CLI',
    async (_case, env, exitCode) => {
      const projectRoot = await setupAsync();

      const result = await executeAgentCliAsync(projectRoot, ['dev', '--ios', '--eas'], {
        env,
        reject: false,
      });

      expect(result.exitCode).toBe(exitCode);
      expect(result.all).toContain(`the EAS CLI's own`);
      expect(result.all).not.toContain(`the Expo CLI's own`);
      expect(expoInvocationArgs(projectRoot)).toEqual([['config', '--json']]);
    }
  );

  // @ref llp/0012-build-explain.rfc.md §What ships
  it('deletes the local build log of the platform it builds on EAS', async () => {
    const projectRoot = await setupAsync();
    const logs = path.join(projectRoot, '.expo', 'dev', 'logs');
    await fs.promises.mkdir(logs, { recursive: true });
    await fs.promises.writeFile(path.join(logs, 'build-ios.log'), 'an older local build\n');
    await fs.promises.writeFile(path.join(logs, 'build-android.log'), 'an older local build\n');

    await executeAgentCliAsync(projectRoot, ['dev', '--ios', '--eas'], {
      env: { STUB_EAS_BUILD_EXIT: '3' },
      reject: false,
    });

    expect(fs.existsSync(path.join(logs, 'build-ios.log'))).toBe(false);
    expect(fs.existsSync(path.join(logs, 'build-android.log'))).toBe(true);
  });

  it('starts the EAS build when an old local log cannot be removed', async () => {
    const projectRoot = await setupAsync();
    await fs.promises.mkdir(path.join(projectRoot, '.expo', 'dev', 'logs', 'build-ios.log'), {
      recursive: true,
    });

    const result = await executeAgentCliAsync(projectRoot, ['dev', '--ios', '--eas'], {
      env: { STUB_EAS_BUILD_EXIT: '3' },
      reject: false,
    });

    expect(easInvocationArgs(projectRoot).some(([verb]) => verb === 'build')).toBe(true);
    expect(result.stderr).toContain('Could not remove the previous iOS build log');
  });

  // The configure step runs only for a build routed to EAS by config with the device kept local.
  it('stops at a failing build:configure without starting the build', async () => {
    const projectRoot = await setupAsync();
    await writeAgentCliConfigAsync(projectRoot, { buildBackend: 'eas' });

    const result = await executeAgentCliAsync(projectRoot, ['dev', '--ios'], {
      env: { STUB_EAS_CONFIGURE_EXIT: '1' },
      reject: false,
    });

    expect(result.exitCode).toBe(1);
    expect(easInvocationArgs(projectRoot)).toEqual([['build:configure']]);
  });

  // @ref llp/0010-agent-conventions.rfc.md §Needs-human protocol
  // Each stop has its own code, so an agent that branches on the code can tell them apart.
  const EAS_INIT = 'npx --yes eas-cli init --account e2e-user --non-interactive';
  it.each([
    {
      stop: 'the cloud build cannot sign in',
      stderr:
        'Either log in with "eas login" or set the EXPO_TOKEN environment variable to authenticate.',
      code: 'EAS_LOGIN_REQUIRED',
      needsHuman: { scenario: 'eas-login', command: 'npx @expo/agent-cli login' },
      said: ['EAS CLI'],
      notSaid: ['the Expo CLI asks before'],
    },
    {
      stop: 'the cloud build asks a question',
      stderr: 'Input is required, but is in non-interactive mode.',
      code: 'EAS_NEEDS_INPUT',
      needsHuman: { scenario: 'eas-prompt' },
      said: ['EAS CLI'],
      notSaid: [],
    },
    {
      stop: 'the cloud build stops on a project EAS does not know',
      stderr: [
        'EAS project not configured. This command cannot configure it in non-interactive mode. Run one of the following, then re-run this command:',
        '  eas init --account <account-name> --non-interactive',
        'Accounts you can create projects in: e2e-user',
      ].join('\n'),
      code: 'EAS_PROJECT_NOT_LINKED',
      needsHuman: { scenario: 'eas-project-unlinked', command: EAS_INIT },
      said: ['not linked to an EAS project'],
      notSaid: ['needed an answer'],
      suggestedCommand: EAS_INIT,
    },
  ])(
    'exits 7 with the handoff when $stop',
    async ({ stderr, code, needsHuman, said, notSaid, suggestedCommand }) => {
      const projectRoot = await setupAsync();

      const result = await executeAgentCliAsync(projectRoot, ['dev', '--ios', '--eas', '--json'], {
        env: { STUB_EAS_BUILD_EXIT: '1', STUB_EAS_BUILD_STDERR: stderr },
        reject: false,
      });

      expect(result.exitCode).toBe(7);
      const { error } = JSON.parse(result.stdout);
      expect(error.code).toBe(code);
      expect(error.needsHuman).toMatchObject(needsHuman);
      for (const text of said) expect(error.message).toContain(text);
      for (const text of notSaid) expect(error.message).not.toContain(text);
      if (suggestedCommand) expect(error.suggestedCommand).toBe(suggestedCommand);
      expect(expoInvocationArgs(projectRoot)).toEqual([['config', '--json']]);
    }
  );

  // @ref llp/0015-backend-selection-and-config.rfc.md §Running an `eas` step
  // The package runner rung downloads the CLI, so the failure needs a `PATH` with no runner either.
  it('refuses the run when neither an eas binary nor a package runner exists', async () => {
    const projectRoot = await setupFixtureAsync('dev-client-app');
    await installStubFingerprintAsync(projectRoot);
    await writeAppConfigAsync(projectRoot, {
      extra: { eas: { projectId: 'f52a76f7-9fc7-4b59-becd-6d84e9f129d7' } },
    });

    const result = await executeAgentCliAsync(projectRoot, ['dev', '--ios', '--eas', '--json'], {
      // The machine's own `eas` would be found on any wider PATH.
      env: { PATH: path.join(projectRoot, '.stub-bin') },
      reject: false,
    });

    expect(result.exitCode).toBe(1);
    const report = JSON.parse(result.stdout);
    expect(report.error.code).toBe('EAS_CLI_MISSING');
    expect(report.error.message).toContain('no package runner');
    expect(report.error.message).toContain('on PATH');
    expect(report.error.message).not.toContain('install --save-dev');
    expect(report.error.suggestedCommand).toBeNull();
  });

  // @ref llp/0001-agentic-cli-on-expo-cli.rfc.md §Constraints
  // Quoting a wrapper's panic under "What the tool printed" tells the reader the EAS CLI said it.
  it('names a binary that was never the EAS CLI rather than quoting its crash', async () => {
    const projectRoot = await setupAsync();

    const result = await executeAgentCliAsync(projectRoot, ['dev', '--ios', '--eas', '--json'], {
      env: { STUB_EAS_CRASH: '1' },
      reject: false,
    });

    expect(result.exitCode).toBe(101);
    const report = JSON.parse(result.stdout);
    expect(report.error.message).toContain('may not be the real CLI');
    expect(report.error.message).not.toContain('panicked');
  });

  // @ref llp/0015-backend-selection-and-config.rfc.md §Where the config lives
  it('follows a per-platform config into the cloud for that platform only', async () => {
    const projectRoot = await setupAsync();
    await writeAgentCliConfigAsync(projectRoot, { ios: { buildBackend: 'eas' } });

    const result = await executeAgentCliAsync(projectRoot, ['dev', '--ios']);

    expect(result.exitCode).toBe(0);
    expect(easInvocationArgs(projectRoot)).toContainEqual(easBuildArgs('ios', 'development'));
    expect(expoInvocationArgs(projectRoot)).toEqual([
      ['config', '--json'],
      ['start', '--dev-client', ...PORT_ARGS],
    ]);
  });
});

// @ref llp/0027-everything-on-eas.rfc.md
// Each run owns its fixture and session store. Give repeated rows distinct ports too.
describe.concurrent('@expo/agent-cli dev --eas — the device on EAS', () => {
  /** How long the stub dev server stays up: long enough for the child's open to reach the stub eas. */
  const STUB_ALIVE_MS = '20000';
  const TUNNEL_HOST = 'abc.tunnel.example';
  /** One app on the session's simulator, listed once the stub `eas` opened it. */
  const SESSION_APP_TARGETS = JSON.stringify([
    runtimeTarget('cloud-app', { appId: 'host.exp.Exponent', deviceName: 'iPhone 17 Pro' }),
  ]);

  /** A stub dev server that binds, advertises a tunnel, and stays up; and a stub eas with no session. */
  function easRunEnv(projectRoot: string, port: number): Record<string, string> {
    return {
      ...stubExpoEnv(projectRoot),
      STUB_EXPO_DEV_SERVER_PORT: String(port),
      STUB_EXPO_LISTEN: '1',
      STUB_EXPO_DELAY_MS: STUB_ALIVE_MS,
      STUB_EXPO_TUNNEL_HOST: TUNNEL_HOST,
      STUB_EXPO_TUNNEL_DELAY_MS: '200',
      STUB_SIM_SESSIONS: '0',
      STUB_EXPO_TARGETS: SESSION_APP_TARGETS,
      STUB_EXPO_TARGETS_AFTER_EAS_OPEN: '1',
      // The app attaches only after the dev server answered an empty list again and again.
      STUB_EXPO_EMPTY_POLLS_AFTER_OPEN: '3',
    };
  }

  /** Stop whatever the test started, so a failed assertion never leaves a process behind. */
  async function cleanUpAsync(projectRoot: string, args: string[] = []): Promise<void> {
    await executeAgentCliAsync(projectRoot, ['dev:stop', ...args, '--json'], {
      env: stubExpoEnv(projectRoot),
      reject: false,
    });
  }

  function sessionBindingFile(projectRoot: string): string {
    return cloudBindingFile(expoHomeOf(projectRoot), fs.realpathSync(projectRoot));
  }

  async function easInvocationsAfterAsync(projectRoot: string, verb: string): Promise<string[][]> {
    await waitForAsync(() => easRan(projectRoot, verb), 15_000);
    return easInvocationArgs(projectRoot);
  }

  // No `build:configure`: `dev` writes the one profile the build needs into eas.json itself. The
  // plan asks EAS nothing, because this fixture ships no per-platform fingerprint tool.
  it.each([
    {
      source: '--eas',
      args: ['--eas'],
      config: undefined,
      reason:
        'This project has no eas.json, so @expo/agent-cli writes one with the "development-simulator" profile',
    },
    // @ref llp/0015-backend-selection-and-config.rfc.md §The device backend
    {
      source: 'deviceBackend "eas" in the config',
      args: [],
      config: { deviceBackend: 'eas' },
      reason: 'sets deviceBackend to "eas"',
    },
  ])('plans the simulator profile and the tunnel for $source', async ({ args, config, reason }) => {
    const projectRoot = await setupAsync();
    if (config) await writeAgentCliConfigAsync(projectRoot, config);

    const result = await executeAgentCliAsync(projectRoot, [
      'dev',
      '--ios',
      ...args,
      '--plan',
      '--json',
    ]);

    expect(result.exitCode).toBe(0);
    const plan = JSON.parse(result.stdout);
    expect(plan.steps.map((step: { argv: string[] }) => step.argv)).toEqual([
      ['eas', ...easBuildArgs('ios')],
      ['expo', 'start', '--dev-client', '--tunnel', ...PORT_ARGS],
    ]);
    expect(plan.reasons.join('\n')).toContain(reason);
    expect(plan.steps[1].reason).toContain('EAS Simulator session is started with that build');
    expect(easInvocationArgs(projectRoot)).toEqual([]);
  });

  it('refuses --web and a host the session cannot reach, before anything runs', async () => {
    const projectRoot = await setupAsync();

    const web = await executeAgentCliAsync(projectRoot, ['dev', '--web', '--eas', '--json'], {
      reject: false,
    });
    expect(web.exitCode).toBe(1);
    expect(JSON.parse(web.stdout).error.message).toContain('--eas and --web');

    const lan = await executeAgentCliAsync(
      projectRoot,
      ['dev', '--ios', '--eas', '--lan', '--json'],
      { reject: false }
    );
    expect(lan.exitCode).toBe(1);
    expect(JSON.parse(lan.stdout).error.suggestedCommand).toBe(
      'npx @expo/agent-cli dev --ios --eas'
    );
    expect(easInvocationArgs(projectRoot)).toEqual([]);
    expect(expoInvocationArgs(projectRoot)).toEqual([]);
  });

  it('builds the simulator profile, adds it to eas.json, names the build, and starts a session with it', async () => {
    const projectRoot = await setupAsync();
    await writeAppConfigAsync(projectRoot, { scheme: 'devclient' });

    try {
      const result = await executeAgentCliAsync(
        projectRoot,
        ['dev', '--ios', '--eas', '--detach', '--wait-ready', '--json'],
        { env: { ...easRunEnv(projectRoot, 8531), EXPO_NO_DEV_MENU: '1' } }
      );
      expect(result.exitCode).toBe(0);

      const easJson = JSON.parse(
        await fs.promises.readFile(path.join(projectRoot, 'eas.json'), 'utf8')
      );
      expect(easJson.build.development).toBeUndefined();
      expect(easJson.build['development-simulator']).toEqual({
        developmentClient: true,
        distribution: 'internal',
        ios: { simulator: true },
      });

      const invocations = await easInvocationsAfterAsync(projectRoot, 'simulator');
      expect(invocations.map((args) => args[0])).not.toContain('build:configure');
      expect(invocations).toContainEqual(easBuildArgs('ios'));
      expect(invocations).toContainEqual(easBuildListArgs('ios'));
      const start = invocations.find((args) => args[0] === 'simulator')!;
      expect(start.slice(0, 7)).toEqual([
        'simulator',
        '--platform',
        'ios',
        '--type',
        'agent-device',
        '--build-id',
        'build-e2e',
      ]);
      expect(start[start.indexOf('--open-url') + 1]).toBe(
        devClientConnectUrl('devclient', TUNNEL_HOST, 'tunnel', true)
      );
      expect(start).toContain('--non-interactive');
      expect(expoInvocationArgs(projectRoot)).toContainEqual([
        'start',
        '--dev-client',
        '--tunnel',
        ...PORT_ARGS,
      ]);
      expect(
        await fs.promises.readFile(path.join(projectRoot, '.env.eas-simulator'), 'utf8')
      ).toContain("EAS_SIMULATOR_SESSION_ID='sess-e2e-started'");
    } finally {
      await cleanUpAsync(projectRoot);
    }
  });

  // @ref llp/0026-dev-owns-the-open.rfc.md — with no port in the log, the open waits for /status on
  // the named port. Another project's dev server that answers there first and then leaves does not
  // stop the open once this project's Metro serves.
  it.skipIf(process.platform === 'win32')(
    "opens the app after another project's dev server left the port",
    async () => {
      const projectRoot = await setupAsync('go-app');
      const port = await freePortAsync();
      const listenGate = path.join(projectRoot, 'stub-expo-listen-gate');
      const child = spawnAgentCli(projectRoot, ['dev', '--ios', '--eas', '--port', String(port)], {
        env: {
          ...easRunEnv(projectRoot, port),
          STUB_EXPO_NO_PORT_REPORT: '1',
          STUB_EXPO_LISTEN_GATE: listenGate,
        },
      });
      const foreign = http.createServer((_request, response) => {
        response.writeHead(200, { 'x-react-native-project-root': '/another/project' });
        response.end('packager-status:running');
      });
      try {
        expect(
          await waitForAsync(
            () => expoInvocationArgs(projectRoot).some((args) => args[0] === 'start'),
            20_000
          )
        ).toBe(true);
        await new Promise<void>((resolve) => foreign.listen(port, '127.0.0.1', resolve));
        await new Promise((resolve) => setTimeout(resolve, 1500));
        await new Promise((resolve) => foreign.close(resolve));
        fs.writeFileSync(listenGate, '');

        expect(await waitForAsync(() => easRan(projectRoot, 'simulator'), 15_000)).toBe(true);
      } finally {
        foreign.close();
        await killAsync(child);
        await cleanUpAsync(projectRoot);
      }
    }
  );

  // @ref llp/0004-smart-start-and-project-state.rfc.md §Dev-server lock — the session cleanup
  // needs no lock, so a dev:stop during it finds no dev server to signal.
  it('cleans up its EAS session when the dev server exits normally, holding no lock meanwhile', async () => {
    const projectRoot = await setupAsync('go-app');
    const child = spawnAgentCli(projectRoot, ['dev', '--ios', '--eas'], {
      env: {
        ...easRunEnv(projectRoot, 8589),
        STUB_EXPO_DELAY_MS: '4000',
        STUB_SIM_STOP_DELAY_MS: '5000',
      },
    });
    const output = collectOutput(child);
    const exited = waitForExitAsync(child, output);
    try {
      expect(await waitForAsync(() => easRan(projectRoot, 'simulator:stop'), 20_000)).toBe(true);
      const stop = await executeAgentCliAsync(projectRoot, ['dev:stop', '--json'], {
        env: stubExpoEnv(projectRoot),
        reject: false,
      });
      expect(stop.exitCode).toBe(0);
      expect(JSON.parse(stop.stdout)).toMatchObject({
        reason: 'not-running',
        lockHeld: false,
        signal: null,
      });

      const result = await exited;
      expect(easInvocationArgs(projectRoot)).toContainEqual([
        'simulator:stop',
        '--id',
        'sess-e2e-started',
        '--non-interactive',
      ]);
      expect(fs.existsSync(sessionBindingFile(projectRoot))).toBe(false);
      expect(result.stderr).toContain(
        'Opened the app on EAS Simulator session sess-e2e-started, started by this run. Watch it at ' +
          'https://expo.dev/accounts/e2e-user/projects/e2e/simulator-sessions/sess-e2e-started.'
      );
      expect(result.stderr).toContain('This run stops the session when the dev server exits');
      expect(result.stderr).toContain('Stopped EAS Simulator session sess-e2e-started');
    } finally {
      await killAsync(child);
    }
  });

  // @ref llp/0035-one-device-per-worktree.rfc.md §Readers — the last dev records `eas` only once
  // its open put the app on the session; a failed open leaves the record of the run before.
  it.skipIf(process.platform === 'win32').each([
    ['records eas and the app once the app is open on the session', '0', 'eas', 'expo-go'],
    [
      'records its request and keeps the previous device backend when the open fails',
      '1',
      'local',
      undefined,
    ],
  ] as const)('a foreground dev --eas %s', async (_case, startExit, deviceBackend, easApp) => {
    const projectRoot = await setupAsync('go-app');
    const lastDev = path.join(projectRoot, '.expo', 'agent-cli-last-dev.json');
    const previous = JSON.stringify({
      version: 1,
      platform: 'android',
      port: null,
      buildBackend: null,
      runTarget: null,
      deviceBackend: 'local',
    });
    await fs.promises.mkdir(path.dirname(lastDev), { recursive: true });
    await fs.promises.writeFile(lastDev, previous);
    const child = spawnAgentCli(projectRoot, ['dev', '--ios', '--eas'], {
      env: { ...easRunEnv(projectRoot, await freePortAsync()), STUB_SIM_START_EXIT: startExit },
    });
    const output = collectOutput(child);
    const exited = waitForExitAsync(child, output);
    try {
      expect(
        await waitForAsync(
          () =>
            output.stderr.includes(
              startExit === '1'
                ? 'The app was not opened on an EAS Simulator session'
                : 'Opened the app on EAS Simulator session'
            ),
          10000
        )
      ).toBe(true);
      const record = JSON.parse(await fs.promises.readFile(lastDev, 'utf8'));
      expect(record.deviceBackend).toBe(deviceBackend);
      expect(record.easApp).toBe(easApp);
      expect(record.platform).toBe('ios');
      child.kill('SIGINT');
      await exited;
    } finally {
      await killAsync(child);
    }
  });

  it.skipIf(process.platform === 'win32').each(['ready', 'starting', 'reused', 'failed'] as const)(
    'SIGINT cleans up an owned session (%s)',
    async (state) => {
      const projectRoot = await setupAsync('go-app', {
        easScript: state === 'starting' ? await slowSimulatorStartScriptAsync(2000) : undefined,
      });
      if (state === 'reused') await writeCloudSessionFileAsync(projectRoot, 'sess-e2e');
      const child = spawnAgentCli(projectRoot, ['dev', '--ios', '--eas'], {
        env: {
          ...easRunEnv(projectRoot, await freePortAsync()),
          STUB_SIM_SESSIONS: state === 'reused' ? '1' : '0',
          STUB_SIM_START_EXIT: state === 'failed' ? '1' : '0',
        },
      });
      const output = collectOutput(child);
      const exited = waitForExitAsync(child, output);
      try {
        expect(
          await waitForAsync(
            () =>
              state === 'starting'
                ? easRan(projectRoot, 'simulator')
                : output.stderr.includes(
                    state === 'failed'
                      ? 'The app was not opened on an EAS Simulator session'
                      : 'Opened the app on EAS Simulator session'
                  ),
            10000
          )
        ).toBe(true);
        if (state === 'ready' || state === 'reused') {
          expect(fs.existsSync(sessionBindingFile(projectRoot))).toBe(true);
        }
        child.kill('SIGINT');
        await exited;
        const stops = easInvocationArgs(projectRoot).filter((args) => args[0] === 'simulator:stop');
        expect(stops).toEqual(
          state === 'reused'
            ? []
            : [['simulator:stop', '--id', 'sess-e2e-started', '--non-interactive']]
        );
        // A session this run started is released with its binding; a reused one stays bound.
        expect(fs.existsSync(sessionBindingFile(projectRoot))).toBe(state === 'reused');
      } finally {
        await killAsync(child);
      }
    }
  );

  // @ref llp/0035-one-device-per-worktree.rfc.md §Preserved sessions
  it.skipIf(process.platform === 'win32')(
    'answers a dev:stop that comes after Metro exited while the session start runs',
    async () => {
      const projectRoot = await setupAsync('go-app', {
        easScript: await slowSimulatorStartScriptAsync(8000),
      });
      const logFile = path.join(projectRoot, '.expo', 'dev', 'logs', 'dev-detached.log');
      try {
        // A detached run keeps its session, so the session is the stop's to end.
        const started = await executeAgentCliAsync(
          projectRoot,
          ['dev', '--ios', '--eas', '--detach', '--json'],
          { env: { ...easRunEnv(projectRoot, 8587), STUB_EXPO_DELAY_MS: '2500' } }
        );
        const pid: number = JSON.parse(started.stdout).pid;
        expect(
          await waitForAsync(
            () =>
              fs.existsSync(logFile) &&
              fs.readFileSync(logFile, 'utf8').includes('Finishing EAS session work'),
            15_000
          )
        ).toBe(true);

        const result = await executeAgentCliAsync(projectRoot, ['dev:stop', '--json'], {
          env: stubExpoEnv(projectRoot),
          reject: false,
        });

        expect(result.exitCode).toBe(0);
        const report = JSON.parse(result.stdout);
        // The dev server is gone; the pid finishes its session start, and nothing signals it.
        expect(report).toMatchObject({
          stopped: true,
          reason: null,
          pid,
          lockHeld: true,
          signal: null,
          processStillRunning: true,
          easPlatform: 'ios',
        });
        expect(report.followups[0].command).toMatch(/dev:stop --eas$/);

        // `--eas` waits for the start, so it finds and stops the session the run binds.
        const easStop = await executeAgentCliAsync(
          projectRoot,
          ['dev:stop', '--eas', '--json', '--timeout', '20s'],
          { env: stubExpoEnv(projectRoot), reject: false }
        );
        expect(easStop.exitCode).toBe(0);
        expect(JSON.parse(easStop.stdout).session).toMatchObject({
          id: 'sess-e2e-started',
          stopped: true,
        });
        expect(fs.existsSync(sessionBindingFile(projectRoot))).toBe(false);
      } finally {
        await cleanUpAsync(projectRoot, ['--eas']);
      }
    }
  );

  // @ref llp/0004-smart-start-and-project-state.rfc.md §Dev-server lock — a `finishing` lock has
  // no dev server, so the detach that reads it reports none.
  it.skipIf(process.platform === 'win32')(
    'reports no dev server when the run it started lost Metro before the lock was read',
    async () => {
      const projectRoot = await setupAsync('go-app', {
        easScript: await slowSimulatorStartScriptAsync(25000),
      });
      // No port report, so the parent reads the lock only at the 20 s fallback: Metro has exited
      // at 2.5 s, and the session start still runs.
      try {
        const result = await executeAgentCliAsync(
          projectRoot,
          ['dev', '--ios', '--eas', '--detach', '--json'],
          {
            env: {
              ...easRunEnv(projectRoot, 8591),
              STUB_EXPO_NO_PORT_REPORT: '1',
              STUB_EXPO_DELAY_MS: '2500',
            },
            reject: false,
          }
        );

        expect(result.exitCode, result.all).not.toBe(0);
        expect(result.all).toContain('DEV_DETACH_FAILED');
        expect(result.all).toContain('finishing its EAS session start');
      } finally {
        await cleanUpAsync(projectRoot, ['--eas']);
      }
    }
  );

  // @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization
  it.skipIf(process.platform === 'win32').each(['ios', 'android'] as const)(
    'reports a detached run that builds on EAS as building, follows it, and a plain dev:stop stops it before Metro (%s)',
    async (platform) => {
      const projectRoot = await setupAsync();
      await writeAppConfigAsync(projectRoot, { scheme: 'devclient' });
      const env = {
        ...easRunEnv(projectRoot, platform === 'ios' ? 8586 : 8606),
        STUB_EAS_BUILD_DELAY_MS: '60000',
        AGENT_CLI_DETACH_TIMEOUT_MS: '3000',
        AGENT_CLI_DETACH_BUILD_TIMEOUT_MS: '3000',
      };
      const detachArgs = ['dev', `--${platform}`, '--eas', '--detach'];
      try {
        const result = await executeAgentCliAsync(projectRoot, [...detachArgs, '--json'], {
          env,
          reject: false,
        });

        // Reported at once, as a run that builds: no wait for a dev server that is minutes away.
        expect(result.exitCode).toBe(0);
        const report = JSON.parse(result.stdout);
        expect(report).toMatchObject({ phase: 'building', alreadyRunning: false, ready: null });
        const pid: number = report.pid;
        expect(process.kill(pid, 0)).toBe(true);

        const again = await executeAgentCliAsync(projectRoot, [...detachArgs, '--json'], {
          env,
          reject: false,
        });
        expect(again.exitCode).toBe(0);
        expect(JSON.parse(again.stdout)).toMatchObject({
          phase: 'building',
          alreadyRunning: true,
          pid,
        });

        // --wait-ready follows the build, and its budget ends while the build runs.
        const waited = await executeAgentCliAsync(
          projectRoot,
          [...detachArgs, '--wait-ready', '--json'],
          { env, reject: false }
        );
        expect(waited.exitCode).toBe(22);
        const { error } = JSON.parse(waited.stdout);
        expect(error).toMatchObject({ code: 'DEV_DETACH_STILL_BUILDING', data: { pid } });
        expect(easInvocationArgs(projectRoot).filter((args) => args[0] === 'build')).toHaveLength(
          1
        );

        const stop = await executeAgentCliAsync(projectRoot, ['dev:stop', '--json'], {
          env: stubExpoEnv(projectRoot),
          reject: false,
        });
        expect(stop.exitCode).toBe(0);
        expect(JSON.parse(stop.stdout)).toMatchObject({
          stopped: true,
          pid,
          lockHeld: true,
          easPlatform: platform,
        });
        expect(
          await waitForAsync(() => {
            try {
              process.kill(pid, 0);
              return false;
            } catch {
              return true;
            }
          }, 10_000)
        ).toBe(true);
        // The interrupted build ended the plan before the build lookup and the dev server.
        expect(expoInvocationArgs(projectRoot).filter((args) => args[0] === 'start')).toEqual([]);
        expect(easRan(projectRoot, 'build:list')).toBe(false);
      } finally {
        await cleanUpAsync(projectRoot);
      }
    }
  );

  // @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization
  it.skipIf(process.platform === 'win32').each(['ios', 'android'] as const)(
    'reports a followed build that fails, and starts no second build (%s)',
    async (platform) => {
      const projectRoot = await setupAsync();
      await writeAppConfigAsync(projectRoot, { scheme: 'devclient' });
      const env = {
        ...easRunEnv(projectRoot, platform === 'ios' ? 8590 : 8610),
        STUB_EAS_BUILD_DELAY_MS: '4000',
        STUB_EAS_BUILD_EXIT: '1',
        STUB_EAS_BUILD_STDERR: 'Build failed: e2e-followed',
        AGENT_CLI_DETACH_TIMEOUT_MS: '1500',
      };
      const logFile = path.join(projectRoot, '.expo', 'dev', 'logs', 'dev-detached.log');
      try {
        const first = await executeAgentCliAsync(
          projectRoot,
          ['dev', `--${platform}`, '--eas', '--detach', '--json'],
          { env, reject: false }
        );
        expect(JSON.parse(first.stdout).phase).toBe('building');

        const again = await executeAgentCliAsync(
          projectRoot,
          ['dev', `--${platform}`, '--eas', '--detach', '--wait-ready', '--json'],
          { env: { ...env, AGENT_CLI_DETACH_TIMEOUT_MS: '15000' }, reject: false }
        );

        expect(again.exitCode).not.toBe(0);
        const { error } = JSON.parse(again.stdout);
        expect(error.suggestedCommand).toMatch(/dev:logs$/);
        expect(error.message).toContain('ended during its build');
        expect(error.message).not.toContain('still running');
        expect(easInvocationArgs(projectRoot).filter((args) => args[0] === 'build')).toHaveLength(
          1
        );
        expect(fs.readFileSync(logFile, 'utf8')).toContain('Build failed: e2e-followed');
      } finally {
        await cleanUpAsync(projectRoot);
      }
    }
  );

  // @ref llp/0004-smart-start-and-project-state.rfc.md §Status
  it.skipIf(process.platform === 'win32')(
    'after a SIGKILL, status names dev:stop --eas, which stops the dev server and the session',
    async () => {
      const projectRoot = await setupAsync('go-app');
      const env = easRunEnv(projectRoot, 8577);
      const child = spawnAgentCli(projectRoot, ['dev', '--ios', '--eas', '--port', '8577'], {
        env,
      });
      const output = collectOutput(child);
      try {
        expect(
          await waitForAsync(
            () => output.stderr.includes('Opened the app on EAS Simulator session'),
            10000
          )
        ).toBe(true);
        const { port } = (await waitForDevLockAsync(projectRoot))!;
        // The run notes which process listens once Metro answers (src/devLock/runRecord.ts).
        expect(await waitForAsync(() => readRunRecord(projectRoot) != null, 10000)).toBe(true);
        const exited = new Promise((resolve) => child.once('exit', resolve));
        process.kill(child.pid!, 'SIGKILL');
        await exited;

        const status = await executeAgentCliAsync(projectRoot, ['status', '--json'], {
          env,
        });
        const report = JSON.parse(status.stdout);
        expect(report.devServer).toMatchObject({ running: true, ownerEnded: true });
        expect(report.next.command).toBe('npx @expo/agent-cli dev:stop --eas');
        const text = await executeAgentCliAsync(projectRoot, ['status'], { env });
        expect(text.stdout).toContain('its CLI process ended, so nothing owns it');

        const stop = await executeAgentCliAsync(projectRoot, ['dev:stop', '--eas', '--json'], {
          env,
          reject: false,
        });
        expect(JSON.parse(stop.stdout)).toMatchObject({ stopped: true, port });
        expect(easInvocationArgs(projectRoot)).toContainEqual([
          'simulator:stop',
          '--id',
          'sess-e2e-started',
          '--non-interactive',
        ]);
        await expect(fetch(`http://127.0.0.1:${port}/status`)).rejects.toThrow();
      } finally {
        try {
          process.kill(-child.pid!, 'SIGKILL');
        } catch {
          // The group is already gone.
        }
      }
    },
    60_000
  );

  it('starts a session running Expo Go for a project Expo Go can run, and builds nothing', async () => {
    const projectRoot = await setupAsync('go-app');

    try {
      const result = await executeAgentCliAsync(
        projectRoot,
        ['dev', '--ios', '--eas', '--detach', '--wait-ready', '--json'],
        { env: easRunEnv(projectRoot, 8532) }
      );
      expect(result.exitCode).toBe(0);

      const invocations = await easInvocationsAfterAsync(projectRoot, 'simulator');
      expect(invocations.map((args) => args[0])).not.toContain('build');
      const start = invocations.find((args) => args[0] === 'simulator')!;
      expect(start).toContain('--expo-go');
      const openUrl = new URL(start[start.indexOf('--open-url') + 1] ?? '');
      expect(openUrl.protocol).toBe('exp:');
      expect(openUrl.host).toBe(TUNNEL_HOST);
      expect(openUrl.pathname).toBe('');
      expect(Object.fromEntries(openUrl.searchParams)).toEqual({
        __expo_disable_onboarding: '1',
        __expo_disable_fab: '1',
        __expo_disable_auto_launch: '1',
      });
      expect(expoInvocationArgs(projectRoot)).toContainEqual([
        'start',
        '--go',
        '--tunnel',
        ...PORT_ARGS,
      ]);
    } finally {
      await cleanUpAsync(projectRoot);
    }
  });

  it('reuses the session this project already has, and opens the app on it instead of starting one', async () => {
    const projectRoot = await setupAsync('go-app');
    await writeCloudSessionFileAsync(projectRoot, 'sess-e2e');

    try {
      const result = await executeAgentCliAsync(
        projectRoot,
        ['dev', '--ios', '--eas', '--detach', '--wait-ready', '--json'],
        // The stub's default session: `sess-e2e`, iOS, in progress. The unit row `gives up when
        // the dev server advertises no tunnel inside the wait` is the proof of the tunnel wait.
        {
          env: {
            ...easRunEnv(projectRoot, 8533),
            STUB_SIM_SESSIONS: '1',
            STUB_EXPO_TUNNEL_DELAY_MS: '1500',
          },
        }
      );
      expect(result.exitCode).toBe(0);

      const invocations = await easInvocationsAfterAsync(projectRoot, 'simulator:exec');
      expect(invocations.map((args) => args[0])).not.toContain('simulator');
      const open = invocations.find((args) => args[0] === 'simulator:exec')!;
      expect(open.slice(0, 4)).toEqual(['simulator:exec', 'npx', 'agent-device@latest', 'open']);
      expect(open[4]).toMatch(new RegExp(`^exp://${TUNNEL_HOST.replace(/\./g, '\\.')}/--/\\??$`));
    } finally {
      await cleanUpAsync(projectRoot);
    }
  });

  // @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization — ready includes the app.
  it('--wait-ready waits for the app of the session', async () => {
    const projectRoot = await setupAsync('go-app');
    try {
      const result = await executeAgentCliAsync(
        projectRoot,
        ['dev', '--ios', '--eas', '--detach', '--wait-ready', '--json'],
        { env: easRunEnv(projectRoot, 8534) }
      );
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({
        ready: true,
        app: { attached: true, loaded: null },
      });
    } finally {
      await cleanUpAsync(projectRoot);
    }
  });

  // @ref llp/0005-runtime-loop-tools.rfc.md §The app of an EAS session
  it('--wait-ready finds the app of the session beside another app of its name', async () => {
    const projectRoot = await setupAsync('go-app');
    const env = {
      ...easRunEnv(projectRoot, await freePortAsync()),
      STUB_EXPO_TARGETS: JSON.stringify(
        ['session-app', 'other-app'].map((id) =>
          runtimeTarget(id, { appId: 'host.exp.Exponent', deviceName: 'iPhone 17 Pro' })
        )
      ),
      STUB_EXPO_UNLIST_TARGET_ID: 'session-app',
      AGENT_CLI_DEV_APP_WAIT_MS: '18000',
    };
    try {
      const result = await executeAgentCliAsync(
        projectRoot,
        ['dev', '--ios', '--eas', '--detach', '--wait-ready', '--json'],
        { env, reject: false }
      );
      expect(result.exitCode, result.all).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ ready: true, app: { attached: true } });
    } finally {
      await cleanUpAsync(projectRoot);
    }
  });

  // Only an app of another device is listed, and the app of the session does not connect.
  it.each([
    { name: 'closes the app in time to end at its budget', wait: '12000', args: [], closes: true },
    {
      name: 'closes no app that can still load, in a short --timeout',
      wait: '20000',
      args: ['--timeout', '12s'],
      closes: false,
    },
  ])('--wait-ready $name', async ({ wait, args, closes }) => {
    const projectRoot = await setupAsync('go-app');
    const other = runtimeTarget('other-app', {
      appId: 'host.exp.exponent',
      deviceName: 'sdk_gphone64_arm64 - 15 - API 35',
    });
    const adb = await installStubAdbAsync(projectRoot, 'dev.example.app', { bound: false });
    try {
      const result = await executeAgentCliAsync(
        projectRoot,
        ['dev', '--android', '--eas', '--detach', '--wait-ready', '--json', ...args],
        {
          env: {
            ...easRunEnv(projectRoot, await freePortAsync()),
            ...adb.env,
            STUB_SIM_PLATFORM: 'ANDROID',
            STUB_EXPO_TARGETS: JSON.stringify([other]),
            AGENT_CLI_DEV_APP_WAIT_MS: wait,
          },
          reject: false,
        }
      );
      expect(result.exitCode, result.all).toBe(22);
      const verbs = easInvocationArgs(projectRoot).map((invocation) => invocation[3]);
      expect(verbs.includes('close'), result.all).toBe(closes);
      expect(JSON.parse(result.stdout).error.data.waitedMs).toBeLessThan(20_000);
    } finally {
      await cleanUpAsync(projectRoot);
    }
  });

  it('--wait-ready says the load is unknown when the runtime cannot be asked', async () => {
    const projectRoot = await setupAsync('go-app');
    try {
      const result = await executeAgentCliAsync(
        projectRoot,
        ['dev', '--ios', '--eas', '--detach', '--wait-ready'],
        { env: easRunEnv(projectRoot, 8538) }
      );
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toMatch(/App\s+attached · load unknown · \d+ms/);
      expect(result.stderr).toMatch(/Try: npx @expo\/agent-cli runtime:errors --ios\r?\n/);
    } finally {
      await cleanUpAsync(projectRoot);
    }
  });

  it('--wait-ready exits 22 when no app of the session attaches', async () => {
    const projectRoot = await setupAsync('go-app');
    try {
      const startedAt = Date.now();
      const result = await executeAgentCliAsync(
        projectRoot,
        ['dev', '--ios', '--eas', '--detach', '--wait-ready', '--json'],
        {
          env: {
            ...easRunEnv(projectRoot, 8535),
            STUB_EXPO_TARGETS: '[]',
            AGENT_CLI_DEV_APP_WAIT_MS: '1500',
          },
          reject: false,
        }
      );
      expect(result.exitCode).toBe(22);
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(1500);
      const { error } = JSON.parse(result.stdout);
      expect(error.code).toBe('DEV_DETACH_APP_NOT_ATTACHED');
      expect(error.suggestedCommand).toBe('npx @expo/agent-cli navigate / --eas --ios');
      // The dev server and the session stay up: only the app is missing.
      const { port } = (await waitForDevLockAsync(projectRoot))!;
      expect((await fetch(`http://127.0.0.1:${port}/status`)).ok).toBe(true);
      expect(fs.existsSync(sessionBindingFile(projectRoot))).toBe(true);
    } finally {
      await cleanUpAsync(projectRoot);
    }
  });

  // @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization — an explicit wait budget.
  it('a timed EAS re-run waits out its session start, so dev:stop --eas finds the session', async () => {
    const projectRoot = await setupAsync('go-app');
    const env = {
      ...easRunEnv(projectRoot, await freePortAsync()),
      STUB_EXPO_TARGETS: '[]',
      STUB_SIM_START_DELAY_MS: '6000',
      // A busy Metro answers late, and a spent budget must not call it dead.
      STUB_EXPO_LIST_DELAY_MS: '500',
    };
    const args = ['dev', '--ios', '--eas', '--detach', '--wait-ready', '--json'];
    try {
      const first = await executeAgentCliAsync(projectRoot, [...args, '--no-open'], { env });
      const startedAt = Date.now();
      const rerun = await executeAgentCliAsync(projectRoot, [...args, '--timeout', '3s'], {
        env,
        reject: false,
      });

      // The app wait gets no budget of its own after the late start.
      expect(Date.now() - startedAt).toBeLessThan(30_000);
      expect(rerun.exitCode, rerun.all).toBe(22);
      expect(rerun.stderr).toContain('The --timeout budget ended');
      expect(JSON.parse(rerun.stdout).error).toMatchObject({
        code: 'DEV_DETACH_APP_NOT_ATTACHED',
        data: { pid: JSON.parse(first.stdout).pid },
      });

      const stop = await executeAgentCliAsync(projectRoot, ['dev:stop', '--eas', '--json'], {
        env,
      });
      expect(JSON.parse(stop.stdout)).toMatchObject({
        stopped: true,
        session: { id: 'sess-e2e-started', stopped: true },
      });
    } finally {
      await cleanUpAsync(projectRoot, ['--eas']);
    }
  });

  // A run that plans holds no named lock, so a command that returns now leaves a run that dev:stop
  // cannot find, and that starts a session later.
  it('a timed EAS start waits until its run has a name, so dev:stop --eas finds the run', async () => {
    const hash = '0f1e2d3c4b5a69788796a5b4c3d2e1f001234567';
    const projectRoot = await setupAsync('dev-client-fresh-app');
    await installEnvFingerprintStubAsync(projectRoot);
    const env = {
      ...easRunEnv(projectRoot, await freePortAsync()),
      STUB_FINGERPRINT_HASH: hash,
      STUB_EAS_BUILDS: finishedEasBuild('matching-build', hash),
      STUB_FP_DELAY_IF_EXISTS: projectRoot,
      STUB_FP_DELAY_MS: '5000',
    };
    const args = ['dev', '--ios', '--eas', '--detach', '--wait-ready', '--timeout', '2s', '--json'];
    try {
      const start = await executeAgentCliAsync(projectRoot, args, { env, reject: false });
      expect(start.stderr).toContain('The --timeout budget ended');
      expect(JSON.parse(start.stdout).error.code, start.all).toBe('DEV_DETACH_NOT_READY');
      expect(start.exitCode).toBe(22);

      const stop = await executeAgentCliAsync(projectRoot, ['dev:stop', '--eas', '--json'], {
        env,
      });
      expect(JSON.parse(stop.stdout).stopped).toBe(true);
    } finally {
      await cleanUpAsync(projectRoot, ['--eas']);
    }
  });

  it('an EAS re-run on a running server waits for the app only with --wait-ready', async () => {
    const projectRoot = await setupAsync('go-app');
    await writeCloudSessionFileAsync(projectRoot, 'sess-e2e');
    const env = {
      ...easRunEnv(projectRoot, 8536),
      // Three `dev` runs and an open reuse this one dev server: keep it up past all of them.
      STUB_EXPO_DELAY_MS: '90000',
      STUB_SIM_SESSIONS: '1',
      STUB_EXPO_TARGETS: '[]',
      AGENT_CLI_DEV_APP_WAIT_MS: '1500',
    };
    const detachArgs = ['dev', '--ios', '--eas', '--detach', '--json'];
    try {
      const first = await executeAgentCliAsync(projectRoot, detachArgs, { env });
      expect(first.exitCode).toBe(0);
      await easInvocationsAfterAsync(projectRoot, 'simulator:exec');

      const unwaited = await executeAgentCliAsync(projectRoot, detachArgs, { env, reject: false });
      expect(unwaited.exitCode).toBe(0);
      expect(JSON.parse(unwaited.stdout).app ?? null).toBeNull();

      const startedAt = Date.now();
      const again = await executeAgentCliAsync(projectRoot, [...detachArgs, '--wait-ready'], {
        env,
        reject: false,
      });
      expect(again.exitCode).toBe(22);
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(1500);
      expect(JSON.parse(again.stdout).error.code).toBe('DEV_DETACH_APP_NOT_ATTACHED');
    } finally {
      await cleanUpAsync(projectRoot);
    }
  });

  // The budget outlasts the settle window, so a 22 is a wait that ignored a target.
  const REOPEN_WAIT_MS = STALE_TARGET_SETTLE_MS + 5000;

  // An EAS re-run opens the app again. A development build gets the launcher URL, which reloads an
  // attached app. The reloaded app can keep the target id of the old one, as an Android session does
  // [observed live, 2026-12-04], so the target from before the reopen counts after the settle window,
  // and a new target counts at once. Expo Go gets its route link, which keeps the loaded app and its
  // target.
  it.each([
    ['keeps the Expo Go target, which counts', 'go-app', 'cloud-app', 0],
    [
      'passes on the target a development build reload adds',
      'dev-client-fresh-app',
      'cloud-app-{opens}',
      0,
    ],
    [
      'passes on the target from before the reopen once the settle window has elapsed',
      'dev-client-fresh-app',
      'cloud-app',
      STALE_TARGET_SETTLE_MS,
    ],
  ])('an EAS re-run with --wait-ready %s', async (_case, fixture, targetId, atLeastMs) => {
    const projectRoot = await setupAsync(fixture);
    const devClient = fixture !== 'go-app';
    if (devClient) {
      await writeAppConfigAsync(projectRoot, {
        scheme: 'myapp',
        ios: { bundleIdentifier: 'dev.e2e.devclient' },
      });
    }
    await writeCloudSessionFileAsync(projectRoot, 'sess-e2e');
    const env = {
      ...easRunEnv(projectRoot, await freePortAsync()),
      STUB_SIM_SESSIONS: '1',
      STUB_EXPO_TARGETS: JSON.stringify([
        runtimeTarget(targetId, {
          appId: devClient ? 'dev.e2e.devclient' : 'host.exp.Exponent',
          deviceName: 'iPhone 17 Pro',
        }),
      ]),
      STUB_EAS_BUILDS: finishedEasBuild(
        'matching-build',
        '0f1e2d3c4b5a69788796a5b4c3d2e1f001234567'
      ),
      AGENT_CLI_DEV_APP_WAIT_MS: String(REOPEN_WAIT_MS),
    };
    const devArgs = ['dev', '--ios', '--eas', ...(devClient ? ['--dev-client'] : []), '--detach'];
    try {
      const first = await executeAgentCliAsync(projectRoot, [...devArgs, '--json'], { env });
      expect(first.exitCode, first.stderr).toBe(0);
      await easInvocationsAfterAsync(projectRoot, 'simulator:exec');
      // The first open's app is listed before the reopen, so the reopen has an old target to skip.
      const { port } = (await waitForDevLockAsync(projectRoot))!;
      expect(
        await waitForAsync(async () => {
          const response = await fetch(`http://127.0.0.1:${port}/json/list`);
          return ((await response.json()) as unknown[]).length > 0;
        }, 10_000)
      ).toBe(true);

      const startedAt = Date.now();
      const again = await executeAgentCliAsync(
        projectRoot,
        [...devArgs, '--wait-ready', '--json'],
        {
          env,
          reject: false,
        }
      );
      expect(again.exitCode, again.stderr).toBe(0);
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(atLeastMs);
    } finally {
      await cleanUpAsync(projectRoot);
    }
  });

  it('rests on a finished EAS build of this fingerprint and skips the build', async () => {
    const projectRoot = await setupAsync('dev-client-fresh-app');
    const hash = 'feedfacefeedfacefeedfacefeedfacefeedface';

    const result = await executeAgentCliAsync(
      projectRoot,
      ['dev', '--ios', '--eas', '--plan', '--json'],
      // The fingerprint no longer matches the recorded local build, but EAS has a build of it.
      {
        env: {
          STUB_FINGERPRINT_HASH: hash,
          STUB_EAS_BUILDS: finishedEasBuild('build-reuse', hash),
        },
      }
    );

    expect(result.exitCode).toBe(0);
    const plan = JSON.parse(result.stdout);
    expect(plan.rule).toBe('dev-client-fresh');
    expect(plan.easBuild).toEqual({ id: 'build-reuse', profile: 'development-simulator' });
    expect(plan.steps.map((step: { argv: string[] }) => step.argv)).toEqual([
      ['expo', 'start', '--dev-client', '--tunnel', ...PORT_ARGS],
    ]);
    expect(plan.reasons).toContain(
      'EAS already has a finished "development-simulator" build for this fingerprint (build-reuse), so nothing is built: the EAS Simulator session installs that build.'
    );
    expect(easInvocationArgs(projectRoot)).toContainEqual([
      'build:list',
      '--platform',
      'ios',
      '--fingerprint-hash',
      hash,
      '--status',
      'finished',
      '--build-profile',
      'development-simulator',
      '--limit',
      '1',
      '--json',
      '--non-interactive',
    ]);
  });

  // @ref llp/0004-smart-start-and-project-state.rfc.md §A native change beside a running dev server
  it.each(['ios', 'android'])(
    'keeps the %s EAS steps and names the restart beside a serving dev server',
    async (platform) => {
      const projectRoot = await setupAsync('dev-client-fresh-app');
      const port = String(await freePortAsync());
      const env = {
        ...stubExpoEnv(projectRoot),
        STUB_FINGERPRINT_HASH: 'feedfacefeedfacefeedfacefeedfacefeedface',
        STUB_EAS_BUILDS: finishedEasBuild('build-old', 'other', platform),
      };
      const planAsync = async (args: string[], extra: Record<string, string> = {}) => {
        const result = await executeAgentCliAsync(
          projectRoot,
          ['dev', `--${platform}`, '--eas', '--plan', '--json', ...args],
          { env: { ...env, ...extra } }
        );
        expect(result.exitCode, result.stderr).toBe(0);
        const plan = JSON.parse(result.stdout);
        return { ...plan, argvs: plan.steps.map((step: { argv: string[] }) => step.argv) };
      };
      const unopened = await planAsync(['--no-open']);
      expect(unopened.steps.at(-1).reason).toContain('does not start an EAS Simulator session');

      const server = spawnAgentCli(projectRoot, ['start', '--port', port], {
        env: { ...env, STUB_EXPO_LISTEN: '1', STUB_EXPO_DELAY_MS: '60000' },
      });
      try {
        await waitForDevLockAsync(projectRoot);
        const answers = () =>
          fetch(`http://127.0.0.1:${port}/status`).then(
            ({ ok }) => ok,
            () => false
          );
        expect(await waitForAsync(answers, 15_000)).toBe(true);

        const plan = await planAsync(['--port', port]);
        expect(plan.argvs).toEqual([
          ['eas', ...easBuildArgs(platform)],
          ['expo', 'start', '--dev-client', '--tunnel', '--port', port],
        ]);
        expect(plan.followups).toEqual([
          expect.objectContaining({
            id: 'dev-server-restart',
            command: `npx @expo/agent-cli dev:stop --eas && npx @expo/agent-cli dev --${platform} --eas --json --port ${port} --detach --wait-ready`,
          }),
        ]);

        // A lookup that failed does not prove that the build is stale.
        const refused = await planAsync([], {
          STUB_EAS_BUILD_LIST_EXIT: '1',
          STUB_EAS_BUILD_LIST_STDOUT: 'Access denied',
        });
        expect(refused.argvs).toEqual([]);
        expect(refused.easLookupFailure).toContain('Access denied');
        expect(refused.followups[0].command).toBe(`npx @expo/agent-cli smoke --${platform} --eas`);
      } finally {
        await killAsync(server);
      }
    }
  );
});

// @ref llp/0027-everything-on-eas.rfc.md §What EAS said
// @ref llp/0015-backend-selection-and-config.rfc.md §The device backend
describe('@expo/agent-cli dev with deviceBackend "eas" in the config', () => {
  it.each([
    { flag: '--no-open', easStep: undefined },
    { flag: '--local', easStep: false },
  ])('should not say a session bills with $flag', async ({ flag, easStep }) => {
    const projectRoot = await setupAsync();
    await writeAgentCliConfigAsync(projectRoot, { deviceBackend: 'eas' });

    const result = await executeAgentCliAsync(projectRoot, [
      'dev',
      '--ios',
      flag,
      '--plan',
      '--json',
    ]);

    expect(result.exitCode).toBe(0);
    const plan = JSON.parse(result.stdout);
    expect(plan.reasons.join('\n')).not.toContain('deviceBackend');
    if (easStep !== undefined) {
      expect(plan.steps.some((step: { argv: string[] }) => step.argv[0] === 'eas')).toBe(easStep);
    }
  });

  it('should refuse a device on EAS with a build on this machine, before anything runs', async () => {
    const projectRoot = await setupAsync();
    await writeAgentCliConfigAsync(projectRoot, { deviceBackend: 'eas', buildBackend: 'local' });

    const result = await executeAgentCliAsync(projectRoot, ['dev', '--ios', '--plan', '--json'], {
      reject: false,
    });

    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout).error.code).toBe('BAD_AGENT_CLI_CONFIG');
    expect(easInvocationArgs(projectRoot)).toEqual([]);
  });
});
