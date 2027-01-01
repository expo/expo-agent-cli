// @ref llp/0005-runtime-loop-tools.rfc.md §The smoke gate
//
// The outcome table of `runSmokePhasesAsync`: the bundler, the app, the route, the runtime and the
// screenshot.

import type { SmokeDeps } from '../contract';
import { runSmokePhasesAsync } from '../phases';
import type { SmokeOptions } from '../resolveOptions';
import { RELOAD_REFUSAL_MS } from '../../runtime/appLoaded';
import type { SmokeOutcome, SmokePhaseId, SmokePhaseStatus } from '../types';
import {
  options,
  discovery,
  bundle,
  opened,
  screenshot,
  record,
  deps,
  device,
  nothingAttaches,
  attachesAfterOpen,
  reasonOf,
  statusOf,
  statuses,
  steppingClock,
} from './phasesFixtures';

const bundlerReady = (answer: Partial<Awaited<ReturnType<SmokeDeps['waitForBundlerReady']>>>) => ({
  waitForBundlerReady: async () => ({
    ready: true,
    projectRootMatched: true,
    reportedProjectRoot: '/project',
    timedOut: false,
    waitedMs: 4,
    ...answer,
  }),
});
const notCompiling = {
  checkEntryBundle: async () =>
    bundle({
      outcome: 'broken',
      error: {
        type: 'TransformError',
        filename: 'src/app/notes.tsx',
        lineNumber: 77,
        column: 4,
        message: "SyntaxError: Unexpected keyword 'const'",
        snippet: null,
      },
    }),
};
const thrown = { collectErrors: async () => ({ ok: true, records: [record()], reason: null }) };
const noDebugger = {
  evaluate: async () => ({ ok: false, unsupported: true, reason: 'method not found' }),
  collectErrors: async () => ({ ok: false, records: [], reason: null }),
  now: steppingClock(RELOAD_REFUSAL_MS),
};
const routeRefused = { openRoute: async () => opened({ exitCode: 1 }) };
const noScreenshot = {
  captureScreenshot: async () => screenshot({ ok: false, reason: 'xcrun refused' }),
};

