// @ref llp/0038-native-crash-evidence.rfc.md
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { defaultTools, devicesDisabled, deviceIdOf, localBackendOf } from '../deviceBinding';
import { isStale } from '../deviceBinding/lease';
import { bindingPathFor, readBindingFile, withRegistryLockAsync } from '../deviceBinding/registry';
import type { Binding, DevicePlatform } from '../deviceBinding/types';
import { readDevServerLockAsync } from '../devLock';
import { runAdbAsync } from '../device/adb';
import { writeFileAtomicAsync } from '../utils/atomicWrite';
import { canonicalizeExistingPath } from '../utils/dir';
import { EXPO_GO_APP_ID, isValidAppId } from './appId';
import { normalizeDevServerUrl } from './devServer';
import { parseAndroidCrashes, parseIosCrash } from './nativeCrashRecords';
import type { RuntimeErrorRecord } from './runtimeErrorCollector';

export interface NativeCrashCheck {
  checkedAt: string;
  since: string;
  platform: DevicePlatform;
  deviceId: string;
  appId: string;
  status: 'read' | 'unavailable';
  note: string;
}

interface NativeCrashRead {
  check: NativeCrashCheck | null;
  records: RuntimeErrorRecord[];
}

interface ScanOptions {
  projectRoot?: string | null;
  platform: DevicePlatform;
  deviceId: string | null;
  appId: string | null;
  boundAt: string;
  devServerUrl: string;
  since: number;
  /** A startup failure may predate the collector but still belong to this Metro run. */
  includeStartup?: boolean;
  /** A JavaScript runtime answered during this command. */
  runtimeAnsweredAt?: number;
}

const NO_READ: NativeCrashRead = { check: null, records: [] };

export async function readNativeCrashesAsync({
  projectRoot,
  platform,
  deviceId,
  appId,
  boundAt,
  devServerUrl,
  since,
  includeStartup,
  runtimeAnsweredAt,
}: ScanOptions): Promise<NativeCrashRead> {
  if (!projectRoot || !deviceId || !appId || devicesDisabled()) return NO_READ;
  if (!isValidAppId(appId) || appId === EXPO_GO_APP_ID[platform === 'ios' ? 'android' : 'ios'])
    return NO_READ;
  const lock = await readDevServerLockAsync(projectRoot);
  const ownServer = lock != null && normalizeDevServerUrl(lock.url) === devServerUrl;
  if (lock?.easPlatform || (lock && !ownServer)) return NO_READ;
  const root = canonicalizeExistingPath(projectRoot);
  const file = bindingPathFor(root, platform, localBackendOf(platform));
  const read = readBindingFile(file);
  if (read.kind !== 'binding' || isStale(read.binding, new Date())) return NO_READ;
  const { binding } = read;
  const { device } = binding;
  const id = deviceIdOf(device);
  if (
    device.backend === 'cloud' ||
    device.platform !== platform ||
    canonicalizeExistingPath(binding.projectRoot) !== root ||
    id !== deviceId ||
    binding.boundAt !== boundAt ||
    (device.backend === 'local-android' && !/^emulator-\d+$/.test(id))
  ) {
    return NO_READ;
  }
  const start = ownServer && includeStartup ? Date.parse(lock.startedAt) : since;
  // A later successful run retires startup crashes from an earlier launch on this binding.
  const appKey = createHash('sha256').update(appId).digest('hex');
  const observationFile = path.join(
    root,
    '.expo',
    'agent-cli',
    `native-crash-observation-${platform}-${appKey}`
  );
  const identity = JSON.stringify([binding.boundAt, id, appId]);
  let cutoff = Math.max(start, Date.parse(binding.boundAt));
  if (includeStartup) {
    cutoff = Math.max(cutoff, await readObservation(observationFile, identity));
  }
  if (!Number.isFinite(cutoff)) return NO_READ;
  if (runtimeAnsweredAt != null) {
    await rememberObservation(file, binding, observationFile, identity, runtimeAnsweredAt).catch(
      () => {}
    );
  }
  const check: NativeCrashCheck = {
    checkedAt: new Date().toISOString(),
    since: new Date(cutoff).toISOString(),
    platform: device.platform,
    deviceId: deviceIdOf(device),
    appId,
    status: 'read',
    note:
      device.platform === 'ios'
        ? 'iOS crash reports can take up to a minute to appear. A missing report does not prove the app is healthy.'
        : 'A missing crash report does not prove the app is healthy.',
  };

  let records: RuntimeErrorRecord[];
  try {
    if (device.backend === 'local-ios') {
      records = await readIos({ udid: device.udid, appId, since: cutoff });
    } else if (device.backend === 'local-android') {
      const result = await runAdbAsync(
        ['-s', device.serial, 'logcat', '-b', 'crash', '-d', '-v', 'epoch'],
        { timeoutMs: 3000 }
      );
      if (result.exitCode !== 0) throw new Error('logcat did not answer');
      records = parseAndroidCrashes(result.stdout, { appId, since: cutoff });
    } else {
      return NO_READ;
    }
  } catch {
    return { check: { ...check, status: 'unavailable' }, records: [] };
  }

  // A stopped or transferred binding invalidates a read that was in flight.
  if (!bindingIsCurrent(file, binding)) return NO_READ;
  return { check, records };
}

