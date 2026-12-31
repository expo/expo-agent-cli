// @ref llp/0005-runtime-loop-tools.rfc.md §Android
// @ref llp/0005-runtime-loop-tools.rfc.md §Target owner
// Which debugger targets one run reads, decided in one place.
//
// Three inputs, kept apart on purpose: the targets the dev server lists, the facts this machine's
// device tools report, and the run's scope, which is the caller's decision. `classifyTargets` is the
// one function that combines them, so every runtime read places a target the same way.

import type { BoundDevice } from '../deviceBinding/types';
import { liveIosBindings, type LiveIosBinding } from '../deviceBinding/records';
import { recordedSessionApps, type RecordedSessionApp } from '../deviceBinding/sessionAppRecord';
import { SIMCTL_TIMEOUT_MS } from '../device/simulators';
import type { NavigateDevice, NavigatePlatform } from '../navigate/device';
import { isValidAppId } from './appId';
import type { CdpTarget } from './cdpClient';
import { onAndroidModel, platformOfTarget } from './targetPlatform';

/**
 * Where an Android app runs, beside another device of the bound device's model. `either`: two devices
 * have it open on this dev server, and it cannot say which one it is on. A silent one is not known
 * yet: the app or `adb` gave no answer.
 */
export type AndroidPlacement = 'bound' | 'other' | 'either' | 'app-silent' | 'adb-silent';

/** One app on one device. A reload keeps it: the app gets a new target id, not a new device id. */
export function androidAppKey(target: Pick<CdpTarget, 'id' | 'appId' | 'reactNative'>): string {
  return `${target.appId} ${debuggerIdOf(target) ?? target.id}`;
}

/** How long a read that decides alone asks a silent Android app again: it can load its bundle. */
const BUSY_APP_MS = 10_000;
const BUSY_APP_POLL_MS = 250;

/** What this machine's device tools and records say. Facts only: no decision of this run is in here. */
export interface DeviceInventory {
  /** Booted simulators of every runtime, as `xcrun simctl` reports them. */
  booted: { name: string; udid: string }[];
  /** Unknown includes an unrequested or failed lookup; unsupported means a non-macOS host. */
  bootedStatus: 'unknown' | 'observed' | 'unsupported';
  /**
   * Attached Android devices with their models, as `adb devices -l` reports them; empty when this
   * host has no `adb`, null when `adb` was not asked or failed.
   */
  androidDevices: { serial: string; model: string | null }[] | null;
  /**
   * By {@link androidAppKey}. Read only when another attached device has the bound Android device's
   * model.
   */
  androidPlacements: Readonly<Record<string, AndroidPlacement>>;
  /**
   * Every worktree's live local iOS binding, read only for a run in a project. A run with no
   * project root (a `navigate` wait) has no "this worktree", so it reads none.
   */
  iosBindings: LiveIosBinding[];
  /** The apps that an open proved to be on an EAS session. */
  sessionApps: RecordedSessionApp[];
}

/** Facts that know nothing, for a run that did not need to ask the device tools. */
export const EMPTY_DEVICE_INVENTORY: DeviceInventory = {
  booted: [],
  bootedStatus: 'unknown',
  androidDevices: null,
  androidPlacements: {},
  iosBindings: [],
  sessionApps: [],
};

/** The device a run reads, independent of how it was resolved. */
export type SelectedDevice =
  | { backend: 'local-ios'; udid: string; name: string }
  | { backend: 'local-android'; serial: string }
  | { backend: 'cloud'; deviceId: string | null };
export interface TargetSelection {
  platform: { value: NavigatePlatform; by: 'flag' | 'bound-device' | 'device' } | null;
  device: SelectedDevice | null;
  bound: boolean;
  /** Identity of the acquisition observed while resolving the scope. */
  boundAt?: string;
}
export const READ_EVERY_TARGET: TargetSelection = { platform: null, device: null, bound: false };

