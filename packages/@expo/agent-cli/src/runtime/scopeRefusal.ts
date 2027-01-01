// @ref llp/0005-runtime-loop-tools.rfc.md §One preflight for the runtime family
// The refusals for "there is no app to read": no app connected, or none in this run's scope. They
// live apart from the preflight so the transport client can refuse the same way without importing it.

import type { NavigatePlatform } from '../navigate/device';
import { PROGRAM_PREFIX } from '../programName';
import { EXIT_OUTCOME_TIMEOUT } from '../exitCodes';
import { hostPlatform } from '../smoke/suggest';
import { CommandError } from '../utils/errors';
import { deviceFlags, NO_BUNDLE_WHY, noBundleRemedy } from './appLoadedText';
import type { RuntimePreflightData } from './preflight';
import {
  skippedAppsOf,
  describeSkippedApps,
  describeSelectedDevice,
  androidModelTwins,
  androidAppKey,
  type AndroidPlacement,
  type DeviceInventory,
  type ClassifiedTargets,
  type TargetSelection,
} from './targetSelection';

/**
 * The ladder out of "there is nothing to talk to", as one `How:` sentence.
 *
 * One ladder for the whole family, and the reason it is a function rather than a string per command:
 * the rungs are the same — a dev server, then an app on a device, then the wait that proves both —
 * and six copies of them drifted into six different first steps, one of which named a keypress in a
 * terminal a detached dev server does not have (F48-5).
 */
export function reachTheAppLadder({
  state,
  cloud,
  platform,
}: {
  state: 'no-dev-server' | 'no-app';
  cloud: boolean;
  platform?: NavigatePlatform;
}): string {
  // Carried onto every command in the ladder that takes it as a device flag. `dev` takes `--eas` as
  // its build backend and not as a device (llp/0015 §One flag for EAS), so it is not put there;
  // what a cloud session needs from a dev server is a tunnel, because a datacenter cannot reach
  // this loopback.
  const cloudFlag = cloud ? ' --eas' : '';
  // `dev` and `navigate` both take it, and `dev` requires it now, so a platform is always stated.
  const platformFlag = ` --${platform ?? hostPlatform()}`;
  const navigate = `${PROGRAM_PREFIX} navigate /${platformFlag}${cloudFlag}`;
  // `dev` takes the platform too, and dropping it here was F142's sibling: a bare `dev` asks the
  // plan engine to pick a platform, and on a Mac it picks iOS — so the first rung of the ladder out
  // of "no android app is connected" started a dev server for the other one.
  const dev = `${PROGRAM_PREFIX} dev --detach${cloud ? ' --tunnel' : ''}${platformFlag}`;

  if (state === 'no-dev-server') {
    return `start one with "${dev}" in the project root and open the app with "${navigate}", then run this command again.`;
  }
  // `smoke` requires a platform now, so name one even when the caller did not: the app runs on a
  // device of some platform, and the host's default is the right guess when nothing else said.
  const smokePlatform = platform ?? (process.platform === 'darwin' ? 'ios' : 'android');
  return `open the app on a device or simulator with "${navigate}" — or, when the device is a phone or a cloud simulator this machine cannot drive, get the URL to open on it with "${PROGRAM_PREFIX} navigate /${platformFlag} --print-url". Then let "${PROGRAM_PREFIX} smoke --${smokePlatform}${cloudFlag}" wait for the bundle and the app together, and run this command again.`;
}

/** Attach the observed counts to a refusal, in the shape the whole family uses. */
export function withData(
  error: CommandError,
  data: Partial<RuntimePreflightData> & { devServerUrl: string }
): CommandError {
  error.data = {
    devServerUrl: data.devServerUrl,
    devServerReachable: data.devServerReachable ?? false,
    debuggerTargets: data.debuggerTargets ?? 0,
    commandSocketClients: data.commandSocketClients ?? null,
    platform: data.platform ?? null,
  } satisfies RuntimePreflightData;
  return error;
}

