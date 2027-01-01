// @ref llp/0005-runtime-loop-tools.rfc.md §Loading the app is not navigating it
// The one place that chooses a link and opens it on a device. An app takes two kinds of link:
//
// - the **load link** names the dev server, so it loads an app that does not run this project;
// - the **route link** moves an app that is loaded.
//
// `navigate`, `smoke`, `dev` and the relaunch of `runtime:reload` all open through here, so none of
// them can send a route link to an app that does not know the dev server.

import { readSessionTarget } from '../dev/sessionTarget';
import { targetSelectionOf } from '../runtime/resolveTargetSelection';
import { cloudSessionListCommand, openUrlOnCloudSimulatorAsync } from '../device/cloudSimulator';
import { cloudNeedsTunnelError, cloudVerbFailedError } from '../device/cloudErrors';
import { classifyDevServerHost } from '../dev/advertisedUrl';
import { lastDevSession } from '../dev/lastRequest';
import { deviceIdOf } from '../deviceBinding';
import { event as cliEvent } from '../events';
import { configOf } from '../project/appConfig';
import { readConfiguredAppId, resolveAppId } from '../runtime/appId';
import {
  loadedAppWaitLoaded,
  loadedAppWaitTargets,
  type AppLoaded,
  type LoadedAppWait,
} from '../runtime/appLoaded';
import { stopAppOnDeviceAsync } from '../runtime/appProcess';
import type { CdpTarget } from '../runtime/cdpClient';
import { scopedAppReaderAsync, type ScopedApp } from '../runtime/scopedAppReader';
import { readShownScreenAsync } from '../runtime/shownScreen';
import { debuggerIdOf } from '../runtime/targetSelection';
import { CommandError } from '../utils/errors';
import { reverseLoopbackPortAsync, type ReverseResult } from './adbReverse';
import { serverOfLink } from './connectUrl';
import { isFullUrlRoute, openUrlOnDeviceAsync } from './deepLink';
import {
  resolveDeviceAsync,
  type DeviceBackend,
  type NavigateDevice,
  type NavigatePlatform,
} from './device';
import { debugEvent } from './events';
import { resolveOpenDialogAsync, type AlertCheck } from './openDialog';
import {
  finalizeRouteUrl,
  isReachableOffMachine,
  loadRouteFactsAsync,
  provisionalRouteUrl,
  type ResolvedRoute,
  type RouteUrlOptions,
} from './routeResolution';
import { learnSessionAppAsync } from './sessionApp';
import { notAsked, showRouteAsync, type RouteShown } from './showRoute';

export interface OpenAppOptions extends Omit<RouteUrlOptions, 'route'> {
  /**
   * The device the caller already resolved for this run (`dev`'s bound device, `smoke`'s device
   * choice), so the open and its attachment checks use that device and inspect nothing twice. The
   * lease is not extended here: the caller's own resolution extended it.
   *
   * @ref llp/0035-one-device-per-worktree.rfc.md §How `dev` uses it
   */
  device?: NavigateDevice;
}

export interface OpenRouteOptions extends OpenAppOptions {
  /**
   * The route as the caller wrote it. Null when the caller names none: a cold app then stays on the
   * screen that it loads, and an attached app gets the link of the root route.
   */
  route: string | null;
  /**
   * How long this open may wait for the app, over all its links and recoveries, in milliseconds.
   *
   * Zero, the default, sends one link and reports what the device tool said.
   */
  confirmAttachMs?: number;
  /**
   * The caller just installed the app, which ended its process. The dev server can still list that
   * process, so a listed app is not the app of this open.
   */
  appReplaced?: boolean;
  /**
   * The caller reloads the app now, so this open waits for that app and never stops or loads it.
   *
   * @throws {CommandError} `NO_APP_CONNECTED` when no loaded app can take the route.
   */
  reloading?: boolean;
  /** Ends the wait for the app early, for a caller that watches the dev server. */
  stillWanted?: () => boolean;
}

/** One link that went to a device, and what the device tool said. */
export interface SentLink {
  url: string;
  /** The device command, for reproducing the step by hand. */
  command: string;
  stdout: string;
  stderr: string;
  /** Non-zero means the device refused the link. */
  exitCode: number | null;
}

