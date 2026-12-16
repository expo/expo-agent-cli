import { fakeTools } from '../../deviceBinding/__tests__/fakeTools';
import { spawnCaptureAsync, type SpawnCaptureResult } from '../../utils/spawnCapture';
import { resolveTargetSelectionAsync } from '../resolveTargetSelection';
import {
  classifyTargets,
  deviceInventoryForSelectionAsync,
  refreshDeviceInventoryAsync,
  type TargetSelection,
} from '../targetSelection';
import { collisionSocketLiveAsync } from '../targetLiveness';
import { scopedListClassifier } from '../waitReady';
import { makeDeviceInventory, makeTarget, makeTargetSelection } from './targetSelectionFixtures';
import { mockPlatform } from '../../utils/__tests__/mockPlatform';

vi.mock('../targetLiveness', () => ({ collisionSocketLiveAsync: vi.fn(async () => true) }));
vi.mock('../../utils/spawnCapture', () => ({ spawnCaptureAsync: vi.fn() }));

const target = makeTarget();

afterEach(() => {
  vi.resetAllMocks();
});

it.each([
  { name: 'successful empty inventory', stdout: '{"devices":{}}', readable: true },
  { name: 'rejected lookup', reject: true },
  { name: 'failed command', exitCode: 1, stdout: '{"devices":{}}' },
  { name: 'timed out command', exitCode: null, stdout: '{"devices":{}}' },
  { name: 'invalid JSON', stdout: '{' },
  { name: 'null response', stdout: 'null' },
  { name: 'missing devices', stdout: '{}' },
  { name: 'invalid devices container', stdout: '{"devices":[]}' },
  { name: 'invalid runtime list', stdout: '{"devices":{"ios":null}}' },
  { name: 'incomplete device entry', stdout: '{"devices":{"ios":[{"udid":"LOCAL"}]}}' },
])('cloud attribution after $name', async ({ stdout = '', exitCode = 0, reject, readable }) => {
  mockPlatform('darwin');
  const tools = fakeTools();
  vi.mocked(spawnCaptureAsync).mockImplementation(async (command, args) => {
    if (command !== 'xcrun') return tools.adb(args);
    if (reject) throw new Error('xcrun unavailable');
    return { stdout, stderr: '', exitCode } satisfies SpawnCaptureResult;
  });
  const { classifiedTargets } = await resolveTargetSelectionAsync({
    projectRoot: null,
    flags: { platform: 'ios', eas: true },
    targets: [target],
  });
  expect(classifiedTargets.read).toEqual(readable ? [target] : []);
  expect(classifiedTargets.undetermined).toEqual(readable ? [] : [target]);
});

// @ref llp/0005-runtime-loop-tools.rfc.md §Which app a run reads — the device tools.
it('does not ask simctl for an --android scope because another worktree holds an iOS lease', async () => {
  mockPlatform('darwin');
  vi.mocked(spawnCaptureAsync).mockResolvedValue({ stdout: '', stderr: '', exitCode: 1 });
  const selection = makeTargetSelection({ platform: { value: 'android', by: 'flag' } });
  const android = makeTarget({ appId: 'host.exp.exponent', deviceName: 'Pixel 9 - 15 - API 35' });
  const foreign = { udid: 'U9', name: 'iPhone 17', projectRoot: '/other', own: false };
  const inventory = makeDeviceInventory({ iosBindings: [foreign] });
  await refreshDeviceInventoryAsync([android], selection, inventory, null);
  expect(vi.mocked(spawnCaptureAsync).mock.calls.filter(([bin]) => bin === 'xcrun')).toEqual([]);
});

it('reads an Android session on a host with no adb and no simctl', async () => {
  mockPlatform('darwin');
  vi.mocked(spawnCaptureAsync).mockImplementation(async (command) => {
    if (command === 'xcrun') throw new Error('xcrun unavailable');
    return { stdout: '', stderr: '', exitCode: null, spawnError: new Error('spawn adb ENOENT') };
  });
  const session = makeTarget({ deviceName: 'sdk_gphone64_x86_64 - 15 - API 35' });
  const { classifiedTargets, deviceInventory } = await resolveTargetSelectionAsync({
    projectRoot: null,
    flags: { platform: 'android', eas: true },
    targets: [session],
  });
  expect(deviceInventory.androidDevices).toEqual([]);
  expect(classifiedTargets.read).toEqual([session]);
});

