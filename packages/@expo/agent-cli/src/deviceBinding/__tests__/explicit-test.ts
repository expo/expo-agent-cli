import { vol } from 'memfs';

import { acquireDeviceAsync, releaseWorktreeDevicesAsync } from '..';
import { bindingPathFor, readBindingFile, removeBindingFile } from '../registry';
import { mockPlatform } from '../../utils/__tests__/mockPlatform';
import { AVD } from './fakeAndroidTools';
import { androidBindingFor, bindingFor, fakeTools, writeBinding } from './fakeTools';

const ROOT = '/work/app';
const OTHER = '/work/other';
const file = (root = ROOT) => bindingPathFor(root, 'ios', 'local-ios');
beforeEach(() => {
  vol.reset();
  vol.fromJSON({ [`${ROOT}/package.json`]: '{}', [`${OTHER}/package.json`]: '{}' });
});
const human = { udid: 'HUMAN', name: 'My iPhone', state: 'Shutdown' as const };
const named = (query: string, rerun = ['--ios']) => ({ query, rerun });

it('device-over-own-created-deletes, while explicit-never-shut-down', async () => {
  mockPlatform('darwin');
  const tools = fakeTools({
    simulators: [human, { udid: 'OLD', name: 'agent-cli 0000', state: 'Booted' }],
  });
  writeBinding(file(), bindingFor(ROOT, 'OLD'));
  expect(
    await acquireDeviceAsync(ROOT, 'ios', { explicit: named('my iphone'), tools })
  ).toMatchObject({
    action: 'explicit',
    device: { udid: 'HUMAN', origin: 'explicit' },
  });
  expect(tools.calls).toContainEqual(['delete', 'OLD']);
  expect(tools.lockedAt[tools.calls.findIndex(([command]) => command === 'delete')]).toBe(false);
  await releaseWorktreeDevicesAsync(ROOT, { tools });
  expect(tools.calls).not.toContainEqual(['shutdown', 'HUMAN']);
  expect(readBindingFile(file())).toMatchObject({ binding: { device: { udid: 'HUMAN' } } });
});

it.each(['2999-01-01T00:00:00Z', '2020-01-01T00:00:00Z'])(
  'explicit-bound-live-or-stale (%s)',
  async (expiresAt) => {
    const tools = fakeTools({ simulators: [human] });
    writeBinding(file(OTHER), bindingFor(OTHER, 'HUMAN', { expiresAt }));
    await expect(
      acquireDeviceAsync(ROOT, 'ios', { explicit: named('HUMAN'), tools })
    ).rejects.toMatchObject({ data: { reason: 'explicit-bound' }, exitCode: 20 });
    expect(readBindingFile(file())).toEqual({ kind: 'none' });
  }
);

it('transfers an expired foreign explicit device and reuses it on the next dev', async () => {
  const tools = fakeTools({ simulators: [human] });
  const binding = bindingFor(OTHER, 'HUMAN', { expiresAt: '2020-01-01T00:00:00Z' });
  if (binding.device.backend === 'local-ios') binding.device.origin = 'explicit';
  writeBinding(file(OTHER), binding);
  await acquireDeviceAsync(ROOT, 'ios', { explicit: named('human'), tools });
  expect(readBindingFile(file(OTHER))).toEqual({ kind: 'none' });
  expect(await acquireDeviceAsync(ROOT, 'ios', { tools })).toMatchObject({
    action: 'reused',
    device: { udid: 'HUMAN', origin: 'explicit' },
  });
});

it('refuses ambiguous names and leaked creates', async () => {
  const tools = fakeTools({
    simulators: [
      human,
      { ...human, udid: 'SECOND' },
      { udid: 'LEAK', name: 'agent-cli lost', state: 'Shutdown' },
    ],
  });
  await expect(
    acquireDeviceAsync(ROOT, 'ios', { explicit: named(human.name), tools })
  ).rejects.toMatchObject({
    data: { reason: 'explicit-not-found', matches: ['HUMAN', 'SECOND'] },
    exitCode: 1,
  });
  await expect(
    acquireDeviceAsync(ROOT, 'ios', { explicit: named('LEAK'), tools })
  ).rejects.toMatchObject({
    data: { reason: 'explicit-not-found' },
  });
});

