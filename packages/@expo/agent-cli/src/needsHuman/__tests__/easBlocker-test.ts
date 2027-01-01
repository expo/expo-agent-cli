// @ref llp/0027-everything-on-eas.rfc.md §What EAS said
import { vol } from 'memfs';
import path from 'path';

import { forgetExpoConfigReads } from '../../project/appConfig';
import { mockPlatform } from '../../utils/__tests__/mockPlatform';
import * as subprocess from '../../utils/subprocess';
import { findEasBlockerAsync } from '../easBlocker';

const projectRoot = '/project';

const SIGNED_OUT = { exitCode: 1, stdout: '{"status":"signed-out"}' };
const signedIn = (...accounts: string[]) => ({
  exitCode: 0,
  stdout: JSON.stringify({
    status: 'signed-in',
    actor: { id: 'u1', type: 'User', displayName: 'alice' },
    accounts: accounts.map((name) => ({ name })),
  }),
});

/** A failed run whose words name no state that a program can use. */
const FAILED = { exitCode: 1, stdout: '', stderr: 'Error: deploy command failed.' };

type Answer = Partial<subprocess.SubprocessResult>;

/** Answer `eas whoami --json`, and `expo whoami` when the project has an `expo`. */
function mockWhoami(eas: Answer, expo?: Answer) {
  return vi
    .spyOn(subprocess, 'spawnSubprocessAsync')
    .mockImplementation(async (_command, args = []) => ({
      exitCode: 0,
      stdout: '',
      stderr: '',
      ...(args.includes('eas-cli') ? eas : expo),
    }));
}

function writeProject(config: Record<string, unknown>, files: Record<string, string> = {}) {
  vol.fromJSON({
    [`${projectRoot}/package.json`]: '{}',
    [`${projectRoot}/app.json`]: JSON.stringify({ expo: config }),
    // The runner, at a directory that this process has on PATH.
    [path.join(process.env.PATH!.split(path.delimiter)[0]!, 'npx')]: '#!/bin/sh',
    ...files,
  });
}

beforeEach(() => {
  mockPlatform('darwin');
  vol.reset();
  forgetExpoConfigReads();
  delete process.env.EXPO_TOKEN;
});

const LINKED = { extra: { eas: { projectId: 'p1' } } };
const LOGIN = 'npx @expo/agent-cli login';
const init = (account: string) => `npx --yes eas-cli init --account ${account} --non-interactive`;

describe(findEasBlockerAsync, () => {
  it.each([
    ['nobody is signed in', LINKED, SIGNED_OUT, 'eas-login', LOGIN],
    // A login is the first step, and only a signed-in EAS CLI can link a project.
    ['nobody is signed in and there is no link', {}, SIGNED_OUT, 'eas-login', LOGIN],
    [
      'the service rejects EXPO_TOKEN',
      LINKED,
      { exitCode: 1, stdout: '{"status":"token-rejected"}' },
      'expo-token-rejected',
      null,
    ],
    ['one account can own the project', {}, signedIn('bob'), 'eas-project-unlinked', init('bob')],
    [
      'the login belongs to more accounts',
      {},
      signedIn('alice', 'expo'),
      'eas-project-unlinked',
      init('<account-name>'),
    ],
    [
      'the config names the owner',
      { owner: 'expo' },
      signedIn('alice', 'expo'),
      'eas-project-unlinked',
      init('expo'),
    ],
  ])('names the step for a person when %s', async (_name, config, whoami, scenario, command) => {
    writeProject(config);
    mockWhoami(whoami);

    const blocker = await findEasBlockerAsync(projectRoot, FAILED);

    expect(blocker?.needsHuman).toMatchObject({ scenario, command, detectedBy: 'state-check' });
  });

  it('lists the accounts when a person must choose one', async () => {
    writeProject({});
    mockWhoami(signedIn('alice', 'expo'));

    expect((await findEasBlockerAsync(projectRoot, FAILED))?.how).toContain(
      'This login belongs to these accounts: alice, expo.'
    );
  });

  it.each([
    [
      'the account and the link are in order, whatever the output says about a login',
      LINKED,
      signedIn('alice'),
      { ...FAILED, stderr: 'You are not logged in to Apple. EAS project not configured.' },
    ],
    [
      'EAS cannot verify the account',
      {},
      { exitCode: 1, stdout: '{"status":"indeterminate"}' },
      FAILED,
    ],
  ])('names nothing when %s', async (_name, config, whoami, failed) => {
    writeProject(config);
    mockWhoami(whoami);

    await expect(findEasBlockerAsync(projectRoot, failed)).resolves.toBeNull();
  });

  // eas-cli 27 exits 1 on `whoami --json` when it is signed out, and prints text.
  it('takes the answer of the project’s expo when the EAS CLI has no JSON answer', async () => {
    writeProject(LINKED, { [`${projectRoot}/node_modules/.bin/expo`]: '#!/bin/sh' });
    mockWhoami(
      { exitCode: 1, stderr: 'Not logged in\n    Error: account:view command failed.' },
      { exitCode: 1, stderr: 'Not logged in\n' }
    );

    expect((await findEasBlockerAsync(projectRoot, FAILED))?.why).toContain('"expo whoami"');
  });

  it.each([
    ['a signal stopped', { exitCode: null, stdout: '', stderr: '' }],
    ['the runner did not start', { exitCode: 1, stdout: '', stderr: 'Resolving dependencies\n' }],
    [
      'another program answered',
      { exitCode: 101, stdout: '', stderr: 'Stack backtrace:\n 0: tuft\n' },
    ],
  ])('asks nothing about an EAS CLI that %s', async (_name, failed) => {
    writeProject({});
    const spawned = mockWhoami(SIGNED_OUT);

    await expect(findEasBlockerAsync(projectRoot, failed)).resolves.toBeNull();
    expect(spawned).not.toHaveBeenCalled();
  });
});
