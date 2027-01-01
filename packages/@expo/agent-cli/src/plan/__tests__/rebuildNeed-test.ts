// @ref llp/0004-smart-start-and-project-state.rfc.md §A native change beside a running dev server
import { easBuildLocation, localBuildLocation } from '../../toolchain/planLocation';
import type { BuildBackendChoice } from '../../toolchain/selectBackend';
import { checkInstalledAppAsync } from '../../installedApp/installedAppAsync';
import { readRebuildNeedAsync, rebuildNeed, sessionRebuildNeed } from '../rebuildNeed';

vi.mock('../../installedApp/installedAppAsync', () => ({ checkInstalledAppAsync: vi.fn() }));

const builds = { buildLocation: localBuildLocation('ios', null) };
const serves = { buildLocation: null };
const installs = { buildLocation: null, steps: [{ id: 'install' }, { id: 'start' }] };
const chosenEas = {
  buildLocation: easBuildLocation('ios', {
    runsOn: 'eas',
    source: 'flag',
    implicit: false,
  } as BuildBackendChoice),
};
const implicitEas = {
  buildLocation: easBuildLocation('ios', {
    runsOn: 'eas',
    source: 'toolchain',
    implicit: true,
    because: 'no Xcode',
  } as BuildBackendChoice),
};

describe(rebuildNeed, () => {
  it.each([
    [
      'the plan builds and the app carries another fingerprint',
      builds,
      'rebuild-required',
      'proven',
    ],
    ['the plan builds and the device could not say', builds, 'unknown', 'likely'],
    ['the plan builds and the device was not asked', builds, null, 'likely'],
    // A build made outside this CLI has no record.
    ['the plan builds and the app carries the project fingerprint', builds, 'up-to-date', 'none'],
    ['the plan installs and the device does not have the app', installs, 'unknown', 'missing'],
    ['the plan only serves and the app is stale', serves, 'rebuild-required', 'none'],
    ['the plan builds on EAS by detection alone', implicitEas, 'rebuild-required', 'none'],
    [
      'the plan builds because EAS did not answer',
      { ...chosenEas, easLookupFailure: 'timed out' },
      null,
      'none',
    ],
  ] as const)(`%s`, (_name, plan, installed, need) => {
    expect(rebuildNeed(plan, installed)).toBe(need);
  });
});

describe(sessionRebuildNeed, () => {
  const built = { fingerprint: 'a' };

  it.each([
    ['the project still matches the build', built, { expoGo: false, fingerprint: 'a' }, 'none'],
    ['the project changed', built, { expoGo: false, fingerprint: 'b' }, 'proven'],
    ['the project cannot be hashed', built, { expoGo: false, fingerprint: null }, 'none'],
    ['Expo Go runs the project', 'expo-go', { expoGo: true, fingerprint: 'b' }, 'none'],
    ['the project outgrew Expo Go', 'expo-go', { expoGo: false, fingerprint: null }, 'proven'],
    ['the run wants Expo Go on a build', built, { expoGo: true, fingerprint: 'a' }, 'proven'],
    ['Expo Go runs an unknown target', 'expo-go', { expoGo: null, fingerprint: 'b' }, 'none'],
    ['the project changed, unknown target', built, { expoGo: null, fingerprint: 'b' }, 'proven'],
  ] as const)(`%s`, (_name, app, project, need) => {
    expect(sessionRebuildNeed(app, project)).toBe(need);
  });
});

it.each([
  ['local', 'none'],
  ['eas', 'likely'],
] as const)(
  `a current app on the local device decides for a %s device: %s`,
  async (deviceBackend, need) => {
    vi.stubEnv('AGENT_CLI_NO_DEVICE', '');
    vi.mocked(checkInstalledAppAsync).mockResolvedValue({
      platforms: { ios: { status: 'up-to-date' } },
    } as any);

    expect(await readRebuildNeedAsync('/project', 'ios', chosenEas, { deviceBackend })).toBe(need);
  }
);
