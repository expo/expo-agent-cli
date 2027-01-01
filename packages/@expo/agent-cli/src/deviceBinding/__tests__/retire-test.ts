// @ref llp/0035-one-device-per-worktree.rfc.md §Retire
// `e2e/__tests__/device-lifecycle-test.ts` has the runs with no failure.
import fs from 'fs';
import { vol } from 'memfs';
import path from 'path';

import { acquireDeviceAsync, releaseWorktreeDevicesAsync } from '..';
import { deviceStatePath } from '../lease';
import { reapWithIdleLimitAsync, reapDevicesAsync } from '../reap';
import { bindingPathFor, listBindingFiles, readBindingFile } from '../registry';
import { bindingFor, fakeTools, writeBinding, type FakeTools } from './fakeTools';
import { mockPlatform } from '../../utils/__tests__/mockPlatform';
import { printed } from '../../utils/__tests__/printed';

const ROOT = '/work/app';
const OTHER = '/work/other';
const THIRD = '/work/third';
const NAME = 'agent-cli 0000';
const DAY_MS = 86_400_000;
const slot = (root = ROOT) => bindingPathFor(root, 'ios', 'local-ios');
const sim = (overrides = {}) => ({
  udid: 'OLD',
  name: NAME,
  state: 'Shutdown' as const,
  ...overrides,
});
const releaseAsync = (tools: FakeTools) =>
  releaseWorktreeDevicesAsync(ROOT, { tools, createdSimulator: 'delete' });
const deletes = (tools: FakeTools) => tools.calls.filter(([command]) => command === 'delete');

const idle = (tools: FakeTools, days: number) => ({
  expiresAt: new Date(tools.now().getTime() - days * DAY_MS).toISOString(),
});

/** Answer one `simctl` command with a failure. */
function failing(tools: FakeTools, command: string, result = {}) {
  const { simctl } = tools;
  tools.simctl = async (args, options) =>
    args[0] === command
      ? { stdout: '', stderr: `${command} failed`, exitCode: 1, ...result }
      : simctl(args, options);
  return () => (tools.simctl = simctl);
}

/** What CoreSimulator writes when a simulator stops. */
function stoppedAt(udid: string, date: Date) {
  const file = deviceStatePath(udid);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '');
  fs.utimesSync(file, date, date);
}

/** A person boots the first simulator one second from now, and the next step is a minute later. */
function bootByHand(tools: FakeTools) {
  const now = tools.now().getTime();
  const lastBootedAt = new Date(now + 1000).toISOString();
  Object.assign(tools.simulators[0]!, { state: 'Booted', lastBootedAt });
  tools.clock.now = new Date(now + 60_000);
}

beforeEach(() => {
  mockPlatform('darwin');
  vol.reset();
  for (const root of [ROOT, OTHER, THIRD]) fs.mkdirSync(root, { recursive: true });
});

it.each([
  ['whose name changed', { name: 'My demo phone' }, {}, 'left in place'],
  ['that the user named', {}, { origin: 'explicit' as const }, null],
])('a release never touches a simulator %s', async (_case, listed, binding, reason) => {
  const tools = fakeTools({ simulators: [sim({ state: 'Booted', ...listed })] });
  writeBinding(slot(), bindingFor(ROOT, 'OLD', binding));

  const released = await releaseAsync(tools);

  expect(released).toMatchObject([{ id: 'OLD', released: true, shutDown: false }]);
  expect(released[0]!.reason).toEqual(reason && expect.stringContaining(reason));
  expect(tools.simulators).toMatchObject([{ udid: 'OLD', state: 'Booted' }]);
  expect(listBindingFiles('ios', 'local-ios')).toEqual(reason ? [] : [slot()]);
});

it.each([
  ['the list fails', 'list', {}],
  ['the list does not answer', 'list', { exitCode: null }],
  ['the list does not parse', 'list', { stdout: 'CoreSimulator is starting', exitCode: 0 }],
  ['the shutdown does not answer', 'shutdown', { exitCode: null }],
  ['the delete fails', 'delete', {}],
])(
  'when %s, the simulator and its record stay, and a later reap deletes both',
  async (_case, command, result) => {
    const tools = fakeTools({ simulators: [sim({ state: 'Booted' })] });
    writeBinding(slot(), bindingFor(ROOT, 'OLD'));
    const restore = failing(tools, command, result);

    expect(await releaseAsync(tools)).toMatchObject([{ id: 'OLD', released: false }]);
    expect(tools.simulators).toHaveLength(1);
    // The worktree is free at once: its next device is not the one that waits for its delete.
    expect(readBindingFile(slot())).toEqual({ kind: 'none' });
    const [retired] = listBindingFiles('ios', 'local-ios').map(readBindingFile);
    // An older CLI would take a live lease for a device in use.
    expect(retired).toMatchObject({ binding: { expiresAt: tools.now().toISOString() } });

    restore();
    // This run does not try again. The next one does.
    expect((await reapDevicesAsync(OTHER, { tools })).reports).toEqual([]);
    vi.resetModules();
    const nextRun = await import('../reap');
    const { reports } = await nextRun.reapDevicesAsync(OTHER, { tools });
    expect(reports).toMatchObject([{ id: 'OLD', released: true, reason: 'retired' }]);
    expect(tools.simulators).toEqual([]);
    expect(listBindingFiles('ios', 'local-ios')).toEqual([]);
  }
);

