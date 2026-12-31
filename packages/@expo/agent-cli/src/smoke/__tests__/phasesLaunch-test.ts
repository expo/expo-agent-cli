// @ref llp/0005-runtime-loop-tools.rfc.md §The smoke gate
//
// The outcome table of `runSmokePhasesAsync`: starting, booting and opening the app.

import type { SmokeDeps, SmokeEvaluateResult } from '../contract';
import { runSmokePhasesAsync } from '../phases';
import type { SmokeOptions } from '../resolveOptions';
import {
  APP_ATTACH_TIMEOUT_MS,
  APP_SETTLE_MS,
  FIRST_BUNDLE_TIMEOUT_MS,
  RUNTIME_UNSUPPORTED_GRACE_MS,
} from '../timeouts';
import {
  options,
  bundle,
  opened,
  deps,
  device,
  bootableDevice,
  startableDevServer,
  BOOTED,
  attachesAfterOpen,
  reasonOf,
  statusOf,
} from './phasesFixtures';

describe(runSmokePhasesAsync, () => {
  // @ref llp/0005-runtime-loop-tools.rfc.md §The run brings its own environment
  // A dev server's first compile and an app's first launch on a fresh device are not reads of the
  // app, so they get budgets of their own and leave the reading window intact.
  describe('what a cold start costs', () => {
    function coldRun(cold: { compile?: boolean; start?: boolean; boot?: boolean }) {
      const clock = { ms: 0 };
      const given = {
        bundlerReady: [] as number[],
        bundle: [] as number[],
        attach: [] as number[],
        open: [] as number[],
        settle: [] as number[],
      };
      const overrides: Partial<SmokeDeps> = {
        ...(cold.start ? startableDevServer() : {}),
        ...(cold.boot
          ? bootableDevice(async () => {
              clock.ms += 60_000;
              return BOOTED;
            })
          : device()),
        startDevServer: async () => {
          clock.ms += 20_000;
          return { ok: true, devServerUrl: 'http://127.0.0.1:8081', reason: null, started: true };
        },
        waitForBundlerReady: async (url, timeoutMs) => {
          given.bundlerReady.push(timeoutMs);
          return deps().waitForBundlerReady(url, timeoutMs);
        },
        checkEntryBundle: async (_url, timeoutMs) => {
          given.bundle.push(timeoutMs);
          clock.ms += cold.compile ? 100_000 : 0;
          return bundle();
        },
        waitForAppConnection: async (_url, timeoutMs) => {
          given.attach.push(timeoutMs);
          return {
            appsConnected: given.attach.length > 1 ? 1 : 0,
            timedOut: false,
            waitedMs: 3,
            skippedApps: [],
          };
        },
        openRoute: async (route, _url, attachBudgetMs) => {
          given.open.push(attachBudgetMs!);
          return opened({ route });
        },
        waitForStableTargets: async (_url, timeoutMs) => {
          given.settle.push(timeoutMs);
          return { stable: true };
        },
        now: () => (clock.ms += 10),
      };
      return {
        given,
        run: runSmokePhasesAsync(deps(overrides), options({ bootstrap: true, timeoutMs: 60_000 })),
      };
    }

    it(`gives the first compile of a dev server it started a budget of its own`, async () => {
      const { given, run } = coldRun({ start: true, compile: true });

      expect((await run).environment.devServer).toBe('started');
      expect(given.bundle[0]).toBe(FIRST_BUNDLE_TIMEOUT_MS);
      expect(given.bundlerReady[0]).toBe(FIRST_BUNDLE_TIMEOUT_MS);
      expect((await run).outcome).toBe('passed');
      expect(given.settle[0]).toBe(APP_SETTLE_MS);
    });

    it(`charges the compile of a dev server it found to the reading window`, async () => {
      const { given, run } = coldRun({ compile: true });
      await run;

      expect(given.bundle[0]).toBeGreaterThan(50_000);
      expect(given.bundle[0]).toBeLessThanOrEqual(60_000);
    });

    it(`gives the first launch onto a device it booted a budget of its own`, async () => {
      const { given, run } = coldRun({ boot: true });

      expect((await run).environment.device).toBe('booted');
      expect((await run).outcome).toBe('passed');
      for (const budget of [given.attach[1], given.open[0]]) {
        expect(budget).toBeGreaterThan(APP_ATTACH_TIMEOUT_MS - 1_000);
        expect(budget).toBeLessThanOrEqual(APP_ATTACH_TIMEOUT_MS);
      }
    });

    it(`charges the open and the attach to the reading window when nothing was cold`, async () => {
      const { given, run } = coldRun({});
      await run;

      expect(given.open).toHaveLength(1);
      for (const budget of [given.attach[1], given.open[0]]) {
        expect(budget).toBeGreaterThan(50_000);
        expect(budget).toBeLessThanOrEqual(60_000);
      }
    });
  });

  // @ref llp/0005-runtime-loop-tools.rfc.md §The run brings its own environment
  // A cold app's debugger target goes away and comes back when its JS runtime is created.
  describe('the runtime of an app this run moved', () => {
    /** The clock steps 1 s per answer, and fake timers make the polls free. */
    async function runAnsweringBy(
      answerAt: (ms: number) => SmokeEvaluateResult,
      runOptions: SmokeOptions = options(),
      overrides: Partial<SmokeDeps> = {}
    ) {
      vi.useFakeTimers();
      try {
        let clock = 0;
        let tries = 0;
        const running = runSmokePhasesAsync(
          deps({
            ...overrides,
            now: () => clock,
            evaluate: async () => {
              tries += 1;
              clock += 1_000;
              return answerAt(clock);
            },
          }),
          runOptions
        );
        await vi.runAllTimersAsync();
        return { run: await running, tries };
      } finally {
        vi.useRealTimers();
      }
    }

    const readable: SmokeEvaluateResult = { ok: true, unsupported: false, reason: null };
    const noTarget: SmokeEvaluateResult = {
      ok: false,
      unsupported: false,
      reason: 'No target found.',
    };
    const methodNotFound: SmokeEvaluateResult = {
      ok: false,
      unsupported: true,
      reason: 'method not found',
    };

    it(`still reports a runtime that never answers, with its own reason`, async () => {
      const { run } = await runAnsweringBy(() => noTarget);

      expect(statusOf(run, 'runtime')).toBe('inconclusive');
      expect(reasonOf(run, 'runtime')).toContain('No target found.');
    });

    // @ref llp/0005-runtime-loop-tools.rfc.md §A reloading runtime answers like one with no debugger
    it.each([
      ['"method not found" until 2 s', (ms: number) => (ms < 3_000 ? methodNotFound : readable)],
      ['"No target found." until 8 s', (ms: number) => (ms < 9_000 ? noTarget : readable)],
      [
        '"No target found." until 6 s, then "method not found"',
        (ms: number) => (ms < 7_000 ? noTarget : ms < 8_000 ? methodNotFound : readable),
      ],
    ])(`reads a reloaded app that answers %s`, async (_answers, answerAt) => {
      const { run } = await runAnsweringBy(answerAt);

      expect(statusOf(run, 'runtime')).toBe('ok');
      expect(run.runtimeSupported).toBe(true);
      expect(run.outcome).toBe('passed');
    });

    it(`waits for the runtime of an app it opened rather than deciding on one read`, async () => {
      const { run, tries } = await runAnsweringBy(
        (ms) => (ms < 3_000 ? noTarget : readable),
        options(),
        attachesAfterOpen()
      );

      expect(tries).toBe(3);
      expect(statusOf(run, 'runtime')).toBe('ok');
      expect(run.runtimeSupported).toBe(true);
      expect(run.outcome).toBe('passed');
    });

    // @ref llp/0005-runtime-loop-tools.rfc.md §Android. A moved app is asked for the grace after
    // its first "method not found", and an app that nothing moved is asked once.
    it.each([
      ['with no debugger in an app this run reloaded', methodNotFound, options(), false],
      [
        'with no debugger in an app nothing moved',
        methodNotFound,
        options({ reload: false }),
        false,
      ],
      ['with no target in an app nothing moved', noTarget, options({ reload: false }), null],
    ])(`asks a runtime %s for as long as it owes`, async (_app, answer, runOptions, supported) => {
      const { run, tries } = await runAnsweringBy(() => answer, runOptions);

      expect(tries).toBe(runOptions.reload ? RUNTIME_UNSUPPORTED_GRACE_MS / 1_000 + 1 : 1);
      expect(statusOf(run, 'runtime')).toBe('inconclusive');
      expect(run.runtimeSupported).toBe(supported);
    });
  });

  // @ref llp/0005-runtime-loop-tools.rfc.md §Loading the app is not navigating it
  it('stops before the route when the app attached and ran no bundle', async () => {
    const openRoute = vi.fn(async () =>
      opened({
        route: '/explore',
        routeSent: false,
        attach: {
          ...opened().attach,
          checked: true,
          targets: 1,
          loaded: false,
          reason: 'no bundle',
        },
      })
    );
    const run = await runSmokePhasesAsync(
      deps({
        openRoute,
        waitForAppConnection: async () => ({
          appsConnected: openRoute.mock.calls.length,
          waitedMs: 1,
          timedOut: false,
          skippedApps: [],
        }),
      }),
      options({ route: '/explore' })
    );

    expect(statusOf(run, 'app')).toBe('inconclusive');
    expect(reasonOf(run, 'app')).toBe('no bundle, so /explore was not opened');
    expect(statusOf(run, 'route')).toBe('skipped');
    expect(openRoute).toHaveBeenCalledTimes(1);
  });
});
