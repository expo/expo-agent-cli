// @ref llp/0004-smart-start-and-project-state.rfc.md §A busy port
// The stop on a run that still plans is in `e2e/__tests__/dev-lock-race-test.ts`.

import fs from 'fs';
import net from 'net';
import path from 'path';

import { RunLock, lockAddressFor, readDevRunAsync, readDevServerLockAsync } from '../../devLock';
import { cleanupTempProjects, makeTempProject } from '../../devLock/__tests__/tempProject';
import type { StartPlan } from '../../project/types';
import type { DevOptions } from '../resolveOptions';
import { startRunLockAsync, takeRunLockAsync, takeRunLockForPlanAsync } from '../runningDevServer';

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
const win32 = process.platform === 'win32';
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
    ['at its start', startRunLockAsync],
    [
      'before a step',
      (lock: RunLock, root: string, runOptions: DevOptions) =>
        takeRunLockAsync(lock, root, { ...planned, port: 8343 }, runOptions),
    ],
  ] as const;

  it.each(TAKES)(`stops a run %s on a lock another run answers on`, async (_when, takeAsync) => {
    const projectRoot = makeTempProject();
    const holder = new RunLock(projectRoot);
    await takeRunLockAsync(holder, projectRoot, planned, options);

    await expect(takeAsync(new RunLock(projectRoot), projectRoot, options)).rejects.toMatchObject({
      code: 'DEV_SERVER_RUNNING',
      exitCode: 20,
      data: { port: 8341, pid: process.pid, phase: 'building' },
    });
    holder.apply({ type: 'run-ended' });
  });

  // A run that plans answers, so the limit for a silent holder does not end the wait.
  it.each(TAKES)(
    `waits %s for a run that plans, and takes the address once that run ends`,
    async (_when, takeAsync) => {
      const projectRoot = makeTempProject();
      const planner = new RunLock(projectRoot);
      await startRunLockAsync(planner, projectRoot, options);
      const lock = new RunLock(projectRoot);

      const taken = takeAsync(lock, projectRoot, { ...options, detachTimeoutMs: 200 });
      setTimeout(() => planner.apply({ type: 'run-ended' }), 600);
      await taken;

      expect(await readDevRunAsync(projectRoot)).toEqual(
        lock.state.phase === 'planning'
          ? expect.objectContaining({ phase: 'planning' })
          : expect.objectContaining({ port: 8343 })
      );
      lock.apply({ type: 'run-ended' });
    }
  );

  // An older CLI accepts the connection while it plans, and writes nothing.
  it(`stops on a holder that answers nothing, once the detach budget ends`, async () => {
    const projectRoot = makeTempProject();
    const older = net.createServer((socket) => socket.end());
    fs.mkdirSync(path.join(projectRoot, '.expo'), { recursive: true });
    await new Promise<void>((resolve) =>
      older.listen(lockAddressFor(projectRoot).address, resolve)
    );

    await expect(
      startRunLockAsync(new RunLock(projectRoot), projectRoot, { ...options, detachTimeoutMs: 300 })
    ).rejects.toMatchObject({
      code: 'DEV_LOCK_HELD',
      exitCode: 20,
      suggestedCommand: 'npx @expo/agent-cli status',
    });
    older.close();
  });

  describe('a detached child', () => {
    const child = { ...options, detachedChild: true };

    it(`ends at once beside a run that plans, because its parent reads the lock again`, async () => {
      const projectRoot = makeTempProject();
      const planner = new RunLock(projectRoot);
      await startRunLockAsync(planner, projectRoot, options);

      await expect(
        startRunLockAsync(new RunLock(projectRoot), projectRoot, child)
      ).rejects.toMatchObject({ code: 'DEV_LOCK_HELD' });
      planner.apply({ type: 'run-ended' });
    });

    // `dev:stop` finds a detached run by its lock only. A run in a terminal has its terminal.
    // The lock of Windows is a named pipe, which needs no `.expo`.
    it.skipIf(win32)(`does not run without a lock, and a run in a terminal does`, async () => {
      const projectRoot = makeTempProject();
      fs.rmSync(path.join(projectRoot, '.expo'), { recursive: true, force: true });
      fs.writeFileSync(path.join(projectRoot, '.expo'), 'not a directory');

      await expect(
        startRunLockAsync(new RunLock(projectRoot), projectRoot, child)
      ).rejects.toMatchObject({ code: 'DEV_LOCK_FAILED' });
      await startRunLockAsync(new RunLock(projectRoot), projectRoot, options);
    });
  });

  it(`lets go of the address for a plan that serves nothing`, async () => {
    const projectRoot = makeTempProject();
    const lock = new RunLock(projectRoot);
    await startRunLockAsync(lock, projectRoot, options);
    const plan = { steps: [] } as unknown as StartPlan;

    await takeRunLockForPlanAsync(lock, projectRoot, plan, null, options);

    const second = new RunLock(projectRoot);
    expect(await second.startPlanAsync()).toEqual({ status: 'settled' });
    second.apply({ type: 'run-ended' });
  });
});