it("refusals' How lines repeat the caller's flags, and an ambiguous name names a match", async () => {
  const tools = fakeTools({ simulators: [human, { ...human, udid: 'SECOND' }] });
  const rerun = ['--ios', '--detach', '--wait-ready', '--port', '8082'];
  writeBinding(file(OTHER), bindingFor(OTHER, 'SECOND'));
  await expect(
    acquireDeviceAsync(ROOT, 'ios', { explicit: named('SECOND', rerun), tools })
  ).rejects.toMatchObject({
    message:
      'My iPhone is bound to the worktree /work/other.\nHow: remove --device, then run "npx @expo/agent-cli dev --ios --detach --wait-ready --port 8082".',
    suggestedCommand: 'npx @expo/agent-cli dev --ios --detach --wait-ready --port 8082',
  });
  await expect(
    acquireDeviceAsync(ROOT, 'ios', { explicit: named('my iphone', rerun), tools })
  ).rejects.toMatchObject({
    message:
      'No device uniquely matches "my iphone"; matches: HUMAN, SECOND.\nHow: run "npx @expo/agent-cli dev --ios --detach --wait-ready --port 8082 --device HUMAN", or pass another match to --device.',
    suggestedCommand:
      'npx @expo/agent-cli dev --ios --detach --wait-ready --port 8082 --device HUMAN',
  });
  await expect(
    acquireDeviceAsync(ROOT, 'ios', { explicit: named('nope', rerun), tools })
  ).rejects.toMatchObject({
    message:
      'No device uniquely matches "nope".\nHow: run "xcrun simctl list devices available", then pass a listed name or UDID to --device.',
    suggestedCommand: 'xcrun simctl list devices available',
  });
  await expect(
    acquireDeviceAsync(ROOT, 'android', { explicit: named('nope', ['--android']), tools })
  ).rejects.toMatchObject({
    message:
      'No device uniquely matches "nope".\nHow: run "adb devices -l", then pass a listed serial or model to --device.',
  });
});

it("a refusal's How runs a foreground caller's command detached, without --plan", async () => {
  const tools = fakeTools({ simulators: [human] });
  writeBinding(file(OTHER), bindingFor(OTHER, 'HUMAN'));
  await expect(
    acquireDeviceAsync(ROOT, 'ios', {
      explicit: named('HUMAN', ['--local', '--plan', '--ios', '--port', '8082']),
      tools,
    })
  ).rejects.toMatchObject({
    suggestedCommand: 'npx @expo/agent-cli dev --ios --local --port 8082 --detach --wait-ready',
  });
});

it('will not orphan an own spawned emulator when asked to use another serial', async () => {
  const tools = fakeTools({
    emulators: [
      { serial: 'emulator-5554', state: 'device', pid: 4001 },
      { serial: 'emulator-5556', state: 'device' },
    ],
  });
  const file = bindingPathFor(ROOT, 'android', 'local-android');
  const binding = androidBindingFor(ROOT, 'emulator-5554', {
    kind: 'spawned',
    avd: AVD,
    port: 5554,
    emulatorPid: 4001,
  });
  writeBinding(file, binding);
  await expect(
    acquireDeviceAsync(ROOT, 'android', { explicit: named('emulator-5556'), tools })
  ).rejects.toMatchObject({
    data: { reason: 'own-explicit-over-owned' },
    exitCode: 1,
    message: expect.stringContaining('dev:stop --release --android'),
  });
  expect(readBindingFile(file)).toEqual({ kind: 'binding', binding });
  expect(tools.killed).toEqual([]);
});

it('binds another serial over an own spawned emulator whose pid is dead', async () => {
  const tools = fakeTools({
    emulators: [{ serial: 'emulator-5556', state: 'device' }],
    alivePids: [],
  });
  const file = bindingPathFor(ROOT, 'android', 'local-android');
  writeBinding(
    file,
    androidBindingFor(ROOT, 'emulator-5554', {
      kind: 'spawned',
      avd: AVD,
      port: 5554,
      emulatorPid: 4001,
    })
  );
  expect(
    await acquireDeviceAsync(ROOT, 'android', {
      explicit: named('emulator-5556', ['--android']),
      tools,
    })
  ).toMatchObject({ action: 'explicit', device: { serial: 'emulator-5556' } });
  expect(readBindingFile(file)).toMatchObject({
    binding: { device: { serial: 'emulator-5556', origin: { kind: 'explicit' } } },
  });
  expect(tools.killed).toEqual([]);
});

it('preview reports a foreign owner without changing its expired binding or running cleanup', async () => {
  const { previewExplicitDeviceAsync } = await import('../preview');
  const tools = fakeTools({ simulators: [human] });
  const binding = bindingFor(OTHER, 'HUMAN', { expiresAt: '2020-01-01T00:00:00Z' });
  writeBinding(file(OTHER), binding);
  await expect(previewExplicitDeviceAsync(ROOT, 'ios', named('HUMAN'), tools)).rejects.toThrow(
    'bound to the worktree /work/other'
  );
  expect(readBindingFile(file(OTHER))).toEqual({ kind: 'binding', binding });
  expect(readBindingFile(file())).toEqual({ kind: 'none' });
  expect(tools.calls.every(([command]) => command === 'list')).toBe(true);
});

