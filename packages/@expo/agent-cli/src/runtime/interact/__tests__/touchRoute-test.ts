import { AGENT_DEVICE_SPEC } from '../../../device/cloudSimulator';
import type { SelectedDevice } from '../../targetSelection';
import { readDialogCommand } from '../touchRoute';

it.each<[SelectedDevice | null, string | null]>([
  [
    { backend: 'local-ios', udid: 'SIM-1', name: 'iPhone 17' },
    `npx ${AGENT_DEVICE_SPEC} alert get --udid SIM-1`,
  ],
  [
    { backend: 'local-android', serial: 'emulator-5554' },
    `npx ${AGENT_DEVICE_SPEC} alert get --serial emulator-5554`,
  ],
  [
    { backend: 'cloud', deviceId: 'session' },
    `npx --yes eas-cli simulator:exec npx ${AGENT_DEVICE_SPEC} snapshot -i`,
  ],
  [null, null],
])('the command that reads a dialog on %o', (device, command) => {
  expect(readDialogCommand(device)).toBe(command);
});
