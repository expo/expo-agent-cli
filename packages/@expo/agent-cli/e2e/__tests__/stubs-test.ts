// The shared e2e doubles, tested on their own.
//
// Every other e2e file asserts what `@expo/agent-cli` does *given* one of these; if a double is wrong, that
// file fails for a reason that has nothing to do with the command under test. So the doubles get
// their own tests: the stub-bin installer against an arbitrary bin name, and the stub dev server
// against the two requests `@expo/agent-cli` uses to recognize a real one.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { readStubEasInvocations, STUB_EAS_SCRIPT } from '../stubEas';
import { getTemporaryPath, installStubBinAsync, setupFixtureAsync } from '../utils';
import { startStubDevServerAsync } from '../stubDevServer';

it.runIf(process.platform === 'win32')(
  'returns the canonical fixture root through a Windows directory alias',
  async () => {
    const root = getTemporaryPath();
    const target = path.join(root, 'target');
    const alias = path.join(root, 'alias');
    try {
      await fs.promises.mkdir(target, { recursive: true });
      await fs.promises.symlink(target, alias, 'junction');

      const projectRoot = await setupFixtureAsync('go-app', alias);

      expect(projectRoot).toBe(fs.realpathSync.native(path.join(target, 'go-app')));
    } finally {
      await fs.promises.rm(root, { recursive: true, force: true });
    }
  }
);

/** Run one of the installed shims the way a command under test spawns a resolved bin. */
async function runBinAsync(
  binDir: string,
  name: string,
  args: string[] = []
): Promise<{ code: number | null; stdout: string }> {
  const command = path.join(binDir, process.platform === 'win32' ? `${name}.cmd` : name);
  const child = spawn(command, args, { shell: process.platform === 'win32' });
  let stdout = '';
  child.stdout.on('data', (chunk) => (stdout += chunk.toString()));
  const code = await new Promise<number | null>((resolve) => child.once('close', resolve));
  return { code, stdout };
}

describe(installStubBinAsync, () => {
  let binDir: string;

  beforeEach(async () => {
    binDir = path.join(getTemporaryPath(), '.stub-bin');
    await fs.promises.mkdir(binDir, { recursive: true });
  });

  it('installs both shims for any bin name', async () => {
    const stubScript = path.join(binDir, 'doctor-stub.js');
    await fs.promises.writeFile(stubScript, `process.stdout.write('doctor ok\\n');\n`);

    await installStubBinAsync(binDir, 'expo-doctor', stubScript);

    // Both spellings always exist: the resolvers under test pick the `.cmd` name on Windows and
    // the bare name everywhere else.
    expect(fs.existsSync(path.join(binDir, 'expo-doctor'))).toBe(true);
    expect(fs.existsSync(path.join(binDir, 'expo-doctor.cmd'))).toBe(true);

    const result = await runBinAsync(binDir, 'expo-doctor');
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('doctor ok');
  });

  // A command that waits needs something that never answers to wait for.
  it('installs a stub that stalls until it is killed', async () => {
    const stubScript = path.join(binDir, 'stall-stub.js');
    await fs.promises.writeFile(
      stubScript,
      `process.stdout.write('started\\n');\nsetInterval(() => {}, 1000);\n`
    );
    await installStubBinAsync(binDir, 'stalls', stubScript);

    const command = path.join(binDir, process.platform === 'win32' ? 'stalls.cmd' : 'stalls');
    const child = spawn(command, [], { shell: process.platform === 'win32' });
    const started = await new Promise<string>((resolve) =>
      child.stdout.once('data', (chunk) => resolve(chunk.toString()))
    );

    expect(started).toContain('started');
    expect(child.exitCode).toBeNull();

    if (process.platform === 'win32' && child.pid != null) {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F']);
    } else {
      child.kill('SIGKILL');
    }
    await new Promise((resolve) => child.once('close', resolve));
  });
});

