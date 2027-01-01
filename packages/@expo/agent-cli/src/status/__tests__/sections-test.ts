import { lockInfo } from '../../devLock/__tests__/fakeLock';
import * as network from '../../followups/network';
import type { DevServerProbe } from '../../runtime/devServer';
import {
  applyEasFreshness,
  applyOpenUrls,
  buildDevServerStatus,
  buildExpoGoStatus,
  buildFreshnessStatus,
  buildLocalDeviceStatus,
  buildNextActionStatus,
  buildProjectStatus,
  effectivePlatformFreshness,
  resolveDefaultPlatform,
  type DevServerReadiness,
} from '../sections';
import type { DevServerStatus, FreshnessStatus, LocalDeviceStatus, PlatformBuild } from '../types';
import { mockPlatform } from '../../utils/__tests__/mockPlatform';
import { createProjectState } from '../../project/__tests__/projectStateFixture';
import type { ProjectState } from '../../project/types';

const projectRoot = '/project';

describe(buildProjectStatus, () => {
  it(`should report the package name, the SDK version and a CNG project`, () => {
    expect(buildProjectStatus(createProjectState({ hasWeb: false }), 'my-app')).toEqual({
      root: projectRoot,
      name: 'my-app',
      isExpoApp: true,
      dependenciesInstalled: true,
      sdkVersion: '54.0.0',
      native: 'cng',
      nativeDirs: { ios: false, android: false },
      usesDevClient: false,
      hasWeb: false,
    });
  });

  it(`should fall back to the directory name when the package has no name`, () => {
    expect(buildProjectStatus(createProjectState(), null).name).toBe('project');
  });

  it(`should report a checked-in native directory as a bare project`, () => {
    const status = buildProjectStatus(
      createProjectState({ nativeDirs: { ios: true, android: false } }),
      'my-app'
    );

    expect(status.native).toBe('bare');
    expect(status.nativeDirs).toEqual({ ios: true, android: false });
  });

  it(`should report the dev client and web dependencies`, () => {
    const status = buildProjectStatus(
      createProjectState({ usesDevClient: true, hasWeb: true }),
      'my-app'
    );

    expect(status.usesDevClient).toBe(true);
    expect(status.hasWeb).toBe(true);
  });

  it(`should report an unknown SDK version instead of failing`, () => {
    expect(
      buildProjectStatus(createProjectState({ sdkVersion: null }), 'my-app').sdkVersion
    ).toBeNull();
  });
});

describe(buildExpoGoStatus, () => {
  it(`should report a compatible project without reasons`, () => {
    expect(buildExpoGoStatus(createProjectState())).toEqual({
      compatible: true,
      ruledOut: false,
      reasonCount: 0,
    });
  });

  it(`should count the reasons a project cannot run in Expo Go`, () => {
    const state = createProjectState({
      expoGo: {
        compatible: false,
        reasons: [
          { kind: 'unbundled-native-module', packageName: 'react-native-fancy', detail: 'native' },
          { kind: 'config-plugin', packageName: 'expo-build-properties', detail: 'plugin' },
        ],
      },
    });

    // The count is the summary; the reasons themselves ride along in the report's `probe`.
    expect(buildExpoGoStatus(state)).toEqual({
      compatible: false,
      ruledOut: true,
      reasonCount: 2,
    });

    const bare = createProjectState({ nativeDirs: { ios: true, android: false } });
    expect(buildExpoGoStatus(bare)).toEqual({
      compatible: false,
      ruledOut: false,
      reasonCount: 1,
    });
  });
});

