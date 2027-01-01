// @ref llp/0005-runtime-loop-tools.rfc.md §The smoke gate
//
// The outcome table of `runSmokePhasesAsync`: which app the run read, and whether it is the code on
// disk.

import type { SmokeDeps } from '../contract';
import { runSmokePhasesAsync } from '../phases';
import type { SmokeOptions } from '../resolveOptions';
import {
  options,
  discovery,
  opened,
  screenshot,
  record,
  deps,
  nothingAttaches,
  attachesAfterOpen,
  reloaded,
  UNPROVED_RELOAD,
  reasonOf,
  statuses,
} from './phasesFixtures';

const thrown = { collectErrors: async () => ({ ok: true, records: [record()], reason: null }) };
const MISMATCH = 'the app that answered is Expo Go, and this project cannot run in Expo Go';
const NOTE = 'something worth saying that decides nothing';
const fits = (mismatch: string | null, note: string | null = null) => ({
  checkAppFitsProject: async () => ({
    mismatch,
    kind: mismatch ? ('expo-go-incompatible' as const) : null,
    note,
  }),
});
const launch = (exitCode: number) => ({
  url: 'dcapp://?__expo_url=http%3A%2F%2F127.0.0.1%3A8081',
  command: 'xcrun simctl openurl SIM-1 dcapp://?__expo_url=…',
  exitCode,
});

// @ref llp/0005-runtime-loop-tools.rfc.md §The device that can open the app. A home screen looks
// exactly like an app that failed to render, so the picture says what it is of.
// @ref llp/0005-runtime-loop-tools.rfc.md §A refused link is a device without the app
describe(`${runSmokePhasesAsync.name} and what the picture shows`, () => {
  it.each<[string, Partial<SmokeDeps>, string | null, string | null]>([
    ['an app that was there', {}, null, null],
    [
      'no app, after an open that loaded nothing',
      nothingAttaches,
      'no app of this project was connected',
      null,
    ],
    [
      'the dev launcher, after a loading link that was opened and never loaded',
      {
        ...nothingAttaches,
        openRoute: async (route) =>
          opened({
            route,
            isExpoGo: false,
            launch: launch(0),
            attach: { ...opened().attach, checked: true, confirmed: false },
          }),
      },
      'dev launcher',
      null,
    ],
    [
      "the device's screen, after a loading link the device refused",
      {
        ...nothingAttaches,
        openRoute: async (route) => opened({ route, exitCode: 115, launch: launch(115) }),
      },
      "the device's screen",
      'dev launcher',
    ],
  ])('captions %s', async (_, overrides, says, never) => {
    const run = await runSmokePhasesAsync(deps(overrides), options());

    expect(statuses(run).screenshot).toBe('ok');
    const reason = reasonOf(run, 'screenshot');
    if (says) {
      expect(reason).toContain(says);
    } else {
      expect(reason).toBeNull();
    }
    if (never) {
      expect(reason).not.toContain(never);
    }
  });
});