describe(startStubDevServerAsync, () => {
  it('answers /status the way a running dev server does', async () => {
    const server = await startStubDevServerAsync({ projectRoot: '/tmp/some-app' });
    try {
      const response = await fetch(`${server.url}/status`);

      expect(response.status).toBe(200);
      expect(await response.text()).toBe('packager-status:running');
      expect(response.headers.get('x-react-native-project-root')).toBe('/tmp/some-app');
    } finally {
      await server.close();
    }
  });

  it('answers /json/list with the configured targets', async () => {
    const targets = [{ id: '1', title: 'Expo Go', description: 'host.exp.Exponent' }];
    const server = await startStubDevServerAsync({ targets });
    try {
      const response = await fetch(`${server.url}/json/list`);

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(targets);
    } finally {
      await server.close();
    }
  });

  it('answers no targets by default, and 404s anything else', async () => {
    const server = await startStubDevServerAsync();
    try {
      expect(await (await fetch(`${server.url}/json/list`)).json()).toEqual([]);
      expect((await fetch(`${server.url}/nope`)).status).toBe(404);
    } finally {
      await server.close();
    }
  });

  it('holds /status open for the delay it was given', async () => {
    const server = await startStubDevServerAsync({ statusDelayMs: 300 });
    try {
      const startedAt = Date.now();
      const response = await fetch(`${server.url}/status`);
      const elapsed = Date.now() - startedAt;

      expect(response.status).toBe(200);
      expect(elapsed).toBeGreaterThanOrEqual(250);
      // The delay is on `/status` alone, so a test can have a server that is up but not ready.
      expect((await fetch(`${server.url}/json/list`)).status).toBe(200);
    } finally {
      await server.close();
    }
  });

  // The inspector socket has three modes and they are three different runtimes, so the one that
  // decides an exit code is worth checking on its own. `no-debugger` is a socket that is open and
  // answers `-32601` to everything, which is what `runtime:errors --fail-on-error` reads as "this
  // window observed nothing" and exits 22 for.
  it('answers every debugger method -32601 in the no-debugger mode', async () => {
    const server = await startStubDevServerAsync({ inspectorSocket: 'no-debugger' });
    try {
      const socket = new WebSocket(`ws://127.0.0.1:${server.port}/inspector/debug?page=1`);
      const answer = await new Promise<any>((resolve, reject) => {
        socket.addEventListener('error', reject);
        socket.addEventListener('open', () =>
          socket.send(JSON.stringify({ id: 7, method: 'Runtime.evaluate', params: {} }))
        );
        socket.addEventListener('message', (event) => resolve(JSON.parse(String(event.data))));
      });
      socket.close();

      expect(answer).toEqual({ id: 7, error: { code: -32601, message: 'Method not found' } });
    } finally {
      await server.close();
    }
  });

  // The default is the other runtime: a socket that accepts the connection and says nothing, which
  // is a connected app that is being asked nothing.
  it('accepts the connection and answers nothing in the live mode', async () => {
    const server = await startStubDevServerAsync();
    try {
      const socket = new WebSocket(`ws://127.0.0.1:${server.port}/inspector/debug?page=1`);
      const answered = await new Promise<boolean>((resolve, reject) => {
        socket.addEventListener('error', reject);
        socket.addEventListener('open', () => {
          socket.send(JSON.stringify({ id: 7, method: 'Runtime.evaluate', params: {} }));
          setTimeout(() => resolve(false), 300);
        });
        socket.addEventListener('message', () => resolve(true));
      });
      socket.close();

      expect(answered).toBe(false);
    } finally {
      await server.close();
    }
  });

  it('listens on its own port, and stops answering once closed', async () => {
    const first = await startStubDevServerAsync();
    const second = await startStubDevServerAsync();

    expect(first.port).not.toBe(second.port);
    expect(first.url).toBe(`http://127.0.0.1:${first.port}`);

    await first.close();
    await second.close();
    await expect(fetch(`${first.url}/status`)).rejects.toThrow();
  });
});

