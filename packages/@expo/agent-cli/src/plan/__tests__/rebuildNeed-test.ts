// @ref llp/0004-smart-start-and-project-state.rfc.md §A native change beside a running dev server
import { easBuildLocation, localBuildLocation } from '../../toolchain/planLocation';
import type { BuildBackendChoice } from '../../toolchain/selectBackend';
import { rebuildNeed } from '../rebuildNeed';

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
    // `dev` would not build, so a stop and a `dev` would leave the same app.
    ['the plan only serves and the app is stale', serves, 'rebuild-required', 'none'],
    // A bare `dev` refuses that route, and `--eas` bills.
    ['the plan builds on EAS by detection alone', implicitEas, 'rebuild-required', 'none'],
    ['no plan could be made', null, 'rebuild-required', 'none'],
  ] as const)(`%s`, (_name, plan, installed, need) => {
    expect(rebuildNeed(plan, installed)).toBe(need);
  });
});
