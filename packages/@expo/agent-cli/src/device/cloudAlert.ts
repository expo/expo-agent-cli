// @ref llp/0005-runtime-loop-tools.rfc.md §Cloud simulator
// The dialog on the device of an EAS session, as the controller of the session reads and answers it.
import { firstLine } from '../utils/text';
import {
  AGENT_DEVICE_SPEC,
  runCloudVerbAsync,
  type CloudVerbOptions,
  type CloudVerbResult,
} from './cloudSimulator';
import { controllerDataOf, controllerErrorOf, describeControllerError } from './controllerAnswer';

interface VisibleAlert {
  status: 'visible';
  title: string | null;
  message: string | null;
  buttons: string[];
  /** iOS gives this answer also for an open sheet or popover, which can be the app's own. */
  canBeSheet: boolean;
  /** The controller marks this as the prompt of iOS to open a link, in each language of the device. */
  isOpenPrompt: boolean;
}

/** `unknown` is a read that gave no answer. It never means that there is no dialog. */
export type CloudAlert = VisibleAlert | { status: 'none' } | { status: 'unknown'; reason: string };

interface CloudAlertRead {
  alert: CloudAlert;
  /** The controller command, for a person who repeats the step. */
  command: string;
}

/** `agent-device alert <action>`. No `--platform`: a session has one device. */
function buildCloudAlertArgs(action: 'get' | 'accept'): string[] {
  return ['alert', action];
}

/** Read the dialog. Never throws: a controller that cannot answer is `unknown`. */
export async function readCloudAlertAsync(options: CloudVerbOptions): Promise<CloudAlertRead> {
  try {
    const run = await runCloudVerbAsync(buildCloudAlertArgs('get'), options);
    return { alert: parseAlert(run), command: run.command };
  } catch (error: unknown) {
    return {
      alert: {
        status: 'unknown',
        reason: firstLine(error instanceof Error ? error.message : String(error)),
      },
      command: `${AGENT_DEVICE_SPEC} ${buildCloudAlertArgs('get').join(' ')}`,
    };
  }
}

/**
 * Read the dialog that is in front of the app. An answer that can be a sheet must also have the
 * element of an alert on the screen. Not when the app is not active: a sheet of the app leaves it
 * active, and a dialog of the system is not in the elements of the app.
 */
export async function readCloudDialogAsync(
  options: CloudVerbOptions,
  { isAppActive }: { isAppActive: boolean }
): Promise<CloudAlert> {
  const { alert } = await readCloudAlertAsync(options);
  if (alert.status !== 'visible' || !alert.canBeSheet || !isAppActive) {
    return alert;
  }
  if (await isAlertOnScreenAsync(options)) {
    return alert;
  }
  return {
    status: 'unknown',
    reason: "it found a dialog or an open sheet, and a sheet can be the app's own",
  };
}

/** `--raw`, because the regular tree leaves out an alert that has no title. Never throws. */
async function isAlertOnScreenAsync(options: CloudVerbOptions): Promise<boolean> {
  // A named value, so that `src/lint/foreignFlags.ts` sees the option.
  const snapshotArgs = ['snapshot', '--raw'];
  try {
    return hasAlertElement(await runCloudVerbAsync(snapshotArgs, options));
  } catch {
    return false;
  }
}

/**
 * Whether the answer of `snapshot --json` has an alert. `agent-device` 0.22.22 has two readers for
 * an iOS screen. One gives an alert the type `Alert`. The other gives it the type `Group`, and only
 * the UIKit class in `role` names it, so the selector `role=alert` does not find it.
 */
export function hasAlertElement(run: Pick<CloudVerbResult, 'controller'>): boolean {
  const nodes = controllerDataOf(run)?.nodes;
  return (
    Array.isArray(nodes) &&
    nodes.some(
      (node) =>
        field(node, 'type') === 'Alert' ||
        text(field(node, 'role'))?.startsWith('_UIAlertController') === true
    )
  );
}

/** Press the default accept button. Returns why the controller refused, or null. Never throws. */
export async function acceptCloudAlertAsync(options: CloudVerbOptions): Promise<string | null> {
  try {
    const run = await runCloudVerbAsync(buildCloudAlertArgs('accept'), options);
    return run.exitCode === 0 ? null : refusalOf(run);
  } catch (error: unknown) {
    return firstLine(error instanceof Error ? error.message : String(error));
  }
}

/**
 * The answer of `agent-device` 0.22.22, read from its source. A visible dialog has two shapes:
 * Android `{status, alert: {title, message, buttons}}`, and iOS `{message: <title>, items: <buttons>}`.
 */
export function parseAlert(run: FailedRun): CloudAlert {
  const data = controllerDataOf(run);
  const { status, alert, items } = data ?? {};
  if (status === 'none') {
    return { status };
  }
  if (status === 'visible') {
    return visibleAlert(field(alert, 'title'), field(alert, 'message'), field(alert, 'buttons'));
  }
  if (Array.isArray(items)) {
    return {
      ...visibleAlert(data?.message, null, items),
      canBeSheet: true,
      isOpenPrompt: data?.launchConfirmationPrompt === true,
    };
  }
  return {
    status: 'unknown',
    reason:
      status === 'undecided'
        ? 'the controller saw a possible dialog and could not read it'
        : refusalOf(run),
  };
}

function visibleAlert(title: unknown, message: unknown, buttons: unknown): VisibleAlert {
  return {
    status: 'visible',
    title: text(title),
    message: text(message),
    buttons: Array.isArray(buttons) ? buttons.filter((label) => typeof label === 'string') : [],
    canBeSheet: false,
    isOpenPrompt: false,
  };
}

type FailedRun = Pick<CloudVerbResult, 'controller' | 'stderr' | 'exitCode'>;

function refusalOf(run: FailedRun): string {
  // The deadline of a verb ends its process.
  if (run.exitCode == null) return 'it gave no answer in time';
  const error = controllerErrorOf(run);
  return error ? describeControllerError(error) : firstLine(run.stderr) || `exit ${run.exitCode}`;
}

function field(value: unknown, key: string): unknown {
  return value != null && typeof value === 'object' ? Reflect.get(value, key) : undefined;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}