/**
 * The dev server is running and nothing has attached a debugger to it.
 *
 * **Exit 22, not 1** — @ref llp/0010-agent-conventions.rfc.md §An empty target list is
 * inconclusive, F141. `1` promises that running the same line again changes nothing, and this is the
 * one refusal of the family where that promise is false: a reloading app is absent from
 * `/json/list` for about half a second, so an empty list can describe a runtime on its way back.
 * The wait above is what makes the code honest either way — 22 is reported only once the reconnect
 * window has been waited out, so it says "asked for as long as it was worth asking".
 */
export function noAppConnectedError({
  devServerUrl,
  retryMs = 0,
  cloud = false,
  platform,
  debuggerTargets = 0,
}: {
  devServerUrl: string;
  retryMs?: number;
  cloud?: boolean;
  platform?: NavigatePlatform;
  /** The targets that the dev server lists, when no app is behind them. */
  debuggerTargets?: number;
}): CommandError {
  const error = new CommandError(
    'NO_APP_CONNECTED',
    [
      `The Expo dev server at ${devServerUrl} is running, but ${debuggerTargets > 0 ? 'this command reached no app on it' : 'no app is connected to it'}.`,
      debuggerTargets > 0
        ? `Why: its debugger target list (${devServerUrl}/json/list) names ${debuggerTargets} target${debuggerTargets === 1 ? '' : 's'}, and none of them gave a debugger connection to an app. An app that was closed can stay on that list, the launcher of a development build is not the app, and a slow dev server can open the connection too late.`
        : `Why: its debugger target list (${devServerUrl}/json/list) is empty${retryMs > 0 ? `, and it was still empty ${retryMs}ms later` : ''}, so there is no JavaScript runtime to talk to. Either no app has been opened on it, or one is re-registering — a reloading app is absent from that list for about half a second, which is the window this wait was for.`,
      // Not "press i in the dev server's terminal": a dev server this CLI started with --detach has
      // no terminal to press a key in, and a driving agent has no keyboard for one that has
      // [friction run 5, F48-5]. `navigate` is the command that does the same thing.
      `How: ${reachTheAppLadder({ state: 'no-app', cloud, platform })} If the app was mid-reload, running this command again is the whole recovery.${debuggerTargets > 0 ? ` "${PROGRAM_PREFIX} dev:logs" shows a bundle that failed, which also keeps an app from starting.` : ''}`,
    ].join('\n')
  );
  // 22 rather than 1: the CLI worked and could not *conclude*, which is what this band is for.
  error.exitCode = EXIT_OUTCOME_TIMEOUT;
  error.suggestedCommand = `${PROGRAM_PREFIX} navigate /${deviceFlags({ platform, cloud })}`;
  return withData(error, { devServerUrl, devServerReachable: true, debuggerTargets, platform });
}

/**
 * An app is attached, and its JavaScript gave no answer.
 *
 * @ref llp/0005-runtime-loop-tools.rfc.md §One preflight for the runtime family. Exit 22: a paused or
 * busy app can answer the same command later.
 */
export function appNotAnsweringError({
  devServerUrl,
  waitedMs,
  sent,
  cloud,
  platform,
  debuggerTargets,
}: {
  devServerUrl: string;
  waitedMs: number;
  /** The app got the expression of the command, and not only the question "are you there?". */
  sent: boolean;
  cloud: boolean;
  platform?: NavigatePlatform;
  debuggerTargets: number;
}): CommandError {
  const reload = `${PROGRAM_PREFIX} runtime:reload${deviceFlags({ platform, cloud })}`;
  const error = new CommandError(
    'APP_NOT_ANSWERING',
    [
      `The app is connected to ${devServerUrl}, but its JavaScript did not answer.`,
      `Why: the debugger connection is open, and no answer came in ${waitedMs}ms. The app can be at a breakpoint, in a long or endless loop, or in the background.${sent ? ' The app got the expression, so it can still run.' : ''}`,
      `How: resume the debugger, or bring the app to the front, then run this command again. A longer --timeout waits for a busy app, where the command has that option. If the app stays silent, "${reload}" starts its JavaScript again.`,
    ].join('\n')
  );
  error.exitCode = EXIT_OUTCOME_TIMEOUT;
  error.suggestedCommand = reload;
  return withData(error, { devServerUrl, devServerReachable: true, debuggerTargets, platform });
}

