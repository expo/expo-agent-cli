// @ref llp/0004-smart-start-and-project-state.rfc.md §Dev-server lock — the writer, against a real
// lock address and a real event log.

import fs from 'fs';
import path from 'path';
import { flushEventLogger, installEventLogger } from '2g';

import type { StartPlan } from '../../project/types';
import { MAX_ANSWER_BYTES, readDevRunAsync, readDevServerLockAsync } from '../client';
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
} as const;

const plan: StartPlan = {
  target: 'expo-go',
  rule: 'expo-go',
  steps: [
    { id: 'start', argv: ['expo', 'start'], reason: 'r', timeClass: 'seconds', runsOn: null },
  ],
  reasons: ['Expo Go can run this project.'],
  buildLocation: null,
};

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

describe('a run that plans', () => {
  it(`answers with no dev server from its start, refuses a second run, then names its dev server`, async () => {
    const projectRoot = makeTempProject();
    const lock = new RunLock(projectRoot, { easPlatform: 'android', namedPort: 8323 });

    expect(await lock.startPlanAsync()).toEqual({ status: 'settled' });
    lock.setPlanningStep('device');

    const planning = {
      phase: 'planning',
      pid: process.pid,
      port: null,
      url: null,
      namedPort: 8323,
      easPlatform: 'android',
      planningStep: 'device',
    };
    expect(await readDevRunAsync(projectRoot)).toMatchObject(planning);
    expect(await readDevServerLockAsync(projectRoot)).toBeNull();
    expect(await new RunLock(projectRoot).startPlanAsync()).toEqual({
      status: 'in-use',
      holder: expect.objectContaining(planning),
    });

    await lock.publishAsync({ ...published, phase: 'building', port: 8323 });
    expect(await readDevServerLockAsync(projectRoot)).toMatchObject({
      phase: 'building',
      easPlatform: 'android',
      port: 8323,
      pid: process.pid,
    });
    expect(await loggedEventsAsync()).toContainEqual(
      expect.objectContaining({ _e: 'cli:dev_lock_acquired', port: 8323, portSource: 'arg' })
    );
    lock.apply({ type: 'run-ended' });
  });

  it(`keeps the plan, the device and the open in every phase`, async () => {
    const projectRoot = makeTempProject();
    const refused = { opened: false, sessionId: 'sess-1', reason: 'it was refused' } as const;
    await withRunLockAsync(projectRoot, async (lock) => {
      await lock.startPlanAsync();
      lock.setPlan(plan);
      lock.setDevice('ios', 'reused');
      lock.setOpenResult('ios', refused);
      expect(await readDevRunAsync(projectRoot)).toMatchObject({ phase: 'planning', plan });

      await lock.publishAsync({ ...published, phase: 'serving' });
      expect(await readDevRunAsync(projectRoot)).toMatchObject({
        phase: 'serving',
        plan,
        app: { platform: 'ios', device: 'reused', open: refused },
      });
    });
  });

  it.each([
    ['a plan with --go', ['--go'], undefined, true],
    ['a plan with -g', ['-g'], undefined, true],
    ['a plan with --dev-client', ['--dev-client'], undefined, false],
    ['a start with --go and no plan', null, { expoGo: true }, true],
    ['a start with no plan', null, { expoGo: false }, false],
  ])(`says whether the dev server starts with --go: %s`, async (_name, flags, intent, expoGo) => {
    const projectRoot = makeTempProject();
    const [step] = plan.steps;
    await withRunLockAsync(
      projectRoot,
      async (lock) => {
        await lock.startPlanAsync();
        if (flags)
          lock.setPlan({ ...plan, steps: [{ ...step!, argv: [...step!.argv, ...flags] }] });
        await lock.publishAsync({ ...published, phase: 'serving' });
        expect(await readDevServerLockAsync(projectRoot)).toMatchObject({ expoGo });
      },
      intent
    );
  });

  // A reader stops at 64 KiB, so an answer over that would read as no answer.
  it(`answers without the reasons of a plan that is too long for a reader`, async () => {
    const projectRoot = makeTempProject();
    await withRunLockAsync(projectRoot, async (lock) => {
      await lock.startPlanAsync();
      lock.setPlan({ ...plan, reasons: ['x'.repeat(MAX_ANSWER_BYTES)] });

      expect((await readDevRunAsync(projectRoot))?.plan).toEqual({ ...plan, reasons: [] });
    });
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