/** Everything one open amounts to, with nothing printed. */
export interface OpenRouteResult
  extends ResolvedRoute, Pick<SentLink, 'command' | 'stdout' | 'stderr' | 'exitCode'> {
  /**
   * Which device layer acted: `local-ios`, `local-android`, or `cloud`.
   *
   * Reported next to {@link platform} rather than folded into it, because `ios` no longer says
   * where the device is — a cloud session runs iOS too. It is the fact that decides whether the
   * command a reader can repeat by hand is `xcrun`, `adb`, or `eas simulator:exec`.
   */
  deviceBackend: DeviceBackend;
  platform: NavigatePlatform;
  deviceId: string;
  /** Simulator name, when the platform tool reported one. */
  deviceName?: string;
  appId: string | null;
  /** The `adb` binary that was run, so a follow-up names a command this machine can run (F49). */
  adbPath: string | null;
  /**
   * What `adb reverse` did before the link, or null on a platform that needs none.
   *
   * @see ./adbReverse — why an Android link to a dev server on this machine cannot work without it.
   */
  reverse: ReverseResult | null;
  /**
   * The load link, when this run sent one and the route needs a second link. Null for an app that
   * was attached, and for a route link that names the dev server itself.
   */
  launch: Pick<SentLink, 'url' | 'command' | 'exitCode'> | null;
  /**
   * Whether the device took a link that opens the route. The load link opens the first screen, so it
   * counts for the root route. When this is false, {@link command} is the command of the load link.
   */
  routeSent: boolean;
  /** Whether an app of this platform was seen to attach afterwards. */
  attach: AttachCheck;
  /** What the app showed after the route link. */
  shown: RouteShown;
}

/**
 * What the attach recovery did, or null when it did not run. `wasRunning` is what the stop saw:
 * the app ran, it did not run, or the stop's effect could not be checked. `reopened` says whether
 * the link opened a second time after the stop.
 */
export type AttachRecovery = { wasRunning: boolean | null; reopened: boolean } | null;

type RecoveryText = { reason: string; why: string; success: string };
type ByWasRunning = Record<'true' | 'false' | 'null', RecoveryText>;

const REOPENED_TEXT: ByWasRunning = {
  true: {
    reason: ', including after the app was stopped and the link opened again',
    why: ' The app was stopped and the link opened a second time, and that did not attach either.',
    success: ', after a restart',
  },
  false: {
    reason: ', including after the link was opened again with the app not running',
    why: ' The app was not running, so nothing was stopped; the link opened a second time, and that did not attach either.',
    success: ', after the link was opened again',
  },
  null: {
    reason:
      ', including after the link was opened again after a stop whose effect could not be checked',
    why: ' The link was opened again after a stop whose effect could not be checked, and that did not attach either.',
    success: ', after the link was opened again',
  },
};

const REOPEN_FAILED_TEXT: ByWasRunning = {
  true: {
    reason: ', and after the app was stopped, opening the link again failed',
    why: ' The app was stopped, and opening the link again failed, so the link was opened only once, and an app the stop closed stays closed.',
    success: '',
  },
  false: {
    reason: ', and with the app not running, opening the link again failed',
    why: ' The app was not running, so nothing was stopped, and opening the link again failed, so the link was opened only once.',
    success: '',
  },
  null: {
    reason: ', and after a stop whose effect could not be checked, opening the link again failed',
    why: " The stop's effect could not be checked, and opening the link again failed, so the link was opened only once.",
    success: '',
  },
};

/** The clause of the attach reason, and of the Why line, that says what the recovery did. */
export function attachRecoveryText(recovery: AttachRecovery): RecoveryText {
  if (!recovery) return { reason: '', why: '', success: '' };
  const table = recovery.reopened ? REOPENED_TEXT : REOPEN_FAILED_TEXT;
  return table[String(recovery.wasRunning) as keyof ByWasRunning];
}

