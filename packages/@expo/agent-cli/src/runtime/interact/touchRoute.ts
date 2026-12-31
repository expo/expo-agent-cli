// @ref llp/0018-interaction-commands.rfc.md §A tap on a switch toggles it — the `no-handler` refusal.
import { AGENT_DEVICE_SPEC, cloudExecCommand } from '../../device/cloudSimulator';
import { shellLine } from '../../utils/shellLine';
import type { SelectedDevice } from '../targetSelection';

/** Where a real touch goes: the device this run read, and the app's id from its debugger target. */
export interface TouchTarget {
  device: SelectedDevice | null;
  appId: string | null;
}

/** The two commands of a real touch: `open` prints the screen with its refs, `press` takes one. */
export interface TouchRoute {
  open: string;
  press: string;
}

// Named args, so that `src/lint/foreignFlags.ts` sees each option.
const PRESS_ARGS = ['press', '@eN', '--settle'];

/** The route on an EAS session, whose device `simulator:exec` picks. */
export function easTouchRoute(appId: string | null): TouchRoute {
  return {
    open: cloudExecCommand(['open', appId ?? '<app-id>']),
    press: cloudExecCommand(PRESS_ARGS),
  };
}

/** The route on the device this run read. With no device, `open` names none. */
export function touchRoute({ device, appId }: TouchTarget): TouchRoute {
  if (device?.backend === 'cloud') {
    return easTouchRoute(appId);
  }
  const openArgs = ['open', appId ?? '<app-id>'];
  if (device?.backend === 'local-ios') {
    openArgs.push('--udid', device.udid);
  } else if (device?.backend === 'local-android') {
    openArgs.push('--serial', device.serial);
  }
  return { open: localCommand(openArgs), press: localCommand(PRESS_ARGS) };
}

function localCommand(controllerArgs: string[]): string {
  return shellLine(['npx', AGENT_DEVICE_SPEC, ...controllerArgs]);
}
