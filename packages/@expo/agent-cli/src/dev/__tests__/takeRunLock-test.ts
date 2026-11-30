// @ref llp/0004-smart-start-and-project-state.rfc.md §A busy port — against a real lock address.
// The stop on another run's lock is in `e2e/__tests__/dev-lock-race-test.ts`.

import { RunLock, readDevServerLockAsync } from '../../devLock';
import { cleanupTempProjects, makeTempProject } from '../../devLock/__tests__/tempProject';
import type { DevOptions } from '../resolveOptions';
import { takeRunLockAsync } from '../runningDevServer';

// The suite-wide `fs` mock is memfs, which the kernel cannot bind a socket inside.
vi.unmock('fs');
vi.unmock('node:fs');

const options = { platform: 'ios', deviceBackend: 'local' } as DevOptions;
const planned = { port: 8341, phase: 'building', easPlatform: null } as const;

afterEach(() => cleanupTempProjects());

describe(takeRunLockAsync, () => {
  it(`takes a free lock, and takes nothing again while the run holds it`, async () => {
    const projectRoot = makeTempProject();
    const lock = new RunLock(projectRoot);

    await takeRunLockAsync(lock, projectRoot, planned, options);
    await takeRunLockAsync(lock, projectRoot, { ...planned, port: 8342 }, options);

    expect(await readDevServerLockAsync(projectRoot)).toMatchObject({
      port: 8341,
      phase: 'building',
      pid: process.pid,
    });
    lock.apply({ type: 'run-ended' });
  });
});