/** Whether the app was seen to connect to the dev server after the link was opened. */
export interface AttachCheck {
  /** Whether this run looked at all. False when the caller asked for no wait. */
  checked: boolean;
  /**
   * The app holds a debugger target on this dev server: the app that `--app-id` names, or any app
   * on this device without the flag.
   *
   * Null exactly when {@link checked} is false. **Never assumed**: a link that was delivered and an
   * app that is running are different facts, and reporting the first as the second is F50.
   */
  confirmed: boolean | null;
  /** How long the wait took, in milliseconds. */
  waitedMs: number;
  /** How many debugger targets the app had when the wait ended. */
  targets: number;
  /**
   * Whether the runtime that a read command reads answered that a JavaScript bundle ran. Null when
   * this run did not ask, when no app attached, and when the runtime cannot be asked.
   *
   * @ref llp/0005-runtime-loop-tools.rfc.md §A loaded app
   */
  loaded: AppLoaded;
  /** What the recovery did when no app attached. */
  recovery: AttachRecovery;
  /**
   * What the system dialog on a cloud session turned out to be, or null when none was looked for.
   *
   * @see AlertCheck — and llp/0005 §Cloud simulator.
   */
  alert: AlertCheck | null;
  /** Why it is not confirmed or not loaded, or null. */
  reason: string | null;
}

/** What a resolved open knows before anything is sent. */
interface ResolvedOpen {
  projectRoot: string;
  options: OpenAppOptions;
  device: NavigateDevice;
  resolved: ResolvedRoute;
  loadUrl: string;
  /** Whether the app of this device is attached to this dev server. */
  attached: boolean;
  usesDevClient: boolean;
  /** The names that the "Open in …?" dialog of iOS can give this app. */
  appLabels: string[];
}

/** Find the server, the device and both links. Nothing is sent. */
async function resolveOpenAsync(
  projectRoot: string,
  options: Omit<OpenRouteOptions, 'route'> & { route: string }
) {
  const facts = await loadRouteFactsAsync(projectRoot, options);
  const devServerUrl = facts.devServer.devServerUrl;

  // A project-only URL makes the no-device diagnostic useful. The authoritative app kind and
  // URL are finalized below, after the concrete device is known.
  const device =
    options.device ??
    (await resolveDeviceAsync(options.platform, {
      url: provisionalRouteUrl(facts),
      devServerRunning: facts.devServer.reachable,
      cloud: options.cloud,
      projectRoot,
    }));

  const reads = await scopedAppReaderAsync(
    devServerUrl,
    targetSelectionOf({ flags: { platform: null, eas: false }, device }),
    null,
    options.appId ?? null
  );
  const appName =
    configOf(facts.config.read)?.config.name ?? readConfiguredAppId(projectRoot, device.platform);
  /** The links have the form that `apps` open. */
  const openOf = (apps: CdpTarget[], attached: boolean): ResolvedOpen => {
    const resolved = finalizeRouteUrl(
      facts,
      apps,
      device.backend === 'cloud' ? readSessionTarget(projectRoot, device.platform) : undefined
    );
    debugEvent('url_resolved', { url: resolved.url, resolution: resolved.resolution });
    return {
      projectRoot,
      options,
      device,
      resolved,
      loadUrl: loadUrlOf(resolved, device.platform),
      attached,
      usesDevClient: facts.usesDevClient,
      appLabels: [options.appId, resolved.isExpoGo ? 'Expo Go' : appName].filter(
        (label) => typeof label === 'string'
      ),
    };
  };
  return {
    open: openOf(reads.decisionTargets, !options.appReplaced && reads.decisionTargets.length > 0),
    /** The open after a learn step, which closed `sessionApp`, or closed apps and learned nothing. */
    openAfterLearn: (sessionApp: CdpTarget | null) =>
      openOf(sessionApp ? [sessionApp] : reads.decisionTargets, false),
    isReachableOffMachine: isReachableOffMachine(facts),
    reads,
  };
}

/**
 * The link that loads the app from this dev server.
 *
 * It is the route link itself when that link names the server: Expo Go on Android, or a full URL.
 * Expo Go on iOS can stay on the first screen when a cold load names a route, so it gets the project
 * URL. A project with no such link has only its route link.
 */
