// @ref llp/0005-runtime-loop-tools.rfc.md §The smoke gate
//
// The outcome table of `runSmokePhasesAsync`: narration, an app that never attached, a refused
// link, and an EAS session.

import type { SmokeDeps } from '../contract';
import { runSmokePhasesAsync } from '../phases';
import type { SmokeOptions } from '../resolveOptions';
import type { SmokePhaseId } from '../types';
import {
  options,
  bundle,
  opened,
  deps,
  device,
  bootableDevice,
  nothingAttaches,
  startableDevServer,
  reloaded,
  reasonOf,
  statusOf,
} from './phasesFixtures';

// @ref llp/0005-runtime-loop-tools.rfc.md §The gate says what it is doing while it does it
describe(`${runSmokePhasesAsync.name} and what it says while it runs`, () => {
  async function narrate(overrides: Partial<SmokeDeps> = {}, over: Partial<SmokeOptions> = {}) {
    const said: SmokePhaseId[] = [];
    await runSmokePhasesAsync(
      deps({ progress: (phase) => said.push(phase), ...overrides }),
      options(over)
    );
    return said;
  }

  // No start, boot or install: the machine has a dev server, a device and the app already.
  it(`names every phase it performs, once each, in the order it performs them`, async () => {
    expect(await narrate({}, { bootstrap: true, route: '/notes' })).toEqual([
      'dev-server',
      'bundler-ready',
      'bundle',
      'app',
      'reload',
      'route',
      'runtime',
      'errors',
      'screenshot',
    ]);
  });

  it(`says a phase is starting before that phase runs`, async () => {
    const order: string[] = [];
    await runSmokePhasesAsync(
      deps({
        progress: (phase) => order.push(`say:${phase}`),
        checkEntryBundle: async () => {
          order.push('do:bundle');
          return bundle();
        },
      }),
      options()
    );

    expect(order.indexOf('say:bundle')).toBeLessThan(order.indexOf('do:bundle'));
  });

  it(`names the start, the boot and the install when it does them`, async () => {
    const said = await narrate(
      {
        ...startableDevServer(),
        ...nothingAttaches,
        ...bootableDevice(),
        installNeededOnDevice: async () => true,
      },
      { bootstrap: true }
    );

    expect(said.slice(0, 2)).toEqual(['dev-server', 'start-dev-server']);
    expect(said).toContain('boot-device');
    expect(said).toContain('install-app');
  });

  // @ref ../progress §phaseSentence — a short look, then an open and a wait with a budget.
  it(`says the app phase twice when it has to open the app, with the wait's budget`, async () => {
    const budgets: (number | null)[] = [];
    await runSmokePhasesAsync(
      deps({
        progress: (phase, budgetMs) => {
          if (phase === 'app') {
            budgets.push(budgetMs);
          }
        },
        ...nothingAttaches,
      }),
      options()
    );

    expect(budgets).toEqual([null, expect.any(Number)]);
    expect(budgets[1]).toBeGreaterThan(0);
  });
});

// @ref llp/0005-runtime-loop-tools.rfc.md §The Expo Go on the device is not the Expo Go the SDK wants
// @ref ../contract §SmokeDeps.explainSilentApp
describe(`${runSmokePhasesAsync.name} and an app that never attached`, () => {
  const SILENT = {
    mismatch: 'the Expo Go on the device is 54.0.8, and 57.0.9 is the release this SDK ships',
    kind: 'expo-go-version' as const,
    note: null,
  };

  it(`asks the device it settled on, and names its reason beside the wait`, async () => {
    const explainSilentApp = vi.fn(async () => SILENT);
    const run = await runSmokePhasesAsync(
      deps({ ...nothingAttaches, explainSilentApp }),
      options()
    );

    expect(explainSilentApp).toHaveBeenCalledWith('SIM-1', 'local-ios');
    expect(reasonOf(run, 'app')).toContain('no app had attached');
    expect(reasonOf(run, 'app')).toContain('54.0.8');
    expect(run.appMismatch).toContain('54.0.8');
    expect(run.appMismatchKind).toBe('expo-go-version');
  });

  it(`says nothing extra when the device explains nothing`, async () => {
    const run = await runSmokePhasesAsync(deps(nothingAttaches), options());

    expect(run.appMismatch).toBeNull();
    expect(run.appMismatchKind).toBeNull();
    expect(reasonOf(run, 'app')).toContain('no app had attached');
  });

  it(`never asks the device when an app did attach`, async () => {
    const explainSilentApp = vi.fn(async () => null);
    await runSmokePhasesAsync(deps({ explainSilentApp }), options());

    expect(explainSilentApp).not.toHaveBeenCalled();
  });
});

// @ref llp/0005-runtime-loop-tools.rfc.md §A refused link is a device without the app
describe(`${runSmokePhasesAsync.name} and a device that refused the link`, () => {
  const NOT_INSTALLED = {
    mismatch: 'the app this project runs (com.example.app) is not installed on SIM-1',
    kind: 'app-not-installed' as const,
    note: null,
  };
  const refused = {
    ...nothingAttaches,
    openRoute: async (route: string) => opened({ route, exitCode: 115 }),
  };

  it(`names why the device refused it, once, beside the refusal itself`, async () => {
    const explainSilentApp = vi.fn(async () => NOT_INSTALLED);
    const run = await runSmokePhasesAsync(deps({ ...refused, explainSilentApp }), options());

    expect(explainSilentApp).toHaveBeenCalledWith('SIM-1', 'local-ios');
    const reason = reasonOf(run, 'app')!;
    expect(reason).toContain('refused the deep link');
    expect(reason.match(/is not installed on SIM-1/g)).toHaveLength(1);
    expect(run.appMismatchKind).toBe('app-not-installed');
  });

  it(`reports the refusal alone when the device explains nothing`, async () => {
    const run = await runSmokePhasesAsync(deps(refused), options());

    expect(statusOf(run, 'app')).toBe('failed');
    expect(reasonOf(run, 'app')).toContain('refused the deep link');
    expect(run.appMismatchKind).toBeNull();
  });
});