describe(runSmokePhasesAsync, () => {
  it.each<
    [
      string,
      Partial<SmokeDeps>,
      Partial<SmokeOptions>,
      SmokeOutcome,
      Partial<Record<SmokePhaseId, SmokePhaseStatus>>,
    ]
  >([
    [
      "fails for another project's dev server, and reads nothing of its app",
      bundlerReady({ projectRootMatched: false, reportedProjectRoot: '/other' }),
      {},
      'failed',
      { 'bundler-ready': 'failed', bundle: 'skipped', app: 'skipped' },
    ],
    [
      'carries on when the project root could not be decided',
      bundlerReady({ projectRootMatched: null, reportedProjectRoot: null }),
      {},
      'passed',
      { 'bundler-ready': 'ok' },
    ],
    [
      'is inconclusive when the bundler wait expired',
      bundlerReady({ ready: false, projectRootMatched: null, timedOut: true, reason: 'bundling' }),
      {},
      'inconclusive',
      {},
    ],
    [
      'fails when something other than a bundler answered',
      bundlerReady({
        ready: false,
        projectRootMatched: null,
        reason: 'answered "<!DOCTYPE html>"',
      }),
      {},
      'failed',
      {},
    ],
    [
      'fails a bundle that does not compile, and reads no app afterwards',
      notCompiling,
      {},
      'failed',
      { bundle: 'failed', app: 'skipped' },
    ],
    [
      'is inconclusive for a bundle the dev server said nothing about',
      {
        checkEntryBundle: async () =>
          bundle({ outcome: 'unknown', url: null, reason: 'no launchAsset.url' }),
      },
      {},
      'passed',
      { bundle: 'inconclusive', runtime: 'ok' },
    ],
    [
      'is inconclusive for a first build that was still running',
      { checkEntryBundle: async () => bundle({ outcome: 'timeout' }) },
      {},
      'inconclusive',
      { app: 'skipped' },
    ],
    [
      'is inconclusive when nothing is attached and there is no device to open one on',
      { ...nothingAttaches, ...device(null) },
      {},
      'inconclusive',
      { app: 'inconclusive', runtime: 'skipped' },
    ],
    [
      'fails when the device refused the link that would have opened one',
      { ...nothingAttaches, openRoute: async () => opened({ exitCode: 4 }) },
      {},
      'failed',
      { app: 'failed' },
    ],
    [
      'never passes on the deep link alone, and still photographs the device',
      nothingAttaches,
      {},
      'inconclusive',
      {
        app: 'inconclusive',
        route: 'skipped',
        runtime: 'skipped',
        errors: 'skipped',
        screenshot: 'ok',
      },
    ],
    [
      'fails when the device refused the route, and reads nothing afterwards',
      routeRefused,
      { route: '/notes' },
      'failed',
      { route: 'failed', runtime: 'skipped', screenshot: 'ok' },
    ],
    [
      'fails on a throw React Native reported through the console path',
      thrown,
      {},
      'failed',
      { errors: 'failed' },
    ],
    [
      'passes a window holding only console.error calls',
      {
        collectErrors: async () => ({
          ok: true,
          records: [record({ message: 'deprecated', stack: undefined, isError: false })],
          reason: null,
        }),
      },
      {},
      'passed',
      { errors: 'ok' },
    ],
    [
      'never passes a runtime with no debugger, however empty the window',
      noDebugger,
      { platform: 'android' },
      'inconclusive',
      { runtime: 'inconclusive', errors: 'inconclusive' },
    ],
    [
      'still fails an unreadable runtime that did report an exception',
      { ...noDebugger, ...thrown },
      {},
      'failed',
      {},
    ],
    [
      'fails on a throw in a window that ended early',
      {
        collectErrors: async () => ({
          ok: false,
          records: [record()],
          reason: 'the debugger disconnected',
        }),
      },
      {},
      'failed',
      { errors: 'failed' },
    ],
    [
      'is inconclusive when the window could not be opened at all',
      { collectErrors: async () => ({ ok: false, records: [], reason: 'no target found' }) },
      {},
      'inconclusive',
      { errors: 'inconclusive' },
    ],
    [
      'is inconclusive when the runtime did not answer for another reason',
      {
        evaluate: async () => ({ ok: false, unsupported: false, reason: 'socket hang up' }),
        now: steppingClock(RELOAD_REFUSAL_MS),
      },
      { reload: false },
      'inconclusive',
      { runtime: 'inconclusive' },
    ],
    [
      'never lets the screenshot decide the outcome',
      noScreenshot,
      {},
      'passed',
      { screenshot: 'skipped' },
    ],
    [
      'skips the screenshot for --no-screenshot',
      {},
      { screenshot: false },
      'passed',
      { screenshot: 'skipped' },
    ],
  ])('%s', async (_, overrides, over, outcome, expected) => {
    const run = await runSmokePhasesAsync(deps(overrides), options(over));

    expect(run.outcome).toBe(outcome);
    expect(statuses(run)).toMatchObject(expected);
  });

  it.each<[string, Partial<SmokeDeps>, Partial<SmokeOptions>, SmokePhaseId, string]>([
    ['the file and line that do not compile', notCompiling, {}, 'bundle', 'src/app/notes.tsx:77:4'],
    [
      'the config error under a manifest that failed',
      {
        checkEntryBundle: async () =>
          bundle({
            outcome: 'broken',
            url: null,
            error: {
              source: 'manifest',
              type: 'Error',
              message: 'Error: Error reading Expo config at /project/app.config.js:',
              snippet: 'Missing APP_ENV',
              filename: null,
              lineNumber: null,
              column: null,
            },
          }),
      },
      {},
      'bundle',
      'Missing APP_ENV',
    ],
    [
      'a picture taken before the route was delivered',
      routeRefused,
      { route: '/notes' },
      'screenshot',
      'before the requested route could be delivered',
    ],
    [
      'the device it could not find',
      { ...nothingAttaches, ...device(null) },
      {},
      'screenshot',
      'no simulator',
    ],
    ['a capture that failed', noScreenshot, {}, 'screenshot', 'xcrun refused'],
    [
      'the flag that declined the picture',
      {},
      { screenshot: false },
      'screenshot',
      '--no-screenshot',
    ],
  ])('names %s on its row', async (_, overrides, over, id, text) => {
    const run = await runSmokePhasesAsync(deps(overrides), options(over));

    expect(reasonOf(run, id)).toContain(text);
  });

  it.each([null, '/notes'])(
    'opens an app on route %s when none is attached, and passes once one is',
    async (route) => {
      const openRoute = vi.fn(async (asked: string | null) => opened({ route: asked }));
      const run = await runSmokePhasesAsync(
        deps({ ...attachesAfterOpen(), openRoute }),
        options({ route })
      );

      expect(openRoute).toHaveBeenCalledTimes(1);
      expect(openRoute).toHaveBeenCalledWith(
        route,
        'http://127.0.0.1:8081',
        expect.any(Number),
        false
      );
      expect(run.outcome).toBe('passed');
      expect(run.appsConnected).toBe(1);
      expect(reasonOf(run, 'app')).toContain('to connect one');
    }
  );

  it(`opens the route on the dev server this run settled on, when an app is attached`, async () => {
    const openRoute = vi.fn(async (route: string | null) => opened({ route }));
    const run = await runSmokePhasesAsync(
      deps({
        discoverDevServer: async () => discovery({ devServerUrl: 'http://127.0.0.1:8210' }),
        openRoute,
      }),
      options({ route: '/notes' })
    );

    expect(openRoute).toHaveBeenCalledWith('/notes', 'http://127.0.0.1:8210', expect.any(Number));
    expect(statusOf(run, 'route')).toBe('ok');
    expect(run.routeCheck).toMatchObject({ ok: true });
    expect(run.outcome).toBe('passed');
  });

  // The caller's own argument was wrong, which is exit 1 and not a verdict on the project.
  it(`lets a route the project has not got out as a tool error`, async () => {
    const run = runSmokePhasesAsync(
      deps({
        openRoute: async () => {
          throw new Error('ROUTE_NOT_FOUND');
        },
      }),
      options({ route: '/nope' })
    );

    await expect(run).rejects.toThrow('ROUTE_NOT_FOUND');
  });

  it(`reports every record in the window`, async () => {
    const run = await runSmokePhasesAsync(deps(thrown), options());

    expect(run.errors).toHaveLength(1);
  });

  it.each([
    ['SIM-9', 'local-ios'],
    ['sess-live', 'cloud'],
    [null, null],
  ] as const)(
    `photographs and names device %s, even when it opened nothing`,
    async (id, backend) => {
      const captureScreenshot = vi.fn(async () => screenshot({ deviceId: id }));
      const run = await runSmokePhasesAsync(
        deps({ ...device(id, backend), captureScreenshot }),
        options()
      );

      expect(statusOf(run, 'route')).toBe('skipped');
      if (id) {
        expect(captureScreenshot).toHaveBeenCalledWith(id, backend);
      } else {
        expect(captureScreenshot).not.toHaveBeenCalled();
      }
      expect(run.deviceId).toBe(id);
      expect(run.deviceBackend).toBe(backend);
    }
  );
});