function loadUrlOf(resolved: ResolvedRoute, platform: NavigatePlatform): string {
  const connectUrl = (target: 'expo-go' | 'dev-build') =>
    resolved.connect.find((entry) => entry.target === target)?.url;
  if (serverOfLink(resolved.url) == null) {
    return (resolved.isExpoGo ? null : connectUrl('dev-build')) ?? resolved.url;
  }
  const projectFirst = platform === 'ios' && resolved.isExpoGo && !isFullUrlRoute(resolved.route);
  return (projectFirst ? connectUrl('expo-go') : null) ?? resolved.url;
}

/**
 * Whether the load link goes first. A route link moves only a loaded app. With no wait, the run sends
 * one link, and two cold apps can take the route link: Expo Go, whose link names the server, and a
 * build with no dev launcher, which finds the server itself.
 */
function loadsFirst(open: ResolvedOpen, { confirmAttachMs = 0, reloading }: OpenRouteOptions) {
  if (open.attached || reloading) return false;
  return confirmAttachMs > 0 || (open.usesDevClient && !open.resolved.isExpoGo);
}

/**
 * Refuse a link that names a server on this machine or network for an EAS session, which is on
 * neither. No `adb reverse` can fix it.
 */
function refuseUnreachableServer({ device, projectRoot }: ResolvedOpen, url: string): void {
  const server = device.backend === 'cloud' ? serverOfLink(url) : null;
  const hostType = server && classifyDevServerHost(server.hostname);
  if (hostType !== 'localhost' && hostType !== 'lan') return;
  // The dev server of the last `dev --eas` belongs to its session, so that command starts it again.
  const session = lastDevSession(projectRoot, device.platform);
  const eas = session != null && deviceIdOf(session.device) === device.deviceId;
  throw cloudNeedsTunnelError(url, hostType, device.platform, { eas });
}

/** An app that the caller is about to stop, with everything that can refuse already done. */
export interface AppLoad {
  device: NavigateDevice;
  /** The load link. */
  url: string;
  /** Send the load link. @throws {CommandError} when an EAS session refuses it. */
  loadAsync(): Promise<SentLink>;
}

/** Prepare to load the app again, for a caller that stops it in between and can name a `route`. */
export async function prepareAppLoadAsync(
  projectRoot: string,
  { route, ...options }: OpenAppOptions & { route: string | null }
): Promise<AppLoad> {
  const { open } = await resolveOpenAsync(projectRoot, { ...options, route: route ?? '/' });
  refuseUnreachableServer(open, open.loadUrl);
  return {
    device: open.device,
    url: open.loadUrl,
    loadAsync: async () => {
      await reverseForAsync(open.device, open.resolved.devServerUrl);
      return await sendLoadLinkAsync(open);
    },
  };
}

/**
 * Open a route on a device.
 *
 * One question decides the links: is the app of this device attached to this dev server? If not, the
 * load link goes first, and the route link follows when the app can take it.
 *
 * @throws {CommandError} whatever the route URL resolution throws, and whatever
 * {@link resolveDeviceAsync} throws when this machine has no device to open the link on.
 */
export async function openRouteAsync(
  projectRoot: string,
  options: OpenRouteOptions
): Promise<OpenRouteResult> {
  const resolution = await resolveOpenAsync(projectRoot, {
    ...options,
    route: options.route ?? '/',
  });
  const { open, reads } = resolution;
  const canLearn =
    open.device.backend === 'cloud' &&
    (options.confirmAttachMs ?? 0) > 0 &&
    !options.reloading &&
    resolution.isReachableOffMachine;
  const opened = canLearn
    ? await openAndFindAppAsync(resolution, options)
    : await openOnceAsync(open, options, reads);
  recordNavigateEvent(options.route, opened);
  return opened;
}

/**
 * Open on an EAS session. When the target list cannot tell which app is the session's, learn it: of
 * the apps that are listed before the open, or else of the ones that appear after it. Each learn
 * step closes the app, so an open follows it.
 *
 * @ref llp/0005-runtime-loop-tools.rfc.md §The app of an EAS session
 */
