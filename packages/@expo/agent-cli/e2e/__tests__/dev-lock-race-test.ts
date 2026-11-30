// @ref llp/0004-smart-start-and-project-state.rfc.md §A busy port
//
// A `dev` run reads the lock once, then plans. Another run can take the lock while it plans. The
// run that lost must stop before its first step: a dev server with no lock is one that `status`,
// `dev:stop` and a detached parent cannot find.
import fs from 'node:fs';
import path from 'node:path';

import {
  executeAgentCliAsync,
  freePortAsync,
  holdDevLockAsync,
  installStubBinAsync,
  readStubExpoInvocations,
  setupFixtureAsync,
  stubExpoEnv,
  waitForAsync,
} from '../utils';
import { DETACHED_LOG_PATH } from '../detachUtils';

/**
 * A `fingerprint` bin that holds the run in its planning until the test lets it go. The run read
 * the lock before it probed the project, so a lock taken while this waits is taken after the read.
 */
async function gatePlanningAsync(projectRoot: string) {
  const reached = path.join(projectRoot, 'planning-reached');
  const open = path.join(projectRoot, 'planning-open');
  const script = path.join(projectRoot, 'gated-fingerprint.js');
  fs.writeFileSync(
    script,
    `const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(reached)}, '');
(function wait() {
  if (fs.existsSync(${JSON.stringify(open)})) process.exit(1);
  setTimeout(wait, 20);
})();
`
  );
  await installStubBinAsync(path.join(projectRoot, 'node_modules', '.bin'), 'fingerprint', script);
  return {
    reachedAsync: () => waitForAsync(() => fs.existsSync(reached), 30_000),
    open: () => fs.writeFileSync(open, ''),
  };
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('a lock another run takes while a dev run plans', () => {
  it.each([
    { platform: 'ios', detach: [] },
    { platform: 'android', detach: [] },
    { platform: 'ios', detach: ['--detach'] },
    { platform: 'android', detach: ['--detach'] },
  ])('stops dev --$platform $detach before its first step', async ({ platform, detach }) => {
    const projectRoot = await setupFixtureAsync('go-app');
    const gate = await gatePlanningAsync(projectRoot);
    const port = await freePortAsync();
    let release = () => {};

    try {
      const run = executeAgentCliAsync(
        projectRoot,
        ['dev', `--${platform}`, '--local', '--no-open', '--json', ...detach],
        { env: stubExpoEnv(projectRoot), reject: false }
      );
      await gate.reachedAsync();
      release = await holdDevLockAsync(projectRoot, {
        url: `http://127.0.0.1:${port}`,
        port,
        pid: process.pid,
        startedAt: new Date().toISOString(),
        projectRoot,
        phase: 'building',
      });
      gate.open();
      const result = await run;

      expect(result.exitCode, result.all).toBe(20);
      expect(JSON.parse(result.stdout).error).toMatchObject({
        code: 'DEV_SERVER_RUNNING',
        data: { port, pid: process.pid, phase: 'building' },
        suggestedCommand: 'npx @expo/agent-cli dev:logs',
      });
      if (detach.length) {
        const line1 = fs.readFileSync(path.join(projectRoot, DETACHED_LOG_PATH), 'utf8');
        const child = Number(/^Detached dev run, pid (\d+)\./.exec(line1)?.[1]);
        await waitForAsync(() => !isAlive(child), 10_000);
        expect(isAlive(child)).toBe(false);
      }
      const served = readStubExpoInvocations(projectRoot).filter(({ args }) =>
        /^(start|run:)/.test(args[0] ?? '')
      );
      expect(served).toEqual([]);
    } finally {
      gate.open();
      release();
    }
  });
});