describe(buildFreshnessStatus, () => {
  /** The entry for one axis, which is what every assertion below is about. */
  function axis(status: FreshnessStatus, platform: 'ios' | 'android', backend: 'local' | 'eas') {
    return status.platforms.find(
      (entry) => entry.platform === platform && entry.backend === backend
    )!;
  }

  // @ref llp/0023-fingerprint-caching.rfc.md §The report says where the answer came from
  it(`should carry where the hash came from`, () => {
    const status = buildFreshnessStatus(
      createProjectState({
        fingerprint: {
          hash: 'abc123def4567890',
          source: 'cache',
          revalidatedAgainst: 7,
          keyKind: 'mtime+size',
          computedAt: '2026-08-27T09:00:00.000Z',
          ageMs: 240_000,
          cacheCaveats: ['the contents of node_modules'],
        },
      }),
      {}
    );

    expect(status.hashSource).toEqual({
      source: 'cache',
      revalidatedAgainst: 7,
      keyKind: 'mtime+size',
      computedAt: '2026-08-27T09:00:00.000Z',
      ageMs: 240_000,
      caveats: ['the contents of node_modules'],
    });
  });

  it(`should carry no caveats for a hash it measured`, () => {
    const status = buildFreshnessStatus(
      createProjectState({
        // A `computed` result carries no revalidation, and its caveats are about a cache that did
        // not answer — so they must not reach a report about a measurement.
        fingerprint: { hash: 'abc123def4567890', source: 'computed' },
      }),
      {}
    );

    expect(status.hashSource).toEqual({
      source: 'computed',
      revalidatedAgainst: null,
      keyKind: null,
      computedAt: null,
      ageMs: null,
      caveats: [],
    });
  });

  // @ref llp/0021-honest-reports.rfc.md §The rules — K7(d). Backend × platform.
  it(`should report one entry per backend per platform`, () => {
    const status = buildFreshnessStatus(createProjectState(), {});

    expect(status.platforms.map((entry) => `${entry.platform} ${entry.backend}`)).toEqual([
      'ios local',
      'ios eas',
      'android local',
      'android eas',
    ]);
  });

  // `unknown`, never `stale`: the whole finding is that "this machine has no record" was reported
  // as the answer to a question about EAS.
  it(`should report the eas axis as unasked until something asks`, () => {
    const status = buildFreshnessStatus(createProjectState(), {});

    expect(axis(status, 'ios', 'eas')).toMatchObject({
      state: 'unknown',
      detail: 'EAS was not asked',
      buildId: null,
      impact: null,
    });
  });

  it(`should report both platforms as unknown when there is no fingerprint`, () => {
    const state = createProjectState({
      fingerprint: { hash: null, error: 'fingerprint CLI not found' },
    });

    const status = buildFreshnessStatus(state, {});

    expect(status.hash).toBeNull();
    expect(status.error).toBe('fingerprint CLI not found');
    expect(status.platforms.map((platform) => platform.state)).toEqual([
      'unknown',
      'unknown',
      'unknown',
      'unknown',
    ]);
  });

  it(`should report a platform without a recorded build as stale`, () => {
    const status = buildFreshnessStatus(createProjectState(), {});

    expect(axis(status, 'ios', 'local')).toMatchObject({
      state: 'stale',
      detail: 'no recorded build',
      recordedHash: null,
    });
    expect(axis(status, 'android', 'local')).toMatchObject({
      state: 'stale',
      detail: 'no recorded build',
    });
    // Nothing to compare against is not a class. See llp/0011 §The classifier reads reasons.
    expect(axis(status, 'ios', 'local').impact).toMatchObject({
      class: null,
      reason: expect.stringContaining('no build is recorded for ios'),
    });
  });

  it(`should report a platform whose recorded build matches as fresh`, () => {
    const status = buildFreshnessStatus(createProjectState(), {
      ios: { hash: 'abc123def4567890', sources: null },
    });

    expect(axis(status, 'ios', 'local')).toMatchObject({
      platform: 'ios',
      backend: 'local' as const,
      buildId: null,
      buildProfile: null,
      state: 'fresh',
      detail: 'matches abc123de',
      recordedHash: 'abc123def4567890',
    });
    // Only the platform with a record can be proven fresh.
    expect(axis(status, 'android', 'local').state).toBe('stale');
  });

  it(`should report a platform whose recorded build differs as stale`, () => {
    const status = buildFreshnessStatus(createProjectState(), {
      android: { hash: '99999999deadbeef', sources: null },
    });

    const android = axis(status, 'android', 'local');
    expect(android.state).toBe('stale');
    expect(android.detail).toContain('99999999');
    expect(android.recordedHash).toBe('99999999deadbeef');
  });

  it(`should report the fingerprint hash it compared against`, () => {
    expect(buildFreshnessStatus(createProjectState(), {}).hash).toBe('abc123def4567890');
  });
});

