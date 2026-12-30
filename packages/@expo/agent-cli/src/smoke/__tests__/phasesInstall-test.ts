// @ref llp/0005-runtime-loop-tools.rfc.md §The smoke gate
//
// The outcome table of `runSmokePhasesAsync`: installing the app.

import type { SmokeDeps } from '../contract';
import { runSmokePhasesAsync } from '../phases';
import {
  options,
  opened,
  deps,
  device,
  bootableDevice,
  nothingAttaches,
  attachesAfterOpen,
  startableDevServer,
  reasonOf,
  statusOf,
} from './phasesFixtures';

const installs = (answer: Partial<Awaited<ReturnType<SmokeDeps['installApp']>>> = {}) => ({
  installNeededOnDevice: async () => true,
  installApp: async () => ({
    ok: true,
    version: '57.0.9',
    replaced: null,
    reason: null,
    ...answer,
  }),
});

// @ref llp/0005-runtime-loop-tools.rfc.md §Putting Expo Go on a simulator that has not got it
// Installing is an act, so the phase is reported only by a run that did it.
describe(`${runSmokePhasesAsync.name} and installing the app`, () => {
  // An install replaces a running app, so the attached app the probe counted is gone: the run opens
  // the app again, as one it opened, which owes no reload.
  it.each<[string, Partial<SmokeDeps>, boolean, string | null]>([
    ['a device it booted', { ...bootableDevice(), ...attachesAfterOpen() }, true, 'SIM-BOOTED'],
    ['a device whose app was attached', {}, true, 'SIM-1'],
    ['a device that has the app', {}, false, null],
  ])(
    'installs onto %s only when told to, and reopens what it replaced',
    async (_, overrides, needed, onto) => {
      const installApp = vi.fn(async () => ({
        ok: true,
        version: null,
        replaced: null,
        reason: null,
      }));
      const openRoute = vi.fn(async (route: string) => opened({ route }));
      const reloadApp = vi.fn(deps().reloadApp);
      const run = await runSmokePhasesAsync(
        deps({
          ...overrides,
          installNeededOnDevice: async () => needed,
          installApp,
          openRoute,
          reloadApp,
        }),
        options({ bootstrap: true })
      );

      expect(run.outcome).toBe('passed');
      if (onto) {
        expect(installApp).toHaveBeenCalledWith(onto);
        expect(statusOf(run, 'install-app')).toBe('ok');
        expect(openRoute).toHaveBeenCalledWith(
          '/',
          'http://127.0.0.1:8081',
          expect.any(Number),
          'project-only'
        );
        expect(reasonOf(run, 'app')).toContain('to connect one');
        expect(reloadApp).not.toHaveBeenCalled();
        expect(run.reload.disposition).toBe('not-needed');
      } else {
        expect(installApp).not.toHaveBeenCalled();
        expect(statusOf(run, 'install-app')).toBeUndefined();
        expect(openRoute).not.toHaveBeenCalled();
        expect(reloadApp).toHaveBeenCalled();
      }
    }
  );

  // Row 2 of the install table is the walk's: with no device the question is not asked.
  it(`asks nothing about an install when there is no device`, async () => {
    const installNeededOnDevice = vi.fn(async () => true);
    const installApp = vi.fn();
    const run = await runSmokePhasesAsync(
      deps({ ...device(null), installNeededOnDevice, installApp }),
      options({ bootstrap: true })
    );

    expect(installNeededOnDevice).not.toHaveBeenCalled();
    expect(installApp).not.toHaveBeenCalled();
    expect(statusOf(run, 'install-app')).toBeUndefined();
  });

  it(`stops when the install failed, and says why`, async () => {
    const run = await runSmokePhasesAsync(
      deps(installs({ ok: false, version: null, reason: 'the download timed out' })),
      options({ bootstrap: true })
    );

    expect(statusOf(run, 'install-app')).toBe('failed');
    expect(reasonOf(run, 'install-app')).toBe('the download timed out');
    expect(run.outcome).toBe('failed');
    expect(statusOf(run, 'app')).toBe('skipped');
  });

  // @ref ../contract §SmokeInstallResult.replaced — an addition and a replacement differ.
  // @ref llp/0005-runtime-loop-tools.rfc.md §An app that cannot be named still has to be installed
  it.each([
    ['57.0.9', '56.0.4', 'installed 57.0.9 on SIM-1, replacing 56.0.4, and left it there'],
    ['57.0.9', null, 'installed 57.0.9 on SIM-1, and left it there'],
    [null, null, 'installed the app on SIM-1, and left it there'],
  ])(`names version %s and what it replaced (%s)`, async (version, replaced, reason) => {
    const run = await runSmokePhasesAsync(
      deps(installs({ version, replaced })),
      options({ bootstrap: true })
    );

    expect(reasonOf(run, 'install-app')).toBe(reason);
  });

  it('does not report a pending route when the device disappears after install', async () => {
    let installed = false;
    const run = await runSmokePhasesAsync(
      deps({
        ...installs(),
        installApp: async () => {
          installed = true;
          return { ok: true, version: '57.0.9', replaced: '54.0.7', reason: null };
        },
        probeDevice: async () =>
          installed
            ? { deviceId: null, backend: null, reason: 'device disappeared' }
            : { deviceId: 'SIM-1', backend: 'local-ios', reason: null },
      }),
      options({ bootstrap: true })
    );

    expect(reasonOf(run, 'app')).toContain('device disappeared');
    expect(reasonOf(run, 'route')).toBe('no --route was given, so no route was opened');
  });

  it('skips the route when iOS refuses to open the replacement and Metro still lists the old app', async () => {
    const run = await runSmokePhasesAsync(
      deps({
        ...installs({ replaced: '54.0.7' }),
        openRoute: async () => opened({ expoGoProjectOpen: 'project-then-route', exitCode: 115 }),
      }),
      options({ bootstrap: true, route: '/explore' })
    );

    expect(run.appsConnected).toBe(0);
    expect(statusOf(run, 'app')).toBe('failed');
    expect(statusOf(run, 'route')).toBe('skipped');
  });
});

// @ref llp/0005-runtime-loop-tools.rfc.md §A build changes the project it was read from
// A start can compile, and a compile can write the app id, so the install decision comes after it.
describe(`${runSmokePhasesAsync.name} and a start that changed the project`, () => {
  it(`asks whether an install is needed only after the start phase has finished`, async () => {
    const order: string[] = [];
    await runSmokePhasesAsync(
      deps({
        ...startableDevServer(),
        ...nothingAttaches,
        startDevServer: async () => {
          order.push('start');
          return { ok: true, devServerUrl: 'http://127.0.0.1:8081', reason: null, started: true };
        },
        installNeededOnDevice: async () => {
          order.push('install-needed');
          return false;
        },
      }),
      options({ bootstrap: true })
    );

    expect(order).toEqual(['start', 'install-needed']);
  });
});
