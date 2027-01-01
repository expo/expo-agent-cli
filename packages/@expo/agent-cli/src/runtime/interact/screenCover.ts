// @ref llp/0018-interaction-commands.rfc.md §What covers the app
// What is in front of the app. The component tree is the same with a dialog in front of it, so a
// report of the tree alone reads as the screen that the user sees.
import { readCloudDialogAsync, type CloudAlert } from '../../device/cloudAlert';
import type { CdpClient } from '../cdpClient';
import type { SelectedDevice } from '../targetSelection';
import { readDialogCommand } from './touchRoute';

/** The JSON shape: each key is always present. */
export interface ScreenCover {
  /** `unknown` is not "nothing": a sheet or a picker is in none of the reads. */
  kind: 'error-overlay' | 'native-dialog' | 'app-not-active' | 'unknown';
  /** The words of the dialog or of the error, from the app or from the system. */
  title: string | null;
  message: string | null;
  buttons: string[];
  /** What this run saw or did not look for, in the words of this CLI. */
  reason: string;
  /** The command that shows what is in front of the app, or null when there is none to suggest. */
  command: string | null;
}

/** The fields of an app-originated answer (llp/0008). */
export const UNTRUSTED_COVER_FIELDS = ['coveredBy.title', 'coveredBy.message', 'coveredBy.buttons'];

const APP_STATE_TIMEOUT_MS = 2_000;
/** A verb takes 3-4 s. The first one of an iOS session also starts the controller's runner. */
const DIALOG_TIMEOUT_MS = 30_000;

export function unknownCover(reason: string, command: string | null = null): ScreenCover {
  return { kind: 'unknown', title: null, message: null, buttons: [], reason, command };
}

/** For a run that stopped before it read the app. */
export const UNREAD_COVER = unknownCover('this run did not read the app');

export function errorOverlayCover(message: string): ScreenCover {
  return {
    ...unknownCover('LogBox, the error screen of React Native, is in front of the app'),
    kind: 'error-overlay',
    message,
  };
}

interface ReadCoverOptions {
  client: CdpClient;
  device: SelectedDevice | null;
  projectRoot: string | null | undefined;
  /** The log that LogBox shows, from the walk that this read completes. */
  errorOverlay: string | null;
  /** Ask the controller of an EAS session for a dialog. It takes seconds, and no local device has it. */
  lookForDialog: boolean;
}

/** Never throws: what cannot be read is `unknown`. */
export async function readScreenCoverAsync({
  client,
  device,
  projectRoot,
  errorOverlay,
  lookForDialog,
}: ReadCoverOptions): Promise<ScreenCover> {
  if (errorOverlay != null) {
    return errorOverlayCover(errorOverlay);
  }
  // Before the controller, whose runner is an app that can take the front.
  const appState = await readAppStateAsync(client);
  const isAppActive = appState !== 'inactive' && appState !== 'background';
  const dialog = lookForDialog ? await readDialogAsync(device, projectRoot, isAppActive) : null;
  const command = readDialogCommand(device);
  if (dialog?.status === 'visible') {
    return {
      kind: 'native-dialog',
      title: dialog.title,
      message: dialog.message,
      buttons: dialog.buttons,
      reason: 'a native dialog is in front of the app',
      command,
    };
  }
  if (!isAppActive) {
    return {
      ...unknownCover(
        `the app is not active: its state is "${appState}". A permission dialog, another app or a locked device can be in front of it`,
        command
      ),
      kind: 'app-not-active',
    };
  }
  if (dialog == null) {
    return unknownCover(
      'this run did not look for a native dialog, and the component tree never has one',
      command
    );
  }
  return dialog.status === 'none'
    ? unknownCover('no native dialog was found, but a sheet or a picker can be in front of the app')
    : unknownCover(
        `the controller could not tell if a native dialog is in front of the app: ${dialog.reason}`,
        command
      );
}

/** Null when no EAS session is there to ask. */
async function readDialogAsync(
  device: SelectedDevice | null,
  projectRoot: string | null | undefined,
  isAppActive: boolean
): Promise<CloudAlert | null> {
  if (projectRoot == null || device?.backend !== 'cloud' || device.deviceId == null) {
    return null;
  }
  return readCloudDialogAsync(
    { projectRoot, sessionId: device.deviceId, timeoutMs: DIALOG_TIMEOUT_MS },
    { isAppActive }
  );
}

/** The words on the cover. They come from the app or the system, so the caller fences them. */
export function coverWords({ kind, title, message, buttons }: ScreenCover): string | null {
  switch (kind) {
    case 'error-overlay':
      return `LogBox: ${message}`;
    case 'native-dialog':
      return [
        `Native dialog: ${JSON.stringify(title ?? '')}`,
        ...(message == null ? [] : [JSON.stringify(message)]),
        ...buttons.map((label) => `[${label}]`),
      ].join(' ');
    default:
      return null;
  }
}

/**
 * The state that the native side gives, such as `active` or `background`. Null when the app cannot
 * say. The native module answers in a callback, so the value is a thenable.
 */
const APP_STATE_EXPRESSION = `(function () {
  var g = typeof globalThis !== 'undefined' ? globalThis : this;
  var native =
    (g.nativeModuleProxy && g.nativeModuleProxy.AppState) ||
    (typeof g.__turboModuleProxy === 'function' && g.__turboModuleProxy('AppState'));
  if (!native || typeof native.getCurrentAppState !== 'function') return null;
  return {
    then: function (resolve, reject) {
      native.getCurrentAppState(function (state) { resolve(state.app_state); }, reject);
    }
  };
})()`;

async function readAppStateAsync(client: CdpClient): Promise<string | null> {
  try {
    const { value } = await client.evaluateAsync(APP_STATE_EXPRESSION, {
      timeoutMs: APP_STATE_TIMEOUT_MS,
    });
    return typeof value === 'string' ? value : null;
  } catch {
    return null;
  }
}
