// @ref llp/0009-smart-followups.rfc.md §Examples per command — the smoke gate.
// The rule: never suggest re-running `smoke` for a state a re-run cannot change.

import { shellWord } from '../../utils/shellLine';
import { buildSmokeFollowUps, type SmokeFollowUpInput } from '../smoke';
import { unknownCover, type ScreenCover } from '../../runtime/interact/screenCover';
import { MAX_FOLLOWUPS } from '../types';

function input(overrides: Partial<SmokeFollowUpInput> = {}): SmokeFollowUpInput {
  return {
    argv: ['--ios'],
    outcome: 'passed',
    devServerFound: true,
    bootstrap: true,
    foreignDevServer: false,
    bundle: { outcome: 'ok', error: null },
    appsConnected: 1,
    runtimeSupported: true,
    coveredBy: unknownCover('this run did not look'),
    failing: 0,
    screenshotTaken: true,
    screenshotPath: '/project/.expo/agent-cli/smoke.png',
    route: null,
    platform: 'ios',
    cloud: false,
    reloadDisposition: 'reloaded',
    appMismatch: null,
    appMismatchKind: null,
    expoGoPlace: undefined,
    buildAttempted: false,
    serverStopped: false,
    deviceReleased: false,
    sessionEnded: false,
    port: null,
    savedDevArgs: [],
    ...overrides,
  };
}

function commands(overrides: Partial<SmokeFollowUpInput> = {}): string[] {
  return buildSmokeFollowUps(input(overrides)).map((followup) =>
    followup.command.replaceAll('npx @expo/agent-cli ', '')
  );
}

function whys(overrides: Partial<SmokeFollowUpInput>): string {
  return buildSmokeFollowUps(input(overrides))
    .map((followup) => followup.why)
    .join(' ');
}

const shot = 'open /project/.expo/agent-cli/smoke.png';
const failed = { failing: 1, outcome: 'failed' as const };
const behind = (kind: ScreenCover['kind'], command: string | null) => ({
  outcome: 'inconclusive' as const,
  coveredBy: { ...unknownCover('something is in front', command), kind },
});
const notShown = {
  outcome: 'inconclusive' as const,
  notShown: { shown: false, screen: '/', reason: 'x', error: null },
};
const easEnded = { cloud: true, sessionEnded: true };
const noApp = { appsConnected: 0, outcome: 'inconclusive' as const };
const mismatch = (appMismatchKind: SmokeFollowUpInput['appMismatchKind']) => ({
  outcome: 'inconclusive' as const,
  appMismatch: 'x',
  appMismatchKind,
});