it.each(['linux', 'win32'] as const)(
  'allows cloud attribution without local iOS support on %s',
  async (platform) => {
    mockPlatform(platform);
    vi.mocked(spawnCaptureAsync).mockRejectedValue(new Error('tool unavailable'));
    const { classifiedTargets } = await resolveTargetSelectionAsync({
      projectRoot: null,
      flags: { platform: 'ios', eas: true },
      targets: [target],
    });
    expect(classifiedTargets.read).toEqual([target]);
    // A valid listing supplied by a tool shim still takes precedence over host capability.
    const tools = fakeTools({
      simulators: [{ udid: 'LOCAL', name: target.deviceName, state: 'Booted' }],
    });
    vi.mocked(spawnCaptureAsync).mockImplementation((command, args) =>
      command === 'xcrun' ? tools.simctl(args.slice(1)) : tools.adb(args)
    );
    const observed = await resolveTargetSelectionAsync({
      projectRoot: null,
      flags: { platform: 'ios', eas: true },
      targets: [target],
    });
    expect(observed.classifiedTargets.read).toEqual([]);
    expect(observed.classifiedTargets.skipped).toEqual([
      { target, classification: { group: 'other-device' } },
    ]);
  }
);

// @ref llp/0005-runtime-loop-tools.rfc.md §Which app a run reads — `--eas` with no platform.
describe('cloud attribution with no platform when adb gave no answer', () => {
  const emulator = makeTarget({
    id: '2',
    appId: 'dev.example.app',
    deviceName: 'sdk_gphone64_x86_64 - 15 - API 35',
  });

  async function classifyAsync(adbAnswers: boolean, targets: (typeof target)[]) {
    mockPlatform('darwin');
    vi.mocked(spawnCaptureAsync).mockImplementation(async (command) =>
      command === 'xcrun'
        ? { stdout: '{"devices":{}}', stderr: '', exitCode: 0 }
        : { stdout: 'List of devices attached\n', stderr: '', exitCode: adbAnswers ? 0 : 1 }
    );
    const { classifiedTargets } = await resolveTargetSelectionAsync({
      projectRoot: null,
      flags: { platform: null, eas: true },
      targets,
    });
    return classifiedTargets;
  }

  it('holds an Android-shaped target beside the session app', async () => {
    const classified = await classifyAsync(false, [emulator, target]);
    expect(classified.read).toEqual([]);
    expect(classified.undetermined).toEqual([emulator, target]);
  });

  it('holds a lone Android-shaped target', async () => {
    const classified = await classifyAsync(false, [emulator]);
    expect(classified.read).toEqual([]);
    expect(classified.undetermined).toEqual([emulator]);
  });

  it('still reads a lone unclaimed iOS target', async () => {
    const classified = await classifyAsync(false, [target]);
    expect(classified.read).toEqual([target]);
  });

  it('asks adb again on a later poll of a wait, and then reads the session app', async () => {
    let adbAnswers = false;
    mockPlatform('darwin');
    vi.mocked(spawnCaptureAsync).mockImplementation(async (command) =>
      command === 'xcrun'
        ? { stdout: '{"devices":{}}', stderr: '', exitCode: 0 }
        : { stdout: 'List of devices attached\n', stderr: '', exitCode: adbAnswers ? 0 : 1 }
    );
    const { targetSelection, deviceInventory } = await resolveTargetSelectionAsync({
      projectRoot: null,
      flags: { platform: null, eas: true },
      targets: [emulator],
    });
    const now = Date.now();
    const classify = scopedListClassifier(targetSelection, deviceInventory, [emulator], null);
    expect((await classify([emulator], now + 5000)).undetermined).toEqual([emulator]);
    adbAnswers = true;
    vi.spyOn(Date, 'now').mockReturnValue(now + 1100);
    expect((await classify([emulator], now + 5000)).read).toEqual([emulator]);
  });
});

