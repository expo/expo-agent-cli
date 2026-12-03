import { vol } from 'memfs';
import path from 'path';

import * as subprocess from '../../utils/subprocess';
import { readAuthPreflightAsync, resetAuthPreflightCache } from '../preflight';
import { mockPlatform } from '../../utils/__tests__/mockPlatform';

const projectRoot = '/project';

/**
 * What `eas whoami` printed on a real signed-in machine.
 *
 * Read off the real filesystem, because this suite mocks `fs` with memfs and the fixture is a
 * recording rather than a fake — see `src/__fixtures__/eas/README.md` for its provenance.
 */
const recordedWhoami = (await vi.importActual<typeof import('fs')>('fs')).readFileSync(
  path.join(__dirname, '../../__fixtures__/eas/whoami.txt'),
  'utf8'
);

/** Answer the one `eas whoami` run of a preflight. */
function mockWhoami(result: Partial<subprocess.SubprocessResult>) {
  return vi
    .spyOn(subprocess, 'spawnSubprocessAsync')
    .mockResolvedValue({ exitCode: 0, stdout: '', stderr: '', ...result });
}

/**
 * A real `PATH` entry of this process, so the resolver finds the runner under memfs.
 *
 * The preflight resolves against `process.env.PATH`; planting the file at a directory this machine
 * actually lists is what makes the lookup hermetic (`src/utils/easCli.ts` §resolveEasCli).
 */
const RUNNER_DIR = (process.env.PATH ?? '/usr/local/bin').split(path.delimiter)[0]!;

/**
 * A project that **pins** `eas-cli`, one of the two shapes this preflight asks EAS about; the other
 * is a recent global `eas-cli` on `PATH`.
 *
 * Without either, the answer is a package runner — `npx --yes eas-cli`, a package install to read
 * `~/.expo/state.json` on a cold cache. A `status` section is not worth that, so it asks only where
 * no download can happen (`src/needsHuman/preflight.ts` §askEasAsync).
 */
function withPinnedEasCli(files: Record<string, string> = {}) {
  vol.fromJSON({
    [`${projectRoot}/package.json`]: JSON.stringify({ devDependencies: { 'eas-cli': '22.4.0' } }),
    [path.join(RUNNER_DIR, 'npx')]: '#!/bin/sh',
    [path.join(RUNNER_DIR, 'npx.cmd')]: '#!/bin/sh',
    ...files,
  });
}

beforeEach(() => {
  mockPlatform('darwin');
  vol.reset();
  resetAuthPreflightCache();
  delete process.env.EXPO_TOKEN;
});