async function readObservation(file: string, identity: string): Promise<number> {
  const contents = await fs.readFile(file, 'utf8').catch(() => '');
  const [storedIdentity, rawTimestamp] = contents.split('\n');
  const timestamp = Number(rawTimestamp);
  return storedIdentity === identity && Number.isFinite(timestamp) ? timestamp : 0;
}

function bindingIsCurrent(file: string, binding: Binding): boolean {
  const current = readBindingFile(file);
  return (
    current.kind === 'binding' &&
    current.binding.projectRoot === binding.projectRoot &&
    current.binding.boundAt === binding.boundAt &&
    current.binding.device.backend === binding.device.backend &&
    deviceIdOf(current.binding.device) === deviceIdOf(binding.device) &&
    !isStale(current.binding, new Date())
  );
}

async function rememberObservation(
  bindingFile: string,
  binding: Binding,
  file: string,
  identity: string,
  timestamp: number
) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await withRegistryLockAsync(
    async () => {
      if (!bindingIsCurrent(bindingFile, binding)) return;
      // A long-running check can finish after a later check. Keep the newer observation.
      if ((await readObservation(file, identity)) < timestamp) {
        await writeFileAtomicAsync(file, `${identity}\n${timestamp}\n`);
      }
    },
    { waitMs: 200, tools: defaultTools() }
  );
}

export function formatNativeCrashCheck(check: NativeCrashCheck): string {
  const action = check.status === 'read' ? 'Checked' : 'Could not read';
  return `${action} native crash reports on ${check.platform} (${check.deviceId}) at ${check.checkedAt}, since ${check.since}. ${check.note}`;
}

async function readIos(scope: Parameters<typeof parseIosCrash>[1]): Promise<RuntimeErrorRecord[]> {
  const directory = path.join(os.homedir(), 'Library', 'Logs', 'DiagnosticReports');
  const reports = await fs.readdir(directory, { withFileTypes: true });
  const records = [];
  for (const entry of reports) {
    if (!entry.isFile() || !entry.name.endsWith('.ips')) continue;
    const file = path.join(directory, entry.name);
    const stat = await fs.stat(file).catch(() => null);
    if (stat == null || stat.mtimeMs < scope.since) continue;
    const contents = await fs.readFile(file, 'utf8').catch(() => null);
    const crash = contents && parseIosCrash(contents, scope);
    if (crash) records.push(crash);
  }
  return records.sort((a, b) => a.timestamp - b.timestamp);
}
