// @ref llp/0035-one-device-per-worktree.rfc.md §Release
import fs from 'fs';

import {
  devicesDisabled,
  releaseWorktreeDevicesAsync,
  type ReleasedDevice,
} from '../deviceBinding';
import { deviceUnavailableError } from '../deviceBinding/errors';
import { cloudSessionEnvPath, readCloudSessionIdSync } from '../device/cloudSimulator';
import { readCloudBindings } from '../deviceBinding/cloud';
import { KEPT_SESSION_REASON, keptDevices, unreadableBindingFiles } from '../deviceBinding/records';
import { EAS_SESSION_CAP_MS, reapDevicesAsync } from '../deviceBinding/reap';
import type { CleanupReport } from '../deviceBinding/cleanup';
import { readDevRunAsync, type DevRunInfo } from '../devLock';
import { PROGRAM_PREFIX } from '../programName';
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
    report.devices.push(
      // The dotenv has no platform, so its session matches no platform that a caller asks for.
      ...(options.platform ? [] : unboundSession(projectRoot)),
      ...keptDevices(projectRoot, options.platform).filter((device) => device.backend === 'cloud')
    );
  }
  return report;
}

/** The session that only the dotenv names: EAS did not name it at its start, so nothing is bound. */
function unboundSession(projectRoot: string): ReleasedDevice[] {
  const id = readCloudSessionIdSync(projectRoot);
  if (!id || readCloudBindings(projectRoot).bindings.some(({ device }) => device.id === id)) {
    return [];
  }
  // A session that ends by itself leaves its dotenv.
  const writtenAt = fs.statSync(cloudSessionEnvPath(projectRoot)).mtimeMs;
  if (Date.now() - writtenAt > EAS_SESSION_CAP_MS) return [];
  return [
    {
      backend: 'cloud',
      platform: null,
      id,
      name: id,
      released: null,
      shutDown: false,
      reason: KEPT_SESSION_REASON,
    },
  ];
}

async function stopLocalDevicesAsync(
  projectRoot: string,
  options: DevStopOptions,
  stop: { reason: string | null; port: number | null; url: string | null }
): Promise<StoppedDevices> {
  const report: StoppedDevices = { devices: [], reaped: [], deviceError: null };
  if (devicesDisabled()) return report;
  const kept = () =>
    keptDevices(projectRoot, options.platform).filter((device) => device.backend !== 'cloud');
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
        report.deviceError = `Devices were kept: ${RUN_PHASE[activeRun.phase].state(activeRun)}.\nHow: run "${PROGRAM_PREFIX} dev:stop --release" with no --port.`;
      } else if (stop.reason === 'foreign-dev-server' && stop.url != null) {
        // `url` is set only when the port answered as an Expo dev server.
        report.deviceError = `Devices were kept because a dev server this worktree did not lock answers on port ${stop.port}.\nHow: stop that dev server where it was started, then run "${PROGRAM_PREFIX} dev:stop --release" again.`;
      } else {
        const { released, error } = await releaseDevicesAsync(projectRoot, options.platform);
        report.deviceError ??= error;
        const remaining = kept().filter(
          (device) =>
            !released.some((done) => done.id === device.id && done.platform === device.platform)
        );
        report.devices = [...released, ...remaining];
      }
    }
  } catch (error) {
    report.deviceError = error instanceof Error ? error.message : String(error);
  }
  // A record that cannot be read can name a device or a session that still runs. `--eas` checks
  // the records of the sessions itself.
  const unreadable = unreadableBindingFiles(projectRoot, options.platform).find(
    ({ backend, fault }) =>
      backend === 'cloud' ? !options.eas && !fault.remove : options.release || !fault.remove
  );
  if (unreadable) report.deviceError ??= deviceUnavailableError('unreadable', unreadable).message;
  const failed = report.devices.filter((device) => device.released === false);
  if (failed.length > 0) {
    const step = failed
      .flatMap((device) => device.reason?.split('\n') ?? [])
      .find((line) => line.startsWith('How:'));
    report.deviceError ??= `Some devices could not be released; see devices for details.\n${step ?? `How: run "${PROGRAM_PREFIX} dev:stop --release" again.`}`;
  }
  try {
    const reaped = await reapDevicesAsync(projectRoot);
    report.reaped = reaped.reports;
    report.deviceError ??=
      reaped.error ?? reaped.reports.find((device) => device.error)?.error ?? null;
  } catch (error) {
    report.deviceError ??= error instanceof Error ? error.message : String(error);
  }
  return report;
}

async function releaseDevicesAsync(
  projectRoot: string,
  platform: DevStopOptions['platform']
): Promise<{ released: ReleasedDevice[]; error: string | null }> {
  const released: ReleasedDevice[] = [];
  let error: string | null = null;
  for (const each of platform ? [platform] : (['ios', 'android'] as const)) {
    try {
      released.push(...(await releaseWorktreeDevicesAsync(projectRoot, { platform: each })));
    } catch (caught) {
      error ??= caught instanceof Error ? caught.message : String(caught);
    }
  }
  return { released, error };
}

/**
 * This worktree's run that still plans, builds or serves. A `finishing` run has no dev server left,
 * so its devices can go (llp/0035 §Release).
 */
async function activeRunLockAsync(
  projectRoot: string
): Promise<Exclude<DevRunInfo, { phase: 'finishing' }> | null> {
  const lock = await readDevRunAsync(projectRoot);
  return lock?.phase === 'finishing' ? null : lock;
}