describe(readAuthPreflightAsync, () => {
  it('reports the account the EAS CLI named', async () => {
    withPinnedEasCli();
    mockWhoami({ exitCode: 0, stdout: 'alice\n' });

    await expect(readAuthPreflightAsync(projectRoot)).resolves.toEqual({
      loggedIn: true,
      user: 'alice',
      source: 'eas whoami',
    });
  });

  it.each([
    [
      0,
      JSON.stringify({
        status: 'signed-in',
        actor: { id: 'member', type: 'User', displayName: 'alice' },
        accounts: [{ name: 'team' }],
      }),
      { loggedIn: true, user: 'alice', source: 'eas whoami' },
    ],
    [
      0,
      '[INFO]: Starting\n{"status":"signed-in","actor":{"displayName":"Zoë Robot"}}',
      { loggedIn: true, user: 'Zoë Robot', source: 'eas whoami' },
    ],
    [
      1,
      'Runner notice\n{"status":"signed-out"}',
      { loggedIn: false, user: null, source: 'eas whoami' },
    ],
    [
      0,
      JSON.stringify({ status: 'signed-in', actor: { displayName: 'alice\nspoof' } }),
      { loggedIn: null, user: null, source: null },
    ],
    [
      1,
      '{"level":"info","message":"starting"}\n{\n  "status": "signed-out"\n}',
      { loggedIn: false, user: null, source: 'eas whoami' },
    ],
    [1, '{"status":"signed-out"}', { loggedIn: false, user: null, source: 'eas whoami' }],
    [
      1,
      '{"status":"token-rejected"}',
      { loggedIn: false, user: null, source: 'eas whoami', tokenRejected: true },
    ],
    [1, '{"status":"indeterminate"}', { loggedIn: null, user: null, source: null }],
    [0, '{"status":"signed-in","actor":{}}', { loggedIn: null, user: null, source: null }],
    [0, '{"status":"signed-out"}', { loggedIn: null, user: null, source: null }],
    [0, 'Runner notice\n["[runner@1.2] starting"]', { loggedIn: null, user: null, source: null }],
    [0, '{"status":', { loggedIn: null, user: null, source: null }],
  ] as const)('reads the EAS machine answer at exit %i: %s', async (exitCode, stdout, expected) => {
    withPinnedEasCli();
    process.env.EXPO_TOKEN = 'set';
    mockWhoami({ exitCode, stdout, stderr: 'The bearer token is invalid.\nStack backtrace:' });
    await expect(readAuthPreflightAsync(projectRoot)).resolves.toEqual(expected);
  });

  it.each([
    [0, 'alice', { loggedIn: true, user: 'alice', source: 'eas whoami' }],
    [1, 'Not logged in', { loggedIn: false, user: null, source: 'eas whoami' }],
  ] as const)(
    'reads legacy EAS output after a JSON runner record: %s %s',
    async (exitCode, response, expected) => {
      withPinnedEasCli();
      mockWhoami({ exitCode, stdout: `{"level":"info"}\n${response}` });
      await expect(readAuthPreflightAsync(projectRoot)).resolves.toEqual(expected);
    }
  );

  it.each(['{"error":"command not found"}', '{"status":"error","message":"command not found"}'])(
    'falls back to the configured token when a wrapper reports %s',
    async (stdout) => {
      withPinnedEasCli();
      process.env.EXPO_TOKEN = 'set';
      mockWhoami({ exitCode: 127, stdout });
      await expect(readAuthPreflightAsync(projectRoot)).resolves.toEqual({
        loggedIn: true,
        user: null,
        source: 'EXPO_TOKEN',
      });
    }
  );

  it.each([
    '[runner init] loading',
    '[INFO]: Starting',
    '[2026-12-03 12:00:00] starting',
    '{"level":"info"}\n[INFO]: Starting',
  ])('reads both EAS formats after the runner notice %s', async (notice) => {
    withPinnedEasCli();
    for (const response of ['alice', '{"status":"signed-in","actor":{"displayName":"alice"}}']) {
      resetAuthPreflightCache();
      mockWhoami({ exitCode: 0, stdout: `${notice}\n${response}\n` });
      await expect(readAuthPreflightAsync(projectRoot)).resolves.toMatchObject({ user: 'alice' });
    }
  });

  // The case that made the parser wrong: on a machine belonging to more than a personal account,
  // `eas whoami` prints an account list *below* the name, so the last line is a role and not a
  // user. Recorded from the published CLI — see `src/__fixtures__/eas/README.md`.
  it('reads the name above the account list of a multi-account actor', async () => {
    withPinnedEasCli();
    mockWhoami({ exitCode: 0, stdout: recordedWhoami });

    await expect(readAuthPreflightAsync(projectRoot)).resolves.toEqual({
      loggedIn: true,
      user: 'alice',
      source: 'eas whoami',
    });
  });

  // `eas-cli/build/commands/account/view.js` appends this when the session came from the variable
  // [observed — 22.4.0]. The account is still the account; the suffix is a note about how.
  it('reads the name out from under the EXPO_TOKEN note', async () => {
    withPinnedEasCli();
    mockWhoami({ exitCode: 0, stdout: 'ci-robot (authenticated using EXPO_TOKEN)\n' });

    await expect(readAuthPreflightAsync(projectRoot)).resolves.toMatchObject({
      user: 'ci-robot',
    });
  });

  // The coloured form is what eas-cli prints under FORCE_COLOR=1 [observed — global eas-cli,
  // empty HOME].
  it.each([
    ['plain', 'Not logged in\n'],
    ['coloured', '\u001b[33mNot logged in\u001b[39m\n'],
  ])('reports a signed-out machine as signed out (%s)', async (_, stderr) => {
    withPinnedEasCli();
    mockWhoami({ exitCode: 1, stderr });

    await expect(readAuthPreflightAsync(projectRoot)).resolves.toEqual({
      loggedIn: false,
      user: null,
      source: 'eas whoami',
    });
  });

  // A token the service rejected is what a bare "the variable is set" check would call a login.
  it('trusts the CLI over the variable when both could speak', async () => {
    withPinnedEasCli();
    process.env.EXPO_TOKEN = 'expired';
    mockWhoami({ exitCode: 1, stderr: 'Not logged in\n' });

    await expect(readAuthPreflightAsync(projectRoot)).resolves.toMatchObject({
      loggedIn: false,
      source: 'eas whoami',
    });
  });

  // The cost this preflight refuses to pay. `resolveEasCli` answers for every project — the runner
  // is always reachable — so what stops a download here is `mayDownloadEasCli`, not a missing CLI.
  it('never spends a package install to read a local session file', async () => {
    vol.fromJSON({
      [`${projectRoot}/package.json`]: JSON.stringify({ dependencies: { expo: '~54.0.0' } }),
      [path.join(RUNNER_DIR, 'npx')]: '#!/bin/sh',
      [path.join(RUNNER_DIR, 'npx.cmd')]: '#!/bin/sh',
    });
    const spawned = mockWhoami({ exitCode: 0, stdout: 'alice\n' });

    await expect(readAuthPreflightAsync(projectRoot)).resolves.toEqual({
      loggedIn: null,
      user: null,
      source: null,
    });
    expect(spawned).not.toHaveBeenCalled();
  });

  it('falls back to the token when there is no EAS CLI to ask', async () => {
    process.env.EXPO_TOKEN = 'token';
    const spawned = mockWhoami({ exitCode: 0 });

    await expect(readAuthPreflightAsync(projectRoot, { timeoutMs: 10 })).resolves.toEqual({
      loggedIn: true,
      user: null,
      source: 'EXPO_TOKEN',
    });
    expect(spawned).not.toHaveBeenCalled();
  });

  it('answers "unknown" rather than "signed out" when nothing could be asked', async () => {
    await expect(readAuthPreflightAsync(projectRoot)).resolves.toEqual({
      loggedIn: null,
      user: null,
      source: null,
    });
  });

  // The difference that matters: a binary that is not the EAS CLI exits non-zero exactly like a
  // signed-out one, and calling that "signed out" would stop a command that had every right to
  // run and hand the user a login they do not need.
  it('answers "unknown" when the binary under that name is not the CLI', async () => {
    withPinnedEasCli();
    mockWhoami({
      exitCode: 101,
      stderr:
        'Caused by:\n    No such file or directory (os error 2)\n\nStack backtrace:\n   2: tuft::main\n',
    });

    await expect(readAuthPreflightAsync(projectRoot)).resolves.toEqual({
      loggedIn: null,
      user: null,
      source: null,
    });
  });

  // Only the two answers the CLIs print for "nobody is signed in" are "signed out" [observed —
  // eas-cli 27.7.2, expo 58.1.4]. Anything else is a CLI that could not answer: a login handoff for
  // a network failure, or "signed in" for a stopped child, sends the user the wrong way.
  it.each([
    [
      'an unreachable API',
      {
        exitCode: 1,
        stderr:
          'request to http://127.0.0.1:3000/graphql failed, reason: connect ECONNREFUSED 127.0.0.1:3000\n    Error: GraphQL request failed.\n',
      },
    ],
    ['a child a signal stopped', { exitCode: 0, signal: 'SIGTERM' as const, stdout: '' }],
    ['a CLI that took too long', { exitCode: null, timedOut: true }],
  ])('answers "unknown" for %s, even with EXPO_TOKEN set', async (_, result) => {
    withPinnedEasCli();
    // A CLI that ran and could not verify the account most likely failed on this very token.
    process.env.EXPO_TOKEN = 'set';
    mockWhoami(result);

    await expect(readAuthPreflightAsync(projectRoot)).resolves.toEqual({
      loggedIn: null,
      user: null,
      source: null,
    });
  });

  it('reports a rejected EXPO_TOKEN as signed out, and says the token was rejected', async () => {
    withPinnedEasCli();
    process.env.EXPO_TOKEN = 'bogus';
    mockWhoami({
      exitCode: 1,
      stderr: 'The bearer token is invalid.\n    Error: GraphQL request failed.\n',
    });

    await expect(readAuthPreflightAsync(projectRoot)).resolves.toMatchObject({
      loggedIn: false,
      tokenRejected: true,
    });
  });

  it('answers "unknown" when the CLI could not be started', async () => {
    withPinnedEasCli();
    mockWhoami({
      exitCode: null,
      spawnError: Object.assign(new Error('nope'), { code: 'EACCES' }),
    });

    await expect(readAuthPreflightAsync(projectRoot)).resolves.toMatchObject({ loggedIn: null });
  });

  // @ref llp/0021-honest-reports.rfc.md §The rules — friction run
  // 7, F65. `status` said "nothing could answer" on a machine whose `eas` was a shim, while
  // `@expo/agent-cli whoami` printed the account name in the same directory.
  describe('the project’s own Expo CLI, when the EAS CLI could not answer', () => {
    /** A project with both bins, and a `whoami` answer per binary. */
    function mockBothAsync(answers: {
      eas: Partial<subprocess.SubprocessResult>;
      expo: Partial<subprocess.SubprocessResult>;
    }) {
      withPinnedEasCli({ [`${projectRoot}/node_modules/.bin/expo`]: '#!/bin/sh' });
      return (
        vi
          .spyOn(subprocess, 'spawnSubprocessAsync')
          // Which CLI is being asked is in the *argv* now, not in the command: the EAS side is the
          // runner plus the package spec, and the Expo side is still the project's own bin.
          .mockImplementation(
            async (command: string, args: string[] = []) =>
              ({
                exitCode: 0,
                stdout: '',
                stderr: '',
                ...(args.some((arg) => arg.startsWith('eas-cli')) ? answers.eas : answers.expo),
              }) as never
          )
      );
    }

    it('reports the account the Expo CLI named, and says which CLI answered', async () => {
      mockBothAsync({
        // The shim: exits the way a wrapper dies, printing nothing an eas run would print.
        eas: { exitCode: 101, stderr: 'Stack backtrace:\n   2: tuft::main\n' },
        expo: { exitCode: 0, stdout: 'alice\n' },
      });

      await expect(readAuthPreflightAsync(projectRoot)).resolves.toEqual({
        loggedIn: true,
        user: 'alice',
        source: 'expo whoami',
      });
    });

    const UNREACHABLE = {
      exitCode: 1,
      stderr: 'request to https://api.expo.dev/graphql failed, reason: getaddrinfo ENOTFOUND\n',
    };

    it.each([
      [
        'the Expo CLI verifies it',
        { exitCode: 0, stdout: 'alice\n' },
        { loggedIn: true, user: 'alice', source: 'expo whoami' },
      ],
      ['neither CLI verifies it', UNREACHABLE, { loggedIn: null, user: null, source: null }],
    ])(
      'after an EAS CLI that could not verify the account, with EXPO_TOKEN set: %s',
      async (_, expo, expected) => {
        process.env.EXPO_TOKEN = 'set';
        mockBothAsync({ eas: UNREACHABLE, expo });

        await expect(readAuthPreflightAsync(projectRoot)).resolves.toEqual(expected);
      }
    );

    it('reports a signed-out machine the Expo CLI answered for', async () => {
      mockBothAsync({
        eas: { exitCode: null, spawnError: Object.assign(new Error('nope'), { code: 'EACCES' }) },
        expo: { exitCode: 1, stderr: 'Not logged in\n' },
      });

      await expect(readAuthPreflightAsync(projectRoot)).resolves.toEqual({
        loggedIn: false,
        user: null,
        source: 'expo whoami',
      });
    });

    // The EAS CLI answered, so there is nothing left to ask: a second spawn would cost a status
    // report time for a fact it already has.
    it('is not asked when the EAS CLI answered', async () => {
      const spawned = mockBothAsync({
        eas: { exitCode: 0, stdout: 'alice\n' },
        expo: { exitCode: 0, stdout: 'somebody-else\n' },
      });

      await expect(readAuthPreflightAsync(projectRoot)).resolves.toMatchObject({
        user: 'alice',
        source: 'eas whoami',
      });
      expect(spawned).toHaveBeenCalledTimes(1);
    });

    // `resolveExpoCli` would fall back to a package runner, which downloads the whole SDK to read
    // one JSON file, and a `status` section is not worth that.
    it('never reaches for a package runner when the project has no expo', async () => {
      withPinnedEasCli();
      const spawned = mockWhoami({ exitCode: 101, stderr: 'Stack backtrace:\n' });

      await expect(readAuthPreflightAsync(projectRoot)).resolves.toEqual({
        loggedIn: null,
        user: null,
        source: null,
      });
      expect(spawned).toHaveBeenCalledTimes(1);
    });

    // F113: in an npm workspace the app's `expo` lives at the workspace root, so this rung had a
    // free answer available and reported "nothing could answer" instead [observed — 2026-08-27,
    // `status` in a hoisted monorepo printed auth `unknown` while `@expo/agent-cli whoami` named the user].
    it('asks an expo an npm workspace hoisted above the project', async () => {
      const workspace = path.resolve('/workspace');
      const app = path.join(workspace, 'apps', 'mobile');
      const hoisted = path.join(workspace, 'node_modules', '.bin', 'expo');
      vol.fromJSON({
        [path.join(workspace, 'package.json')]: '{"workspaces":["apps/*"]}',
        [path.join(app, 'package.json')]: '{"name":"mobile"}',
        [hoisted]: '#!/bin/sh',
      });
      const spawned = mockWhoami({ exitCode: 0, stdout: 'alice\n' });

      await expect(readAuthPreflightAsync(app)).resolves.toEqual({
        loggedIn: true,
        user: 'alice',
        source: 'expo whoami',
      });
      expect(spawned).toHaveBeenCalledWith(hoisted, ['whoami'], expect.anything());
    });
  });

  it('spawns once however often it is asked', async () => {
    withPinnedEasCli();
    const spawned = mockWhoami({ exitCode: 0, stdout: 'alice\n' });

    const [first, second] = await Promise.all([
      readAuthPreflightAsync(projectRoot),
      readAuthPreflightAsync(projectRoot),
    ]);

    expect(spawned).toHaveBeenCalledTimes(1);
    expect(first).toBe(second);
    // Including a caller that arrives after the answer has already landed.
    expect(await readAuthPreflightAsync(projectRoot)).toBe(first);
    expect(spawned).toHaveBeenCalledTimes(1);
  });

  it('gives the CLI a deadline, so status stays instant', async () => {
    withPinnedEasCli();
    const spawned = mockWhoami({ exitCode: 0, stdout: 'alice\n' });

    await readAuthPreflightAsync(projectRoot, { timeoutMs: 1234 });

    expect(spawned).toHaveBeenCalledWith(
      'npx',
      // The bare spec, because this project pins the CLI: `eas-cli@latest` would run a different
      // version and ask the registry to find out which (`src/utils/easCli.ts`).
      ['--yes', 'eas-cli', 'whoami', '--json'],
      expect.objectContaining({ timeoutMs: 1234 })
    );
  });
});
