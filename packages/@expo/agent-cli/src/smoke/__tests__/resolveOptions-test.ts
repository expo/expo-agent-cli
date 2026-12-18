// @ref llp/0005-runtime-loop-tools.rfc.md §The smoke gate

import {
  DEFAULT_SMOKE_START_TIMEOUT_MS,
  DEFAULT_SMOKE_TIMEOUT_MS,
  DEFAULT_SMOKE_WINDOW_MS,
  resolveSmokeOptions,
  withConfiguredDevice,
} from '../resolveOptions';
import { START_DEV_SERVER_ARGV, startPortArgs } from '../deps/startArgs';
import { parseAgentCliSettings } from '../../settings/parse';
import { resolveNativeSmokeOptions } from './nativeOptions';

function thrown(argv: string[]): any {
  try {
    resolveSmokeOptions(argv);
  } catch (error) {
    return error;
  }
  throw new Error(`resolveSmokeOptions(${JSON.stringify(argv)}) did not throw`);
}

describe(resolveSmokeOptions, () => {
  it(`defaults to bootstrapping, reloading, watching for three seconds, and taking a picture`, () => {
    expect(resolveSmokeOptions(['--ios'])).toEqual({
      route: null,
      platform: 'ios',
      cloud: 'fallback',
      configuredEas: false,
      bootstrap: true,
      windowMs: DEFAULT_SMOKE_WINDOW_MS,
      timeoutMs: DEFAULT_SMOKE_START_TIMEOUT_MS,
      screenshotPath: null,
      screenshot: true,
      devServerUrl: null,
      routeCheck: true,
      reload: true,
      json: false,
      followups: true,
    });
  });

  it.each<[string[], Record<string, unknown>]>([
    [['--ios', '--reload'], { reload: true }],
    [['--ios', '--no-reload'], { reload: false }],
    [['--ios', '--start'], { bootstrap: true }],
    // An attach-only run has no cold first bundle in its budget.
    [['--ios', '--no-start'], { bootstrap: false, timeoutMs: DEFAULT_SMOKE_TIMEOUT_MS }],
    [['--ios', '--timeout', '30s'], { timeoutMs: 30_000 }],
    [['--android'], { platform: 'android' }],
    [['--platform', 'ios'], { platform: 'ios' }],
    [['--platform', 'android'], { platform: 'android' }],
    [['--ios', '--platform', 'ios'], { platform: 'ios' }],
    [['--ios', '--screenshot', '/tmp/a.png'], { screenshot: true, screenshotPath: '/tmp/a.png' }],
    [['--ios', '--no-screenshot'], { screenshot: false, screenshotPath: null }],
    [['--ios', '--window', '5s'], { windowMs: 5_000 }],
    [['--ios', '--port', '8210'], { devServerUrl: 'http://127.0.0.1:8210' }],
    [['--ios', '--dev-server-url', 'http://host:9000'], { devServerUrl: 'http://host:9000' }],
  ])(`reads %j`, (argv, expected) => {
    expect(resolveSmokeOptions(argv)).toMatchObject(expected);
  });

  it.each<[string[], RegExp]>([
    [['--ios', '--reload', '--no-reload'], /opposite things/],
    [['--ios', '--start', '--no-start'], /opposite things/],
    [['--ios', '--screenshot', '/tmp/a.png', '--no-screenshot'], /opposite things/],
    // A window of zero catches nothing and would report that as evidence.
    [['--ios', '--window', '0'], /window/],
    [['--ios', '--port', '8210', '--dev-server-url', 'http://host:9000'], /both name a dev server/],
    [['--ios', '--android'], /two devices/],
    [['--ios', '--platform', 'android'], /two devices/],
    [['--platform', 'windows'], /not a platform/],
    [['--ios', '--bogus'], /--bogus/],
    // @ref llp/0010-agent-conventions.rfc.md §Registry rules. The hint must run as written.
    [['--ios', '/notes'], /smoke --ios --route \/notes/],
    [['--android', '/notes'], /smoke --android --route \/notes/],
    [['/notes'], /smoke --ios\|--android --route \/notes/],
  ])(`refuses %j`, (argv, message) => {
    expect(() => resolveSmokeOptions(argv)).toThrow(message);
  });

  // @ref llp/0005-runtime-loop-tools.rfc.md §Which platform is the caller's to say
  // @ref llp/0010-agent-conventions.rfc.md §Exit codes.
  it.each([
    [
      [],
      'Missing platform. Usage: npx @expo/agent-cli smoke --ios|--android, for example: npx @expo/agent-cli smoke --ios',
      'npx @expo/agent-cli smoke --ios',
    ],
  ])(`refuses %j and names the command to run instead`, (argv, message, suggestedCommand) => {
    expect(thrown(argv)).toMatchObject({ code: 'BAD_ARGS', message, suggestedCommand });
  });
});

// @ref llp/0005-runtime-loop-tools.rfc.md §The smoke gate. `--no-open` keeps the platform flag
// from opening the app inside `expo start`, which dies on a missing Automation grant.
it(`--start asks for a detached, ready dev server that opens nothing`, () => {
  expect([...START_DEV_SERVER_ARGV]).toEqual(['--detach', '--wait-ready', '--no-open']);
});

// `--port` names a port on this machine, so only a loopback URL with a port carries one.
it.each([
  ['http://127.0.0.1:8210', ['--port', '8210']],
  ['http://localhost:8210', ['--port', '8210']],
  [null, []],
  ['http://192.168.1.5:8081', []],
  ['http://build-box:8081', []],
  ['http://127.0.0.1', []],
  ['not a url', []],
])(`--start carries the port of %s as %j`, (url, args) => {
  expect(startPortArgs(url)).toEqual(args);
});

// @ref llp/0015-backend-selection-and-config.rfc.md §The device backend
it.each([
  [
    'the config puts it on EAS',
    ['--ios'],
    { deviceBackend: 'eas' },
    { configuredEas: true, cloud: 'fallback' },
  ],
  [
    "only the other platform's key does",
    ['--android'],
    { ios: { deviceBackend: 'eas' } },
    { configuredEas: false },
  ],
  [
    'the run starts nothing',
    ['--ios', '--no-start'],
    { deviceBackend: 'eas' },
    { configuredEas: false },
  ],
  ['the run named --eas', ['--ios', '--eas'], { deviceBackend: 'eas' }, { configuredEas: false }],
])(`reads the configured device backend when %s`, (_, argv, config, expected) => {
  expect(
    withConfiguredDevice(resolveNativeSmokeOptions(argv), parseAgentCliSettings(config, 'config'))
  ).toMatchObject(expected);
});

it.each(['--ios', '--android', '--web'])(
  'resolves shared flags the same way for %s',
  (platform) => {
    const argv = [platform, '--no-start', '--port', '8471', '--window', '500ms', '--json'];
    expect(resolveSmokeOptions(argv)).toMatchObject({
      platform: platform.slice(2),
      bootstrap: false,
      devServerUrl: 'http://127.0.0.1:8471',
      windowMs: 500,
      json: true,
    });
    expect(() => resolveSmokeOptions([...argv, '--start'])).toThrow(
      '--start and --no-start ask for opposite things'
    );
  }
);
