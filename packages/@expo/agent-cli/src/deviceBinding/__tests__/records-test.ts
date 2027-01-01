import { vol } from 'memfs';

import { keptDevices } from '../records';
import { bindingPathFor } from '../registry';
import { PROGRAM_PREFIX } from '../../programName';
import { writeCloudBinding } from './fakeCloudBinding';
import type { Binding } from '../types';
import { androidBindingFor, bindingFor, writeBinding } from './fakeTools';

const ROOT = '/work/app';

beforeEach(() => vol.reset());

const live = { expiresAt: '2999-01-01T00:00:00.000Z' };
const parked = { expiresAt: '2020-01-01T00:00:00.000Z' };
const spawned = { kind: 'spawned' as const, avd: 'Pixel', port: 5554, emulatorPid: 5001 };

it.each<[string, Binding, string | null]>([
  ['a created simulator', bindingFor(ROOT, 'SIM', parked), '--ios to delete it'],
  // `--release` alone would also delete the simulator.
  [
    'a spawned emulator',
    androidBindingFor(ROOT, 'emulator-5554', spawned, live),
    '--android to end it',
  ],
  [
    'a named device',
    bindingFor(ROOT, 'SIM', { ...live, origin: 'explicit' }),
    '--ios to let another worktree use it',
  ],
  // `--release` already let go of it, so the command would change nothing.
  ['a released named device', bindingFor(ROOT, 'SIM', { ...parked, origin: 'explicit' }), null],
])('says what --release does with %s that a plain stop kept', (_case, binding, effect) => {
  const { platform, backend } = binding.device;
  writeBinding(bindingPathFor(ROOT, platform, backend), binding);

  const [kept] = keptDevices(ROOT);

  expect(kept).toMatchObject({ released: null, shutDown: false });
  expect(kept!.reason).toBe(
    effect && `still bound to this worktree; use ${PROGRAM_PREFIX} dev:stop --release ${effect}`
  );
});

it('names the runnable stop command in the reason of a kept cloud session', () => {
  writeCloudBinding(ROOT, 'ios', 'sess-1');

  expect(keptDevices(ROOT)[0]!.reason).toContain(`use ${PROGRAM_PREFIX} dev:stop --eas`);
});