/**
 * An app is attached and its runtime answered that no JavaScript bundle ran.
 *
 * @ref llp/0005-runtime-loop-tools.rfc.md §A loaded app. Exit 22: the app can be in the middle of a
 * load, so the same command can succeed later.
 */
export function appNotLoadedError({
  devServerUrl,
  waitedMs,
  cloud = false,
  platform,
  debuggerTargets,
}: {
  devServerUrl: string;
  /** How long the command waited for a bundle. */
  waitedMs: number;
  cloud?: boolean;
  platform?: NavigatePlatform;
  debuggerTargets: number;
}): CommandError {
  const flags = deviceFlags({ platform, cloud });
  const navigate = `${PROGRAM_PREFIX} navigate /${flags}`;
  const error = new CommandError(
    'APP_NOT_LOADED',
    [
      `The app connected to ${devServerUrl} ran no JavaScript bundle.`,
      `Why: the dev server lists the app's debugger target and the app's runtime answered that no bundle ran in it. ${waitedMs}ms later, it had not said that one ran. ${NO_BUNDLE_WHY}`,
      `How: run this command again when the bundle has loaded. "${navigate}" waits for the bundle inside --attach-timeout. ${noBundleRemedy(flags)}`,
    ].join('\n')
  );
  error.exitCode = EXIT_OUTCOME_TIMEOUT;
  error.suggestedCommand = navigate;
  return withData(error, { devServerUrl, devServerReachable: true, debuggerTargets, platform });
}

/**
 * The failure for an EAS session when apps are listed and none of them can be told to be its app.
 *
 * @ref llp/0005-runtime-loop-tools.rfc.md §The app of an EAS session
 */
function noSessionAppError(
  devServerUrl: string,
  unplaced: number,
  platform: NavigatePlatform | null,
  scopeWhy: string
): CommandError {
  const apps = `${unplaced} app${unplaced === 1 ? '' : 's'}`;
  const navigate = `${PROGRAM_PREFIX} navigate /${platform ? ` --${platform}` : ''} --eas`;
  const error = new CommandError(
    'NO_APP_CONNECTED',
    [
      `No app connected to the Expo dev server at ${devServerUrl} could be shown to be the EAS Simulator session's app.`,
      `Why: ${apps} can be the session's, and the dev server does not say on which device an app runs. A device of this machine has the same name as the session's device, a local device tool gave no answer, or two apps are on devices that this machine does not know.${scopeWhy}`,
      `How: open the app on the session with "${navigate}", then run this command again. That command closes the app on the session and opens it again, to learn which connected app is the session's.`,
    ].join('\n')
  );
  error.suggestedCommand = navigate;
  return withData(error, {
    devServerUrl,
    devServerReachable: true,
    debuggerTargets: unplaced,
    platform,
  });
}

/**
 * The refusal for a dev server whose apps are all out of this run's scope.
 *
 * The apps stay connected, so asking again gives the same answer (exit 1) until the app is opened.
 * When only other worktrees' apps are connected, it names them: their simulator loads from this
 * port, and a reader who is not told so debugs the wrong build (llp/0005 §Target owner).
 */