it.each([
  ['deletes one whose runtime is gone', 8, 8, { isAvailable: false }, {}, []],
  ['keeps one that was used later', 6, 8, {}, {}, ['OLD']],
  ['keeps one that was booted later', 8, 8, { lastBootedAt: '2026-10-07T10:00:00Z' }, {}, ['OLD']],
  ['keeps one that ran for 8 days and then stopped', 8, 0, {}, {}, ['OLD']],
  ['keeps one whose boot date is unclear', 8, 8, { lastBootedAt: 'at noon' }, {}, ['OLD']],
  ['only shuts down one that runs', 8, 8, { state: 'Booted' }, {}, ['OLD']],
  ['keeps one that the user named', 8, 8, {}, { origin: 'explicit' as const }, ['OLD']],
])(
  "the 7 day limit of another worktree's idle simulator: %s",
  async (_case, days, stoppedDays, listed, binding, left) => {
    const stderr = vi.spyOn(console, 'error');
    // A second idle simulator, because the CLI asks `simctl` only when one record is past the limit.
    const tools = fakeTools({ simulators: [sim(listed), sim({ udid: 'IDLE' })] });
    stoppedAt('OLD', new Date(tools.now().getTime() - stoppedDays * DAY_MS));
    writeBinding(slot(OTHER), bindingFor(OTHER, 'OLD', { ...idle(tools, days), ...binding }));
    writeBinding(slot(THIRD), bindingFor(THIRD, 'IDLE', idle(tools, 8)));

    await reapWithIdleLimitAsync(ROOT, { tools });

    expect(tools.simulators.map(({ udid }) => udid)).toEqual(left);
    expect(tools.simulators.every(({ state }) => state === 'Shutdown')).toBe(true);
    expect(readBindingFile(slot(OTHER)).kind).toBe(left.length > 0 ? 'binding' : 'none');
    expect(
      printed(stderr).includes(
        `Deleted simulator ${NAME}: its worktree ${OTHER} did not use it for 7 days.`
      )
    ).toBe(left.length === 0);
  }
);

it('keeps an idle simulator that a person boots while the CLI reads the first list', async () => {
  const tools = fakeTools({ simulators: [sim(), sim({ udid: 'IDLE' })] });
  writeBinding(slot(OTHER), bindingFor(OTHER, 'OLD', idle(tools, 8)));
  writeBinding(slot(THIRD), bindingFor(THIRD, 'IDLE', idle(tools, 8)));
  const { simctl } = tools;
  tools.simctl = async (args, options) => {
    const result = await simctl(args, options);
    if (tools.calls.length === 1) bootByHand(tools);
    return result;
  };

  await reapWithIdleLimitAsync(ROOT, { tools });

  expect(tools.simulators).toMatchObject([{ state: 'Booted' }]);
  expect(listBindingFiles('ios', 'local-ios')).toEqual([]);
});

it.each([
  ['is deleted', 'USED-1', THIRD, slot(THIRD)],
  ['let go of it', 'USED-2', OTHER, path.join(path.dirname(slot()), 'USED-2-ios-local-ios.json')],
])(
  'the start of a dev deletes a simulator used today when its worktree %s',
  async (_case, udid, root, file) => {
    const tools = fakeTools({ simulators: [sim({ udid })] });
    fs.rmSync(THIRD, { recursive: true });
    writeBinding(file, bindingFor(root, udid, { expiresAt: tools.now().toISOString() }));

    await reapWithIdleLimitAsync(ROOT, { tools });

    expect(tools.simulators).toEqual([]);
  }
);

it('after a failed delete, a later reap keeps a simulator that a person booted since', async () => {
  const tools = fakeTools({ simulators: [sim()] });
  writeBinding(slot(OTHER), bindingFor(OTHER, 'OLD', idle(tools, 8)));
  const restore = failing(tools, 'delete');
  await reapWithIdleLimitAsync(ROOT, { tools });
  restore();
  bootByHand(tools);

  vi.resetModules();
  const nextRun = await import('../reap');
  const { reports } = await nextRun.reapDevicesAsync(ROOT, { tools });

  expect(reports).toMatchObject([{ id: 'OLD', released: true, shutDown: false, reason: 'booted' }]);
  expect(tools.simulators).toMatchObject([{ udid: 'OLD', state: 'Booted' }]);
  expect(listBindingFiles('ios', 'local-ios')).toEqual([]);
});