describe(buildSmokeFollowUps, () => {
  it(`stays within the budget, and gives every follow-up an id, a command and a reason`, () => {
    for (const overrides of [
      {},
      { devServerFound: false },
      { bundle: { outcome: 'broken' as const, error: null } },
      noApp,
      { runtimeSupported: false },
      { failing: 2, outcome: 'failed' as const },
    ]) {
      const followups = buildSmokeFollowUps(input(overrides));
      expect(followups.length).toBeLessThanOrEqual(MAX_FOLLOWUPS);
      for (const followup of followups) {
        expect(followup.id).toMatch(/\S/);
        expect(followup.command).toMatch(/\S/);
        expect(followup.why).toMatch(/\S/);
      }
    }
  });

  it.each<[string, Partial<SmokeFollowUpInput>]>([
    ['a pass', {}],
    ['a failure', failed],
    ['another screen', notShown],
  ])('opens a picture with a space in its path after %s', (_name, overrides) => {
    const screenshotPath = '/my project/smoke.png';
    expect(commands({ ...overrides, screenshotPath })).toContain(
      `open ${shellWord(screenshotPath)}`
    );
  });

  it.each<[string, Partial<SmokeFollowUpInput>, string[]]>([
    // A pass is not proof that the code is right, so typecheck leads.
    ['a pass', {}, ['typecheck', shot]],
    [
      'a pass with no picture',
      { screenshotTaken: false, screenshotPath: null },
      ['typecheck', 'runtime:errors --ios --duration 10s --fail-on-error'],
    ],
    ['no dev server', { devServerFound: false }, ['dev --ios --detach --wait-ready']],
    [
      'no dev server on an attach-only run, which the bootstrapping run answers',
      { devServerFound: false, bootstrap: false, route: '/notes' },
      ['dev --ios --detach --wait-ready', 'smoke --ios --route /notes'],
    ],
    ["another project's dev server", { foreignDevServer: true }, ['status --json']],
    [
      'a broken bundle',
      {
        bundle: { outcome: 'broken', error: null },
        outcome: 'failed',
        route: '/notes',
        argv: ['--ios', '--route', '/notes'],
      },
      ['typecheck', 'smoke --ios --route /notes'],
    ],
    [
      'no app',
      { ...noApp, platform: 'android', port: '8092' },
      ['navigate / --android', 'smoke --android --port 8092'],
    ],
    [
      'no app after the run stopped its dev server and released its device',
      { ...noApp, platform: 'android', serverStopped: true, deviceReleased: true, port: '8092' },
      [
        'dev --android --detach --wait-ready --port 8092',
        'navigate / --android',
        'smoke --android --port 8092',
      ],
    ],
    [
      'no runtime answer after the run stopped its dev server and released its device',
      {
        runtimeSupported: null,
        outcome: 'inconclusive',
        platform: 'android',
        serverStopped: true,
        deviceReleased: true,
        port: '8092',
      },
      [
        'dev --android --detach --wait-ready --port 8092',
        'navigate / --android',
        'smoke --android --port 8092',
      ],
    ],
    [
      'no app after the run stopped its dev server and kept its device',
      { ...noApp, serverStopped: true },
      ['dev --ios --detach --wait-ready', 'navigate / --ios', 'smoke --ios'],
    ],
    [
      'no app after the run parked its simulator beside a reused dev server',
      { ...noApp, deviceReleased: true, port: '8092' },
      [
        'dev:stop && dev --ios --detach --wait-ready --port 8092 --local',
        'navigate / --ios',
        'smoke --ios --port 8092',
      ],
    ],
    [
      'no app after the run released its emulator beside a reused dev server',
      { ...noApp, platform: 'android', deviceReleased: true, port: '8092' },
      [
        'dev:stop && dev --android --detach --wait-ready --port 8092 --local',
        'navigate / --android',
        'smoke --android --port 8092',
      ],
    ],
    [
      'a pass that released its device beside a reused dev server',
      { platform: 'android', deviceReleased: true, port: '8091' },
      ['dev:stop && dev --android --detach --wait-ready --port 8091 --local', 'typecheck', shot],
    ],
    [
      'a failure that released its device beside a reused dev server',
      { ...failed, deviceReleased: true, port: '8091' },
      [
        'dev:stop && dev --ios --detach --wait-ready --port 8091 --local',
        'runtime:errors --ios --duration 5s --json',
        shot,
      ],
    ],
    [
      'a pass that stopped its own dev server',
      { serverStopped: true, deviceReleased: true },
      ['typecheck', shot],
    ],
    [
      'an app that is not in front',
      { ...behind('app-not-active', 'read'), route: '/notes?tab=a' },
      [
        'read',
        `navigate ${shellWord('/notes?tab=a')} --ios`,
        `smoke --ios --route ${shellWord('/notes?tab=a')}`,
      ],
    ],
    [
      'LogBox in front of an app on a port that the caller named',
      { ...behind('error-overlay', null), port: '8091' },
      ['runtime:errors --ios --port 8091 --fail-on-error', 'smoke --ios --port 8091'],
    ],
    // The commands that read the app need a session, so the command that starts one is first.
    [
      'a dialog after the run ended its EAS session',
      { ...behind('native-dialog', 'read'), ...easEnded },
      ['dev --ios --eas --detach --wait-ready', 'navigate / --ios --eas', 'read'],
    ],
    [
      'another screen after the run ended its EAS session',
      { ...notShown, ...easEnded, route: '/notes' },
      [
        'dev --ios --eas --detach --wait-ready',
        'navigate /notes --ios --eas',
        'smoke --ios --route /notes --eas',
      ],
    ],
    [
      'errors after the run ended its EAS session',
      { ...failed, ...easEnded },
      ['dev --ios --eas --detach --wait-ready', 'runtime:errors --ios --duration 5s --json', shot],
    ],
    [
      'a pass with no picture that ended its EAS session',
      { ...easEnded, screenshotTaken: false, screenshotPath: null },
      ['typecheck'],
    ],
    // @ref llp/0005-runtime-loop-tools.rfc.md §Android. A runtime with no debugger never changes, so no re-run.
    [
      'a runtime with no debugger, which the other platform answers',
      { runtimeSupported: false, outcome: 'inconclusive', platform: 'android' },
      ['runtime:errors --android --duration 5s', 'smoke --ios'],
    ],
    [
      'an iOS runtime with no debugger, which the other platform answers',
      { runtimeSupported: false, outcome: 'inconclusive', platform: 'ios' },
      ['runtime:errors --ios --duration 5s', 'smoke --android'],
    ],
    // On EAS the other platform is another session, which this run was never told about.
    [
      'a runtime with no debugger on EAS',
      { runtimeSupported: false, cloud: true, platform: 'android' },
      ['runtime:errors --android --duration 5s'],
    ],
    // @ref llp/0005-runtime-loop-tools.rfc.md §Cloud simulator
    [
      'no app on EAS',
      { appsConnected: 0, cloud: true },
      ['navigate / --ios --eas', 'smoke --ios --eas'],
    ],
    [
      'an inconclusive run on EAS',
      { outcome: 'inconclusive', screenshotTaken: false, screenshotPath: null, cloud: true },
      ['typecheck', 'smoke --ios --eas'],
    ],
    // @ref llp/0005-runtime-loop-tools.rfc.md §What proves a reload. A reload leads only when the run did not prove one.
    [
      'errors after a reload',
      { ...failed, reloadDisposition: 'reloaded' },
      ['runtime:errors --ios --duration 5s --json', shot],
    ],
    [
      'errors in an app the run opened',
      { ...failed, reloadDisposition: 'not-needed' },
      ['runtime:errors --ios --duration 5s --json', shot],
    ],
    [
      'errors after a declined reload',
      { ...failed, reloadDisposition: 'declined' },
      ['runtime:reload --ios', 'runtime:errors --ios --duration 5s --json', shot],
    ],
    [
      'errors after an unproved reload',
      { ...failed, reloadDisposition: 'unproved' },
      ['runtime:reload --ios', 'runtime:errors --ios --duration 5s --json', shot],
    ],
    // @ref llp/0005-runtime-loop-tools.rfc.md §Expo Go is only a target for a project that fits in it
    [
      'a project Expo Go cannot run',
      {
        ...mismatch('expo-go-incompatible'),
        expoGoPlace: 'bound-device',
        argv: ['--ios', '--route', '/a b', '--port', '8092'],
        port: '8092',
      },
      [
        "runtime:stop --ios --port 8092 --app-id host.exp.Exponent && runtime:stop --ios --port 8092 && smoke --ios --route '/a b' --port 8092",
        'status',
        shot,
      ],
    ],
    [
      'a project Expo Go cannot run, on Android on EAS',
      { ...mismatch('expo-go-incompatible'), platform: 'android', expoGoPlace: 'eas-session' },
      ['dev --android --eas --detach --wait-ready', 'status', shot],
    ],
    [
      'a project Expo Go cannot run, after this run released its device and stopped its server',
      {
        ...mismatch('expo-go-incompatible'),
        expoGoPlace: 'bound-device',
        deviceReleased: true,
        serverStopped: true,
      },
      ['dev --ios --local --detach --wait-ready', 'status', shot],
    ],
    [
      'a project Expo Go cannot run, on an unbound device after a local dev',
      {
        ...mismatch('expo-go-incompatible'),
        expoGoPlace: 'unbound-device',
        savedDevArgs: ['--local', '--go'],
      },
      ['dev:stop && dev --ios --local --detach --wait-ready', 'status', shot],
    ],
    // @ref llp/0005-runtime-loop-tools.rfc.md §The Expo Go on the device is not the Expo Go the SDK wants
    // The re-run is the install, so it drops --no-start, the flag that forbids it.
    [
      'a stale Expo Go',
      {
        ...mismatch('expo-go-version'),
        bootstrap: false,
        platform: 'android',
        route: '/notes',
        port: '9377',
      },
      ['smoke --android --route /notes --port 9377', 'status'],
    ],
    // @ref llp/0005-runtime-loop-tools.rfc.md §The gate installs the app, whichever app it is
    [
      'a device without the app',
      { ...mismatch('app-not-installed'), outcome: 'failed', bootstrap: false, port: '9377' },
      ['smoke --ios --port 9377', 'status'],
    ],
    // @ref llp/0005-runtime-loop-tools.rfc.md §The app under test is the build of the project on disk
    [
      'a build from before a native change, on a server this run found',
      { ...mismatch('stale-build'), platform: 'android', port: '9377', savedDevArgs: ['--local'] },
      ['dev:stop && dev --android --local --port 9377 --detach --wait-ready', 'status'],
    ],
    [
      'a build from before a native change, after this run stopped its own server',
      { ...mismatch('stale-build'), serverStopped: true },
      ['dev --ios --detach --wait-ready', 'status'],
    ],
    [
      'an EAS session with an app from before a native change',
      { ...mismatch('stale-build'), onSession: true, port: '9377', savedDevArgs: ['--eas'] },
      ['dev:stop --eas && dev --ios --eas --port 9377 --detach --wait-ready'],
    ],
    // @ref llp/0005-runtime-loop-tools.rfc.md §It builds what the app needs, and says so first
    [
      'a build that failed',
      { devServerFound: false, buildAttempted: true, outcome: 'failed' },
      ['dev:logs', 'dev --ios --detach --wait-ready'],
    ],
  ])('answers %s', (_, overrides, expected) => {
    expect(commands(overrides)).toEqual(expected);
  });

  it.each<[string, Partial<SmokeFollowUpInput>, string]>([
    ['a run that kept its device', { ...noApp, serverStopped: true }, 'released'],
    [
      'a run that kept its dev server',
      { ...noApp, deviceReleased: true, port: '8092' },
      'stopped the dev server',
    ],
    [
      'a runtime with no debugger',
      { runtimeSupported: false, outcome: 'inconclusive', platform: 'android' },
      'what a development build would take',
    ],
    ['a run on EAS', { appsConnected: 0, cloud: true }, 'booted device'],
    [
      'a bundle check that did not pass',
      { bundle: { outcome: 'unknown', error: null } },
      'the bundle compiled',
    ],
  ])('claims nothing false about %s', (_, overrides, claim) => {
    expect(whys(overrides)).not.toContain(claim);
  });

  it(`claims a compiled bundle when the bundle check passed`, () => {
    expect(whys({})).toContain('the bundle compiled');
  });

  it(`suggests typecheck for a broken bundle without repeating the diagnostic filename`, () => {
    const bundle = {
      outcome: 'broken' as const,
      error: {
        filename: 'src/app/notes.tsx',
        message: 'syntax error',
        type: null,
        lineNumber: null,
        column: null,
        snippet: null,
      },
    };
    expect(commands({ bundle, outcome: 'failed' })[0]).toBe('typecheck');
    expect(whys({ bundle, outcome: 'failed' })).not.toContain('src/app/notes.tsx');
  });

  it('reports an invalid plugin export before asking to retry smoke', () => {
    const followups = buildSmokeFollowUps(
      input({
        bundle: {
          outcome: 'broken',
          error: {
            source: 'manifest',
            type: 'PluginError',
            message: 'PluginError: Plugin "./local.js" must export a function',
            filename: null,
            lineNumber: null,
            column: null,
            snippet: null,
          },
        },
      })
    );
    expect(followups.map(({ id }) => id)).toEqual(['smoke-again']);
    expect(followups[0]!.why).toContain('generating the manifest');
  });
});