// @ref llp/0021-honest-reports.rfc.md §The rules — K7(b). A development-simulator
// build whose fingerprint matches is the case the old report called "stale (no recorded build)".
describe(applyEasFreshness, () => {
  function easBuild(overrides: Partial<PlatformBuild> = {}): PlatformBuild {
    return {
      platform: 'ios',
      state: 'found',
      fingerprintHash: 'abc123def4567890',
      buildId: '21d7d434-6495-4e74-b8c7-68ecd0dff489',
      createdAt: '2026-08-19T17:37:12.674Z',
      buildProfile: 'simulator',
      buildUrl: 'https://expo.dev/artifacts/eas/x.tar.gz',
      source: 'eas',
      checkedAt: null,
      ageMs: null,
      reason: null,
      ...overrides,
    };
  }

  it(`should report a matching EAS build as fresh, and name it`, () => {
    const status = buildFreshnessStatus(createProjectState(), {});

    applyEasFreshness(status, { askedEas: true, platforms: [easBuild()] });

    const entry = status.platforms.find((one) => one.platform === 'ios' && one.backend === 'eas')!;
    expect(entry.state).toBe('fresh');
    expect(entry.buildId).toBe('21d7d434-6495-4e74-b8c7-68ecd0dff489');
    expect(entry.detail).toContain('simulator build');
    // The local axis is untouched: this machine still has no record, and that is also true.
    expect(
      status.platforms.find((one) => one.platform === 'ios' && one.backend === 'local')!.state
    ).toBe('stale');
  });

  it(`should report an EAS that has no such build as stale on that axis`, () => {
    const status = buildFreshnessStatus(createProjectState(), {});

    applyEasFreshness(status, {
      askedEas: true,
      platforms: [easBuild({ state: 'none', buildId: null, buildProfile: null })],
    });

    expect(
      status.platforms.find((one) => one.platform === 'ios' && one.backend === 'eas')
    ).toMatchObject({ state: 'stale', detail: expect.stringContaining('no finished build') });
  });

  it(`should say how old a remembered none is`, () => {
    const status = buildFreshnessStatus(createProjectState(), {});

    applyEasFreshness(status, {
      askedEas: true,
      platforms: [
        easBuild({
          state: 'none',
          buildId: null,
          buildProfile: null,
          source: 'cache',
          checkedAt: '2026-08-27T10:00:00.000Z',
          ageMs: 2 * 60 * 1000,
        }),
      ],
    });

    expect(
      status.platforms.find((one) => one.platform === 'ios' && one.backend === 'eas')
    ).toMatchObject({
      state: 'stale',
      detail: 'EAS had no finished build for this fingerprint 2m ago',
    });
  });

  it(`should keep the reason of a lookup that could not answer`, () => {
    const status = buildFreshnessStatus(createProjectState(), {});

    applyEasFreshness(status, {
      askedEas: true,
      platforms: [easBuild({ state: 'unknown', buildId: null, reason: 'not signed in' })],
    });

    expect(
      status.platforms.find((one) => one.platform === 'ios' && one.backend === 'eas')
    ).toMatchObject({ state: 'unknown', detail: 'not signed in' });
  });

  it(`should leave an axis a --build comparison already claimed`, () => {
    const status = buildFreshnessStatus(createProjectState(), {});
    const entry = status.platforms.find((one) => one.platform === 'ios' && one.backend === 'eas')!;
    entry.impact = {
      class: 'js-only',
      fingerprintChanged: false,
      reason: 'the named build matches',
      changedCount: null,
      changedSources: null,
    };
    entry.state = 'fresh';
    entry.detail = 'matches EAS build abc123';

    applyEasFreshness(status, {
      askedEas: true,
      platforms: [easBuild({ state: 'none', buildId: null })],
    });

    expect(entry.detail).toBe('matches EAS build abc123');
  });
});

describe(effectivePlatformFreshness, () => {
  it(`should answer with the freshest axis, whichever it is`, () => {
    const status = buildFreshnessStatus(createProjectState(), {});
    applyEasFreshness(status, {
      askedEas: true,
      platforms: [
        {
          platform: 'ios',
          state: 'found',
          fingerprintHash: 'abc123def4567890',
          buildId: 'build-1',
          createdAt: null,
          buildProfile: 'simulator',
          buildUrl: null,
          source: 'eas',
          checkedAt: null,
          ageMs: null,
          reason: null,
        },
      ],
    });

    // Local says stale, EAS says fresh: a finished build that matches answers "does this need a
    // native build" whichever place the build is (K7(b)).
    expect(effectivePlatformFreshness(status, 'ios')).toMatchObject({
      backend: 'eas',
      state: 'fresh',
    });
    expect(effectivePlatformFreshness(status, 'android')).toMatchObject({
      backend: 'local',
      state: 'stale',
    });
  });

  it(`should answer null for a platform nothing reported`, () => {
    expect(effectivePlatformFreshness(null, 'ios')).toBeNull();
  });
});

describe(buildDevServerStatus, () => {
  const url = 'http://127.0.0.1:8081';
  const readiness: DevServerReadiness = {
    source: 'default',
    ready: true,
    projectRootMatched: true,
  };

  it(`should report a reachable dev server and the apps connected to it`, () => {
    const probe = { reachable: true, targets: [{ id: '1' }, { id: '2' }] } as DevServerProbe;

    expect(buildDevServerStatus(url, probe, readiness)).toEqual({
      url,
      running: true,
      appsConnected: 2,
      appsListed: 2,
      appsStale: 0,
      source: 'default',
      ready: true,
      projectRootMatched: true,
      hostType: null,
      tunnelUrl: null,
      openUrls: [],
    });
  });

  // A tunnel the dev server that answered did not confirm is not its tunnel.
  it(`should not report a tunnel that no lock or manifest confirmed`, () => {
    const probe: DevServerProbe = { reachable: true, targets: [] };
    const reach = {
      advertised: {
        url: 'https://old-run.on.expo.app',
        host: 'old-run.on.expo.app',
        hostType: 'tunnel' as const,
      },
      running: false,
      reason: null,
      tunnelUnconfirmed: true as const,
    };

    expect(buildDevServerStatus(url, probe, readiness, undefined, reach)).toMatchObject({
      hostType: 'tunnel',
      tunnelUrl: null,
    });
  });

  it(`should report a dev server without a connected app`, () => {
    const probe: DevServerProbe = { reachable: true, targets: [] };

    expect(buildDevServerStatus(url, probe, readiness)).toEqual({
      url,
      running: true,
      appsConnected: 0,
      appsListed: 0,
      appsStale: 0,
      source: 'default',
      ready: true,
      projectRootMatched: true,
      hostType: null,
      tunnelUrl: null,
      openUrls: [],
    });
  });

  it(`should report an unreachable dev server with its reason`, () => {
    const probe: DevServerProbe = { reachable: false, targets: [], reason: 'fetch failed' };

    expect(
      buildDevServerStatus(url, probe, {
        source: 'default',
        ready: null,
        projectRootMatched: null,
      })
    ).toEqual({
      url,
      running: false,
      appsConnected: 0,
      appsListed: 0,
      appsStale: 0,
      source: 'default',
      ready: null,
      projectRootMatched: null,
      hostType: null,
      tunnelUrl: null,
      openUrls: [],
      reason: 'fetch failed',
    });
  });

  // The step that answered is part of the report: `flag` and `lock` name a dev server on purpose,
  // `scan` only found one that answered (llp/0010 §Registry rules is about names; this is about
  // how much a discovered URL proves).
  it(`should carry the discovery step through`, () => {
    const probe: DevServerProbe = { reachable: true, targets: [] };

    expect(
      buildDevServerStatus(url, probe, { source: 'scan', ready: false, projectRootMatched: false })
    ).toMatchObject({ source: 'scan', ready: false, projectRootMatched: false });
  });
});