it('preview says which device it binds, whose expired binding it takes, and what it deletes', async () => {
  const { previewExplicitDeviceAsync } = await import('../preview');
  const tools = fakeTools({
    simulators: [human, { udid: 'OLD', name: 'agent-cli 0000', state: 'Booted' }],
  });
  const own = bindingFor(ROOT, 'OLD');
  const foreign = bindingFor(OTHER, 'HUMAN', { expiresAt: '2020-01-01T00:00:00Z' });
  if (foreign.device.backend === 'local-ios') foreign.device.origin = 'explicit';
  writeBinding(file(), own);
  writeBinding(file(OTHER), foreign);
  expect((await previewExplicitDeviceAsync(ROOT, 'ios', named('my iphone'), tools)).summary).toBe(
    'Will bind My iPhone (HUMAN), taken over from /work/other (lease expired); will delete agent-cli 0000 (replaced by --device).'
  );
  expect(readBindingFile(file())).toEqual({ kind: 'binding', binding: own });
  expect(readBindingFile(file(OTHER))).toEqual({ kind: 'binding', binding: foreign });
  expect(tools.calls.every(([command]) => command === 'list')).toBe(true);
});

it('reuses an explicitly named owned Android instance while adb still lists it offline', async () => {
  const tools = fakeTools({
    emulators: [{ serial: 'emulator-5554', state: 'offline', pid: 4001 }],
  });
  const file = bindingPathFor(ROOT, 'android', 'local-android');
  const binding = androidBindingFor(ROOT, 'emulator-5554', {
    kind: 'spawned',
    avd: AVD,
    port: 5554,
    emulatorPid: 4001,
  });
  writeBinding(file, binding);
  expect(
    await acquireDeviceAsync(ROOT, 'android', { explicit: named('emulator-5554'), tools })
  ).toMatchObject({ action: 'reused', device: binding.device });
  expect(tools.spawned).toEqual([]);
});

it.each(['offline', 'unauthorized', 'no permissions'] as const)(
  'refuses a serial adb lists %s as not ready, and names it again in the How',
  async (state) => {
    const { previewExplicitDeviceAsync } = await import('../preview');
    const tools = fakeTools({ emulators: [{ serial: 'R58N123', state }] });
    const explicit = named('R58N123', ['--android']);
    const refusal = {
      data: { reason: 'explicit-not-ready', state },
      exitCode: 7,
      suggestedCommand: 'npx @expo/agent-cli dev --android --device R58N123 --detach --wait-ready',
    };
    await expect(
      previewExplicitDeviceAsync(ROOT, 'android', explicit, tools)
    ).rejects.toMatchObject(refusal);
    await expect(acquireDeviceAsync(ROOT, 'android', { explicit, tools })).rejects.toMatchObject(
      refusal
    );
    expect(readBindingFile(bindingPathFor(ROOT, 'android', 'local-android'))).toEqual({
      kind: 'none',
    });
  }
);

it('explicit-android-needs-only-adb', async () => {
  const { previewExplicitDeviceAsync } = await import('../preview');
  const tools = fakeTools({ emulators: [{ serial: 'R58N123', state: 'device' }] });
  tools.emulatorList = vi.fn(async () => ({
    stdout: '',
    stderr: '',
    exitCode: null,
    spawnError: Object.assign(new Error('spawn emulator ENOENT'), { code: 'ENOENT' }),
  }));
  expect(
    (await previewExplicitDeviceAsync(ROOT, 'android', named('R58N123'), tools)).device
  ).toMatchObject({
    serial: 'R58N123',
    origin: { kind: 'explicit' },
  });
  expect(
    await acquireDeviceAsync(ROOT, 'android', { explicit: named('R58N123'), tools })
  ).toMatchObject({
    action: 'explicit',
    device: { serial: 'R58N123' },
  });
  expect(readBindingFile(bindingPathFor(ROOT, 'android', 'local-android'))).toMatchObject({
    binding: { device: { serial: 'R58N123', origin: { kind: 'explicit' } } },
  });
  await releaseWorktreeDevicesAsync(ROOT, { tools });
  expect(await acquireDeviceAsync(ROOT, 'android', { tools })).toMatchObject({
    action: 'reused',
    device: { serial: 'R58N123', origin: { kind: 'explicit' } },
  });
  expect(tools.emulatorList).not.toHaveBeenCalled();
  expect(tools.calls.some(([command]) => command === 'emulator')).toBe(false);
  tools.emulators.length = 0;
  await expect(acquireDeviceAsync(ROOT, 'android', { tools })).rejects.toMatchObject({
    code: 'EMULATOR_NOT_RUNNABLE',
  });
});

