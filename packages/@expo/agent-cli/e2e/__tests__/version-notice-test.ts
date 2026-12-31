// @ref llp/0028-command-telemetry.rfc.md §Version notice
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import semver from 'semver';

import {
  bin,
  executeAgentCliAsync,
  expoHomeOf,
  NO_AGENT,
  setupFixtureAsync,
  waitForAsync,
} from '../utils';

const { version } = require('../../package.json') as { version: string };

const newer = semver.inc(version, 'patch')!;
const NOTICE = /^Version {9}.*$/m;

/**
 * Answers the npm registry inside the real detached worker, with the shape of
 * https://registry.npmjs.org/-/package/@expo/agent-cli/dist-tags. No other request leaves, and a
 * request that carries data gets no answer.
 */
const REGISTRY_PRELOAD = String.raw`
globalThis.fetch = async (url, options) => {
  const isBare = !options?.headers && !options?.body;
  if (String(url) !== 'https://registry.npmjs.org/-/package/@expo/agent-cli/dist-tags' || !isBare) {
    throw new TypeError('fetch failed');
  }
  return new Response(process.env.TEST_REGISTRY_BODY, { status: 200 });
};`;

describe('version notice', () => {
  let projectRoot: string;
  let preload: string;

  beforeEach(async () => {
    projectRoot = await setupFixtureAsync('go-app');
    preload = path.join(projectRoot, 'registry.cjs');
    await fs.writeFile(preload, REGISTRY_PRELOAD);
  });

  afterEach(() => fs.rm(path.dirname(projectRoot), { recursive: true, force: true }));

  const stateFile = (name: string) => path.join(expoHomeOf(projectRoot), 'agent-cli', name);
  const run = (args: string[], session: string, env: Record<string, string | undefined> = {}) =>
    executeAgentCliAsync(projectRoot, args, {
      env: { ...NO_AGENT, CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: session, ...env },
      reject: false,
    });

  /** One command with the worker on, against a registry that answers `latest`. */
  async function publishAsync(latest: string) {
    await run(['skills:list'], 'publisher', {
      EXPO_NO_TELEMETRY: '0',
      DO_NOT_TRACK: '0',
      EXPO_OFFLINE: '0',
      EXPO_NO_FEEDBACK_PROMPT: '1',
      NODE_OPTIONS: `--require "${preload.replaceAll('\\', '/')}"`,
      TEST_REGISTRY_BODY: JSON.stringify({ canary: '1.0.18-canary.0', latest }),
    });
    const isSaved = async () =>
      (await fs.readFile(stateFile('latest-version'), 'utf8').catch(() => null)) === latest;
    expect(await waitForAsync(isSaved, 10_000)).toBe(true);
  }

  it('tells each agent session once that a newer version is out', async () => {
    await publishAsync(newer);

    const first = await run(['skills:list'], 'first');
    expect(first.stderr.match(NOTICE)?.[0]).toMatch(`${newer} is out, and this run is ${version}.`);
    expect(first.stdout).not.toMatch(NOTICE);
    expect((await run(['skills:list'], 'first')).stderr).not.toMatch(NOTICE);
    expect((await run(['skills:list'], 'second')).stderr).toMatch(NOTICE);

    await publishAsync(semver.inc(newer, 'patch')!);
    expect((await run(['skills:list'], 'first')).stderr).toMatch(NOTICE);
  });

  it('tells a directory once a day when there is no agent', async () => {
    await publishAsync(newer);

    expect((await run(['skills:list'], '', NO_AGENT)).stderr).toMatch(NOTICE);
    expect((await run(['skills:list'], '', NO_AGENT)).stderr).not.toMatch(NOTICE);
  });

  it('answers every --version, and keeps stdout to the version', async () => {
    await publishAsync(newer);

    for (let i = 0; i < 2; i++) {
      const result = await run(['--version'], 'version');
      expect(result.stdout.trim()).toBe(version);
      expect(result.stderr).toMatch(NOTICE);
    }
  });

  it('keeps the recovery line of a failure last', async () => {
    await publishAsync(newer);

    const result = await run(['statuz', '--json'], 'failure');
    const lines = result.stderr.trimEnd().split('\n');
    expect(lines.findIndex((line) => NOTICE.test(line))).toBeGreaterThan(-1);
    expect(lines.at(-1)).toMatch(/^Try: /);
    expect(JSON.parse(result.stdout).error.code).toBe('UNKNOWN_COMMAND');
  });

  it('leaves the last line to a forwarded command that fails, and tells the next one', async () => {
    await publishAsync(newer);

    const failed = await run(['prebuild'], 'forwarded', {
      STUB_EXPO_EXIT_CODE: '1',
      STUB_EXPO_STDERR: 'Error: no such template',
    });
    expect(failed.exitCode).toBe(1);
    expect(failed.stderr).toContain('Error: no such template');
    expect(failed.stderr).not.toMatch(NOTICE);
    expect((await run(['skills:list'], 'forwarded')).stderr).toMatch(NOTICE);
  });

  it.each([
    ['the running version is ahead of npm', '1.0.0', {}],
    ['the CLI started itself', newer, { __EXPO_AGENT_CLI_INTERNAL_INVOCATION: '1' }],
  ])('says nothing when %s', async (_label, latest, env) => {
    await publishAsync(latest);
    expect((await run(['skills:list'], 'silent', env)).stderr).not.toMatch(NOTICE);
  });

  it('forgets a release that npm no longer marks as the latest', async () => {
    await publishAsync(newer);
    await publishAsync(version);
    expect((await run(['skills:list'], 'rollback')).stderr).not.toMatch(NOTICE);
  });

  it('shows the line when the home directory cannot record it', async () => {
    await publishAsync(newer);
    await fs.rm(stateFile('version-notices.json'), { force: true });
    await fs.mkdir(stateFile('version-notices.json'));
    expect((await run(['skills:list'], 'unwritable')).stderr).toMatch(NOTICE);
  });

  it.skipIf(process.platform === 'win32')(
    'does not use up the line on a run that discards stderr',
    async () => {
      await publishAsync(newer);
      spawnSync(process.execPath, [bin, 'skills:list'], {
        cwd: projectRoot,
        env: {
          ...process.env,
          ...NO_AGENT,
          CLAUDECODE: '1',
          CLAUDE_CODE_SESSION_ID: 'discarded',
          __UNSAFE_EXPO_HOME_DIRECTORY: expoHomeOf(projectRoot),
        },
        stdio: 'ignore',
      });
      expect((await run(['skills:list'], 'discarded')).stderr).toMatch(NOTICE);
    }
  );
});