describe(buildNextActionStatus, () => {
  it(`should report the Expo Go rule and the command that runs it`, () => {
    const next = buildNextActionStatus(createProjectState(), {}, 'ios', null);

    expect(next.command).toBe('npx @expo/agent-cli dev --ios');
    expect(next.rule).toBe('expo-go');
    expect(next.target).toBe('expo-go');
    expect(next.steps[0]!.argv).toEqual(['expo', 'start', '--go']);
  });

  it(`should report the whole plan of a project that needs a build`, () => {
    const state = createProjectState({
      usesDevClient: true,
      expoGo: { compatible: false, reasons: [] },
    });

    const next = buildNextActionStatus(state, {}, 'android', null);

    expect(next.rule).toBe('dev-client-stale');
    expect(next.steps.map((step) => step.argv.join(' '))).toEqual([
      'expo prebuild --platform android',
      'expo run:android --no-bundler',
      'expo start --dev-client',
    ]);
  });

  it(`should report the fresh rule when the recorded build matches`, () => {
    const state = createProjectState({
      usesDevClient: true,
      expoGo: { compatible: false, reasons: [] },
    });

    const next = buildNextActionStatus(
      state,
      { ios: { hash: 'abc123def4567890', sources: null } },
      'ios',
      null
    );

    expect(next.rule).toBe('dev-client-fresh');
    expect(next.steps).toHaveLength(1);
  });

  it(`should target the platform it is given`, () => {
    const next = buildNextActionStatus(createProjectState({ hasWeb: true }), {}, 'web', null);

    expect(next.rule).toBe('web');
    expect(next.steps[0]!.argv).toEqual(['expo', 'start', '--web']);
  });

  // The report used to name a running dev server three lines above a `next` that said to start
  // one. Two lines of the same report contradicting each other is worse than either being wrong.
  describe('with a dev server already answering', () => {
    function devServerStatus(overrides: Partial<DevServerStatus> = {}): DevServerStatus {
      return {
        url: 'http://127.0.0.1:8099',
        running: true,
        appsConnected: 0,
        appsListed: 0,
        appsStale: 0,
        source: 'lock',
        ready: true,
        projectRootMatched: true,
        hostType: null,
        tunnelUrl: null,
        openUrls: [],
        ...overrides,
      };
    }

    /**
     * A booted iOS simulator.
     *
     * @ref llp/0005-runtime-loop-tools.rfc.md §Which platform is the caller's to say
     * Named by the cases that assert the gate's command line, because the platform in it comes
     * from the device this machine has — so a case that passed no device was asserting the *host's*
     * answer and failed on the Linux runner while passing on a Mac [observed — tier0-linux,
     * 2026-09-04]. That is the F58 mistake, made while fixing F58-class bugs: a fixture has to say
     * what it means.
     */
    const bootedIos = {
      state: 'present' as const,
      platform: 'ios',
      deviceId: 'SIM-1',
      name: 'iPhone 17 Pro',
      devices: [],
      reason: null,
    };

    // @ref llp/0009-smart-followups.rfc.md §Examples per command — friction run 5, F48-8. A wait
    // for an app to attach cannot succeed while nothing is opening one: `--require-app` polls the
    // debugger target list, and no command in this CLI puts an app in it except this one. The
    // honest next action is the one that changes the state the wait is waiting for.
    it(`should send a matched server with no app to the command that opens one`, () => {
      const next = buildNextActionStatus(createProjectState(), {}, 'ios', devServerStatus());

      expect(next.command).toBe('npx @expo/agent-cli navigate /');
      expect(next.why).toContain('no app is connected');
      // The project's own shape does not change because a server is up.
      expect(next.rule).toBe('expo-go');
      expect(next.steps).toEqual([]);
    });

    // Still the gate and not `runtime:errors`, which the follow-ups already name: the gate is the
    // only command that proves the bundle compiles, and `next` must not repeat a follow-up.
    it(`should send a matched server with an app to the gate too`, () => {
      const next = buildNextActionStatus(
        createProjectState(),
        {},
        'ios',
        devServerStatus({ appsConnected: 1 }),
        bootedIos
      );

      expect(next.command).toBe('npx @expo/agent-cli smoke --ios');
      expect(next.why).toContain('app connected');
    });

    // @ref llp/0005-runtime-loop-tools.rfc.md §Which platform is the caller's to say
    //
    // The gate requires a platform now, so a bare `smoke` here would be a `next` line that exits 1
    // — and `next` is read as "run this" [found by the tier-0 evals, 2026-09-04]. The platform is
    // taken from the device this machine actually has booted, which is the same fact the gate would
    // otherwise have to go looking for: an Android emulator gets `--android` on a Mac.
    it(`names the platform of the device this machine has, not the host's`, () => {
      const next = buildNextActionStatus(
        createProjectState(),
        {},
        'ios',
        devServerStatus({ appsConnected: 1 }),
        {
          state: 'present',
          platform: 'android',
          deviceId: 'emulator-5554',
          name: 'tuft-pixel',
          devices: [],
          reason: null,
        }
      );

      expect(next.command).toBe('npx @expo/agent-cli smoke --android');
    });

    // And with no device booted it falls back to the project's own answer, which is the same one
    // this report's `dev` plan prints — so two lines of one report cannot name two platforms
    // (@ref ../sections §resolveDefaultPlatform).
    it(`falls back to the platform the rest of the report already names`, () => {
      const next = buildNextActionStatus(
        createProjectState(),
        {},
        'ios',
        devServerStatus({ appsConnected: 1 }),
        {
          state: 'absent',
          platform: null,
          deviceId: null,
          name: null,
          devices: [],
          reason: 'none',
        }
      );

      expect(next.command).toBe(
        `npx @expo/agent-cli smoke --${process.platform === 'darwin' ? 'ios' : 'android'}`
      );
    });

    // Undecidable is not a mismatch: a dev server that named no project root is still the only one
    // there is, and starting a second would collide with it.
    it(`should still verify when the match could not be decided`, () => {
      const next = buildNextActionStatus(
        createProjectState(),
        {},
        'ios',
        // With an app attached, so this isolates the match decision from the app-count branch.
        devServerStatus({ projectRootMatched: null, appsConnected: 1 }),
        bootedIos
      );

      expect(next.command).toBe('npx @expo/agent-cli smoke --ios');
    });

    it(`should keep the plan for another project's dev server`, () => {
      const next = buildNextActionStatus(
        createProjectState(),
        {},
        'ios',
        devServerStatus({ projectRootMatched: false, appsConnected: 1 })
      );

      expect(next.command).toBe('npx @expo/agent-cli dev --ios');
      expect(next.why).toBeNull();
      expect(next.steps[0]!.argv).toEqual(['expo', 'start', '--go']);
    });

    // @ref llp/0009-smart-followups.rfc.md §Device-aware ladders
    //
    // `@expo/agent-cli navigate /` drives a **local** simulator or an attached device. A dogfood session
    // drove Expo Go on a *cloud* simulator through a tunnel, from a machine with neither, and this
    // line told it to run `navigate` for two hours [observed — 2026-08-24].
    describe('with no local device to open the app on', () => {
      const absent: LocalDeviceStatus = {
        state: 'absent',
        platform: null,
        deviceId: null,
        name: null,
        devices: [],
        reason: 'no booted iOS simulator was found',
      };

      /** The `next` of a report whose links are filled in, as `statusAsync` does it. */
      const nextWithoutDevice = (
        state: ProjectState,
        devServer: DevServerStatus,
        scheme: string | null = null
      ) => {
        applyOpenUrls(devServer, state, scheme, null);
        return buildNextActionStatus(state, {}, 'ios', devServer, absent);
      };

      // `clearMocks` empties the calls but keeps the implementation, and this host's real LAN
      // address must not leak into the next test.
      afterEach(() => vi.restoreAllMocks());

      it(`names the tunnel URL instead of a command that needs a device`, () => {
        const next = nextWithoutDevice(
          createProjectState(),
          devServerStatus({ hostType: 'tunnel', tunnelUrl: 'http://abc.boltexpo.dev' })
        );

        expect(next.command).toBe('exp://abc.boltexpo.dev');
        expect(next.why).toContain('no booted simulator or attached device');
        expect(next.why).toContain('tunnel host');
      });

      it(`names this host's LAN URL when the run has no tunnel`, () => {
        vi.spyOn(network, 'resolveLanHost').mockReturnValue('192.168.1.233');

        const next = nextWithoutDevice(createProjectState(), devServerStatus());

        expect(next.command).toBe('exp://192.168.1.233:8099');
        expect(next.why).toContain('local network');
      });

      // No LAN address, so there is no URL this report can vouch for — and the command that can
      // work one out needs no device either.
      it(`falls back to the mode that resolves a URL without a device`, () => {
        vi.spyOn(network, 'resolveLanHost').mockReturnValue(null);

        const next = nextWithoutDevice(createProjectState(), devServerStatus());

        expect(next.command).toBe('npx @expo/agent-cli navigate / --print-url');
      });

      // @ref llp/0005-runtime-loop-tools.rfc.md §Pointing an app at this dev server
      // `exp://` is the Expo Go form only. A development build opens its own scheme, and the URL
      // that points it at a dev server is the dev launcher's own shape.
      it(`names the app's own scheme for a development build`, () => {
        const next = nextWithoutDevice(
          createProjectState({ usesDevClient: true }),
          devServerStatus({ hostType: 'tunnel', tunnelUrl: 'http://abc.boltexpo.dev' }),
          'myapp'
        );

        expect(next.command).toBe('myapp://?__expo_url=https%3A%2F%2Fabc.boltexpo.dev');
        expect(next.why).toContain('development build');
      });

      // A project whose scheme cannot be read statically — a dynamic `app.config.js` — has no
      // development-build URL this report can name, and the command that can be given `--scheme` is
      // the honest answer.
      it(`hands a development build with no readable scheme to the print-url command`, () => {
        const next = nextWithoutDevice(
          createProjectState({ usesDevClient: true }),
          devServerStatus({ hostType: 'tunnel', tunnelUrl: 'http://abc.boltexpo.dev' })
        );

        expect(next.command).toBe('npx @expo/agent-cli navigate / --print-url');
      });

      // Two applications could be meant, and one line cannot carry a labelled pair.
      it(`names the command that prints both when nothing established which app is running`, () => {
        const next = nextWithoutDevice(
          createProjectState({ nativeDirs: { ios: true, android: false } }),
          devServerStatus({ hostType: 'tunnel', tunnelUrl: 'http://abc.boltexpo.dev' }),
          'myapp'
        );

        expect(next.command).toBe('npx @expo/agent-cli navigate / --print-url');
        expect(next.why).toContain('nothing established');
      });

      // The rule that keeps this from breaking a working machine: a probe that could not run
      // establishes nothing, so the ladder is left exactly as it was.
      it(`keeps navigate when the probe could not establish anything`, () => {
        const next = buildNextActionStatus(createProjectState(), {}, 'ios', devServerStatus(), {
          ...absent,
          state: 'unknown',
        });

        expect(next.command).toBe('npx @expo/agent-cli navigate /');
      });

      it(`keeps navigate when a device is there`, () => {
        const next = buildNextActionStatus(createProjectState(), {}, 'ios', devServerStatus(), {
          state: 'present',
          platform: 'ios',
          deviceId: 'SIM-1',
          name: 'iPhone 17',
          devices: [{ platform: 'ios', deviceId: 'SIM-1', name: 'iPhone 17' }],
          reason: null,
        });

        expect(next.command).toBe('npx @expo/agent-cli navigate /');
      });
    });

    it(`should keep the plan when nothing answered`, () => {
      const next = buildNextActionStatus(
        createProjectState(),
        {},
        'ios',
        devServerStatus({ running: false, ready: null })
      );

      expect(next.command).toBe('npx @expo/agent-cli dev --ios');
      expect(next.why).toBeNull();
    });
  });
});