export function emptyScopeError(
  devServerUrl: string,
  targetSelection: TargetSelection,
  classifiedTargets: ClassifiedTargets,
  deviceInventory: DeviceInventory
): CommandError {
  const twins = androidModelTwins(targetSelection, deviceInventory);
  if (twins && classifiedTargets.undetermined.length > 0) {
    return androidTwinsError(devServerUrl, twins, classifiedTargets, deviceInventory);
  }
  const platform = targetSelection.platform?.value;
  const cloud = targetSelection.device?.backend === 'cloud';
  const skipped = skippedAppsOf(classifiedTargets);
  const boundTo =
    targetSelection.bound && targetSelection.device != null
      ? ` This worktree is bound to ${describeSelectedDevice(targetSelection.device)}.`
      : '';
  const scopeWhy = `${skipped.length > 0 ? ` ${describeSkippedApps(skipped)}` : ''}${boundTo}`;
  const unplaced = classifiedTargets.undetermined.length + skipped.length;
  if (cloud && unplaced > 0) {
    return noSessionAppError(devServerUrl, unplaced, platform ?? null, scopeWhy);
  }
  if (
    targetSelection.platform != null &&
    classifiedTargets.otherPlatform.length + classifiedTargets.undetermined.length > 0
  ) {
    return noAppOnPlatformError(
      devServerUrl,
      { ...targetSelection, platform: targetSelection.platform },
      classifiedTargets,
      scopeWhy
    );
  }
  const navigate = `${PROGRAM_PREFIX} navigate / --${platform ?? hostPlatform()}`;
  const otherWorktreeOnly =
    skipped.length > 0 && skipped.every((app) => app.group === 'other-worktree');
  const error = new CommandError(
    'NO_APP_CONNECTED',
    [
      otherWorktreeOnly
        ? `No app of this worktree is connected to the Expo dev server at ${devServerUrl}, so there is nothing to read.`
        : `No app on this run's device is connected to the Expo dev server at ${devServerUrl}, so there is nothing to read.`,
      `Why:${scopeWhy} Such an app loads its JavaScript from this port, but ${
        otherWorktreeOnly
          ? "it is not the app on this worktree's device"
          : "it is not on this run's device"
      }, so a read of it says nothing about that app.`,
      `How: open the app on this worktree's device with "${navigate}", then run this command again.`,
    ].join('\n')
  );
  error.suggestedCommand = navigate;
  return withData(error, {
    devServerUrl,
    devServerReachable: true,
    debuggerTargets: skipped.length,
    platform,
  });
}

/**
 * The failure for a dev server whose apps are all on some other platform, or unreadable.
 *
 * Two shapes, because the next steps differ. Apps on another platform means `--android` was asked
 * of a machine running the iOS app, and the fix is to open the Android one. Apps nobody could place
 * means the evidence ran out, and the honest answer is to say which evidence and stop — the whole
 * of F51 was this command answering from a runtime it had not identified.
 */