// @ref llp/0027-everything-on-eas.rfc.md §smoke
// A session instead of a boot: conditional like the boot, and cleaned up like the boot.
describe('the start-session phase, on --eas', () => {
  const session = (overrides: Partial<Awaited<ReturnType<SmokeDeps['ensureEasSession']>>>) => ({
    ensureEasSession: async () => ({
      ok: true,
      sessionId: 'sess-new',
      started: true,
      reason: null,
      ...overrides,
    }),
  });
  const runOnEas = (overrides: Partial<SmokeDeps> = {}, over: Partial<SmokeOptions> = {}) =>
    runSmokePhasesAsync(
      deps({ cloudRoute: { current: 'required' }, ...device('sess-up', 'cloud'), ...overrides }),
      options({ bootstrap: true, cloud: 'required', ...over })
    );

  it(`records a session this run started, and ends it again afterwards`, async () => {
    const stopEasSession = vi.fn(async (sessionId: string) => ({
      ok: true,
      target: sessionId,
      reason: null,
    }));
    const run = await runOnEas({ ...session({}), stopEasSession });

    expect(statusOf(run, 'start-session')).toBe('ok');
    expect(reasonOf(run, 'start-session')).toContain(
      'started EAS Simulator session sess-new for this run'
    );
    expect(run.environment.device).toBe('booted');
    expect(stopEasSession).toHaveBeenCalledWith('sess-new');
  });

  it('cleans up a created session even when readiness fails', async () => {
    const run = await runOnEas(
      session({ ok: false, sessionId: 'sess-billed', reason: 'readiness timed out' })
    );

    expect(run.outcome).toBe('failed');
    expect(run.environment.cleanup).toContainEqual(
      expect.objectContaining({ resource: 'session', target: 'sess-billed', ok: true })
    );
  });

  it('does not claim a session stopped when cleanup fails', async () => {
    const run = await runOnEas({
      ...session({}),
      stopEasSession: async () => ({ ok: false, target: 'sess-new', reason: 'offline' }),
    });

    expect(reasonOf(run, 'start-session')).not.toContain('stopped');
    expect(run.environment.cleanup).toContainEqual(
      expect.objectContaining({ resource: 'session', ok: false })
    );
  });

  it.each([true, false])(
    'reloads an attached EAS app only when the session was reused (started: %s)',
    async (started) => {
      const reloadApp = vi.fn(async () => reloaded({ verifiedBy: 'fresh-debugger-target' }));
      const openRoute = vi.fn(async (route: string) =>
        opened({ route, deviceId: 'sess-up', deviceBackend: 'cloud' })
      );
      const run = await runOnEas({
        ...session({ sessionId: 'sess-up', started }),
        openRoute,
        reloadApp,
      });

      expect(openRoute).toHaveBeenCalledTimes(started ? 1 : 0);
      expect(reloadApp).toHaveBeenCalledTimes(started ? 0 : 1);
      expect(statusOf(run, 'reload')).toBe(started ? 'skipped' : 'ok');
    }
  );

  it(`records a session that was already up, and leaves it running`, async () => {
    const stopEasSession = vi.fn();
    const run = await runOnEas({ stopEasSession });

    expect(statusOf(run, 'start-session')).toBe('ok');
    expect(run.environment.device).toBe('reused');
    expect(stopEasSession).not.toHaveBeenCalled();
  });

  it(`stops the run where a missing device stops it when no session can be reached`, async () => {
    const run = await runOnEas(
      session({
        ok: false,
        sessionId: null,
        started: false,
        reason: 'no EAS Simulator session is up, and EAS has no finished build to start one with',
      })
    );

    expect(run.outcome).toBe('failed');
    expect(statusOf(run, 'start-session')).toBe('failed');
    expect(reasonOf(run, 'start-session')).toContain('no finished build');
    expect(statusOf(run, 'app')).toBe('skipped');
    expect(run.environment.device).toBe('failed');
  });

  // @ref llp/0015-backend-selection-and-config.rfc.md §The device backend
  it(`moves a config EAS run to the session only when it starts the dev server`, async () => {
    const ensureEasSession = vi.fn(session({}).ensureEasSession);
    const configured = options({ bootstrap: true, configuredEas: true });

    const run = await runSmokePhasesAsync(
      deps({ ...device('sess-up', 'cloud'), ...startableDevServer(), ensureEasSession }),
      configured
    );
    expect(run.cloudRoute).toBe('required');
    expect(statusOf(run, 'start-session')).toBe('ok');

    ensureEasSession.mockClear();
    const reused = await runSmokePhasesAsync(deps({ ensureEasSession }), configured);
    expect(reused.cloudRoute).toBe('fallback');
    expect(statusOf(reused, 'start-session')).toBeUndefined();
    expect(ensureEasSession).not.toHaveBeenCalled();
  });

  it(`has no such phase on a run that may not bring its own environment, or on a local device`, async () => {
    const ensureEasSession = vi.fn();
    const noStart = await runOnEas({ ensureEasSession }, { bootstrap: false });
    const local = await runSmokePhasesAsync(
      deps({ ensureEasSession }),
      options({ bootstrap: true, cloud: 'fallback' })
    );

    expect(statusOf(noStart, 'start-session')).toBeUndefined();
    expect(statusOf(local, 'start-session')).toBeUndefined();
    expect(ensureEasSession).not.toHaveBeenCalled();
  });
});
