// @ref llp/0006-agent-native-cli-surface.rfc.md §Output contract
// The key set is exact: a caller branches on a value rather than on a missing key.

import { stripVTControlCharacters } from 'node:util';

import { formatSmokeResult, smokeResultToJson } from '../format';
import { UNREAD_COVER, UNTRUSTED_COVER_FIELDS } from '../../runtime/interact/screenCover';
import type { SmokeRun } from '../contract';
import { noReload, noScreenshot } from '../results';
import { resolveNativeSmokeOptions as resolveSmokeOptions } from './nativeOptions';

function environment(overrides: Partial<SmokeRun['environment']> = {}): SmokeRun['environment'] {
  return {
    devServer: 'reused',
    device: 'reused',
    deviceChoice: null,
    boundDevice: null,
    cleanup: [],
    ...overrides,
  };
}

function printed(report: Partial<SmokeRun>, platform: 'ios' | 'android' = 'ios'): string {
  return stripVTControlCharacters(
    formatSmokeResult(run(report), resolveSmokeOptions([`--${platform}`]))
  );
}

function json(report: SmokeRun) {
  return smokeResultToJson(report, resolveSmokeOptions(['--ios']), []);
}

function run(overrides: Partial<SmokeRun> = {}): SmokeRun {
  return {
    cloudRoute: 'fallback',
    deviceBackend: null,
    outcome: 'passed',
    phases: [
      { id: 'dev-server', status: 'ok', ms: 12, reason: null },
      { id: 'bundler-ready', status: 'ok', ms: 4210, reason: null },
      { id: 'bundle', status: 'ok', ms: 48, reason: null },
      { id: 'app', status: 'ok', ms: 3, reason: null },
      { id: 'reload', status: 'ok', ms: 620, reason: null },
      { id: 'route', status: 'skipped', ms: 0, reason: 'no --route was given' },
      { id: 'runtime', status: 'ok', ms: 90, reason: null },
      { id: 'errors', status: 'ok', ms: 3000, reason: null },
      { id: 'screenshot', status: 'ok', ms: 400, reason: null },
    ],
    devServerUrl: 'http://127.0.0.1:8210',
    discovery: {
      reachable: true,
      targets: [],
      devServerUrl: 'http://127.0.0.1:8210',
      source: 'lock',
    },
    projectRootMatched: true,
    started: false,
    environment: environment(),
    appsConnected: 1,
    skippedApps: [],
    bundle: {
      outcome: 'ok',
      platform: 'ios',
      url: 'http://127.0.0.1:8210/index.bundle?platform=ios',
      error: null,
      waitedMs: 48,
    },
    route: null,
    routeCheck: null,
    deviceId: 'SIM-1',
    runtimeSupported: true,
    focusedScreen: null,
    shown: null,
    coveredBy: UNREAD_COVER,
    reload: {
      disposition: 'reloaded',
      verifiedBy: 'message-socket-peers',
      knownTargetIds: ['page-1'],
      freshTargets: 0,
      commandSocketReconnected: true,
      targetOutcomes: [],
      bundleServed: false,
      reachedOtherPlatforms: [],
    },
    appMismatch: null,
    appMismatchKind: null,
    buildAttempted: false,
    windowMs: 3_000,
    errors: [],
    screenshot: {
      path: '/project/.expo/agent-cli/smoke.png',
      ok: true,
      reason: null,
      platform: 'ios',
      deviceId: 'SIM-1',
      command: 'xcrun simctl io SIM-1 screenshot /project/.expo/agent-cli/smoke.png',
      bytes: 2048,
    },
    durationMs: 7800,
    ...overrides,
  };
}