/** A resolved device as a scope value. */
export function selectedDeviceOf(device: NavigateDevice | BoundDevice): SelectedDevice {
  switch (device.backend) {
    case 'local-ios':
      if (!device.name)
        throw new Error('A local iOS device has no simulator name to scope reads to');
      return {
        backend: 'local-ios',
        udid: 'udid' in device ? device.udid : device.deviceId,
        name: device.name,
      };
    case 'local-android':
      return {
        backend: 'local-android',
        serial: 'serial' in device ? device.serial : device.deviceId,
      };
    case 'cloud':
      return { backend: 'cloud', deviceId: 'id' in device ? device.id : device.deviceId };
  }
}
export function selectedDeviceId(device: SelectedDevice): string | null {
  switch (device.backend) {
    case 'local-ios':
      return device.udid;
    case 'local-android':
      return device.serial;
    case 'cloud':
      return device.deviceId;
  }
}

/** The scope as a report prints it: a public shape, owned by no internal type. */
export interface ScopeJson {
  platform: NavigatePlatform | null;
  platformFrom: NonNullable<TargetSelection['platform']>['by'] | null;
  bound: boolean;
  /** `id` is the simulator udid, the adb serial or the session id; `name` only a simulator has. */
  device: { backend: SelectedDevice['backend']; id: string | null; name: string | null } | null;
}

export function scopeJson({ platform, device, bound }: TargetSelection): ScopeJson {
  return {
    platform: platform?.value ?? null,
    platformFrom: platform?.by ?? null,
    bound,
    device:
      device == null
        ? null
        : {
            backend: device.backend,
            id: selectedDeviceId(device),
            name: device.backend === 'local-ios' ? device.name : null,
          },
  };
}

export function describeSelectedDevice(device: SelectedDevice): string {
  switch (device.backend) {
    case 'local-ios':
      return `the iOS simulator "${device.name}"`;
    case 'local-android':
      return `the Android device ${device.serial}`;
    case 'cloud':
      return device.deviceId == null
        ? 'an EAS Simulator session'
        : `the EAS Simulator session ${device.deviceId}`;
  }
}

/** Where one target falls for one scope. */
export type TargetClassification =
  | { group: 'read' }
  | { group: 'other-platform'; platform: NavigatePlatform }
  | { group: 'undetermined' }
  | { group: 'other-device' }
  | { group: 'other-worktree'; projectRoots: string[] };

export type SkippedTargetClassification = Extract<
  TargetClassification,
  { group: 'other-worktree' | 'other-device' }
>;
export type SkippedApp = { deviceName: string } & SkippedTargetClassification;

/** A target list, grouped by {@link TargetClassification}. */
export interface ClassifiedTargets {
  /** The targets this run may read. */
  read: CdpTarget[];
  /** Targets shown to be on another platform than the scope's. */
  otherPlatform: { target: CdpTarget; platform: NavigatePlatform }[];
  /** Targets nothing placed in this scope: no platform evidence, or no device claim. Never read. */
  undetermined: CdpTarget[];
  skipped: { target: CdpTarget; classification: SkippedTargetClassification }[];
}

/** The skipped targets of a placed list, as a report names them. */
export function skippedAppsOf(classifiedTargets: Pick<ClassifiedTargets, 'skipped'>): SkippedApp[] {
  return classifiedTargets.skipped.map(({ target, classification }) => ({
    deviceName: target.deviceName,
    ...classification,
  }));
}

/** The one sentence every report, refusal and stderr line uses to name the skipped apps. */
export function describeSkippedApps(apps: readonly SkippedApp[]): string {
  const each = apps.map((app) => {
    switch (app.group) {
      case 'other-device':
        return `"${app.deviceName}" is not the device this run reads`;
      case 'other-worktree':
        return `"${app.deviceName}" runs on a simulator another worktree bound (${app.projectRoots.join(', ')})`;
    }
  });
  return `Skipped ${apps.length} app${apps.length === 1 ? '' : 's'}: ${each.join('; ')}.`;
}

/**
 * The other worktrees whose simulator this target runs on, or null when it may be this one's.
 *
 * A target names its device by name only. So it is another worktree's only when every booted
 * simulator with that name has a udid that only other worktrees bind. A name nothing booted has,
 * or a simulator nobody or this worktree binds, keeps the target. When the simulator list could
 * not be read, a binding's stored name stands in for it: a name that only other worktrees' bindings
 * hold is skipped. A stale stored name can only skip more.
 */
