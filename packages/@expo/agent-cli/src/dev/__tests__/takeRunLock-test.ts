// @ref llp/0004-smart-start-and-project-state.rfc.md §A busy port — a run that loses the take
// stops, against a real lock address.

import net from 'net';

import { RunLock, lockAddressFor, readDevServerLockAsync } from '../../devLock';
import { lockInfo } from '../../devLock/__tests__/fakeLock';
import { cleanupTempProjects, makeTempProject } from '../../devLock/__tests__/tempProject';
import type { DevOptions } from '../resolveOptions';
import { takeRunLockAsync } from '../runningDevServer';

// The suite-wide `fs` mock is memfs, which the kernel cannot bind a socket inside.
vi.unmock('fs');
vi.unmock('node:fs');

const options = { platform: 'ios', deviceBackend: 'local' } as DevOptions;
const planned = { port: 8341, phase: 'building', easPlatform: null } as const;
const holders: net.Server[] = [];

/** Another process's lock: it answers each connection with `answer`, or with nothing. */
async function holdAsync(projectRoot: string, answer: string): Promise<void> {
  const holder = net.createServer((socket) => socket.end(answer));
  holders.push(holder);
  await new Promise<void>((resolve) => holder.listen(lockAddressFor(projectRoot).address, resolve));
}

afterEach(async () => {
  await Promise.all(holders.splice(0).map((holder) => new Promise((done) => holder.close(done))));
  cleanupTempProjects();
});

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

  it(`stops on another run's lock, worded for that run's phase`, async () => {
    const projectRoot = makeTempProject();
    const held = lockInfo({ projectRoot, port: 8343, pid: 4243, phase: 'building' });
    await holdAsync(projectRoot, `${JSON.stringify(held)}\n`);
    const lock = new RunLock(projectRoot);

    await expect(takeRunLockAsync(lock, projectRoot, planned, options)).rejects.toMatchObject({
      code: 'DEV_SERVER_RUNNING',
      exitCode: 20,
      data: { port: 8343, pid: 4243, phase: 'building' },
    });
    expect(lock.state.phase).toBe('unlocked');
  });

  it(`stops on a holder that answers nothing`, async () => {
    const projectRoot = makeTempProject();
    await holdAsync(projectRoot, '');

    await expect(
      takeRunLockAsync(new RunLock(projectRoot), projectRoot, planned, options)
    ).rejects.toMatchObject({ code: 'DEV_LOCK_HELD', exitCode: 20 });
  });
});
