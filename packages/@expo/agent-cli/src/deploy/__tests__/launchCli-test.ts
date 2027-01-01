import { vol } from 'memfs';
import path from 'path';

import { EXIT_NEEDS_HUMAN } from '../../exitCodes';
import * as subprocess from '../../utils/subprocess';
import { buildCreateLaunchArgs, resolveCreateLaunchCli, runCreateLaunchAsync } from '../launchCli';
import { mockPlatform } from '../../utils/__tests__/mockPlatform';

const projectRoot = path.resolve('/project');

/** Answer the one subprocess run of a launch. */
function mockRun(result: Partial<subprocess.SubprocessResult>) {
  return vi
    .spyOn(subprocess, 'spawnSubprocessAsync')
    .mockResolvedValue({ exitCode: 0, stdout: '', stderr: '', ...result });
}

beforeEach(() => {
  mockPlatform('darwin');
});

afterEach(() => {
  vi.restoreAllMocks();
  vol.reset();
});

describe(buildCreateLaunchArgs, () => {
  it(`should always ask for the machine-readable output`, () => {
    // `--json` is what makes the run non-interactive: it answers the confirmation itself and
    // prints the launch as one JSON object.
    expect(buildCreateLaunchArgs({})).toEqual(['--json']);
  });

  it(`should name the app inside the uploaded directory`, () => {
    expect(buildCreateLaunchArgs({ projectPath: 'apps/mobile' })).toEqual([
      '--json',
      '--project',
      'apps/mobile',
    ]);
  });
});

describe(resolveCreateLaunchCli, () => {
  it(`should prefer the create-launch installed in the project`, () => {
    vol.fromJSON({
      [path.join(projectRoot, 'node_modules', '.bin', 'create-launch')]: '#!/bin/sh',
      '/usr/local/bin/create-launch': '#!/bin/sh',
    });

    expect(resolveCreateLaunchCli(projectRoot, { env: { PATH: '/usr/local/bin' } })).toEqual({
      command: path.join(projectRoot, 'node_modules', '.bin', 'create-launch'),
      args: [],
    });
  });

  it(`should use the .cmd shim of the project on Windows`, () => {
    mockPlatform('win32');
    vol.fromJSON({
      [path.join(projectRoot, 'node_modules', '.bin', 'create-launch.cmd')]: '',
    });

    expect(resolveCreateLaunchCli(projectRoot, { env: { PATH: '/usr/local/bin' } })).toEqual({
      command: path.join(projectRoot, 'node_modules', '.bin', 'create-launch.cmd'),
      args: [],
    });
  });

  // F113: the project's copy in an npm workspace is at the workspace root, and it must still beat
  // the machine's own — a repository that pins a version pins it for its packages too.
  it(`should prefer a create-launch an npm workspace hoisted above the project, over PATH`, () => {
    const workspace = path.resolve('/workspace');
    const app = path.join(workspace, 'apps', 'mobile');
    const hoisted = path.join(workspace, 'node_modules', '.bin', 'create-launch');
    vol.fromJSON({ [hoisted]: '#!/bin/sh', '/usr/local/bin/create-launch': '#!/bin/sh' });

    expect(resolveCreateLaunchCli(app, { env: { PATH: '/usr/local/bin' } })).toEqual({
      command: hoisted,
      args: [],
    });
  });

  it(`should fall back to a create-launch on PATH`, () => {
    vol.fromJSON({ '/usr/local/bin/create-launch': '#!/bin/sh' });

    expect(resolveCreateLaunchCli(projectRoot, { env: { PATH: '/usr/local/bin' } })).toEqual({
      command: path.join('/usr/local/bin', 'create-launch'),
      args: [],
    });
  });

  it(`should fall back to the registry, so no install step is needed`, () => {
    expect(resolveCreateLaunchCli(projectRoot, { env: { PATH: '/usr/local/bin' } })).toEqual({
      command: expect.stringMatching(/^npx(\.cmd)?$/),
      args: ['create-launch@latest'],
    });
  });
});