function otherWorktreesOf(
  target: Pick<CdpTarget, 'deviceName'>,
  deviceInventory: DeviceInventory
): string[] | null {
  if (deviceInventory.bootedStatus === 'unknown') {
    const owners = deviceInventory.iosBindings.filter(
      (binding) => binding.name === target.deviceName
    );
    return owners.length > 0 && !owners.some((binding) => binding.own)
      ? [...new Set(owners.map((binding) => binding.projectRoot))]
      : null;
  }
  const booted = deviceInventory.booted.filter((simulator) => simulator.name === target.deviceName);
  const roots = new Set<string>();
  for (const { udid } of booted) {
    const owners = deviceInventory.iosBindings.filter((binding) => binding.udid === udid);
    if (owners.length === 0 || owners.some((binding) => binding.own)) {
      return null;
    }
    owners.forEach((binding) => roots.add(binding.projectRoot));
  }
  return roots.size > 0 ? [...roots] : null;
}

/**
 * The device tool this scope reads that gave no answer, so a wait asks it again. `simctl` comes
 * first: when it is silent, no target is proven off this machine.
 */
export function silentTool(
  targetSelection: TargetSelection,
  deviceInventory: DeviceInventory
): 'simctl' | 'adb' | null {
  const platform = targetSelection.platform?.value;
  if (platform !== 'android' && deviceInventory.bootedStatus === 'unknown') return 'simctl';
  // Without a device, an iOS run reads an app that `adb` shows to be on no Android device.
  const readsAdb = platform !== 'ios' || targetSelection.device == null;
  if (readsAdb && deviceInventory.androidDevices == null) return 'adb';
  return null;
}

/**
 * Whether an Android app is not placed yet, so a wait asks again. Not a {@link silentTool}: the
 * places of the other apps are good.
 */
export function hasSilentApp({ androidPlacements }: DeviceInventory): boolean {
  return Object.values(androidPlacements).some((at) => at === 'app-silent' || at === 'adb-silent');
}

/** Whether a local device tool names this target's device: a booted simulator or an attached model. */
function claimedLocally(
  target: Pick<CdpTarget, 'appId' | 'deviceName'>,
  deviceInventory: DeviceInventory
): boolean {
  const deviceName = typeof target.deviceName === 'string' ? target.deviceName : '';
  return (
    deviceInventory.booted.some((simulator) => simulator.name === deviceName) ||
    (deviceInventory.androidDevices ?? []).some(
      (device) => device.model != null && onAndroidModel(deviceName, device.model)
    )
  );
}

/**
 * Whether a silent device tool could place this target on this machine. A silent `adb` holds only
 * Android-shaped targets, so a lone iOS session app is still read.
 */
function unprovenOffMachine(
  target: Pick<CdpTarget, 'appId' | 'deviceName'>,
  targetSelection: TargetSelection,
  deviceInventory: DeviceInventory
): boolean {
  switch (silentTool(targetSelection, deviceInventory)) {
    case 'simctl':
      return true;
    case 'adb':
      return platformOfTarget(target, deviceInventory).platform === 'android';
    case null:
      return false;
  }
}

/**
 * The id that the dev server knows a target's app and device by. It is a hash of the app id and an id
 * that the device keeps, so it survives a restart of the app.
 */
export function debuggerIdOf(target: Pick<CdpTarget, 'reactNative'>): string | null {
  return target.reactNative?.logicalDeviceId || null;
}

/** The EAS session that an open proved this target's app to be on, or null. */
function recordedSessionOf(
  target: Pick<CdpTarget, 'reactNative'>,
  deviceInventory: DeviceInventory
): string | null {
  const debuggerId = debuggerIdOf(target);
  return (
    deviceInventory.sessionApps.find((app) => app.debuggerId === debuggerId)?.sessionId ?? null
  );
}

function isOnSession(device: SelectedDevice, sessionId: string): boolean {
  return device.backend === 'cloud' && (device.deviceId == null || device.deviceId === sessionId);
}

