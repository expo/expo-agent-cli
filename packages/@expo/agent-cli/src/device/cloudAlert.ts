// @ref llp/0005-runtime-loop-tools.rfc.md §Cloud simulator
// The dialog on the device of an EAS session, as the controller of the session reads and answers it.
import { firstLine } from '../utils/text';
import {
  AGENT_DEVICE_SPEC,
  runCloudVerbAsync,
  type CloudRunResult,
  type CloudVerbOptions,
} from './cloudSimulator';

export interface VisibleAlert {
  status: 'visible';
  title: string | null;
  message: string | null;
  buttons: string[];
  /** iOS gives this answer also for an open sheet or popover, which can be the app's own. */
  canBeSheet: boolean;
}

/** `unknown` is a read that gave no answer. It never means that there is no dialog. */
export type CloudAlert = VisibleAlert | { status: 'none' } | { status: 'unknown'; reason: string };

interface CloudAlertRead {
  alert: CloudAlert;
  /** The controller command, for a person who repeats the step. */
  command: string;
}

/** `agent-device alert <action> --json`. No `--platform`: a session has one device. */
function buildCloudAlertArgs(action: 'get' | 'accept'): string[] {
  // A named value, so that `src/lint/foreignFlags.ts` sees the option.
  const alertArgs = ['alert', action, '--json'];
  return alertArgs;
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
  const snapshotArgs = ['snapshot', '--raw', '--json'];
  try {
    const { stdout } = await runCloudVerbAsync(snapshotArgs, options);
    return hasAlertElement(stdout);
  } catch {
    return false;
  }
}

/**
 * Whether the answer of `snapshot --json` has an alert. `agent-device` 0.22.22 has two readers for
 * an iOS screen. One gives an alert the type `Alert`. The other gives it the type `Group`, and only
 * the UIKit class in `role` names it, so the selector `role=alert` does not find it.
 */
export function hasAlertElement(stdout: string): boolean {
  const nodes = field(field(parseEnvelope(stdout), 'data'), 'nodes');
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
export function parseAlert(
  run: Pick<CloudRunResult, 'stdout' | 'stderr' | 'exitCode'>
): CloudAlert {
  const data = field(parseEnvelope(run.stdout), 'data');
  const status = field(data, 'status');
  const alert = field(data, 'alert');
  const items = field(data, 'items');
  if (status === 'none') {
    return { status };
  }
  if (status === 'visible') {
    return visibleAlert(field(alert, 'title'), field(alert, 'message'), field(alert, 'buttons'));
  }
  if (Array.isArray(items)) {
    return { ...visibleAlert(field(data, 'message'), null, items), canBeSheet: true };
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
  };
}

/**
 * Whether the dialog is iOS that asks to open a URL in a named app: `Open in "Expo Go"?`.
 *
 * A permission prompt also names the app, so the title must say `open` too: to answer another
 * dialog grants something that the caller did not ask for (llp/0008).
 *
 * @param appLabel the display name or the bundle id. The last part of the id also matches.
 */
export function isOpenInAppAlert({ title }: VisibleAlert, appLabel: string): boolean {
  const words = title?.toLowerCase() ?? '';
  const names = [appLabel, appLabel.split('.').pop() ?? appLabel]
    .map((name) => name.trim().toLowerCase())
    .filter((name) => name.length >= 3);
  return words.includes('open') && names.some((name) => words.includes(name));
}

function refusalOf({
  stdout,
  stderr,
  exitCode,
}: Pick<CloudRunResult, 'stdout' | 'stderr' | 'exitCode'>): string {
  // The deadline of a verb ends its process.
  if (exitCode == null) return 'it gave no answer in time';
  return (
    text(field(field(parseEnvelope(stdout), 'error'), 'message')) ??
    (firstLine(stderr) || `exit ${exitCode}`)
  );
}

function parseEnvelope(stdout: string): unknown {
  try {
    return JSON.parse(stdout);
  } catch {
    return null;
  }
}

function field(value: unknown, key: string): unknown {
  return value != null && typeof value === 'object' ? Reflect.get(value, key) : undefined;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}
