import { env } from '../../utils/env';
import { CALLER_ARGV_ENV } from '../deviceOption';
import { parseAgentCliSettings } from '../../settings/parse';
import { localOpenPlatform, resolveDevOptions } from '../resolveOptions';

const onEas = parseAgentCliSettings({ deviceBackend: 'eas' }, 'config');

function errorOf(argv: string[]): any {
  try {
    resolveDevOptions(argv);
  } catch (error) {
    return error;
  }
  throw new Error('did not throw');
}

describe(resolveDevOptions, () => {
  const defaults = {
    mode: 'run',
    expoArgs: [],
    agentSkills: true,
    buildBackend: null,
    deviceBackend: 'local',
    deviceBackendSource: 'default',
    runTarget: null,
    json: false,
    fingerprintCache: true,
    followups: true,
    open: true,
    detach: false,
    waitReady: false,
    detachTimeoutMs: env.AGENT_CLI_DETACH_TIMEOUT_MS,
    detachArgv: expect.any(Array),
    callerArgv: expect.any(Array),
    detachedChild: false,
    port: null,
    timeoutMs: null,
  };

  it.each([
    { flags: ['--timeout', '20m'], timeoutMs: 1_200_000 },
    { flags: ['--timeout=20m'], timeoutMs: 1_200_000 },
    // The child reads its budget as an integer, and 8.2 * 60_000 is 491999.99999999994.
    { flags: ['--timeout', '8.2m'], timeoutMs: 492_000 },
  ])('keeps $flags out of Expo and the detached child', ({ flags, timeoutMs }) => {
    const argv = ['--ios', '--detach', '--wait-ready', '--clear'];
    expect(resolveDevOptions([...argv, ...flags])).toMatchObject({
      timeoutMs,
      detachTimeoutMs: timeoutMs,
      expoArgs: ['--clear'],
      detachArgv: argv,
      callerArgv: [...argv, ...flags],
    });
  });

  it.each([
    { argv: ['--ios', '--timeout', '20m'] },
    { argv: ['--ios', '--detach', '--timeout=20m'] },
    { argv: ['--ios', '--detach', '--wait-ready', '--timeout'] },
    { argv: ['--ios', '--timeout', '--detach', '--wait-ready'] },
    { argv: ['--ios', '--detach', '--wait-ready', '--timeout=0'] },
    { argv: ['--ios', '--detach', '--wait-ready', '--timeout=20min'] },
    { argv: ['--ios', '--timeout'] },
    { argv: ['--ios', '--timeout=20min'] },
  ])('refuses an unusable timeout ($argv)', ({ argv }) => {
    expect(errorOf(argv)).toMatchObject({
      code: 'BAD_ARGS',
      message: expect.stringContaining('--timeout'),
    });
    // A suggestion that keeps a bad duration is refused again.
    const suggested = errorOf(argv).suggestedCommand;
    if (suggested) {
      expect(() => resolveDevOptions(suggested.split(' ').slice(3))).not.toThrow();
    }
  });

  // A plan runs nothing, so its correction must not start a run.
  it.each([{ argv: ['--ios', '--plan'] }, { argv: ['--ios', '--plan', '--wait-ready'] }])(
    'corrects $argv --timeout to the plan',
    ({ argv }) => {
      expect(errorOf([...argv, '--timeout', '20m'])).toMatchObject({
        code: 'BAD_ARGS',
        suggestedCommand: 'npx @expo/agent-cli dev --ios --plan',
      });
    }
  );

  it.each([
    [['--web', '--port', '8082'], { platform: 'web', expoArgs: ['--web'], port: 8082 }],
    [
      ['--ios', '--no-agent-skills', '--clear'],
      { platform: 'ios', expoArgs: ['--clear'], agentSkills: false },
    ],
    [['--ios', '--plan', '--port', '8082'], { platform: 'ios', mode: 'plan', port: 8082 }],
    [['--android', '--plan', '--json'], { platform: 'android', mode: 'plan', json: true }],
    [
      ['--ios', '--plan', '--go', '--port', '8195', '--json'],
      {
        platform: 'ios',
        mode: 'plan',
        expoArgs: ['--go'],
        port: 8195,
        json: true,
        runTarget: 'expo-go',
      },
    ],
    [
      ['--web', '--no-followups', '--clear'],
      { platform: 'web', expoArgs: ['--web', '--clear'], followups: false },
    ],
    // @ref llp/0023-fingerprint-caching.rfc.md §Every consumer can turn it off
    [
      ['--ios', '--no-fingerprint-cache', '--clear'],
      { platform: 'ios', expoArgs: ['--clear'], fingerprintCache: false },
    ],
    // @ref llp/0026-dev-owns-the-open.rfc.md — the open is this command's own, not `expo start --ios`'s.
    [['--ios'], { platform: 'ios' }],
    [['--android', '-a'], { platform: 'android' }],
    [['--ios', '-i'], { platform: 'ios' }],
    [['--ios', '--no-open', '--clear'], { platform: 'ios', expoArgs: ['--clear'], open: false }],
    [
      ['--ios', '--no-open', '--detach'],
      {
        platform: 'ios',
        open: false,
        detach: true,
        detachArgv: ['--ios', '--no-open', '--detach'],
      },
    ],
    [['--ios', '--port=8082'], { platform: 'ios', port: 8082 }],
    [['--ios', '-p', '8082'], { platform: 'ios', port: 8082 }],
    [
      ['--ios', '--port', '8090', '--tunnel'],
      { platform: 'ios', port: 8090, expoArgs: ['--tunnel'] },
    ],
    [['--ios', '-p=8090'], { platform: 'ios', port: 8090 }],
    [['--ios', '--', '--port', 'abc'], { platform: 'ios', expoArgs: ['--', '--port', 'abc'] }],
    [
      ['--ios', '--', '--device', 'elsewhere'],
      { platform: 'ios', expoArgs: ['--', '--device', 'elsewhere'] },
    ],
  ])(`resolves %j`, (argv, overrides) => {
    expect(resolveDevOptions(argv)).toEqual({ ...defaults, ...overrides });
  });

  it.each([
    ['--ios', 'ios'],
    ['-i', 'ios'],
    ['--android', 'android'],
    ['-a', 'android'],
    ['--web', 'web'],
    ['-w', 'web'],
  ])(`should read the platform from %s`, (flag, platform) => {
    expect(resolveDevOptions([flag]).platform).toBe(platform);
  });

  // @ref llp/0008-guardrails.rfc.md §The plan is announced, not negotiated — `--yes` is refused.
  // @ref llp/0005-runtime-loop-tools.rfc.md §Which platform is the caller's to say
  it.each([
    [['--smart'], /--smart/],
    [['--passthrough'], /--passthrough/],
    [['--plan', '--bogus'], /--bogus/],
    [['--ios', '--yes'], /--yes/],
    [[], /Missing platform/],
    [['--port', '8082'], /Missing platform/],
    [['--plan'], /Missing platform/],
    [['--no-open'], /Missing platform/],
    [['--android', '--ios'], /two platforms/],
    [['--ios', '--web'], /two platforms/],
    // A flag conflict is reported before the missing platform.
    [['--eas', '--local'], /--eas and --local/],
    [['--wait-ready'], /--wait-ready/],
    [['--ios', '--port', 'abc'], /must be a port number/],
    [['--ios', '--port', '0'], /must be a port number/],
    [['--ios', '--port', '70000'], /must be a port number/],
    [['--ios', '--port'], /must be a port number/],
    [['--web', '--eas'], /--eas and --web ask for two different places/],
    [['--ios', '--eas', '--lan'], /--eas and --lan/],
    [['--android', '--eas', '--localhost'], /--eas and --localhost/],
    [['--ios', '--eas', '--host', 'lan'], /--eas and --host lan/],
    [['--ios', '--device'], /./],
    [['--ios', '--device='], /./],
    [['--ios', '--device', '--plan'], /./],
    [['--ios', '--device', 'SIM', '--eas'], /./],
  ])(`should refuse %j`, (argv, message) => {
    expect(() => resolveDevOptions(argv)).toThrow(message);
  });

  // A conflict error keeps the caller's platform, so following it does not hit the missing platform.
  it.each([
    [[], 'npx @expo/agent-cli dev --ios'],
    [['--android', '--eas', '--local'], 'npx @expo/agent-cli dev --android --plan --eas'],
  ])(`should suggest a runnable command for %j`, (argv, suggestedCommand) => {
    expect(errorOf(argv).suggestedCommand).toBe(suggestedCommand);
  });
});

