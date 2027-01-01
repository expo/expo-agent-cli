// @ref llp/0004-smart-start-and-project-state.rfc.md §Dev-server lock — the writer, against a real
// lock address and a real event log.

import fs from 'fs';
import path from 'path';
import { flushEventLogger, installEventLogger } from '2g';

import { lockAddressFor } from '../address';
import { probeDevServerLockAsync, readDevServerLockAsync } from '../client';
import { RunLock, withRunLockAsync } from '../runLock';
import { cleanupTempProjects, makeTempProject } from './tempProject';

// The suite-wide `fs` mock is memfs, which the kernel cannot bind a socket inside.
vi.unmock('fs');
vi.unmock('node:fs');

const eventLog = path.join(makeTempProject(), 'events.jsonl');
installEventLogger(eventLog);

afterAll(() => cleanupTempProjects());

const published = {
  type: 'published',
  port: 8321,
  source: 'arg',
  since: Date.now(),
  easPlatform: 'ios',
  expoGo: false,
} as const;

async function loggedEventsAsync(): Promise<{ _e: string }[]> {
  await flushEventLogger();
  return fs
    .readFileSync(eventLog, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
}

describe(RunLock, () => {
  it(`changes nothing on an illegal publish and reports it on the debug stream`, async () => {
    const projectRoot = makeTempProject();
    await withRunLockAsync(projectRoot, async (lock) => {
      await lock.publishAsync({ ...published, phase: 'serving' });
      lock.apply({ type: 'eas-open-started' });
      lock.apply({ type: 'server-exited' });

      await lock.publishAsync({ ...published, phase: 'building', port: 8322 });

      expect(await readDevServerLockAsync(projectRoot)).toMatchObject({
        phase: 'finishing',
        port: 8321,
      });
    });
    expect(await loggedEventsAsync()).toContainEqual(
      expect.objectContaining({
        _e: 'cli:dev_lock_illegal_transition',
        phase: 'finishing',
        event: 'published',
      })
    );
  });
});

describe('a reserved address', () => {
  it(`answers nothing and refuses a second run, then answers with the first publish`, async () => {
    const projectRoot = makeTempProject();
    const lock = new RunLock(projectRoot);

    expect(await lock.reserveAsync()).toEqual({ status: 'settled' });
    expect(lock.state).toEqual({ phase: 'reserved' });
    expect(await readDevServerLockAsync(projectRoot)).toBeNull();
    // Nothing answered is not a wrong answer.
    expect(await probeDevServerLockAsync(lockAddressFor(projectRoot).address)).toEqual({
      status: 'silent',
    });
    expect(await new RunLock(projectRoot).reserveAsync()).toEqual({
      status: 'in-use',
      holder: null,
    });

    await lock.publishAsync({ ...published, phase: 'building', port: 8323 });
    expect(await readDevServerLockAsync(projectRoot)).toMatchObject({
      phase: 'building',
      port: 8323,
      pid: process.pid,
    });
    expect(await loggedEventsAsync()).toContainEqual(
      expect.objectContaining({ _e: 'cli:dev_lock_acquired', port: 8323, portSource: 'arg' })
    );
    lock.apply({ type: 'run-ended' });
  });
});

describe(withRunLockAsync, () => {
  it.each([
    ['returns', null],
    ['throws', new Error('the run failed')],
  ] as const)(`releases the run's lock when the run %s`, async (_name, failure) => {
    const projectRoot = makeTempProject();
    let answered: unknown = null;
    const settled = withRunLockAsync(projectRoot, async (lock) => {
      await lock.publishAsync({ ...published, phase: 'serving' });
      answered = await readDevServerLockAsync(projectRoot);
      if (failure) throw failure;
    });

    await (failure ? expect(settled).rejects.toBe(failure) : settled);
    expect(answered).toMatchObject({ port: 8321 });
    expect(await readDevServerLockAsync(projectRoot)).toBeNull();
  });
});