async function openAndFindAppAsync(
  { open: first, openAfterLearn, reads }: Awaited<ReturnType<typeof resolveOpenAsync>>,
  options: OpenRouteOptions
): Promise<OpenRouteResult> {
  const { projectRoot, device } = first;
  const { devServerUrl } = first.resolved;
  const isWanted = options.stillWanted ?? (() => true);
  const tried = new Set<string | null>();
  const unknownApps = () =>
    reads.possibleSessionApps().filter((app) => !tried.has(debuggerIdOf(app)));
  let open = first;
  let sessionApp: CdpTarget | null = null;
  const isDone = () => sessionApp != null || unknownApps().length === 0;
  for (;;) {
    const apps = unknownApps();
    if (apps.length > 0) {
      // A link that the session cannot open is refused before an app is closed.
      refuseUnreachableServer(open, open.loadUrl);
      for (const app of apps) tried.add(debuggerIdOf(app));
      sessionApp = await learnSessionAppAsync(projectRoot, { device, devServerUrl, apps });
      open = openAfterLearn(sessionApp);
    }
    const stillWanted = () => isDone() && isWanted();
    const opened = await openOnceAsync(open, { ...options, stillWanted }, reads);
    if (opened.attach.confirmed !== false || !isWanted() || isDone()) return opened;
  }
}

/** Open the app with the links of `open`, and wait for it with `reads`. */
async function openOnceAsync(
  open: ResolvedOpen,
  options: OpenRouteOptions,
  reads: ScopedApp
): Promise<OpenRouteResult> {
  const { device, resolved } = open;
  const budgetMs = options.confirmAttachMs ?? 0;
  const loads = loadsFirst(open, options);
  refuseUnreachableServer(open, loads ? open.loadUrl : resolved.url);
  let reverse = await reverseForAsync(
    device,
    // The load link of a development build holds the server in a parameter, so name the server.
    loads && open.loadUrl !== resolved.url ? resolved.devServerUrl : resolved.url
  );
  const { load, last, attach, shown } =
    budgetMs > 0
      ? await openAndWaitAsync(open, {
          ...options,
          loads,
          budgetMs,
          app: reads,
          prepareLateLoadAsync: async () => {
            refuseUnreachableServer(open, open.loadUrl);
            reverse = await reverseForAsync(device, resolved.devServerUrl);
          },
        })
      : await openWithNoWaitAsync(open, loads);

  return {
    ...resolved,
    command: last.command,
    stdout: last.stdout,
    stderr: last.stderr,
    exitCode: last.exitCode,
    reverse,
    launch:
      load && load.url !== resolved.url
        ? { url: load.url, command: load.command, exitCode: load.exitCode }
        : null,
    routeSent: last.exitCode === 0 && (last.url === resolved.url || isFirstScreen(options.route)),
    attach,
    shown,
    adbPath: device.adb?.bin ?? null,
    deviceBackend: device.backend,
    platform: device.platform,
    deviceId: device.deviceId,
    deviceName: device.name,
    appId: options.appId ?? null,
  };
}

function recordNavigateEvent(route: string | null, opened: OpenRouteResult): void {
  cliEvent('navigate', {
    route,
    url: opened.url,
    devServerUrl: opened.devServerUrl,
    devServerSource: opened.devServerSource,
    deviceBackend: opened.deviceBackend,
    platform: opened.platform,
    deviceId: opened.deviceId,
    exitCode: opened.exitCode,
    reversedPort: opened.reverse?.port ?? null,
    attached: opened.attach.confirmed,
    appLoaded: opened.attach.loaded,
    routeShown: opened.shown.shown,
    launchUrl: opened.launch?.url ?? null,
  });
}

/** Whether the load link alone opens what the caller asked for. */
function isFirstScreen(route: string | null): boolean {
  return route == null || route === '/';
}

/** The links that one open sent, and what the app did. */
interface OpenRun {
  /** The last load link that the device took, or that it refused. */
  load: SentLink | null;
  /** The last link of the run. */
  last: SentLink;
  attach: AttachCheck;
  shown: RouteShown;
}

/** Send one link and look at nothing. */
async function openWithNoWaitAsync(open: ResolvedOpen, loads: boolean): Promise<OpenRun> {
  const load = loads ? await sendLoadLinkAsync(open) : null;
  return {
    load,
    last: load ?? (await sendLinkAsync(open, open.resolved.url)),
    attach: uncheckedAttach('this run did not wait for the app to attach'),
    shown: notAsked('this run did not wait for the app'),
  };
}