describe(resolveDefaultPlatform, () => {
  it(`should let a single checked-in native directory decide`, () => {
    expect(
      resolveDefaultPlatform(createProjectState({ nativeDirs: { ios: false, android: true } }))
    ).toBe('android');
    expect(
      resolveDefaultPlatform(createProjectState({ nativeDirs: { ios: true, android: false } }))
    ).toBe('ios');
  });

  it(`should target iOS on macOS when the project has no native directories`, () => {
    mockPlatform('darwin');

    expect(resolveDefaultPlatform(createProjectState())).toBe('ios');
  });

  it(`should target Android on a host that cannot build for iOS`, () => {
    mockPlatform('linux');

    expect(resolveDefaultPlatform(createProjectState())).toBe('android');
  });
});

describe(buildLocalDeviceStatus, () => {
  it(`names the device that was found`, () => {
    expect(
      buildLocalDeviceStatus({
        state: 'present',
        device: { backend: 'local-ios', platform: 'ios', deviceId: 'SIM-1', name: 'iPhone 17' },
        devices: [{ backend: 'local-ios', platform: 'ios', deviceId: 'SIM-1', name: 'iPhone 17' }],
        reason: null,
      })
    ).toEqual({
      state: 'present',
      platform: 'ios',
      deviceId: 'SIM-1',
      name: 'iPhone 17',
      devices: [{ platform: 'ios', deviceId: 'SIM-1', name: 'iPhone 17' }],
      reason: null,
    });
  });

  it(`carries the reason of a machine with none`, () => {
    expect(
      buildLocalDeviceStatus({
        state: 'absent',
        device: null,
        devices: [],
        reason: 'no booted iOS simulator',
      })
    ).toEqual({
      state: 'absent',
      platform: null,
      deviceId: null,
      name: null,
      devices: [],
      reason: 'no booted iOS simulator',
    });
  });

  // F106 — every device, not only the first. See `readLocalDeviceProbe`'s own test for the live run
  // this comes from: on macOS iOS is probed first, so an emulator holding the only connected app was
  // absent from the report while the simulator beside it was named.
  it(`lists every device the machine has (F106)`, () => {
    const status = buildLocalDeviceStatus({
      state: 'present',
      device: { backend: 'local-ios', platform: 'ios', deviceId: 'SIM-1', name: 'iPhone 17' },
      devices: [
        { backend: 'local-ios', platform: 'ios', deviceId: 'SIM-1', name: 'iPhone 17' },
        {
          backend: 'local-android',
          platform: 'android',
          deviceId: 'emulator-5554',
          name: 'sdk_gphone64_arm64',
        },
      ],
      reason: null,
    });

    expect(status.devices).toEqual([
      { platform: 'ios', deviceId: 'SIM-1', name: 'iPhone 17' },
      { platform: 'android', deviceId: 'emulator-5554', name: 'sdk_gphone64_arm64' },
    ]);
    // The singular fields are unchanged, because every ladder in the report branches on them.
    expect(status.deviceId).toBe('SIM-1');
  });
});