/** @param sessionAppListed the list holds an app that is proven to be on the scope's session. */
function classifyTarget(
  target: CdpTarget,
  targetSelection: TargetSelection,
  deviceInventory: DeviceInventory,
  sessionAppListed: boolean
): TargetClassification {
  const sessionId = recordedSessionOf(target, deviceInventory);
  const projectRoots = sessionId == null ? otherWorktreesOf(target, deviceInventory) : null;
  if (projectRoots != null) {
    return { group: 'other-worktree', projectRoots };
  }
  const { platform } = platformOfTarget(target, deviceInventory);
  if (
    targetSelection.platform != null &&
    platform != null &&
    platform !== targetSelection.platform.value
  )
    return { group: 'other-platform', platform };
  if (sessionId != null && targetSelection.device != null) {
    return isOnSession(targetSelection.device, sessionId)
      ? { group: 'read' }
      : { group: 'other-device' };
  }
  if (targetSelection.device?.backend === 'local-ios') {
    return target.deviceName === targetSelection.device.name
      ? { group: 'read' }
      : { group: 'other-device' };
  }
  if (targetSelection.device?.backend === 'local-android') {
    return placeOnAndroidDevice(target, targetSelection.device.serial, deviceInventory);
  }
  if (targetSelection.device?.backend === 'cloud') {
    // A cloud scope reads no target a local device tool claims. An app id says nothing about which
    // device runs it, so only an answered tool can show that no local device does.
    if (sessionAppListed || claimedLocally(target, deviceInventory)) {
      return { group: 'other-device' };
    }
    if (unprovenOffMachine(target, targetSelection, deviceInventory)) {
      return { group: 'undetermined' };
    }
    // The tools of this machine do not know the session's device, so only the target's own evidence
    // counts here: an iPhone's development build must not read as a second app of the session.
    return platformOfTarget(target).platform == null
      ? { group: 'undetermined' }
      : { group: 'read' };
  }
  return targetSelection.platform != null && platform == null
    ? { group: 'undetermined' }
    : { group: 'read' };
}

/**
 * A React Native Android target names its device `<model> - <release> - API <n>`, so the model is
 * all it says. Beside another attached device of that model, {@link AndroidPlacement} decides.
 */
function placeOnAndroidDevice(
  target: CdpTarget,
  serial: string,
  deviceInventory: DeviceInventory
): TargetClassification {
  const devices = deviceInventory.androidDevices;
  if (devices == null) return { group: 'undetermined' };
  const bound = devices.find((device) => device.serial === serial);
  if (bound == null) return { group: 'other-device' };
  if (bound.model == null) return { group: 'undetermined' };
  const { model } = bound;
  if (!onAndroidModel(target.deviceName, model)) return { group: 'other-device' };
  if (devices.filter((device) => device.model === model).length === 1) return { group: 'read' };
  switch (deviceInventory.androidPlacements[androidAppKey(target)]) {
    case 'bound':
      return { group: 'read' };
    case 'other':
      return { group: 'other-device' };
    default:
      return { group: 'undetermined' };
  }
}

/** The other attached devices of the bound device's model, when there are any. */
export function androidModelTwins(
  targetSelection: TargetSelection,
  deviceInventory: DeviceInventory
): { serial: string; model: string; others: string[] } | null {
  if (targetSelection.device?.backend !== 'local-android') return null;
  const { serial } = targetSelection.device;
  const model = deviceInventory.androidDevices?.find((device) => device.serial === serial)?.model;
  const others = (deviceInventory.androidDevices ?? [])
    .filter((device) => device.model === model && device.serial !== serial)
    .map((device) => device.serial);
  return model != null && others.length > 0 ? { serial, model, others } : null;
}

/**
 * Group a target list by where each target falls.
 *
 * `undetermined` is its own group rather than being folded into `read`, and that is the whole
 * point: a run that cannot tell what it is talking to must not earn a platform's verdict from it.
 *
 * One rule needs the whole list, so it lives here and not in `platformOfTarget`: on an EAS
 * Simulator session, with or without a platform flag, exactly one undetermined target is the
 * session's app. Its device name is the cloud simulator's model, which no local tool reports here, and a
 * development build's app id is often the same on both platforms. The run named the session, or this
 * worktree bound it, so the one target nothing on this machine claims is its app, provided the
 * scope's device tools answered or this host cannot run them. A failed inspection cannot establish
 * absence, so an Android-shaped target stays undetermined while `adb` gave no answer. Two such
 * targets stay undetermined: nothing says which one is the session's. An Android
 * session needs no rule, because its device name shape places it. A target on another worktree's
 * simulator is skipped in every scope, so it never takes that slot.
 *
 * An app that an open proved to be on the session comes before these rules (`sessionAppRecord.ts`).
 */