describe(runCreateLaunchAsync, () => {
  const options = {
    cli: { command: 'create-launch', args: [] },
    projectRoot,
    uploadRoot: '/workspace',
    json: true,
  };
  const launch = { id: 'launch-1', url: 'https://launch.expo.dev/l/abc', framework: 'expo' };

  it(`should run the CLI in the uploaded directory and return the launch`, async () => {
    const run = mockRun({ stdout: `${JSON.stringify(launch)}\n` });

    await expect(runCreateLaunchAsync(options)).resolves.toEqual(launch);

    // The upload is whatever the CLI is run in, so the working directory is the whole contract.
    expect(run).toHaveBeenCalledWith(
      'create-launch',
      ['--json'],
      expect.objectContaining({ cwd: '/workspace', output: 'capture' })
    );
  });

  it(`should pass the app path through and keep progress on the terminal in text mode`, async () => {
    const run = mockRun({ stdout: JSON.stringify(launch) });

    await runCreateLaunchAsync({ ...options, projectPath: 'apps/mobile', json: false });

    expect(run).toHaveBeenCalledWith(
      'create-launch',
      ['--json', '--project', 'apps/mobile'],
      expect.objectContaining({ output: 'capture-stdout' })
    );
  });

  it(`should read the launch from the last line of output`, async () => {
    // A debug line before the payload must not break the parse.
    mockRun({ stdout: `Reading project…\n${JSON.stringify(launch)}\n` });

    await expect(runCreateLaunchAsync(options)).resolves.toEqual(launch);
  });

  it(`should report output that is not a launch`, async () => {
    mockRun({ stdout: 'all done!\n' });

    await expect(runCreateLaunchAsync(options)).rejects.toMatchObject({
      code: 'LAUNCH_UNEXPECTED_OUTPUT',
    });
  });

  /** Answer the launch, then the `eas whoami --json` that follows a failed one. */
  function mockFailedLaunch(stderr: string, whoami: Partial<subprocess.SubprocessResult>) {
    vol.fromJSON({ [`${process.env.PATH!.split(path.delimiter)[0]}/npx`]: '#!/bin/sh' });
    mockRun({ exitCode: 1, stderr }).mockImplementation(async (command) => ({
      stdout: '',
      stderr: '',
      ...(command === 'create-launch' ? { exitCode: 1, stderr } : { exitCode: 0, ...whoami }),
    }));
  }

  // The words of `create-launch` decide nothing: it has no error code to read, and a new wording
  // lost the login while an upload that failed to authenticate somewhere else was taken for one.
  it.each([
    [
      'hands the login to a person when nobody is signed in, whatever the CLI printed',
      'Please sign in first.\n',
      { exitCode: 1, stdout: '{"status":"signed-out"}' },
      {
        code: 'LAUNCH_NOT_AUTHENTICATED',
        exitCode: EXIT_NEEDS_HUMAN,
        needsHuman: { scenario: 'eas-login', command: 'npx @expo/agent-cli login' },
        message: expect.stringContaining('Please sign in first.'),
      },
    ],
    [
      'carries the words of the CLI through when an account is signed in',
      'The registry failed to authenticate this upload.\n',
      { exitCode: 0, stdout: '{"status":"signed-in","actor":{"displayName":"alice"}}' },
      {
        code: 'LAUNCH_FAILED',
        message: expect.stringContaining('The registry failed to authenticate this upload.'),
      },
    ],
  ])('%s', async (_name, stderr, whoami, expected) => {
    mockFailedLaunch(stderr, whoami);

    await expect(runCreateLaunchAsync(options)).rejects.toMatchObject(expected);
  });

  it(`should report a CLI that could not be started at all`, async () => {
    const enoent = Object.assign(new Error('spawn npx ENOENT'), { code: 'ENOENT' });
    mockRun({ exitCode: null, spawnError: enoent });

    await expect(runCreateLaunchAsync(options)).rejects.toMatchObject({
      code: 'CREATE_LAUNCH_UNAVAILABLE',
      suggestedCommand: 'npm install -g create-launch',
    });
  });
});