// @ref llp/0005-runtime-loop-tools.rfc.md §Cloud simulator
describe('buildNextActionStatus with a cloud session on record', () => {
  const devServer = {
    running: true,
    url: 'http://127.0.0.1:8081',
    source: 'lock',
    projectRootMatched: true,
    appsConnected: 0,
    tunnelUrl: 'https://abc.ngrok.app',
    openUrls: [],
    reason: null,
  } as never;

  const absentDevice = {
    state: 'absent',
    platform: null,
    deviceId: null,
    name: null,
    reason: 'none',
  } as never;

  /** The project shape the next-action rules read, from this file's own builder. */
  const state = createProjectState();

  // A session is a device this CLI can drive, so it outranks every URL below it: those are things
  // a person has to open somewhere else.
  // The platform is the recorded session's, as in the gate below (N2-26).
  it.each(['ios', 'android'] as const)(
    `names the command that acts on the %s session, rather than a URL for somebody to open`,
    (platform) => {
      const next = buildNextActionStatus(
        state,
        {} as never,
        platform,
        devServer,
        absentDevice,
        platform
      );

      expect(next.command).toBe(`npx @expo/agent-cli navigate / --${platform} --eas`);
      expect(next.why).toContain('EAS Simulator session');
    }
  );

  it(`falls back to the URL to open elsewhere when there is no session`, () => {
    const next = buildNextActionStatus(state, {} as never, 'ios', devServer, absentDevice, null);

    expect(next.command).not.toContain('--eas');
  });

  // @ref llp/0021-honest-reports.rfc.md §The rules — K7(a).
  // With a cloud app connected, this section answered `@expo/agent-cli smoke` — a command that looks for a
  // simulator on this machine, on a run whose device is in the cloud.
  it(`keeps the gate on the cloud when the app that is connected is there`, () => {
    const withApp = { ...(devServer as object), appsConnected: 1 } as never;

    const next = buildNextActionStatus(state, {} as never, 'ios', withApp, absentDevice, 'ios');

    expect(next.command).toBe('npx @expo/agent-cli smoke --ios --eas');
    expect(next.why).toContain('EAS Simulator session');
    // Status makes no session call, and smoke starts (and bills) a session only when it can install an app.
    expect(next.why).toMatch(
      /on record \(not checked\).*Expo Go or a finished simulator build.*dev --ios --eas/
    );
  });

  it(`names the platform of an Android session in the gate`, () => {
    const withApp = { ...(devServer as object), appsConnected: 1 } as never;

    const next = buildNextActionStatus(
      state,
      {} as never,
      'android',
      withApp,
      absentDevice,
      'android'
    );

    expect(next.command).toBe('npx @expo/agent-cli smoke --android --eas');
    expect(next.why).toMatch(
      /on record \(not checked\).*Expo Go or a finished simulator build.*dev --android --eas/
    );
  });

  // `status --ios` in a worktree with only an Android session: the session is the one device this
  // worktree may drive, so the step names its platform, not the report's.
  it.each([
    [0, 'npx @expo/agent-cli navigate / --android --eas'],
    [1, 'npx @expo/agent-cli smoke --android --eas'],
  ])(
    `names the session's platform, not the report's, with %i apps connected`,
    (appsConnected, command) => {
      const next = buildNextActionStatus(
        state,
        {} as never,
        'ios',
        { ...(devServer as object), appsConnected } as never,
        absentDevice,
        'android'
      );

      expect(next.command).toBe(command);
    }
  );

  it(`keeps the plain gate when the app is on this machine`, () => {
    const withApp = { ...(devServer as object), appsConnected: 1 } as never;
    const presentDevice = {
      state: 'present',
      platform: 'ios',
      deviceId: 'SIM-1',
      name: 'iPhone 17',
      reason: null,
    } as never;

    const next = buildNextActionStatus(state, {} as never, 'ios', withApp, presentDevice, 'ios');

    expect(next.command).toBe('npx @expo/agent-cli smoke --ios');
  });

  // A probe that could not run is not evidence of a local device, and the caller has *told* this
  // project where its device is. `navigate /` on that machine opens nothing.
  it(`names the cloud when the device probe could not answer`, () => {
    const unknownDevice = {
      state: 'unknown',
      platform: null,
      deviceId: null,
      name: null,
      reason: 'no platform tool answered',
    } as never;

    const next = buildNextActionStatus(state, {} as never, 'ios', devServer, unknownDevice, 'ios');

    expect(next.command).toBe('npx @expo/agent-cli navigate / --ios --eas');
    expect(next.why).toContain('could not answer');
  });

  // Without a session there is nothing in the cloud to name, so an unanswered probe keeps the old
  // rung: this CLI has not been shown that there is no device here.
  it(`leaves the local rung alone when nothing named a cloud session`, () => {
    const unknownDevice = {
      state: 'unknown',
      platform: null,
      deviceId: null,
      name: null,
      reason: 'no platform tool answered',
    } as never;

    const next = buildNextActionStatus(state, {} as never, 'ios', devServer, unknownDevice, null);

    expect(next.command).toBe('npx @expo/agent-cli navigate /');
  });
});

