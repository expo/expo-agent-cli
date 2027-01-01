// @ref llp/0035-one-device-per-worktree.rfc.md §Records
// The records of the device registry: one binding per worktree, platform and backend.

import type { CommandError } from '../utils/errors';
import type { Runner } from '../utils/spawnCapture';

export type DevicePlatform = 'ios' | 'android';
export type BindingBackend = 'local-ios' | 'local-android' | 'cloud';

export type BoundDevice =
  | {
      backend: 'local-ios';
      platform: 'ios';
      udid: string;
      name: string;
      origin: 'created' | 'explicit';
    }
  | {
      backend: 'local-android';
      platform: 'android';
      serial: string;
      origin:
        | { kind: 'spawned'; avd: string; port: number; emulatorPid: number }
        | { kind: 'explicit' };
    }
  | {
      backend: 'cloud';
      platform: DevicePlatform;
      id: string;
      origin: 'started' | 'dotenv';
      tag?: string;
      /** Absent for a session this CLI did not start, and when the project could not be hashed. */
      app?: SessionApp;
    };

/**
 * The app a session was started with: Expo Go, or a development build and this CLI's own hash of
 * the native project it was made from. The hash of the EAS build can differ, because EAS evaluates
 * the app config with the environment of the build profile.
 */
export type SessionApp = 'expo-go' | { fingerprint: string };

export interface Binding {
  version: 1;
  device: BoundDevice;
  projectRoot: string;
  /** ISO; the session-cap clock, so a cloud reuse keeps it. */
  boundAt: string;
  /** ISO, the lease. */
  expiresAt: string;
}

/** A detached emulator this process spawned. `pid` is absent when the spawn itself failed. */
export interface EmulatorHandle {
  pid?: number;
  /** Resolves with the exit code once the process is gone; never while it runs. */
  exited: Promise<number | null>;
  kill(): void;
  /** The spawn error, else the last line of output and the log's path, else `it printed nothing`. */
  lastOutput(): string;
}

export interface DeviceTools {
  stopCloud(root: string, id: string): Promise<{ ok: boolean; reason: string | null }>;
  simctl: Runner;
  adb: Runner;
  /** `emulator -list-avds`. */
  emulatorList: Runner;
  spawnEmulator(args: string[]): EmulatorHandle;
  now: () => Date;
  isPidAlive: (pid: number) => boolean;
  /** The command line of a process, '' when `ps` lists none, null where `ps` does not exist. */
  commandOf: (pid: number) => string | null;
  kill: (pid: number) => void;
}

export type AcquireAction = 'reused' | 'created' | 'spawned' | 'explicit';

export interface AcquireResult {
  /** Acquisition identity for cleanup; absent on read-only plan previews. */
  binding?: Binding;
  device: BoundDevice;
  justBooted: boolean;
  action: AcquireAction;
}

export type InspectState =
  | 'none'
  | 'unreadable'
  | 'unknown'
  | 'recorded'
  | 'up'
  | 'not-up'
  | 'gone';

export type InspectCause = 'expired' | 'device-gone' | 'timeout' | 'tool';

/** Why a binding file gives no binding. */
export interface BindingFault {
  file: string;
  why: string;
  /** The command that removes the file. Null when it cannot be read, so it can hold a good record. */
  remove: string | null;
}

export interface Inspection {
  binding: Binding | null;
  path: string;
  state: InspectState;
  cause?: InspectCause;
  toolError?: CommandError;
  fault?: BindingFault;
}

export interface ReleasedDevice {
  backend: BindingBackend;
  /** Null for a cloud session that only the dotenv names: the file has no platform. */
  platform: DevicePlatform | null;
  id: string;
  name: string;
  /** Null when the release was not attempted (the device was kept), false when it failed. */
  released: boolean | null;
  shutDown: boolean;
  reason: string | null;
}

export function localBackendOf(platform: DevicePlatform): 'local-ios' | 'local-android' {
  return platform === 'ios' ? 'local-ios' : 'local-android';
}

/** The id a device is known by to its platform tool. */
export function deviceIdOf(device: BoundDevice): string {
  switch (device.backend) {
    case 'local-ios':
      return device.udid;
    case 'local-android':
      return device.serial;
    case 'cloud':
      return device.id;
  }
}

/** The name a person recognises the device by. */
export function deviceNameOf(device: BoundDevice): string {
  return device.backend === 'local-ios' ? device.name : deviceIdOf(device);
}

/** A record as the file holds it, or null when it is not one this CLI wrote. */
export function parseBinding(value: unknown): Binding | null {
  if (value == null || typeof value !== 'object') {
    return null;
  }
  const { version, device, projectRoot, boundAt, expiresAt } = value as Record<string, unknown>;
  if (
    version !== 1 ||
    typeof projectRoot !== 'string' ||
    typeof boundAt !== 'string' ||
    typeof expiresAt !== 'string' ||
    !isBoundDevice(device)
  ) {
    return null;
  }
  return { version: 1, device, projectRoot, boundAt, expiresAt };
}

function isBoundDevice(value: unknown): value is BoundDevice {
  if (value == null || typeof value !== 'object') {
    return false;
  }
  const device = value as Record<string, unknown>;
  switch (device.backend) {
    case 'local-ios':
      return (
        device.platform === 'ios' &&
        typeof device.udid === 'string' &&
        typeof device.name === 'string' &&
        (device.origin === 'created' || device.origin === 'explicit')
      );
    case 'local-android': {
      const origin = device.origin as Record<string, unknown> | null;
      return (
        device.platform === 'android' &&
        typeof device.serial === 'string' &&
        origin != null &&
        typeof origin === 'object' &&
        (origin.kind === 'explicit' ||
          (origin.kind === 'spawned' &&
            typeof origin.avd === 'string' &&
            typeof origin.port === 'number' &&
            typeof origin.emulatorPid === 'number'))
      );
    }
    case 'cloud':
      return (
        (device.platform === 'ios' || device.platform === 'android') &&
        typeof device.id === 'string' &&
        (device.origin === 'started' || device.origin === 'dotenv') &&
        (device.app === undefined ||
          device.app === 'expo-go' ||
          typeof (device.app as { fingerprint?: unknown } | null)?.fingerprint === 'string')
      );
    default:
      return false;
  }
}