it('binds a phone by the model adb lists, and refuses a model two devices list', async () => {
  const phone = { serial: 'R58N123', state: 'device' as const, model: 'SM_G960W' };
  const tools = fakeTools({ emulators: [phone, { serial: 'emulator-5554', state: 'device' }] });
  expect(
    await acquireDeviceAsync(ROOT, 'android', { explicit: named('sm_g960w'), tools })
  ).toMatchObject({ action: 'explicit', device: { serial: 'R58N123' } });
  await expect(
    acquireDeviceAsync(OTHER, 'android', {
      explicit: named('sdk_gphone64_arm64', ['--android']),
      tools: fakeTools({
        emulators: [
          { serial: 'emulator-5554', state: 'device' },
          { serial: 'emulator-5556', state: 'device' },
        ],
      }),
    })
  ).rejects.toMatchObject({
    data: { reason: 'explicit-not-found', matches: ['emulator-5554', 'emulator-5556'] },
    suggestedCommand:
      'npx @expo/agent-cli dev --android --device emulator-5554 --detach --wait-ready',
  });
});

it('binds a phone on Wi-Fi whose adb serial has a space, by model or by serial', async () => {
  const serial = 'adb-ZY22KPLGQ9-AbCd (2)._adb-tls-connect._tcp';
  const phone = { serial, state: 'device' as const, model: 'moto_g55_5G' };
  for (const [root, query] of [
    [ROOT, 'moto_g55_5G'],
    [OTHER, serial],
  ] as const) {
    expect(
      await acquireDeviceAsync(root, 'android', {
        explicit: named(query),
        tools: fakeTools({ emulators: [{ ...phone }] }),
      })
    ).toMatchObject({ action: 'explicit', device: { serial } });
    await releaseWorktreeDevicesAsync(root, { tools: fakeTools({ emulators: [{ ...phone }] }) });
  }
});

it('refreshes the AVD inventory if a USB binding is removed during discovery', async () => {
  const tools = fakeTools({ emulators: [{ serial: 'USB', state: 'device' }] });
  const file = bindingPathFor(ROOT, 'android', 'local-android');
  writeBinding(file, androidBindingFor(ROOT, 'USB', { kind: 'explicit' }));
  const adb = tools.adb;
  vi.spyOn(tools, 'adb').mockImplementationOnce(async (args, options) => {
    const result = await adb(args, options);
    removeBindingFile(file);
    return result;
  });

  expect(await acquireDeviceAsync(ROOT, 'android', { tools })).toMatchObject({
    action: 'spawned',
    device: { serial: 'emulator-5554' },
  });
  const listedAvds = tools.calls.findIndex(
    ([command, arg]) => command === 'emulator' && arg === '-list-avds'
  );
  expect(listedAvds).toBeGreaterThanOrEqual(0);
  expect(tools.lockedAt[listedAvds]).toBe(false);
});

it('reuses an own USB binding adb lists unauthorized, and lists no AVD', async () => {
  const tools = fakeTools({ emulators: [{ serial: 'R58N123', state: 'unauthorized' }] });
  writeBinding(
    bindingPathFor(ROOT, 'android', 'local-android'),
    androidBindingFor(ROOT, 'R58N123', { kind: 'explicit' })
  );

  expect(await acquireDeviceAsync(ROOT, 'android', { tools })).toMatchObject({
    action: 'reused',
    device: { serial: 'R58N123', origin: { kind: 'explicit' } },
  });
  expect(tools.calls.some(([command]) => command === 'emulator')).toBe(false);
});

it('refreshes the AVD inventory if an unauthorized USB binding is removed during discovery', async () => {
  const tools = fakeTools({ emulators: [{ serial: 'USB', state: 'unauthorized' }] });
  const file = bindingPathFor(ROOT, 'android', 'local-android');
  writeBinding(file, androidBindingFor(ROOT, 'USB', { kind: 'explicit' }));
  const adb = tools.adb;
  vi.spyOn(tools, 'adb').mockImplementationOnce(async (args, options) => {
    const result = await adb(args, options);
    removeBindingFile(file);
    return result;
  });

  expect(await acquireDeviceAsync(ROOT, 'android', { tools })).toMatchObject({
    action: 'spawned',
    device: { serial: 'emulator-5554' },
  });
});