// @ref llp/0027-everything-on-eas.rfc.md
describe('--eas puts the device on EAS', () => {
  it.each([
    [['--ios', '--eas'], ['--tunnel']],
    [['--ios', '--eas', '--tunnel'], ['--tunnel']],
    [
      ['--ios', '--eas', '--host', 'tunnel'],
      ['--host', 'tunnel'],
    ],
    [['--ios', '--eas', '--detach'], ['--tunnel']],
  ])(`puts %j on EAS and forwards %j`, (argv, expoArgs) => {
    expect(resolveDevOptions(argv)).toMatchObject({
      buildBackend: 'eas',
      deviceBackend: 'eas',
      expoArgs,
      detachArgv: argv,
    });
  });

  it(`keeps the device local, and adds nothing, under --local`, () => {
    expect(resolveDevOptions(['--ios', '--local'])).toMatchObject({
      deviceBackend: 'local',
      expoArgs: [],
    });
  });
});

// @ref llp/0015-backend-selection-and-config.rfc.md §The device backend
describe('The config puts the device on EAS', () => {
  it.each([
    [
      ['--ios'],
      {
        deviceBackend: 'eas',
        deviceBackendSource: 'config',
        buildBackend: null,
        expoArgs: ['--tunnel'],
      },
    ],
    [['--ios', '--local'], { deviceBackend: 'local', deviceBackendSource: 'flag', expoArgs: [] }],
    [['--web'], { deviceBackend: 'local' }],
  ])(`resolves %j`, (argv, expected) => {
    expect(resolveDevOptions(argv, onEas)).toMatchObject(expected);
  });

  it(`should read the platform's own key over the shared one`, () => {
    const settings = parseAgentCliSettings(
      { deviceBackend: 'eas', android: { deviceBackend: 'local' } },
      'config'
    );
    expect(resolveDevOptions(['--ios'], settings).deviceBackend).toBe('eas');
    expect(resolveDevOptions(['--android'], settings).deviceBackend).toBe('local');
  });

  it.each([
    [['--ios', '--web'], /--ios and --web name two platforms/],
    [['--ios', '--device', 'SIM'], /deviceBackend: "eas".*add --local/],
    [['--ios', '--lan'], /--lan names a dev server address .*\(deviceBackend: "eas"\)/],
  ])(`should refuse %j`, (argv, message) => {
    expect(() => resolveDevOptions(argv, onEas)).toThrow(message);
  });
});

