// @ref llp/0035-one-device-per-worktree.rfc.md §Release
import {
  devicesDisabled,
  releaseWorktreeDevicesAsync,
  type ReleasedDevice,
} from '../deviceBinding';
import { deviceUnavailableError } from '../deviceBinding/errors';
import { releaseCommand } from '../deviceBinding/manualStep';
import { keptDevices, unreadableBindingFiles } from '../deviceBinding/records';
import { reapDevicesAsync } from '../deviceBinding/reap';
import type { CleanupReport } from '../deviceBinding/cleanup';
import { readDevServerLockAsync, type DevServerLockInfo } from '../devLock';
import { canonicalizeExistingPath } from '../utils/dir';
import type { DevStopOptions } from './resolveStopOptions';
import { RUN_PHASE } from './runPhase';

export interface StoppedDevices {
  devices: ReleasedDevice[];
  reaped: CleanupReport[];
  deviceError: string | null;
}

/**
 * @param cloud what `dev:stop --eas` did to this worktree's EAS sessions. Its rows replace the
 * recorded cloud rows, and its error comes after the local devices' error.
 */
export async function stopDevicesAsync(
  projectRoot: string,
  options: DevStopOptions,
  stop: { reason: string | null; port: number | null; url: string | null },
  cloud: Pick<StoppedDevices, 'devices' | 'deviceError'> | null = null
): Promise<StoppedDevices> {
  const report = await stopLocalDevicesAsync(projectRoot, options, stop);
  if (cloud) {
    report.devices.push(...cloud.devices);
    report.deviceError ??= cloud.deviceError;
  } else if (!devicesDisabled()) {
    report.devices.push(...keptDevices(projectRoot).filter((device) => device.backend === 'cloud'));
  }
  return report;
}

async function stopLocalDevicesAsync(
  projectRoot: string,
  options: DevStopOptions,
  stop: { reason: string | null; port: number | null; url: string | null }
): Promise<StoppedDevices> {
  const report: StoppedDevices = { devices: [], reaped: [], deviceError: null };
  if (devicesDisabled()) return report;
  // A release that did not happen says why in `deviceError`, so its kept rows name no command.
  const kept = () =>
    keptDevices(projectRoot)
      .filter((device) => device.backend !== 'cloud')
      .map((device) =>
        options.release && (options.platform ?? device.platform) === device.platform
          ? { ...device, reason: null }
          : device
      );
  const again = releaseCommand(options.platform);
  report.devices = kept();
  try {
    if (options.release) {
      // A requested port may be idle while this worktree's server runs on another port.
      // Read again after stopping: a replacement server may now hold the same lock.
      const activeRun =
        stop.reason === 'still-running' ? null : await activeRunLockAsync(projectRoot);
      if (stop.reason === 'still-running') {
        report.deviceError =
          "Devices were kept because this worktree's dev server is still running.";
      } else if (activeRun) {
        report.deviceError = `Devices were kept: ${RUN_PHASE[activeRun.phase].state(activeRun)}.\nHow: run "${again}" with no --port.`;
      } else if (stop.reason === 'foreign-dev-server' && stop.url != null) {
        // `url` is set only when the port answered as an Expo dev server.
        report.deviceError = `Devices were kept because a dev server this worktree did not lock answers on port ${stop.port}.\nHow: stop that dev server where it was started, then run "${again}" again.`;
      } else {
        const { released, error } = await releaseDevicesAsync(
          projectRoot,
          options.release,
          options.platform
        );
        report.deviceError ??= error;
        const remaining = kept().filter(
          (device) =>
            !released.some((done) => done.id === device.id && done.platform === device.platform)
        );
        report.devices = [...released, ...remaining];
        const [unreadable] = unreadableBindingFiles(projectRoot, options.platform);
        if (unreadable)
          report.deviceError ??= deviceUnavailableError('unreadable', {
            platform: unreadable.platform,
            path: unreadable.file,
          }).message;
        const failed = report.devices.filter((device) => device.released === false);
        if (failed.length > 0) {
          const step = failed
            .flatMap((device) => device.reason?.split('\n') ?? [])
            .find((line) => line.startsWith('How:'));
          report.deviceError ??= `Some devices could not be released; see devices for details.\n${step ?? `How: run "${again}" again.`}`;
        }
      }
    }
  } catch (error) {
    report.deviceError = error instanceof Error ? error.message : String(error);
  } finally {
    try {
      const reaped = await reapDevicesAsync(projectRoot);
      report.reaped = reaped.reports;
      // Each later reap tries a simulator delete again, so another worktree's is no failed stop.
      const own = canonicalizeExistingPath(projectRoot);
      const failed = reaped.reports.find(
        (device) => device.error && (device.backend !== 'local-ios' || device.projectRoot === own)
      );
      report.deviceError ??= reaped.error ?? failed?.error ?? null;
    } catch (error) {
      report.deviceError ??= error instanceof Error ? error.message : String(error);
    }
  }
  return report;
}

async function releaseDevicesAsync(
  projectRoot: string,
  createdSimulator: 'delete' | 'park',
  platform: DevStopOptions['platform']
): Promise<{ released: ReleasedDevice[]; error: string | null }> {
  const released: ReleasedDevice[] = [];
  let error: string | null = null;
  for (const each of platform ? [platform] : (['ios', 'android'] as const)) {
    try {
      released.push(
        ...(await releaseWorktreeDevicesAsync(projectRoot, { platform: each, createdSimulator }))
      );
    } catch (caught) {
      error ??= caught instanceof Error ? caught.message : String(caught);
    }
  }
  return { released, error };
}

/**
 * This worktree's run that still builds or serves. A `finishing` run has no dev server left, so
 * its devices can go (llp/0035 §Release).
 */
async function activeRunLockAsync(projectRoot: string): Promise<DevServerLockInfo | null> {
  const lock = await readDevServerLockAsync(projectRoot);
  return lock?.phase === 'finishing' ? null : lock;
}