// @ref llp/0021-honest-reports.rfc.md §The rules — K7(c).
describe(applyOpenUrls, () => {
  const tunnelled: DevServerStatus = {
    url: 'http://127.0.0.1:8081',
    running: true,
    appsConnected: 0,
    appsListed: 0,
    appsStale: 0,
    source: 'lock',
    ready: true,
    projectRootMatched: true,
    hostType: 'tunnel',
    tunnelUrl: 'https://x8fj2.on.expo.app',
    openUrls: [],
  };

  it(`builds the encoded launcher URL of a development build over the tunnel`, () => {
    const devServer = { ...tunnelled };

    applyOpenUrls(devServer, createProjectState({ usesDevClient: true }), 'exp+sampleapp', null);

    expect(devServer.openUrls).toEqual([
      {
        target: 'dev-build',
        label: 'development build',
        // https inside the parameter, because a tunnel terminates TLS — the same string
        // `UrlCreator.constructDevClientUrl` builds.
        url: 'exp+sampleapp://?__expo_url=https%3A%2F%2Fx8fj2.on.expo.app',
      },
    ]);
  });

  // @ref llp/0004-smart-start-and-project-state.rfc.md §Dependencies not installed
  it.each([
    { usesDevClient: true, go: false, targets: ['dev-build'] },
    { usesDevClient: null, go: false, targets: [] },
    { usesDevClient: false, go: false, targets: [] },
    { usesDevClient: null, go: true, targets: ['expo-go'] },
  ])(
    `links $targets with dev client $usesDevClient and --go $go while a package is missing`,
    ({ usesDevClient, go, targets }) => {
      const devServer = { ...tunnelled };
      const missing = {
        ...createProjectState(),
        app: 'dependencies-not-installed' as const,
        usesDevClient,
        expoGo: null,
        fingerprint: null,
        versionMismatches: null,
      };

      applyOpenUrls(devServer, missing, 'exp+sampleapp', lockInfo({ port: 8081, expoGo: go }));

      expect(devServer.openUrls.map((link) => link.target)).toEqual(targets);
    }
  );

  // @ref llp/0004-smart-start-and-project-state.rfc.md §Status — a tunnel the log names
  // and the dev server did not confirm: no link at all, not one built on the LAN address.
  it(`builds no link for a tunnel nobody confirmed`, () => {
    const devServer = { ...tunnelled, tunnelUrl: null };

    applyOpenUrls(devServer, createProjectState({ usesDevClient: true }), 'exp+sampleapp', null);

    expect(devServer.openUrls).toEqual([]);
  });

  it(`builds the Expo Go link only for the server that the lock says started with --go`, () => {
    const targetsFor = (port: number) => {
      const devServer = { ...tunnelled };
      applyOpenUrls(
        devServer,
        createProjectState({ usesDevClient: true }),
        'exp+sampleapp',
        lockInfo({ port, expoGo: true })
      );
      return devServer.openUrls.map((entry) => entry.target);
    };

    expect(targetsFor(8081)).toEqual(['expo-go']);
    expect(targetsFor(8082)).toEqual(['dev-build']);
  });

  it(`leaves a dev server that is not running alone`, () => {
    const devServer = { ...tunnelled, running: false };

    applyOpenUrls(devServer, createProjectState(), 'exp+app', null);

    expect(devServer.openUrls).toEqual([]);
  });
});
