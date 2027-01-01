// @ref llp/0005-runtime-loop-tools.rfc.md §The iOS open dialog
import {
  AGENT_DEVICE_SPEC,
  acceptCloudAlertAsync,
  isOpenInAppAlert,
  readCloudAlertAsync,
  readControllerError,
} from '../device/cloudSimulator';
import { firstLine } from '../utils/text';
import type { NavigatePlatform } from './device';

/**
 * The one system dialog this command answers, and what it took to establish that it was the one.
 *
 * `found` and `accepted` are separate facts because the interesting case is `found: true` with
 * `accepted: false` — an alert was on the screen and it was **not** the one this run's own link
 * raised, so it was left alone and named instead.
 */
export interface AlertCheck {
  /** Whether the device was asked what alert it had. */
  checked: boolean;
  /** Whether the controller reported an alert at all. */
  found: boolean;
  /** Whether this run answered it. */
  accepted: boolean;
  /** The controller command that read it, for reproducing the step by hand. */
  command: string;
  /** What happened, in the words of whichever layer said it. */
  reason: string;
}

/**
 * Read the alert on a cloud session's device, and answer the one this run's own link raised.
 *
 * **Why this command answers a system dialog at all.** llp/0008 keeps this CLI out of the business
 * of granting permissions on somebody's behalf, and that is not what this is. The caller ran
 * `--eas <route>`, which *is* the instruction "open this route on the cloud simulator". iOS then
 * asked whether it may do the thing that was just asked for, on a machine in a datacenter with
 * nobody in front of it. Answering it completes the requested action and authorises nothing beyond
 * it — and the precedent is in `openRoute.ts`: the Android stuck-app recovery is already automatic rather
 * than suggested, "because the state it clears is one this command caused" [decided — wave 23,
 * llp/0005 §Cloud simulator].
 *
 * **What keeps that from becoming "answer any prompt".** Four gates, and all four are cheap:
 *
 *  1. only on `--eas` — a dialog on the machine at somebody's desk has somebody at it;
 *  2. only after **this run's own** open exited 0;
 *  3. only when nothing attached after a first wait, so the happy path spends no verb;
 *  4. the alert is **read before it is answered**, and answered only when it names the app the URL
 *     was for. Anything else is reported and left on the screen.
 *
 * Never throws: a controller that refuses the read is a fact about the device, and this is a
 * recovery inside a check that already has an honest answer without it.
 */
export async function resolveOpenDialogAsync({
  sessionId,
  projectRoot,
  platform,
  appLabels,
}: {
  sessionId: string;
  projectRoot: string;
  platform: NavigatePlatform;
  /** The names that the dialog can give the app: its display name, or its id. */
  appLabels: string[];
}): Promise<AlertCheck> {
  const read = await readCloudAlertAsync({ projectRoot, sessionId }).catch((error: unknown) => ({
    command: `${AGENT_DEVICE_SPEC} alert get`,
    stdout: '',
    stderr: error instanceof Error ? error.message : String(error),
    exitCode: null,
    spawnError: null,
    binPath: null,
  }));
  const output = `${read.stdout}\n${read.stderr}`;
  const base = { checked: true, command: read.command };

  // The two empty answers of the controller: exit 1 with `Error (COMMAND_FAILED): alert not found`
  // [observed — 2026-08-27], and exit 0 with `No alert visible` [observed — agent-device 0.22.21 on
  // an EAS iOS session, 2027-01-01].
  const controller = read.exitCode === 0 ? null : readControllerError(output);
  const isEmpty =
    read.exitCode === 0
      ? read.stdout.trim() === 'No alert visible'
      : controller?.message.toLowerCase().includes('not found') === true;
  if (read.exitCode !== 0 || isEmpty) {
    return {
      ...base,
      found: false,
      accepted: false,
      reason: isEmpty
        ? 'the device had no alert on it, so nothing was blocking the link'
        : `the alert on the device could not be read (${controller?.message ?? (firstLine(read.stderr) || `exit ${read.exitCode ?? 'on a signal'}`)})`,
    };
  }
  const appLabel = appLabels.find((label) => isOpenInAppAlert(output, label));
  if (appLabel == null) {
    return {
      ...base,
      found: true,
      accepted: false,
      // Named rather than answered, and named with what it said: an alert this run did not cause is
      // not this run's to dismiss, and a reader who can see its text can decide.
      reason: `an alert was on the device and it does not name ${appLabels.join(' or ')}, so it is not the dialog this link raised and it was left alone: ${firstLine(read.stdout) || firstLine(read.stderr)}`,
    };
  }

  const accepted = await acceptCloudAlertAsync({ projectRoot, sessionId }).catch(() => null);
  if (accepted == null || accepted.exitCode !== 0) {
    return {
      ...base,
      found: true,
      accepted: false,
      reason: `the "open in ${appLabel}" dialog was on the device and the controller refused to accept it (${accepted == null ? 'the verb could not be run' : (readControllerError(`${accepted.stderr}\n${accepted.stdout}`)?.message ?? `exit ${accepted.exitCode ?? 'on a signal'}`)})`,
    };
  }
  return {
    ...base,
    found: true,
    accepted: true,
    reason: `the system asked whether to open the link in ${appLabel} — a dialog nothing on a ${platform} cloud simulator is there to answer — and this run accepted it`,
  };
}
