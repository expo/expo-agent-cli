import fs from 'fs';
import { vol } from 'memfs';

import { PRESERVE_EAS_REQUEST_ENV, readLastDevRequest, recordLastDevRequest } from '../lastRequest';
import { resolveDevOptions } from '../resolveOptions';

const root = '/project';
const file = `${root}/.expo/agent-cli-last-dev.json`;
beforeEach(() => {
  vol.reset();
  vol.fromJSON({ [`${root}/package.json`]: '{}' });
});
afterEach(() => vi.unstubAllEnvs());

it('retains only the parsed recovery choices from a real invocation', () => {
  recordLastDevRequest(
    root,
    resolveDevOptions([
      '--android',
      '--port',
      '19082',
      '--local',
      '--dev-client',
      '--device',
      'emulator-5556',
      '--detach',
      '--json',
    ])
  );
  expect(readLastDevRequest(root)).toEqual({
    platform: 'android',
    port: 19082,
    device: 'emulator-5556',
    buildBackend: 'local',
    runTarget: 'dev-build',
    deviceBackend: 'local',
  });
  expect(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8'))).sort()).toEqual([
    'buildBackend',
    'device',
    'deviceBackend',
    'platform',
    'port',
    'runTarget',
    'version',
  ]);
});

// @ref llp/0035-one-device-per-worktree.rfc.md §Readers — only a run that opened on EAS prefers it.
it.each([
  [['--ios', '--eas'], 'expo-go', 'eas'],
  [['--ios', '--eas', '--go'], 'dev-build', 'eas'],
  [['--ios', '--eas'], undefined, 'local'],
  [['--ios', '--eas', '--no-open'], undefined, 'local'],
  [['--ios'], undefined, 'local'],
] as const)(
  'records %j (opened on EAS: %s) with the device backend %s',
  (argv, easApp, backend) => {
    recordLastDevRequest(root, resolveDevOptions([...argv]), { easApp });
    expect(readLastDevRequest(root)).toMatchObject({ deviceBackend: backend, easApp });
  }
);

it.each(['eas', 'local'] as const)(
  'writes the request of an EAS run before its open, and keeps the previous %s device backend',
  (previous) => {
    recordLastDevRequest(root, resolveDevOptions(['--android', '--eas']), {
      easApp: previous === 'eas' ? 'expo-go' : undefined,
    });
    recordLastDevRequest(root, resolveDevOptions(['--ios', '--eas', '--port', '19083']));

    expect(readLastDevRequest(root)).toMatchObject({
      platform: 'ios',
      port: 19083,
      buildBackend: 'eas',
      deviceBackend: previous,
      easApp: previous === 'eas' ? 'expo-go' : undefined,
    });
  }
);

// The session of that `dev` is over. The next smoke reads the request again, and it must not choose
// another app than this one.
it.each([
  ['--ios', { platform: 'ios', runTarget: 'expo-go', deviceBackend: 'eas' }],
  ['--android', { platform: 'android', runTarget: null, deviceBackend: 'local' }],
])('a dev --eas %s that smoke starts after a dev --ios --eas --go', (platform, expected) => {
  recordLastDevRequest(root, resolveDevOptions(['--ios', '--eas', '--go']), { easApp: 'expo-go' });
  vi.stubEnv(PRESERVE_EAS_REQUEST_ENV, '1');

  recordLastDevRequest(root, resolveDevOptions([platform, '--eas', '--no-open']));

  expect(readLastDevRequest(root)).toMatchObject(expected);
});

it('does not write a dry run or erase the preceding real request', () => {
  recordLastDevRequest(root, resolveDevOptions(['--ios', '--plan']));
  expect(fs.existsSync(file)).toBe(false);
  recordLastDevRequest(root, resolveDevOptions(['--android', '--port', '19082']));
  recordLastDevRequest(root, resolveDevOptions(['--ios', '--plan']));
  expect(readLastDevRequest(root)?.platform).toBe('android');
});

it('does not recreate a deleted root', () => {
  fs.rmSync(root, { recursive: true });
  recordLastDevRequest(root, resolveDevOptions(['--android']));
  expect(fs.existsSync(root)).toBe(false);
});

it.each([
  '{',
  'null',
  '{"version":2}',
  '{"version":1,"platform":"android","port":99999,"buildBackend":null,"runTarget":null}',
])('ignores unusable context: %s', (value) => {
  vol.fromJSON({ [file]: value });
  expect(readLastDevRequest(root)).toBeNull();
});

it('does not block development when writing fails', () => {
  vi.spyOn(fs, 'writeFileSync').mockImplementationOnce(() => {
    throw new Error('read-only');
  });
  expect(() => recordLastDevRequest(root, resolveDevOptions(['--ios']))).not.toThrow();
});