it('a device list that does not parse changes no record, and is asked once', async () => {
  const tools = fakeTools({ simulators: [sim()] });
  const binding = bindingFor(OTHER, 'OLD', idle(tools, 8));
  writeBinding(slot(OTHER), binding);
  writeBinding(slot(THIRD), bindingFor(THIRD, 'GONE'));
  fs.rmSync(THIRD, { recursive: true });
  let lists = 0;
  tools.simctl = async () => {
    lists += 1;
    return { stdout: 'CoreSimulator is starting', stderr: '', exitCode: 0 };
  };

  await reapWithIdleLimitAsync(ROOT, { tools });

  expect(lists).toBe(1);
  expect(listBindingFiles('ios', 'local-ios').sort()).toEqual([slot(OTHER), slot(THIRD)].sort());
  expect(readBindingFile(slot(OTHER))).toEqual({ kind: 'binding', binding });
});

it('--device cannot name a simulator that waits for its delete', async () => {
  const tools = fakeTools({ simulators: [sim()] });
  writeBinding(slot(), bindingFor(ROOT, 'OLD'));
  failing(tools, 'delete');
  await releaseAsync(tools);

  await expect(
    acquireDeviceAsync(ROOT, 'ios', { tools, explicit: { query: 'OLD', rerun: ['--ios'] } })
  ).rejects.toThrow('No device uniquely matches "OLD"');
});

// A detached child acquires with a time limit and no reader, and a refusal can name the simulator.
it('an acquire deletes nothing by age', async () => {
  const tools = fakeTools({ simulators: [sim()] });
  writeBinding(slot(OTHER), bindingFor(OTHER, 'OLD', { expiresAt: '2026-09-01T00:00:00Z' }));

  await acquireDeviceAsync(ROOT, 'ios', { tools });

  expect(deletes(tools)).toEqual([]);
});

it.each([
  ['boots it again', (tools: FakeTools) => bootByHand(tools)],
  ['renames it', (tools: FakeTools) => (tools.simulators[0]!.name = 'My demo phone')],
])('a release keeps a simulator when a person %s during the shutdown', async (_case, act) => {
  const tools = fakeTools({ simulators: [sim({ state: 'Booted' })] });
  writeBinding(slot(), bindingFor(ROOT, 'OLD'));
  const { simctl } = tools;
  tools.simctl = async (args, options) => {
    const result = await simctl(args, options);
    if (args[0] === 'shutdown') act(tools);
    return result;
  };

  expect(await releaseAsync(tools)).toMatchObject([{ released: true, shutDown: false }]);
  expect(tools.simulators).toHaveLength(1);
});

it('a simulator that another run deletes at the same time is gone, not failed', async () => {
  const tools = fakeTools({ simulators: [sim({ state: 'Booted' })] });
  writeBinding(slot(), bindingFor(ROOT, 'OLD'));
  failing(tools, 'shutdown', {
    stderr: 'Unable to shutdown device in current state: Shutting Down',
  });
  failing(tools, 'delete', { stderr: 'Invalid device: OLD', exitCode: 148 });

  expect(await releaseAsync(tools)).toMatchObject([
    { released: true, shutDown: false, reason: 'simctl does not list it any more' },
  ]);
  expect(listBindingFiles('ios', 'local-ios')).toEqual([]);
});

describe('an own simulator whose iOS runtime is gone', () => {
  it('is deleted when dev makes the new one, so no two simulators have one name', async () => {
    const tools = fakeTools({ simulators: [sim({ udid: 'NO-RUNTIME', isAvailable: false })] });
    writeBinding(slot(), bindingFor(ROOT, 'NO-RUNTIME'));

    await acquireDeviceAsync(ROOT, 'ios', { tools });

    expect(tools.simulators.map(({ udid }) => udid)).toEqual(['CREATED-1']);
    expect(listBindingFiles('ios', 'local-ios')).toEqual([slot()]);
  });

  it('stays when its runtime comes back and a person boots it during the create', async () => {
    const tools = fakeTools({ simulators: [sim({ udid: 'RUNTIME-BACK', isAvailable: false })] });
    writeBinding(slot(), bindingFor(ROOT, 'RUNTIME-BACK'));
    const { simctl } = tools;
    tools.simctl = async (args, options) => {
      if (args[0] === 'create') {
        tools.simulators[0]!.isAvailable = true;
        bootByHand(tools);
      }
      return simctl(args, options);
    };

    await acquireDeviceAsync(ROOT, 'ios', { tools });

    expect(tools.simulators.map(({ udid }) => udid)).toEqual(['RUNTIME-BACK', 'CREATED-1']);
  });

  it.each([
    ['no runtime is installed', { runtime: false }, null],
    ['the create fails', {}, 'create'],
  ])('keeps its record when %s', async (_case, options, fails) => {
    const tools = fakeTools({
      simulators: [sim({ udid: 'NO-RUNTIME', isAvailable: false })],
      ...options,
    });
    const binding = bindingFor(ROOT, 'NO-RUNTIME');
    writeBinding(slot(), binding);
    if (fails) failing(tools, fails);

    await expect(acquireDeviceAsync(ROOT, 'ios', { tools })).rejects.toThrow();

    expect(readBindingFile(slot())).toEqual({ kind: 'binding', binding });
    expect(deletes(tools)).toEqual([]);
  });
});
