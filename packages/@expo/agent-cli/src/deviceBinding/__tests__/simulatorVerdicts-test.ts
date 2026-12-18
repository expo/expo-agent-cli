// @ref llp/0035-one-device-per-worktree.rfc.md §Simulator report
// `e2e/__tests__/device-lifecycle-test.ts` has the verdicts of a run with no failure.
import fs from 'fs';
import path from 'path';

import { registryDirectory } from '../registry';
import {
  reportSimulatorsAsync,
  simulatorVerdicts,
  type BoundSimulator,
  type SimulatorVerdictInput,
} from '../simulatorVerdicts';
import { bindingFor, fakeTools, writeBinding } from './fakeTools';

// The lock is a directory rename that memfs does not model, so this suite runs on the real disk.
vi.unmock('fs');
vi.unmock('node:fs');
const os = await vi.importActual<typeof import('os')>('os');

const NOW = new Date('2026-10-08T10:00:00.000Z');
const NAME = 'agent-cli 0b7d41c2';
const ROOT = '/work/app';

const sim = (udid: string, name = NAME) => ({ udid, name });

function bound(udid: string, overrides: Parameters<typeof bindingFor>[2] = {}): BoundSimulator {
  return {
    binding: bindingFor(ROOT, udid, {
      expiresAt: '2026-10-08T10:30:00.000Z',
      name: NAME,
      ...overrides,
    }),
    rootDeleted: false,
  };
}

function verdicts(input: Partial<SimulatorVerdictInput>) {
  return simulatorVerdicts({
    simulators: [],
    bound: [],
    unreadableFiles: [],
    now: NOW,
    ...input,
  });
}

it('reads a binding of any origin, and a deleted worktree before a lease', () => {
  const report = verdicts({
    simulators: [sim('A'), sim('B')],
    bound: [bound('A', { origin: 'explicit' }), { ...bound('B'), rootDeleted: true }],
  });
  expect(report.verdicts).toEqual([
    { kind: 'in-use', udid: 'A', name: NAME, projectRoot: ROOT },
    { kind: 'worktree-gone', udid: 'B', name: NAME, projectRoot: ROOT },
  ]);
});

it('gives no delete command while a binding file that can name any simulator is unreadable', () => {
  expect(verdicts({ simulators: [sim('A')], unreadableFiles: ['/registry/x.json'] })).toEqual({
    verdicts: [{ kind: 'unbound', udid: 'A', name: NAME, deleteCommand: null }],
    unreadableFiles: ['/registry/x.json'],
    error: null,
  });
});

it('gives no verdict and one error when the simulator list does not answer', async () => {
  const tools = fakeTools({ listTimesOut: true });
  expect(await reportSimulatorsAsync({ tools })).toEqual({
    verdicts: [],
    unreadableFiles: [],
    error: expect.stringContaining('did not answer'),
  });
});

it('counts a binding of another Expo home and gives no delete command for its simulator', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-cli-homes-'));
  vi.stubEnv('__UNSAFE_EXPO_HOME_DIRECTORY', '');
  // `os.homedir()` reads `USERPROFILE` on Windows.
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  try {
    const staging = path.join(
      home,
      '.expo-staging',
      'agent-cli',
      'bindings',
      'ab-ios-local-ios.json'
    );
    expect(path.dirname(staging)).not.toBe(registryDirectory());
    writeBinding(staging, bindingFor(home, 'A', { name: NAME }));
    const tools = fakeTools({
      simulators: [
        { udid: 'A', name: NAME, state: 'Shutdown' },
        { udid: 'B', name: NAME, state: 'Shutdown' },
      ],
    });
    expect((await reportSimulatorsAsync({ tools })).verdicts).toEqual([
      { kind: 'in-use', udid: 'A', name: NAME, projectRoot: home },
      { kind: 'unbound', udid: 'B', name: NAME, deleteCommand: 'xcrun simctl delete B' },
    ]);
  } finally {
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

it('gives no verdict when a registry directory cannot be listed', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-cli-homes-'));
  vi.stubEnv('__UNSAFE_EXPO_HOME_DIRECTORY', home);
  const readdir = vi.spyOn(fs, 'readdirSync').mockImplementation(() => {
    throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
  });
  try {
    const tools = fakeTools({ simulators: [{ udid: 'A', name: NAME, state: 'Shutdown' }] });
    expect(await reportSimulatorsAsync({ tools })).toEqual({
      verdicts: [],
      unreadableFiles: [],
      error: expect.stringContaining('EACCES'),
    });
  } finally {
    readdir.mockRestore();
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