/**
 * When a cloud session is asked about a dialog, at the latest. A dialog that nobody answers stops the
 * load. A cold `navigate --eas` took 20.6 s in the live-cloud suite, so a normal load asks nothing.
 * A short wait keeps half of its time for the load that goes on after the dialog.
 */
const DIALOG_LOOK_MS = 20_000;

/**
 * The longest wait for a load that finds the bundle in the cache of the dev server. After a second
 * load link, it comes after the whole budget of the caller, because a stop ends a slow load.
 */
export const SECOND_LOAD_MS = 30_000;

/** Load the app when it is not attached, then send the route link to the loaded app. */
async function openAndWaitAsync(
  open: ResolvedOpen,
  {
    route,
    reloading = false,
    stillWanted,
    loads,
    budgetMs,
    app,
    prepareLateLoadAsync,
  }: Pick<OpenRouteOptions, 'route' | 'reloading' | 'stillWanted'> & {
    loads: boolean;
    budgetMs: number;
    app: ScopedApp;
    /** The checks that a first load link had before this run opened anything. */
    prepareLateLoadAsync: () => Promise<void>;
  }
): Promise<OpenRun> {
  const { device, resolved } = open;
  let load: SentLink | null = null;
  let recovery: AttachRecovery = null;
  let alert: AlertCheck | null = null;

  let waitedMs = 0;
  let wait = { kind: 'not-attached', devServerAnswered: false } as LoadedAppWait;
  let isWaitOver = false;
  const isAttached = () => loadedAppWaitTargets(wait) > 0;
  const isAbandoned = () => wait.kind === 'abandoned';
  /** Wait until the app is loaded, or until the waits of this open took `limitMs` together. */
  const waitUntilAsync = async (limitMs: number): Promise<void> => {
    if (isWaitOver) return;
    const startedAt = Date.now();
    const deadline = startedAt + Math.max(0, limitMs - waitedMs);
    const settleUnreadable = route != null && (reloading || load != null);
    const waitOptions = { settleUnreadable, stillWanted, earlier: wait };
    const next = await app.waitAsync(deadline, waitOptions);
    waitedMs += Date.now() - startedAt;
    const abandoned = next.kind === 'abandoned';
    // An app that did not answer before the deadline can be busy, so the next wait asks it again.
    isWaitOver = abandoned || (next.kind === 'loaded' && Date.now() < deadline);
    // An app that an earlier wait saw stays the answer: a gap in the list must not stop that app.
    if (abandoned || loadedAppWaitTargets(next) > 0 || !isAttached()) wait = next;
  };
  /** A wait that the caller ended: this run sends nothing more, and it stops no app. */
  const endedEarly = (): OpenRun => ({
    load,
    last: load ?? { url: resolved.url, command: '', stdout: '', stderr: '', exitCode: null },
    attach: attachCheckOf(open, { wait, waitedMs, recovery, alert }),
    shown: notAsked('this run ended its wait for the app early'),
  });
  const refusedBy = (link: SentLink): OpenRun => ({
    load,
    last: link,
    attach: uncheckedAttach('the device refused the deep link, so nothing was opened to wait for'),
    shown: notAsked('the device refused the link'),
  });

  if (loads) {
    load = await sendLoadLinkAsync(open);
    if (load.exitCode !== 0) return refusedBy(load);
  }
  if (device.backend === 'cloud') {
    await waitUntilAsync(Math.min(DIALOG_LOOK_MS, Math.round(budgetMs / 2)));
    if (!isAttached() && !isAbandoned()) {
      alert = await resolveOpenDialogAsync({
        sessionId: device.deviceId,
        projectRoot: open.projectRoot,
        platform: device.platform,
        appLabels: open.appLabels,
      });
      debugEvent('attach_alert', { found: alert.found, accepted: alert.accepted });
    }
  }
  await waitUntilAsync(budgetMs);
  if (isAbandoned()) return endedEarly();
  const firstLoad = load;
  if (!loads && !reloading && wait.kind !== 'loaded') await prepareLateLoadAsync();
  if (!reloading && !isAttached() && device.platform === 'android') {
    const again = await restartAsync(open);
    recovery = again.recovery;
    load = again.link ?? load;
  }
  if (!reloading && wait.kind !== 'loaded' && load == null) {
    load = await sendLoadLinkAsync(open);
    if (load.exitCode !== 0) return refusedBy(load);
  }
  if (load !== firstLoad) await waitUntilAsync(budgetMs + Math.min(budgetMs, SECOND_LOAD_MS));
  if (isAbandoned()) return endedEarly();

  const attach = attachCheckOf(open, { wait, waitedMs, recovery, alert });
  return await openRouteInAppAsync(open, { route, reloading, load, wait, attach, app });
}