function noAppOnPlatformError(
  devServerUrl: string,
  targetSelection: TargetSelection & { platform: NonNullable<TargetSelection['platform']> },
  scoped: Pick<ClassifiedTargets, 'otherPlatform' | 'undetermined'>,
  scopeWhy: string
): CommandError {
  const { value: platform, by } = targetSelection.platform;
  const cloud = targetSelection.device?.backend === 'cloud';
  const others = scoped.otherPlatform.map((entry) => entry.platform);
  const uniqueOthers = [...new Set(others)];
  // A flag hint only where the flag can help. Dropping a flag reads every app only when no device
  // of that platform is bound; the other platform's flag is said only to a caller who named none.
  const bound = targetSelection.bound && targetSelection.device != null;
  const instead = !bound
    ? ` Drop --${platform} to read whichever app is connected.`
    : by === 'bound-device'
      ? ` Pass --${uniqueOthers[0]} to read the other app instead.`
      : '';

  const error = new CommandError(
    'NO_APP_CONNECTED',
    uniqueOthers.length > 0
      ? [
          `No ${platform} app is connected to the Expo dev server at ${devServerUrl}, so there is nothing on ${platform} to read.`,
          `Why: its debugger target list names ${others.length} app${others.length === 1 ? '' : 's'}, and ${others.length === 1 ? 'it is' : 'they are'} on ${uniqueOthers.join(' and ')}${scoped.undetermined.length > 0 ? `, plus ${scoped.undetermined.length} whose platform nothing in the target names` : ''}. Reading one of those would answer a question about ${uniqueOthers[0]} while reporting it as ${platform}.${scopeWhy}`,
          `How: open the app on ${platform} with "${PROGRAM_PREFIX} navigate / --${platform}${cloud ? ' --eas' : ''}", then run this command again.${instead}`,
        ].join('\n')
      : [
          `No app connected to the Expo dev server at ${devServerUrl} could be shown to be running on ${platform}.`,
          `Why: its debugger target list names ${scoped.undetermined.length} app${scoped.undetermined.length === 1 ? '' : 's'}, and nothing in ${scoped.undetermined.length === 1 ? 'its target' : 'their targets'} says which platform ${scoped.undetermined.length === 1 ? 'it is' : 'they are'} on — the dev server does not label them, so this is read from the device name, the app id and the devices that adb lists. This can happen when adb gives no answer.${scopeWhy}`,
          `How: ${bound ? '' : `drop --${platform} to read the app that is connected, which is the honest command when only one is. Or `}run "adb devices -l" and correct its error, so the platform is recognised.`,
        ].join('\n')
  );
  error.suggestedCommand =
    uniqueOthers.length > 0
      ? `${PROGRAM_PREFIX} navigate / --${platform}${cloud ? ' --eas' : ''}`
      : `${PROGRAM_PREFIX} status --json`;
  return withData(error, {
    devServerUrl,
    devServerReachable: true,
    debuggerTargets: others.length + scoped.undetermined.length,
    platform,
  });
}

/**
 * Two attached Android devices share the bound device's model, and nothing shows which target is
 * the bound one's: both have an app here that cannot say where it runs, or the app or `adb` gave no
 * answer.
 *
 * @ref llp/0035-one-device-per-worktree.rfc.md §Readers
 */
function androidTwinsError(
  devServerUrl: string,
  { serial, model, others }: NonNullable<ReturnType<typeof androidModelTwins>>,
  { undetermined, otherPlatform, skipped }: ClassifiedTargets,
  { androidPlacements }: DeviceInventory
): CommandError {
  const placedAs = (placement: AndroidPlacement) =>
    undetermined.find((target) => androidPlacements[androidAppKey(target)] === placement);
  const shared = placedAs('either');
  const silent = placedAs('app-silent');
  const { appId } = shared ?? silent ?? undetermined[0]!;
  const detach = `detach ${others.map((other) => `"${other}"`).join(' and ')}`;
  const [why, how] = shared
    ? [
        `more than one of them has ${appId} open on this dev server`,
        `close the app on the other device with ${others.map((other) => `"adb -s ${other} shell am force-stop ${appId}"`).join(' or ')}, then run this command again.`,
      ]
    : silent
      ? [
          `${appId} did not say which one it is on`,
          `run this command again when the app has loaded, or ${detach}.`,
        ]
      : [
          `"adb -s ${serial}" did not say whether ${serial} runs it`,
          `run this command again once "adb -s ${serial} logcat -d" and "adb -s ${serial} shell pidof ${appId}" work, or ${detach}.`,
        ];
  const error = new CommandError(
    'NO_APP_CONNECTED',
    [
      `No app connected to the Expo dev server at ${devServerUrl} could be shown to be on the Android device ${serial}, the device bound to this worktree.`,
      `Why: an Android app names its device by model only, ${others.length + 1} attached devices have the model ${model} (${[serial, ...others].join(', ')}), and ${why}.`,
      `How: ${how}`,
    ].join('\n')
  );
  return withData(error, {
    devServerUrl,
    devServerReachable: true,
    debuggerTargets: undetermined.length + otherPlatform.length + skipped.length,
    platform: 'android',
  });
}