// @ref llp/0005-runtime-loop-tools.rfc.md §The app under test is the code on disk
// An app that was attached when the run arrived runs whatever it last loaded, which after an edit
// is the bundle from before the edit.
// @ref llp/0005-runtime-loop-tools.rfc.md §Expo Go is only a target for a project that fits in it
describe(`${runSmokePhasesAsync.name} and the code on disk`, () => {
  it.each<[string, Partial<SmokeDeps>, Partial<SmokeOptions>, Record<string, unknown>]>([
    [
      'reloads an app that was already attached, before it reads it',
      {},
      {},
      {
        outcome: 'passed',
        phases: { reload: 'ok' },
        reload: { disposition: 'reloaded', verifiedBy: 'message-socket-peers' },
      },
    ],
    [
      'does not reload an app it opened itself',
      attachesAfterOpen(),
      {},
      { outcome: 'passed', phases: { reload: 'skipped' }, reload: { disposition: 'not-needed' } },
    ],
    [
      'will not pass a run whose reload was never proved',
      { reloadApp: async () => UNPROVED_RELOAD },
      {},
      {
        outcome: 'inconclusive',
        phases: { reload: 'inconclusive' },
        reload: { disposition: 'unproved', verifiedBy: null },
      },
    ],
    [
      'still fails on an error, even when the reload was not proved',
      { reloadApp: async () => UNPROVED_RELOAD, ...thrown },
      {},
      { outcome: 'failed' },
    ],
    [
      'reads the app where it is when --no-reload says to',
      {},
      { reload: false },
      {
        outcome: 'passed',
        phases: { reload: 'skipped' },
        reload: { disposition: 'declined' },
        reasons: { reload: expect.stringContaining('--no-reload') },
      },
    ],
    [
      'will not pass a run whose runtime is an app the project cannot run, and still reads it',
      fits(MISMATCH),
      {},
      {
        outcome: 'inconclusive',
        phases: { app: 'inconclusive', errors: 'ok', screenshot: 'ok' },
        reasons: { app: MISMATCH },
      },
    ],
    [
      'still fails on an error the wrong app reported',
      { ...fits(MISMATCH), ...thrown },
      {},
      { outcome: 'failed' },
    ],
    [
      'keeps the app phase ok for a note, and says it on the row',
      fits(null, NOTE),
      {},
      { outcome: 'passed', phases: { app: 'ok' }, reasons: { app: NOTE } },
    ],
    [
      'prefers the mismatch to a note',
      fits(MISMATCH, NOTE),
      {},
      { outcome: 'inconclusive', phases: { app: 'inconclusive' }, reasons: { app: MISMATCH } },
    ],
    [
      "keeps the app phase's own reason beside a note",
      { ...fits(null, NOTE), ...attachesAfterOpen() },
      {},
      { reasons: { app: expect.stringMatching(/to connect one[\s\S]*something worth saying/) } },
    ],
  ])('%s', async (_, overrides, over, expected) => {
    const run = await runSmokePhasesAsync(deps(overrides), options(over));

    expect({
      outcome: run.outcome,
      phases: statuses(run),
      reload: run.reload,
      reasons: Object.fromEntries(run.phases.map((phase) => [phase.id, phase.reason])),
    }).toMatchObject(expected);
  });

  it(`reloads on the dev server this run settled on, and carries the evidence`, async () => {
    const proof = reloaded({
      verifiedBy: 'fresh-debugger-target',
      knownTargetIds: ['page-1', 'page-2'],
      freshTargets: 1,
      commandSocketReconnected: false,
    });
    const reloadApp = vi.fn(async () => proof);
    const run = await runSmokePhasesAsync(
      deps({
        discoverDevServer: async () => discovery({ devServerUrl: 'http://127.0.0.1:8210' }),
        reloadApp,
      }),
      options()
    );

    expect(reloadApp).toHaveBeenCalledWith('http://127.0.0.1:8210', expect.any(Number));
    expect(run.reload).toMatchObject({
      verifiedBy: 'fresh-debugger-target',
      freshTargets: 1,
      knownTargetIds: ['page-1', 'page-2'],
    });
  });

  // A reload resets the app to its initial route, and the error window must be of the new session.
  it(`waits for the runtime of the reload before it opens the route`, async () => {
    const order: string[] = [];
    const step =
      <T>(name: string, answer: T) =>
      async () => {
        order.push(name);
        return answer;
      };
    await runSmokePhasesAsync(
      deps({
        reloadApp: step('reload', reloaded()),
        openRoute: async (route) => step('route', opened({ route }))(),
        waitForStableTargets: step('settle', { stable: true }),
        evaluate: step('evaluate', { ok: true, unsupported: false, reason: null }),
        collectErrors: step('errors', { ok: true, records: [], reason: null }),
        captureScreenshot: step('screenshot', screenshot()),
      }),
      options({ route: '/notes' })
    );

    expect(order).toEqual([
      'reload',
      'settle',
      'evaluate',
      'route',
      'evaluate',
      'errors',
      'screenshot',
    ]);
  });

  it(`asks a runtime that gives no answer before the route, and keeps --timeout`, async () => {
    let now = 0;
    let isOpened = false;
    await runSmokePhasesAsync(
      deps({
        now: () => now,
        reloadApp: async () => reloaded(),
        evaluate: async () => {
          now += isOpened ? 0 : 1_000;
          return { ok: isOpened, unsupported: false, reason: null };
        },
        openRoute: async (route) => {
          isOpened = true;
          return opened({ route });
        },
      }),
      options({ route: '/notes', timeoutMs: 2_000 })
    );

    expect(now).toBe(2_000);
  });

  // @ref ../timeouts §APP_SETTLE_MS — an app that is coming up re-registers its debugger targets.
  it.each<[string, Partial<SmokeDeps>, Partial<SmokeOptions>, number]>([
    ['an app it opened', attachesAfterOpen(), {}, 1],
    ['an app it reloaded', {}, {}, 1],
    ['an app it did not move', {}, { reload: false }, 0],
    ['a reload that was never proved', { reloadApp: async () => UNPROVED_RELOAD }, {}, 0],
  ])('waits for %s to settle %i time(s)', async (_, overrides, over, times) => {
    const waitForStableTargets = vi.fn(async (_url: string, _timeoutMs: number) => ({
      stable: true,
    }));
    await runSmokePhasesAsync(deps({ ...overrides, waitForStableTargets }), options(over));

    expect(waitForStableTargets).toHaveBeenCalledTimes(times);
    for (const [, timeoutMs] of waitForStableTargets.mock.calls) {
      expect(timeoutMs).toBeGreaterThan(0);
    }
  });

  it.each([
    ['asks whether an app it opened fits the project', attachesAfterOpen(), 1],
    [
      'does not ask when nothing is connected',
      { ...nothingAttaches, openRoute: async () => opened({ exitCode: 115 }) },
      0,
    ],
  ] as const)('%s', async (_, overrides, times) => {
    const checkAppFitsProject = vi.fn(async () => ({ mismatch: null, kind: null, note: null }));
    await runSmokePhasesAsync(deps({ ...overrides, checkAppFitsProject }), options());

    expect(checkAppFitsProject).toHaveBeenCalledTimes(times);
  });
});