/** Send the route link when the app can take it, and read the screen that the app then shows. */
async function openRouteInAppAsync(
  open: ResolvedOpen,
  {
    route,
    reloading,
    load,
    wait,
    attach,
    app,
  }: Pick<OpenRouteOptions, 'route' | 'reloading'> &
    Pick<OpenRun, 'load' | 'attach'> & { wait: LoadedAppWait; app: ScopedApp }
): Promise<OpenRun> {
  const { resolved } = open;
  const isAttached = loadedAppWaitTargets(wait) > 0;
  const sent = load != null && (open.loadUrl === resolved.url || route == null) ? load : null;
  // An app can run and never attach. A route link that names the dev server loads that app too, so it
  // is safe to send. The route link of a development build would be lost in the dev launcher.
  const canTakeRoute =
    wait.kind === 'loaded' || (!isAttached && serverOfLink(resolved.url) != null);
  if (reloading && !canTakeRoute) {
    throw new CommandError('NO_APP_CONNECTED', attach.reason ?? 'the app is not loaded');
  }
  if (load != null && !canTakeRoute) {
    return { load, last: load, attach, shown: notAsked('the app is not loaded') };
  }
  const sendAsync = () => sendLinkAsync(open, resolved.url);
  if (route == null || isFullUrlRoute(route) || loadedAppWaitLoaded(wait) !== true) {
    const reason =
      route == null
        ? 'no route was named'
        : isFullUrlRoute(route)
          ? 'the route is a full URL'
          : isAttached
            ? 'the app did not say that its bundle ran'
            : 'no app is connected to the dev server';
    return { load, last: sent ?? (await sendAsync()), attach, shown: notAsked(reason) };
  }
  const { link, shown } = await showRouteAsync({
    route,
    sent,
    sendAsync,
    readAsync: () => readShownScreenAsync(app.evaluateAsync),
  });
  return { load, last: link, attach, shown };
}

/**
 * Stop the Android app and load it again. The process has to go first: the error screen of Expo Go
 * does not ask the server again. Automatic, because this command caused the state that it clears.
 */
async function restartAsync(
  open: ResolvedOpen
): Promise<{ link: SentLink | null; recovery: AttachRecovery }> {
  const { projectRoot, options, device } = open;
  // This device's read is empty here, so no attached app names the id: `--app-id`, then the app
  // config, then Expo Go. The other apps on the dev server belong to other devices. A run that
  // opened Expo Go stops Expo Go: `android.package` is normal on a managed app that runs in it.
  const { appId } = resolveAppId({
    platform: device.platform,
    appIdOverride: options.appId,
    targetAppIds: [],
    configured: open.resolved.isExpoGo ? null : readConfiguredAppId(projectRoot, device.platform),
  });
  const stopped = await stopAppOnDeviceAsync({
    platform: device.platform,
    deviceId: device.deviceId,
    appId,
    adb: device.adb,
    backend: device.backend,
    projectRoot,
  });
  debugEvent('attach_recovery', { appId, stopped: stopped.ok });
  if (!stopped.ok) return { link: null, recovery: null };
  // A session that refuses the link here is a failed recovery, not a failed open.
  const link = await sendLoadLinkAsync(open).catch(() => null);
  const reopened = link?.exitCode === 0;
  return { link: reopened ? link : null, recovery: { wasRunning: stopped.wasRunning, reopened } };
}

