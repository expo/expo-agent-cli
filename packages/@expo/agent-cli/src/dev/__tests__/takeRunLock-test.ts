// @ref llp/0004-smart-start-and-project-state.rfc.md §A busy port
// The stop on a run that still plans is in `e2e/__tests__/dev-lock-race-test.ts`.

import { RunLock, readDevServerLockAsync } from '../../devLock';
import { cleanupTempProjects, makeTempProject } from '../../devLock/__tests__/tempProject';
import type { StartPlan } from '../../project/types';
import type { DevOptions } from '../resolveOptions';
import {
  reserveRunLockAsync,
  takeRunLockAsync,
  takeRunLockForPlanAsync,
} from '../runningDevServer';

// The suite-wide `fs` mock is memfs, which the kernel cannot bind a socket inside.
vi.unmock('fs');
vi.unmock('node:fs');

const options = {
  platform: 'ios',
  deviceBackend: 'local',
  callerArgv: ['--ios'],
  timeoutMs: null,
  detachTimeoutMs: 120_000,
} as DevOptions;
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

  const TAKES = [
    ['at its start', (lock: RunLock, root: string) => reserveRunLockAsync(lock, root, options)],
    [
      'before a step',
      (lock: RunLock, root: string) =>
        takeRunLockAsync(lock, root, { ...planned, port: 8343 }, options),
    ],
  ] as const;

  it.each(TAKES)(`stops a run %s on a lock another run answers on`, async (_when, takeAsync) => {
    const projectRoot = makeTempProject();
    const holder = new RunLock(projectRoot);
    await takeRunLockAsync(holder, projectRoot, planned, options);

    await expect(takeAsync(new RunLock(projectRoot), projectRoot)).rejects.toMatchObject({
      code: 'DEV_SERVER_RUNNING',
      exitCode: 20,
      data: { port: 8341, pid: process.pid, phase: 'building' },
    });
    holder.apply({ type: 'run-ended' });
  });

  it.each(TAKES)(
    `waits %s for a run that plans, and takes the address once that run ends`,
    async (_when, takeAsync) => {
      const projectRoot = makeTempProject();
      const planner = new RunLock(projectRoot);
      await reserveRunLockAsync(planner, projectRoot, options);
      const lock = new RunLock(projectRoot);

      const taken = takeAsync(lock, projectRoot);
      setTimeout(() => planner.apply({ type: 'run-ended' }), 100);
      await taken;

      expect(lock.state.phase).not.toBe('unlocked');
      expect(await new RunLock(projectRoot).reserveAsync()).toMatchObject({ status: 'in-use' });
      lock.apply({ type: 'run-ended' });
    }
  );

  it(`stops after half of the run's detach budget on a holder that names no run`, async () => {
    const projectRoot = makeTempProject();
    const planner = new RunLock(projectRoot);
    await reserveRunLockAsync(planner, projectRoot, options);

    await expect(
      reserveRunLockAsync(new RunLock(projectRoot), projectRoot, {
        ...options,
        detachTimeoutMs: 2000,
      })
    ).rejects.toMatchObject({
      code: 'DEV_LOCK_HELD',
      message: expect.stringContaining('named no dev server for 1 s'),
    });
    planner.apply({ type: 'run-ended' });
  });

  it(`lets go of the reserved address for a plan that serves nothing`, async () => {
    const projectRoot = makeTempProject();
    const lock = new RunLock(projectRoot);
    await reserveRunLockAsync(lock, projectRoot, options);
    const plan = { steps: [] } as unknown as StartPlan;

    await takeRunLockForPlanAsync(lock, projectRoot, plan, null, options);

    const second = new RunLock(projectRoot);
    expect(await second.reserveAsync()).toEqual({ status: 'settled' });
    second.apply({ type: 'run-ended' });
  });
});