// The shared stub `eas` (`e2e/stubs/eas.js`), on the verbs whose shape another file relies on. Each
// EAS-backed e2e asserts what `@expo/agent-cli` does *given* one of these answers; if the answer is
// the wrong shape, that file fails for a reason that has nothing to do with the command under test.
describe('the shared stub eas', () => {
  let cwd: string;
  beforeEach(async () => {
    cwd = getTemporaryPath();
    await fs.promises.mkdir(cwd, { recursive: true });
  });

  function eas(args: string[], env: Record<string, string> = {}) {
    const result = spawnSync(process.execPath, [STUB_EAS_SCRIPT, ...args], {
      cwd,
      env: { ...process.env, ...env },
      encoding: 'utf8',
    });
    return { code: result.status, stdout: result.stdout, stderr: result.stderr };
  }

  it('records every invocation with the cwd and the CI it was told', () => {
    eas(['whoami'], { CI: '1' });
    const [invocation, ...rest] = readStubEasInvocations(cwd);
    expect(rest).toEqual([]);
    expect(invocation).toMatchObject({ args: ['whoami'], ci: '1' });
    // The cwd as the process saw it, which on macOS is the `/private` spelling of the temp dir.
    expect(fs.realpathSync(invocation!.cwd)).toBe(fs.realpathSync(cwd));
  });

  // The two forms of eas-cli 28. Each state the CLI acts on comes from the JSON one.
  it.each([
    [{}, 0, { status: 'signed-in', accounts: [{ name: 'e2e-user' }] }, 'e2e-user'],
    [{ STUB_EAS_WHOAMI: 'signed-out' }, 1, { status: 'signed-out' }, 'Not logged in'],
  ])('answers whoami with %j as JSON and as text', (env, code, json, text) => {
    const asJson = eas(['whoami', '--json'], env);
    expect(asJson.code).toBe(code);
    expect(JSON.parse(asJson.stdout)).toMatchObject(json);
    const asText = eas(['whoami'], env);
    expect(asText.code).toBe(code);
    expect((asText.stdout + asText.stderr).trim()).toBe(text);
  });

  it('filters build:list by platform, status, fingerprint and profile, the way the service does', () => {
    const builds = [
      {
        id: 'a',
        platform: 'IOS',
        status: 'FINISHED',
        fingerprintHash: 'f1',
        buildProfile: 'development-simulator',
      },
      {
        id: 'b',
        platform: 'IOS',
        status: 'ERRORED',
        fingerprintHash: 'f1',
        buildProfile: 'development-simulator',
      },
      {
        id: 'c',
        platform: 'ANDROID',
        status: 'FINISHED',
        fingerprintHash: 'f1',
        buildProfile: 'development-simulator',
      },
      {
        id: 'd',
        platform: 'IOS',
        status: 'FINISHED',
        fingerprintHash: 'f2',
        buildProfile: 'development-simulator',
      },
    ];
    const env = { STUB_EAS_BUILDS: JSON.stringify(builds) };

    const hit = eas(
      [
        'build:list',
        '--platform',
        'ios',
        '--status',
        'finished',
        '--fingerprint-hash',
        'f1',
        '--json',
      ],
      env
    );
    expect(hit.code).toBe(0);
    expect(JSON.parse(hit.stdout).map((build: { id: string }) => build.id)).toEqual(['a']);

    const miss = eas(
      ['build:list', '--platform', 'ios', '--fingerprint-hash', 'f9', '--json'],
      env
    );
    expect(JSON.parse(miss.stdout)).toEqual([]);

    // A verbatim list wins over the filter, which is what the older `status` tests set.
    const verbatim = eas(['build:list', '--json'], { ...env, STUB_EAS_BUILD_LIST: '[{"id":"z"}]' });
    expect(JSON.parse(verbatim.stdout)).toEqual([{ id: 'z' }]);
  });

  it('prints the finished build as one JSON array under build --json, with its artifact', () => {
    const result = eas([
      'build',
      '--platform',
      'ios',
      '--profile',
      'development-simulator',
      '--json',
    ]);
    expect(result.code).toBe(0);
    const [build] = JSON.parse(result.stdout);
    expect(build).toMatchObject({
      id: 'build-e2e',
      status: 'FINISHED',
      platform: 'IOS',
      buildProfile: 'development-simulator',
    });
    expect(build.artifacts.applicationArchiveUrl).toMatch(/^https:\/\/expo\.dev\/artifacts\//);
    // Progress stays off stdout, so the array is all a caller has to parse.
    expect(result.stderr).toContain('Build finished');
  });

  it('writes the session dotenv on simulator:start the way eas-cli 25 does, --json or not', () => {
    const plain = eas(['simulator:start', '--platform', 'ios', '--expo-go', '--non-interactive']);
    expect(plain.code).toBe(0);
    const dotenv = path.join(cwd, '.env.eas-simulator');
    expect(fs.readFileSync(dotenv, 'utf8')).toBe(
      '# Do not commit this file.\n# Do not modify these values manually. They are managed by eas-cli.\n# It holds configuration only for the current simulator session.\n\n' +
        "AGENT_DEVICE_DAEMON_BASE_URL='https://stub-daemon.example'\nAGENT_DEVICE_DAEMON_AUTH_TOKEN='stub-token'\nEAS_SIMULATOR_SESSION_ID='sess-e2e-started'\n"
    );
    expect(plain.stderr).toContain(
      'Simulator session created (id: sess-e2e-started, saved to .env.eas-simulator)'
    );

    fs.rmSync(dotenv);
    const json = eas(['simulator', '--platform', 'ios', '--build-id', 'build-e2e', '--json'], {
      STUB_SIM_START_ID: 'sess-json',
    });
    expect(json.code).toBe(0);
    expect(fs.readFileSync(dotenv, 'utf8')).toContain("EAS_SIMULATOR_SESSION_ID='sess-json'");
    expect(JSON.parse(json.stdout)).toMatchObject({ id: 'sess-json', type: 'agent-device' });
  });

  it.each([
    ['stops the session', {}, 'STOPPED', /\n\n$/],
    [
      'leaves the session up when the stop does not work',
      { STUB_SIM_START_LEAVES_SESSION: '1' },
      'IN_PROGRESS',
      /\n\nEAS_SIMULATOR_SESSION_ID='sess-e2e-started'\n$/,
    ],
  ])('%s when the start never became ready', (_, knobs, status, dotenv) => {
    const result = eas(['simulator', '--platform', 'ios', '--name', 'Mine 1'], {
      STUB_SIM_START_EXIT: '1',
      ...knobs,
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('Timed out');
    expect(fs.readFileSync(path.join(cwd, '.env.eas-simulator'), 'utf8')).toMatch(dotenv);
    const list = (name: string) =>
      JSON.parse(eas(['simulator:list', '--name', name, '--json']).stdout).sessions;
    expect(list('mine')).toMatchObject([{ id: 'sess-e2e-started', status, name: 'Mine 1' }]);
    expect(list('other')).toEqual([]);
  });

  it('resets the dotenv on simulator:stop only when it names the stopped id', () => {
    eas(['simulator:start', '--platform', 'ios', '--expo-go']);
    const dotenv = path.join(cwd, '.env.eas-simulator');
    eas(['simulator:stop', '--id', 'sess-other']);
    expect(fs.readFileSync(dotenv, 'utf8')).toContain(
      "EAS_SIMULATOR_SESSION_ID='sess-e2e-started'"
    );

    // A bare stop reads the quoted id.
    expect(eas(['simulator:stop']).stdout).toContain('(id: sess-e2e-started)');
    expect(fs.readFileSync(dotenv, 'utf8')).toMatch(/current simulator session\.\n\n$/);
  });

  it('keeps an inherited session id in simulator:exec when the dotenv names none', () => {
    const exec = () =>
      eas(
        [
          'simulator:exec',
          process.execPath,
          '-e',
          'process.stdout.write(process.env.EAS_SIMULATOR_SESSION_ID ?? "")',
        ],
        { EAS_SIMULATOR_SESSION_ID: 'sess-inherited' }
      ).stdout;
    expect(exec()).toBe('sess-inherited');
    eas(['simulator:start', '--platform', 'ios', '--expo-go']);
    expect(exec()).toBe('sess-e2e-started');
    eas(['simulator:stop', '--id', 'sess-e2e-started']);
    expect(exec()).toBe('sess-inherited');
  });

  it('writes the real eas.json on build:configure — a device profile, and no simulator one', () => {
    const result = eas(['build:configure', '-p', 'ios']);
    expect(result.code).toBe(0);
    const easJson = JSON.parse(fs.readFileSync(path.join(cwd, 'eas.json'), 'utf8'));
    expect(easJson.build.development).toEqual({
      developmentClient: true,
      distribution: 'internal',
    });
    // The simulator profile is `dev --eas`'s to add (`src/utils/easJson.ts`); a stub that wrote it
    // would hide that write from every e2e.
    expect(easJson.build['development-simulator']).toBeUndefined();
  });

  it('refuses a verb it does not know, so a command reaching a new one is a red test and not a pass', () => {
    const result = eas(['update:configure']);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('unhandled command update:configure');
  });
});