function attachCheckOf(
  open: ResolvedOpen,
  {
    wait,
    waitedMs,
    recovery,
    alert,
  }: { wait: LoadedAppWait } & Pick<AttachCheck, 'waitedMs' | 'recovery' | 'alert'>
): AttachCheck {
  const { platform } = open.device;
  const { devServerUrl } = open.resolved;
  const targets = loadedAppWaitTargets(wait);
  const loaded = loadedAppWaitLoaded(wait);
  const reason =
    targets === 0
      ? `no ${open.options.appId ?? platform} app registered a debugger target on ${devServerUrl} within ${waitedMs}ms${attachRecoveryText(recovery).reason}${alert?.accepted ? ', including after the system dialog this link raised was accepted' : ''}`
      : loaded === false
        ? `the ${platform} app is attached to ${devServerUrl}, and its runtime ran no JavaScript bundle in ${waitedMs}ms`
        : null;
  return {
    checked: true,
    confirmed: targets > 0,
    waitedMs,
    targets,
    loaded,
    recovery,
    alert,
    reason,
  };
}

/** An attach check that did not look, and why. */
function uncheckedAttach(reason: string): AttachCheck {
  return {
    checked: false,
    confirmed: null,
    waitedMs: 0,
    targets: 0,
    loaded: null,
    recovery: null,
    alert: null,
    reason,
  };
}

/** Send the load link. On a local Android device the app's own activity gets it first. */
async function sendLoadLinkAsync(open: ResolvedOpen): Promise<SentLink> {
  const activity = androidLaunchActivityOf(open);
  if (activity != null) {
    const sent = await sendLinkAsync(open, open.loadUrl, activity);
    if (sent.exitCode === 0) return sent;
    // The installed id can differ from the app config, for example with an `applicationIdSuffix`.
    // The scheme still finds that app.
  }
  return await sendLinkAsync(open, open.loadUrl);
}

/**
 * The activity that gets the dev launcher URL, as the Expo CLI does it. A BROWSABLE intent dies in
 * a cold dev launcher.
 *
 * @see BuildOpenUrlCommandParams.launchActivity
 */
function androidLaunchActivityOf(open: ResolvedOpen): string | null {
  if (open.device.backend !== 'local-android' || open.resolved.isExpoGo) return null;
  if (serverOfLink(open.loadUrl) == null) return null;
  // `.MainActivity` is the Expo CLI's own default for a project that names no launch activity.
  const appId = open.options.appId ?? readConfiguredAppId(open.projectRoot, 'android');
  return appId ? `${appId}/.MainActivity` : null;
}

/**
 * Send one link, on each backend.
 *
 * A non-zero exit of `simctl` and `adb` is the device that refuses the link: a fact for the report.
 * A non-zero exit of `eas simulator:exec` is a session that ended, a signed-out account or a wrong
 * flag, so it throws with what the tool printed.
 */
async function sendLinkAsync(
  { projectRoot, options, device }: ResolvedOpen,
  url: string,
  launchActivity?: string
): Promise<SentLink> {
  if (device.backend !== 'cloud') {
    const result = await openUrlOnDeviceAsync({
      platform: device.platform,
      deviceId: device.deviceId,
      url,
      appId: options.appId,
      // The scheme approval of iOS reads this project's bundle identifier.
      projectRoot,
      launchActivity,
      adb: device.adb,
    });
    return { url, ...result };
  }

  const result = await openUrlOnCloudSimulatorAsync({
    projectRoot,
    sessionId: device.deviceId,
    url,
    platform: device.platform,
    session: device.controllerSession,
  });
  if (result.spawnError || result.exitCode !== 0) {
    throw cloudVerbFailedError(result, {
      what: `${url} was not opened on the cloud simulator.`,
      how: `Check the session is still running with "${cloudSessionListCommand()}" — a session can end between the moment it was listed and the moment a verb reaches it. Start a new one if it has.`,
    });
  }
  const { command, stdout, stderr, exitCode } = result;
  return { url, command, stdout, stderr, exitCode };
}

/**
 * Forward the dev server's port onto an Android device. Before the link, never after:
 * `127.0.0.1` in a link is the loopback of the device (./adbReverse).
 */
async function reverseForAsync(device: NavigateDevice, url: string): Promise<ReverseResult | null> {
  if (device.platform !== 'android' || device.adb == null) return null;
  const reverse = await reverseLoopbackPortAsync({
    adb: device.adb,
    deviceId: device.deviceId,
    url,
  });
  if (!reverse.ok) debugEvent('adb_reverse_failed', { reason: reverse.reason ?? '' });
  return reverse;
}