it.each([['--device', 'My iPhone'], ['--device=My iPhone']])(
  'owns the --device selection and carries it into the detached child (%s)',
  (...flag) => {
    const argv = ['--ios', '--detach', ...flag, '--clear'];
    expect(resolveDevOptions(argv)).toMatchObject({
      device: 'My iPhone',
      expoArgs: ['--clear'],
      detachArgv: argv,
    });
  }
);

describe('the caller argv of a detached child', () => {
  afterEach(() => vi.unstubAllEnvs());
  const child = ['--ios', '--device', 'Sim'];
  const caller = ['--ios', '--device', 'Sim', '--detach', '--wait-ready'];

  it('is the parent argv the child was given, which no subprocess of the child inherits', () => {
    vi.stubEnv('__EXPO_AGENT_CLI_DETACHED', '1');
    vi.stubEnv(CALLER_ARGV_ENV, JSON.stringify(caller));
    expect(resolveDevOptions(child)).toMatchObject({ callerArgv: caller, detachedChild: true });
    expect(process.env[CALLER_ARGV_ENV]).toBeUndefined();
  });

  it.each([
    ['1', null, true],
    ['1', '{', true],
    ['1', '"--ios"', true],
    ['1', '[1]', true],
    ['', JSON.stringify(caller), false],
  ])(
    "is the child's own argv when detached is %j and the variable is %s",
    (detached, value, detachedChild) => {
      vi.stubEnv('__EXPO_AGENT_CLI_DETACHED', detached);
      if (value !== null) vi.stubEnv(CALLER_ARGV_ENV, value);
      expect(resolveDevOptions(child)).toMatchObject({ callerArgv: child, detachedChild });
    }
  );
});

// @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization — what a follower matches.
describe(localOpenPlatform, () => {
  it.each([
    [['--ios', '--local'], '0', 'ios'],
    [['--android', '--local'], '0', 'android'],
    [['--ios', '--local'], '1', null],
    [['--ios', '--local', '--no-open'], '0', null],
    [['--ios', '--eas'], '0', null],
    [['--web'], '0', null],
    [['--ios', '--local', '--plan'], '0', null],
  ])('%j with AGENT_CLI_NO_DEVICE=%s opens on %s', (argv, noDevice, expected) => {
    vi.stubEnv('AGENT_CLI_NO_DEVICE', noDevice);
    expect(localOpenPlatform(resolveDevOptions(argv))).toBe(expected);
  });
});
