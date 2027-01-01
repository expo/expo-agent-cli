// @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization
//
// How a run ends: each way to end it ends its dev server and what it waits for, and nothing stays.
import fs from 'node:fs';
import path from 'node:path';

import { cleanUpDetachedAsync, detachEnv } from '../detachUtils';
import { answersStatusAsync } from '../orphanedDevServer';
import {
  collectOutput,
  executeAgentCliAsync,
  expoHomeOf,
  freePortAsync,
  killAsync,
  readStubExpoInvocations,
  setupFixtureAsync,
  spawnAgentCli,
  waitForExitAsync,
} from '../utils';
import { installStubDevicesAsync, killBoundEmulatorsAsync } from './installedAppStubs';
import { installStubNpxAsync } from './smokeFixtures';

let projectRoot: string;
beforeEach(async () => {
  projectRoot = await setupFixtureAsync('go-app');
});

/** A run in a terminal whose dev server answers. */
async function startRunAsync(command: string) {
  const port = await freePortAsync();
  const run = spawnAgentCli(projectRoot, command.split(' '), {
    env: { ...detachEnv(projectRoot, port), STUB_EXPO_LISTEN: '1' },
  });
  const ended = waitForExitAsync(run, collectOutput(run));
  await vi.waitFor(async () => expect(await answersStatusAsync(port)).toBe(true), 20_000);
  return { run, port, ended };
}

// Windows delivers none of these signals, and it does not delete the current folder of a process.
describe.skipIf(process.platform === 'win32').each(['dev --web', 'start'])('%s', (command) => {
  it.each(['SIGHUP', 'SIGQUIT'] as const)('ends with its dev server on %s', async (signal) => {
    const { run, port, ended } = await startRunAsync(command);
    try {
      process.kill(run.pid!, signal);
      const { exitCode, all } = await ended;
      expect(exitCode, all).toBe(0);
      expect(await answersStatusAsync(port)).toBe(false);
    } finally {
      await killAsync(run, 'SIGKILL');
    }
  });

  it('ends with its dev server after the project is deleted', async () => {
    const { run, port, ended } = await startRunAsync(command);
    try {
      await fs.promises.rm(projectRoot, { recursive: true, maxRetries: 5 });
      expect((await ended).stderr).toMatch(/^The project .+ no longer exists, so/m);
      expect(await answersStatusAsync(port)).toBe(false);
      expect(fs.existsSync(projectRoot)).toBe(false);
    } finally {
      await killAsync(run, 'SIGKILL');
    }
  });
});

it.skipIf(process.platform === 'win32')(
  'leaves a project deleted when that happens during its build',
  async () => {
    projectRoot = await setupFixtureAsync('dev-client-fresh-app');
    const run = spawnAgentCli(projectRoot, ['dev', '--android', '--local'], {
      env: { STUB_EXPO_BUILD_GATE: path.join(projectRoot, 'never') },
    });
    const ended = waitForExitAsync(run, collectOutput(run));
    try {
      await vi.waitFor(
        () => expect(readStubExpoInvocations(projectRoot).at(-1)?.args[0]).toBe('run:android'),
        20_000
      );
      await fs.promises.rm(projectRoot, { recursive: true, maxRetries: 5 });
      const { exitCode, all } = await ended;
      expect(exitCode, all).toBe(143);
      expect(fs.existsSync(projectRoot)).toBe(false);
    } finally {
      await killAsync(run, 'SIGKILL');
    }
  }
);

describe('dev:stop while the run downloads Expo Go', () => {
  afterEach(async () => {
    await cleanUpDetachedAsync(projectRoot);
    await killBoundEmulatorsAsync(expoHomeOf(projectRoot));
  });

  // `dev` binds an iOS simulator on macOS only.
  it.each(
    (['ios', 'android'] as const).filter(
      (name) => name === 'android' || process.platform === 'darwin'
    )
  )('ends the run and the download for %s', async (platform) => {
    const devices = await installStubDevicesAsync(projectRoot);
    const download = path.join(projectRoot, 'download.pid');
    await installStubNpxAsync(projectRoot);
    const env = {
      ...detachEnv(projectRoot, await freePortAsync()),
      ...devices.env,
      STUB_EXPO_LISTEN: '1',
      STUB_ADB_INSTALLED: '0',
      STUB_NPX_DOWNLOAD_HANGS: download,
    };
    await executeAgentCliAsync(projectRoot, ['dev', `--${platform}`, '--local', '--detach'], {
      env,
    });
    await vi.waitFor(() => expect(fs.readFileSync(download, 'utf8')).not.toBe(''), 20_000);

    const { exitCode, all, stdout } = await executeAgentCliAsync(
      projectRoot,
      ['dev:stop', '--json'],
      { env, reject: false }
    );

    expect(exitCode, all).toBe(0);
    const { pid } = JSON.parse(stdout);
    expect(() => process.kill(pid, 0)).toThrow('ESRCH');
    const downloadPid = Number(fs.readFileSync(download, 'utf8'));
    await vi.waitFor(() => expect(() => process.kill(downloadPid, 0)).toThrow('ESRCH'));
  });
});
