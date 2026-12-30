// @ref llp/0004-smart-start-and-project-state.rfc.md §A native change beside a running dev server
import { easBuildLocation, localBuildLocation } from '../../toolchain/planLocation';
import type { BuildBackendChoice } from '../../toolchain/selectBackend';
import { rebuildNeed, sessionRebuildNeed } from '../rebuildNeed';

const builds = { buildLocation: localBuildLocation('ios', null) };
const serves = { buildLocation: null };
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
    // The build record lags behind a build whose dev server still runs.
    ['the plan builds and the app carries the project fingerprint', builds, 'up-to-date', 'none'],
    ['the plan only serves and the app is stale', serves, 'rebuild-required', 'none'],
    ['the plan builds on EAS by detection alone', implicitEas, 'rebuild-required', 'none'],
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
  ] as const)(`%s`, (_name, app, project, need) => {
    expect(sessionRebuildNeed(app, project)).toBe(need);
  });
});