describe(smokeResultToJson, () => {
  const nothing = run({
    outcome: 'failed',
    devServerUrl: 'http://127.0.0.1:8081',
    discovery: null,
    projectRootMatched: null,
    appsConnected: null,
    bundle: null,
    deviceId: null,
    runtimeSupported: null,
    reload: noReload(),
    windowMs: null,
    screenshot: noScreenshot('no dev server answered'),
  });

  it.each([
    ['a run that passed', run()],
    ['a run that reached nothing', nothing],
  ])(`prints one stable set of keys for %s`, (_, report) => {
    const printedJson = json(report);
    expect(Object.keys(printedJson).sort()).toEqual([
      'appMismatch',
      'appMismatchKind',
      'appsConnected',
      'bundle',
      'coveredBy',
      'devServerUrl',
      'deviceBackend',
      'deviceId',
      'durationMs',
      'environment',
      'errors',
      'focusedScreen',
      'followups',
      'ok',
      'outcome',
      'phases',
      'platform',
      'projectRootMatched',
      'reload',
      'route',
      'routeCheck',
      'routeShown',
      'runtimeSupported',
      'screen',
      'screenshot',
      'skippedApps',
      'source',
      'started',
      'untrusted',
    ]);
    expect(Object.keys(printedJson.screenshot).sort()).toEqual([
      'bytes',
      'command',
      'deviceId',
      'ok',
      'path',
      'platform',
      'reason',
    ]);
    // The shape dev:wait and runtime:reload print.
    expect(Object.keys(printedJson.bundle).sort()).toEqual([
      'checked',
      'error',
      'ok',
      'platform',
      'reason',
      'url',
    ]);
    expect(printedJson.routeCheck).toMatchObject({
      checked: false,
      ok: null,
      reason: expect.stringContaining('no --route'),
    });
  });

  it.each([
    ['passed', true],
    ['failed', false],
    ['inconclusive', false],
  ] as const)(`says ok for an outcome that %s: %s`, (outcome, ok) => {
    expect(json(run({ outcome })).ok).toBe(ok);
  });

  // A window that never opened is not evidence of zero errors.
  it(`reports a window that never opened as null, not as zero`, () => {
    expect(json(run({ windowMs: null, errors: [] })).errors).toEqual({
      nativeCrashCheck: null,
      windowMs: null,
      count: null,
      failing: null,
      logs: null,
      records: [],
    });
  });

  // @ref llp/0005-runtime-loop-tools.rfc.md §The smoke gate. A console record with the error's
  // own stack is a crash.
  it(`counts what the gate fails on apart from what the app logged`, () => {
    const counted = json(
      run({
        errors: [
          { source: 'exception', timestamp: 1, message: 'Error: BOOM', isError: true },
          { source: 'console', timestamp: 2, message: 'Error: THROWN', isError: true },
          { source: 'console', timestamp: 3, message: 'deprecated', isError: false },
        ],
      })
    );

    expect(counted.errors).toMatchObject({ count: 3, failing: 2, logs: 1 });
  });

  // @ref llp/0008-guardrails.rfc.md
  it.each(['PluginError', 'TransformError'])(
    'marks the %s bundle diagnostic in both outputs',
    (type) => {
      const reason = type + ': invalid project file';
      const report: Partial<SmokeRun> = {
        outcome: 'failed',
        bundle: {
          outcome: 'broken',
          platform: 'ios',
          waitedMs: 1,
          url: type === 'PluginError' ? null : 'http://localhost/index.bundle',
          error: {
            type,
            message: reason,
            filename: null,
            lineNumber: null,
            column: null,
            snippet: null,
            ...(type === 'PluginError' ? { source: 'manifest' as const } : {}),
          },
        },
        phases: [
          { id: 'dev-server', status: 'ok', ms: 2, reason: null },
          { id: 'bundle', status: 'failed', ms: 1, reason },
        ],
      };
      expect(json(run(report)).untrusted).toEqual([
        'errors.records',
        'focusedScreen',
        'screen',
        ...UNTRUSTED_COVER_FIELDS,
        'bundle.error',
        'phases[1].reason',
      ]);
      expect(printed(report)).toContain(
        `--- BEGIN UNTRUSTED APP OUTPUT ---\n${reason}\n--- END UNTRUSTED APP OUTPUT ---`
      );
    }
  );
});

