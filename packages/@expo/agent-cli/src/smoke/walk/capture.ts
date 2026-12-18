import type { ScreenshotCapture } from '../../device/screenshot';
import type { DeviceBackend } from '../../navigate/device';
import { noScreenshot, showingReason, type ScreenshotSubject } from '../results';
import type { SmokeOutcome, SmokePhaseStatus } from '../types';
import type { PhaseWalk, SmokeRunReport, WalkRun } from './walk';

// The screenshot is the one phase that may resolve a device of its own.
interface CaptureOutcome {
  screenshot: ScreenshotCapture;
  deviceId: string | null;
  deviceBackend: DeviceBackend | null;
}

// Never decides the outcome: a run with no device has still answered whether the app throws.
async function captureIfPossible(
  walk: PhaseWalk,
  /** @ref llp/0005-runtime-loop-tools.rfc.md §Loading the app is not navigating it */
  showing: ScreenshotSubject
): Promise<CaptureOutcome> {
  const { deps, options, phases } = walk;
  const { deviceId, deviceBackend } = walk.report;
  const at = deps.now();
  const push = (status: SmokePhaseStatus, reason: string | null) =>
    phases.push({ id: 'screenshot', status, ms: deps.now() - at, reason });

  if (!options.screenshot) {
    const skipped = noScreenshot('no screenshot was taken (--no-screenshot)');
    push('skipped', skipped.reason);
    return { screenshot: skipped, deviceId, deviceBackend };
  }

  let device = deviceId;
  let backend = deviceBackend;
  if (device == null) {
    const probe = await walk.deps.probeDevice();
    backend = probe.backend;
    if (probe.deviceId == null) {
      const skipped = noScreenshot(
        `no screenshot was taken: ${probe.reason ?? 'no booted device was found to photograph'}`
      );
      push('skipped', skipped.reason);
      // A backend on its own would say a device was used.
      return { screenshot: skipped, deviceId: null, deviceBackend: null };
    }
    device = probe.deviceId;
  }

  // @ref llp/0005-runtime-loop-tools.rfc.md §The gate says what it is doing while it does it
  // Said only once there is work to wait on.
  deps.progress('screenshot', null);

  // @ref ../timeouts §APP_SETTLE_MS
  await walk.app.settleAsync();

  const result = await deps.captureScreenshot(device, backend);
  // @ref llp/0005-runtime-loop-tools.rfc.md §The device that can open the app. An `ok` says what it shows.
  push(result.ok ? 'ok' : 'skipped', result.ok ? showingReason(showing) : result.reason);
  // A healthy run opens nothing, so this may be the only phase that found the run's device.
  return { screenshot: result, deviceId: device, deviceBackend: backend };
}

export async function stopWithPicture(
  walk: PhaseWalk,
  outcome: SmokeOutcome,
  showing: ScreenshotSubject,
  extra: Partial<SmokeRunReport> = {}
): Promise<WalkRun> {
  const captured = await captureIfPossible(walk, showing);
  return walk.done(outcome, {
    ...extra,
    deviceId: captured.deviceId,
    deviceBackend: captured.deviceBackend,
    screenshot: captured.screenshot,
  });
}