export function classifyTargets(
  targets: CdpTarget[],
  targetSelection: TargetSelection,
  deviceInventory: DeviceInventory
): ClassifiedTargets {
  const classifiedTargets: ClassifiedTargets = {
    read: [],
    otherPlatform: [],
    undetermined: [],
    skipped: [],
  };
  const { device } = targetSelection;
  const sessionAppListed = targets.some((target) => {
    const sessionId = recordedSessionOf(target, deviceInventory);
    return device != null && sessionId != null && isOnSession(device, sessionId);
  });
  for (const target of targets) {
    const classification = classifyTarget(
      target,
      targetSelection,
      deviceInventory,
      sessionAppListed
    );
    switch (classification.group) {
      case 'read':
        classifiedTargets.read.push(target);
        break;
      case 'other-platform':
        classifiedTargets.otherPlatform.push({ target, platform: classification.platform });
        break;
      case 'undetermined':
        classifiedTargets.undetermined.push(target);
        break;
      case 'other-worktree':
      case 'other-device':
        classifiedTargets.skipped.push({ target, classification });
        break;
    }
  }
  const [only, ...more] = classifiedTargets.undetermined;
  // An Android session's own target has React Native Android's name shape, so an unplaced one is
  // never it.
  if (
    targetSelection.device?.backend === 'cloud' &&
    targetSelection.platform?.value !== 'android' &&
    only &&
    !more.length &&
    !unprovenOffMachine(only, targetSelection, deviceInventory) &&
    (targetSelection.platform != null || classifiedTargets.read.length === 0)
  ) {
    return {
      ...classifiedTargets,
      read: targets.filter((target) => target === only || classifiedTargets.read.includes(target)),
      undetermined: [],
    };
  }
  return classifiedTargets;
}

/**
 * The apps that can be the EAS session's when the run reads none: a local device has the same name, a
 * device tool gave no answer, or nothing places two apps. An open on the session can tell them apart (`navigate/sessionApp.ts`).
 */
export function possibleSessionApps({
  read,
  undetermined,
  skipped,
}: ClassifiedTargets): CdpTarget[] {
  if (read.length > 0) return [];
  return [...undetermined, ...skipped.map(({ target }) => target)].filter(
    (target) => debuggerIdOf(target) != null && isValidAppId(target.appId)
  );
}

/** Whether the device tools can change where these targets fall for this scope. */
function toolsCanPlace(
  targets: readonly Pick<CdpTarget, 'appId' | 'deviceName'>[],
  targetSelection: TargetSelection,
  deviceInventory: DeviceInventory
): boolean {
  // Unscoped reads still need platform evidence for their bundle checks. A binding's stored
  // display name can be stale, so a foreign binding needs the current name-to-UDID mapping.
  return (
    (targetSelection.platform?.value !== 'android' &&
      deviceInventory.iosBindings.some((binding) => !binding.own)) ||
    targetSelection.device?.backend === 'local-android' ||
    (targetSelection.device?.backend === 'cloud' && targets.length > 0) ||
    targets.some(
      (target) =>
        !(
          targetSelection.device?.backend === 'local-ios' &&
          target.deviceName === targetSelection.device.name
        ) && platformOfTarget(target, EMPTY_DEVICE_INVENTORY).platform == null
    )
  );
}

/** Ask the device tools again for a new list, when their answer can change where it falls. */
export async function refreshDeviceInventoryAsync(
  targets: readonly CdpTarget[],
  targetSelection: TargetSelection,
  previous: DeviceInventory,
  timeoutMs: number = SIMCTL_TIMEOUT_MS
): Promise<DeviceInventory> {
  if (!toolsCanPlace(targets, targetSelection, previous)) {
    return previous;
  }
  const deadline = Date.now() + timeoutMs;
  const inventory = {
    ...(await readDeviceInventoryAsync(timeoutMs)),
    iosBindings: previous.iosBindings,
    sessionApps: previous.sessionApps,
  };
  const twins = androidModelTwins(targetSelection, inventory);
  if (!twins) return inventory;
  const { placeAndroidAppsAsync } = require('./androidTwins') as typeof import('./androidTwins');
  const androidPlacements = await placeAndroidAppsAsync(
    targets.filter(({ appId, deviceName }) => appId && onAndroidModel(deviceName, twins.model)),
    twins.serial,
    twins.others,
    Math.max(1, deadline - Date.now())
  );
  return { ...inventory, androidPlacements };
}