// A unit test: at this layer the stub `adb` cannot open an Android app, so no e2e wait can attach a
// twin mid-run. The e2e row lives with the attach wait of `navigate`.
it('a wait poll asks `adb reverse` again when a twin of the bound model attached', async () => {
  mockPlatform('linux');
  let twinAttached = false;
  vi.mocked(spawnCaptureAsync).mockImplementation(async (command, args) => {
    if (command === 'xcrun') throw new Error('xcrun unavailable');
    if (args.includes('devices')) {
      const lines = ['List of devices attached', 'A\tdevice model:Pixel_9'];
      if (twinAttached) lines.push('B\tdevice model:Pixel_9');
      return { stdout: `${lines.join('\n')}\n`, stderr: '', exitCode: 0 };
    }
    if (args.includes('reverse')) {
      return {
        stdout: args[1] === 'A' ? 'host-1 tcp:8081 tcp:8081\n' : '',
        stderr: '',
        exitCode: 0,
      };
    }
    return { stdout: '', stderr: '', exitCode: 1 };
  });
  const selection: TargetSelection = {
    platform: { value: 'android', by: 'device' },
    device: { backend: 'local-android', serial: 'A' },
    bound: false,
  };
  const url = 'http://127.0.0.1:8081';
  const own = makeTarget({ deviceName: 'Pixel 9 - 15 - API 35' });
  const start = await deviceInventoryForSelectionAsync([], selection, null, url);
  twinAttached = true;
  const classify = scopedListClassifier(selection, start, [], url);
  const { read, undetermined } = await classify([own], Date.now() + 5000);
  expect({ read, undetermined }).toEqual({ read: [own], undetermined: [] });
});

describe('an EAS app sharing a local simulator name', () => {
  const header = 'PID\tStatus\tLabel\n';
  const selection = makeTargetSelection({
    device: { backend: 'cloud', deviceId: 'session' },
    platform: { value: 'ios', by: 'flag' },
  });

  function stubSimulator(probe: () => SpawnCaptureResult) {
    mockPlatform('darwin');
    const tools = fakeTools({
      simulators: [{ udid: 'LOCAL', name: target.deviceName, state: 'Booted' }],
    });
    vi.mocked(spawnCaptureAsync).mockImplementation(async (command, args) => {
      if (command !== 'xcrun') return tools.adb(args);
      if (args.includes('launchctl')) return probe();
      return tools.simctl(args.slice(1));
    });
  }

  it('rechecks the same page after an open when the debugger stopped answering', async () => {
    stubSimulator(() => ({ stdout: header, stderr: '', exitCode: 0 }));
    const inventory = await deviceInventoryForSelectionAsync([target], selection, null);
    expect(classifyTargets([target], selection, inventory).read).toEqual([target]);
    const classify = scopedListClassifier(selection, inventory, [target], null);
    vi.mocked(collisionSocketLiveAsync).mockResolvedValueOnce(false);
    expect((await classify([target], Date.now() + 5000)).read).toEqual([]);
  });

  it('discards the collision exception when discovery adds a stronger candidate', async () => {
    stubSimulator(() => ({ stdout: header, stderr: '', exitCode: 0 }));
    const inventory = await deviceInventoryForSelectionAsync([target], selection, null);
    const second = makeTarget({ id: '2', deviceName: 'iPhone 16' });
    expect(classifyTargets([target, second], selection, inventory).read).toEqual([second]);
  });

  it.each([
    { name: 'timed out', stdout: '', exitCode: null },
    {
      name: 'unrecognized row',
      stdout: header + '?\t0\tUIKitApplication:dev.example.app[123]\n',
      exitCode: 0,
    },
  ])(
    'retries a process check after $name without changing targets',
    async ({ stdout, exitCode }) => {
      let recovered = false;
      stubSimulator(() =>
        recovered
          ? { stdout: header + '-\t0\tcom.apple.dormant\n', stderr: '', exitCode: 0 }
          : { stdout, stderr: '', exitCode }
      );
      const inventory = await deviceInventoryForSelectionAsync([target], selection, null);
      const classify = scopedListClassifier(selection, inventory, [target], null);
      const now = Date.now();
      recovered = true;
      expect((await classify([target], now + 5000)).read).toEqual([]);
      vi.spyOn(Date, 'now').mockReturnValue(now + 1100);
      expect((await classify([target], now + 5000)).read).toEqual([target]);
    }
  );
});