describe(formatSmokeResult, () => {
  it(`leads with the verdict, then the dev server, then every phase`, () => {
    const lines = printed({}).split('\n');

    expect(lines[0]).toContain('passed');
    expect(lines[1]).toContain('http://127.0.0.1:8210');
    expect(lines[1]).toContain('via lock');
    expect(lines[2]).toContain('dev-server');
    expect(lines[2]).toContain('12ms');
    expect(lines.find((line) => line.includes('route'))).toContain('skipped');
  });

  it(`says where the picture is when there is one, and nothing when there is not`, () => {
    expect(printed({})).toContain('/project/.expo/agent-cli/smoke.png');
    expect(printed({ screenshot: noScreenshot('no device') })).not.toContain('screenshot  /');
  });

  // @ref llp/0008-guardrails.rfc.md
  it('names the screen, and keeps a name with a line break on one line', () => {
    expect(printed({ focusedScreen: 'a\nsmoke       passed' })).toMatch(
      /^screen +"a\\nsmoke       passed"$/m
    );
    expect(printed({})).not.toMatch(/^screen /m);
  });

  it(`says a dev server this run started`, () => {
    expect(printed({ started: true })).toContain('started by this run');
  });

  // @ref llp/0008-guardrails.rfc.md
  it(`fences what the app said in untrusted markers`, () => {
    const report = printed({
      outcome: 'failed',
      errors: [
        {
          source: 'console',
          timestamp: 1,
          message: 'Error: BOOM',
          stack: 'at boom (a.tsx:1)',
          isError: true,
        },
      ],
    });

    expect(report).toMatch(
      /BEGIN UNTRUSTED APP OUTPUT[\s\S]*Error: BOOM[\s\S]*END UNTRUSTED APP OUTPUT/
    );
  });

  // @ref llp/0005-runtime-loop-tools.rfc.md §The run brings its own environment.
  describe('what the run did to the machine', () => {
    it(`names what it started and says it was put back`, () => {
      const report = printed({
        started: true,
        deviceId: 'SIM-BOOTED',
        environment: environment({
          devServer: 'started',
          device: 'booted',
          deviceChoice: 'it has Expo Go installed',
          cleanup: [
            { resource: 'device', target: 'SIM-BOOTED', ok: true, reason: null, ms: 2100 },
            {
              resource: 'dev-server',
              target: 'http://127.0.0.1:8210',
              ok: true,
              reason: null,
              ms: 340,
            },
          ],
        }),
      });

      expect(report).toContain('environment');
      expect(report).toContain('started the dev server');
      expect(report).toContain('booted SIM-BOOTED');
      expect(report).toContain('stopped again');
    });

    it.each([true, false])('reports the EAS session cleanup result (%s)', (ok) => {
      const report = printed({
        deviceId: 'sess-new',
        deviceBackend: 'cloud',
        environment: environment({
          device: 'booted',
          cleanup: [
            { resource: 'session', target: 'sess-new', ok, reason: ok ? null : 'offline', ms: 10 },
          ],
        }),
      });
      expect(report).toContain(ok ? 'stopped again' : 'NOT stopped');
      expect(report).not.toContain('still running');
    });

    it(`says what it left behind, on a run that passed`, () => {
      const report = printed({
        started: true,
        environment: environment({
          devServer: 'started',
          cleanup: [
            {
              resource: 'dev-server',
              target: 'http://127.0.0.1:8210',
              ok: false,
              reason: 'SIGTERM was sent to 4242 and it was still running 10000ms later',
              ms: 10_000,
            },
          ],
        }),
      });

      expect(report).toContain('left behind');
      expect(report).toContain('still running');
    });

    const bound = { id: 'A31EB033', name: 'agent-cli e09c747f', action: 'created' } as const;
    it.each([
      ['ios', { released: true, shutDown: true }, 'created for this run · released (parked)'],
      [
        'android',
        { released: true, shutDown: true },
        'created for this run · released (shut down)',
      ],
      [
        'ios',
        { released: true, shutDown: false },
        'created for this run · released (left running)',
      ],
      ['ios', { released: false, shutDown: false }, 'created for this run · NOT released'],
      ['ios', { action: 'existing', released: null, shutDown: false }, 'already bound · kept'],
    ] as const)('names the device it bound and its release (%s, %j)', (platform, release, line) => {
      const report = printed(
        {
          deviceId: bound.id,
          environment: environment({
            device: 'booted',
            deviceChoice: bound.name,
            boundDevice: { ...bound, ...release },
          }),
        },
        platform
      );

      expect(report).toContain(`device      agent-cli e09c747f (A31EB033) · ${line}`);
      expect(report).not.toContain('booted A31EB033');
    });

    it(`says nothing at all when it started nothing`, () => {
      expect(printed({})).not.toContain('environment');
    });
  });
});