/**
 * Whether a device tool these targets needed did not answer, where `before` had its answer. A tool
 * that was already silent in `before` loses nothing: what it held was undetermined then too.
 */
export function deviceFactsLost(
  targets: readonly Pick<CdpTarget, 'appId' | 'deviceName'>[],
  targetSelection: TargetSelection,
  before: DeviceInventory,
  after: DeviceInventory
): boolean {
  const silent = silentTool(targetSelection, after);
  return (
    toolsCanPlace(targets, targetSelection, after) &&
    silent != null &&
    silent !== silentTool(targetSelection, before)
  );
}

/**
 * Read bindings and ask the tools only when their answer can change placement.
 *
 * @param options.needsApp ask a silent app again. Not for a caller that waits itself or that can act
 * without the app.
 */
export async function deviceInventoryForSelectionAsync(
  targets: readonly CdpTarget[],
  targetSelection: TargetSelection,
  projectRoot: string | null,
  { timeoutMs, needsApp = false }: { timeoutMs?: number; needsApp?: boolean } = {}
): Promise<DeviceInventory> {
  const iosBindings = projectRoot == null ? [] : liveIosBindings(projectRoot);
  const start = { ...EMPTY_DEVICE_INVENTORY, iosBindings, sessionApps: recordedSessionApps() };
  const giveUpAt = Date.now() + (needsApp ? BUSY_APP_MS : 0);
  for (;;) {
    const read = await refreshDeviceInventoryAsync(targets, targetSelection, start, timeoutMs);
    const placed = Object.values(read.androidPlacements);
    const isBusy = !placed.includes('bound') && placed.includes('app-silent');
    if (!isBusy || Date.now() >= giveUpAt) return read;
    await new Promise((resolve) => setTimeout(resolve, BUSY_APP_POLL_MS));
  }
}

/**
 * The ids of the listed apps that have a process on the bound device, for an action by app id. An
 * Android app that did not say on which of two devices it is counts: that device runs its id too.
 */
export function appIdsOnDevice(
  { read, undetermined }: ClassifiedTargets,
  { androidPlacements }: DeviceInventory
): string[] {
  const unsure = undetermined.filter((target) =>
    ['either', 'app-silent'].includes(androidPlacements[androidAppKey(target)] ?? '')
  );
  return (read.length > 0 ? read : unsure).map(({ appId }) => appId).filter(Boolean);
}

/**
 * Ask this machine's device tools what is attached.
 *
 * Tool failures leave their evidence unknown. Expo Go ids and React Native Android names still
 * supply platform evidence, but a failed simulator lookup cannot justify cloud attribution.
 */
export async function readDeviceInventoryAsync(timeoutMs?: number): Promise<DeviceInventory> {
  const { parseAndroidDevices, runAdbAsync } =
    require('../device/adb') as typeof import('../device/adb');
  const { parseBootedSimulators } =
    require('../device/simulators') as typeof import('../device/simulators');
  const { spawnCaptureAsync } =
    require('../utils/spawnCapture') as typeof import('../utils/spawnCapture');

  const [simctl, adb] = await Promise.all([
    spawnCaptureAsync('xcrun', ['simctl', 'list', 'devices', 'booted', '-j'], { timeoutMs }).catch(
      () => null
    ),
    runAdbAsync(['devices', '-l'], { timeoutMs }).catch(() => null),
  ]);

  const booted = simctl?.exitCode === 0 ? parseBootedSimulators(simctl.stdout) : null;
  // No `adb` means no Android device this host drives, which is an answer, not an unknown.
  const androidDevices =
    adb?.exitCode === 0
      ? parseAndroidDevices(adb.stdout).map(({ deviceId, model }) => ({ serial: deviceId, model }))
      : adb?.notRunnable
        ? []
        : null;
  return {
    ...EMPTY_DEVICE_INVENTORY,
    booted: booted ?? [],
    bootedStatus:
      booted != null ? 'observed' : process.platform === 'darwin' ? 'unknown' : 'unsupported',
    androidDevices,
  };
}
