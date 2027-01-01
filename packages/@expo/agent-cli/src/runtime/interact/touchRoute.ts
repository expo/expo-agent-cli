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
const SNAPSHOT_ARGS = ['snapshot', '-i'];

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
  return {
    open: localCommand(['open', appId ?? '<app-id>'], device),
    press: localCommand(PRESS_ARGS),
  };
}

/**
 * The command that shows what is in front of the app. Null when the device is not known. On an EAS
 * session it also prints a ref for each button. Not `open`: that command can start the app again,
 * and the dialog goes away with the app.
 */
export function readDialogCommand(device: SelectedDevice | null): string | null {
  if (device == null) return null;
  return device.backend === 'cloud'
    ? cloudExecCommand(SNAPSHOT_ARGS)
    : localCommand(['alert', 'get'], device);
}

function localCommand(controllerArgs: string[], device: SelectedDevice | null = null): string {
  const args = [...controllerArgs];
  if (device?.backend === 'local-ios') {
    args.push('--udid', device.udid);
  } else if (device?.backend === 'local-android') {
    args.push('--serial', device.serial);
  }
  return shellLine(['npx', AGENT_DEVICE_SPEC, ...args]);
}
