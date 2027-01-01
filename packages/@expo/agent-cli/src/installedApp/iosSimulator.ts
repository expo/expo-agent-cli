// @ref llp/0005-runtime-loop-tools.rfc.md §How the file is read
// The fingerprint embedded in the app installed on a booted iOS simulator.

import fs from 'fs';
import path from 'path';

import { SIMCTL_TIMEOUT_MS } from '../device/simulators';
import { spawnCaptureAsync } from '../utils/spawnCapture';
import {
  FINGERPRINT_FILE_NAME,
  parseEmbeddedFingerprint,
  pickBestResult,
  type InstalledAppDevice,
  type InstalledFingerprintResult,
} from './installedFingerprint';

/** `simctl get_app_container` exits 2 for a missing app [observed: Xcode 27.1 and 27.3]. */
const APP_NOT_FOUND_EXIT_CODE = 2;

export interface IosSimulatorReaderDependencies {
  /** Injected for tests. */
  spawnCaptureAsync?: typeof spawnCaptureAsync;
  readFile?: (filePath: string) => string;
}

/** The two places the resource bundle lives: static linking, and `use_frameworks!`. */
export function fingerprintCandidatePaths(containerPath: string): string[] {
  return [
    path.join(containerPath, 'EXConstants.bundle', FINGERPRINT_FILE_NAME),
    path.join(
      containerPath,
      'Frameworks',
      'EXConstants.framework',
      'EXConstants.bundle',
      FINGERPRINT_FILE_NAME
    ),
  ];
}

/**
 * Read the app on each simulator and keep the most informative answer. One simulator that cannot
 * be read (mid-shutdown, say) does not hide the others; it only fails when none could be read.
 */
export async function readSimulatorsAsync(
  simulators: InstalledAppDevice[],
  appId: string,
  expectedHash: string,
  {
    spawnCaptureAsync: spawnCapture = spawnCaptureAsync,
    readFile = (filePath) => fs.readFileSync(filePath, 'utf8'),
  }: IosSimulatorReaderDependencies = {}
): Promise<InstalledFingerprintResult> {
  const settled = await Promise.allSettled(
    simulators.map((simulator) => readSimulatorAsync(simulator, appId, { spawnCapture, readFile }))
  );
  const results: InstalledFingerprintResult[] = [];
  let lastError: unknown = null;
  for (const entry of settled) {
    if (entry.status === 'fulfilled') {
      results.push(entry.value);
    } else {
      lastError = entry.reason;
    }
  }
  if (!results.length) {
    throw lastError;
  }
  return pickBestResult(results, expectedHash);
}

/**
 * The id of the app at this path. An install writes each file again, so the change time of the
 * `Info.plist` is part of it.
 */
export function simulatorInstallId(appPath: string): string | undefined {
  try {
    return `${appPath}#${fs.statSync(path.join(appPath, 'Info.plist')).ctimeMs}`;
  } catch {
    return undefined;
  }
}

/** Where a booted simulator keeps the app, or null when the app is not installed. */
export async function simulatorAppPathAsync(
  device: InstalledAppDevice,
  appId: string,
  spawnCapture: typeof spawnCaptureAsync = spawnCaptureAsync
): Promise<string | null> {
  const container = await spawnCapture(
    'xcrun',
    ['simctl', 'get_app_container', device.identifier, appId],
    { timeoutMs: SIMCTL_TIMEOUT_MS }
  );
  if (container.spawnError) {
    throw container.spawnError;
  }
  if (container.exitCode === APP_NOT_FOUND_EXIT_CODE) {
    return null;
  }
  const containerPath = container.stdout.trim();
  if (container.exitCode !== 0 || !containerPath) {
    const reason =
      container.exitCode == null
        ? 'it was stopped before it finished'
        : container.stderr.trim() ||
          (container.exitCode === 0 ? 'it printed no path' : `exit code ${container.exitCode}`);
    throw new Error(`"xcrun simctl get_app_container" failed on ${device.name}: ${reason}`);
  }
  return containerPath;
}

async function readSimulatorAsync(
  device: InstalledAppDevice,
  appId: string,
  {
    spawnCapture,
    readFile,
  }: {
    spawnCapture: typeof spawnCaptureAsync;
    readFile: (filePath: string) => string;
  }
): Promise<InstalledFingerprintResult> {
  const containerPath = await simulatorAppPathAsync(device, appId, spawnCapture);
  if (containerPath == null) {
    return { status: 'app-not-installed', appId, device };
  }
  const installId = simulatorInstallId(containerPath);

  for (const candidate of fingerprintCandidatePaths(containerPath)) {
    try {
      const embedded = parseEmbeddedFingerprint(readFile(candidate));
      if (embedded) {
        return { status: 'ok', ...embedded, installId, appId, device };
      }
    } catch {
      // The next candidate may hold it.
    }
  }
  return { status: 'no-embedded-fingerprint', installId, appId, device };
}
