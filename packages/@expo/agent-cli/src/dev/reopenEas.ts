// @ref llp/0035-one-device-per-worktree.rfc.md §Preserved sessions
import { otherPlatformSessionError } from '../device/cloudErrors';
import type { DevServerLockInfo } from '../devLock';
import { rebuildNeed } from '../plan/rebuildNeed';
import { rerunDevCommand } from '../plan/rerun';
import { resolveStartPlanAsync } from '../plan/resolveAsync';
import { probeProjectStateAsync } from '../project/probe';
import { PROGRAM_PREFIX } from '../programName';
import { CommandError } from '../utils/errors';
import { openAppOnEasAsync, otherPlatformSessionAsync } from './openAppEas';
import { devPlanRequest } from './planRequest';
import { devServerRunningError } from './runningDevServer';
import { easOpenPlatform, type DevOptions } from './resolveOptions';

/** Null when the run opens nothing. Throws the refusal of the open. */
export async function reopenEasAsync(
  projectRoot: string,
  options: DevOptions,
  lock: DevServerLockInfo,
  tunnelUrl: string | null
): Promise<{ sessionId: string | null; staleTargetIds: string[] } | null> {
  const platform = easOpenPlatform(options);
  if (!platform) return null;
  if (!tunnelUrl) throw noTunnelError(platform);
  const state = await probeProjectStateAsync(projectRoot, {
    fingerprintCache: options.fingerprintCache,
  });
  const { plan } = await resolveStartPlanAsync(
    projectRoot,
    state,
    devPlanRequest(projectRoot, options)
  );
  const rebuild = rebuildNeed(plan, null);
  if (lock.phase === 'serving' && rebuild !== 'none') {
    const other = await otherPlatformSessionAsync(projectRoot, platform);
    if (other) {
      throw otherPlatformSessionError(other.platform, {
        wanted: platform,
        sessionId: other.sessionId,
        devServerRunning: true,
      });
    }
    throw devServerRunningError({ lock, phase: lock.phase, rebuild }, platform, {
      eas: true,
      devCommand: rerunDevCommand(platform, options.callerArgv),
    });
  }
  const expoGo = plan.target === 'expo-go';
  const result = await openAppOnEasAsync(projectRoot, {
    platform,
    expoGo,
    devServerUrl: lock.url,
    buildId: plan.easBuild?.id ?? null,
    fingerprintCache: options.fingerprintCache,
    keepSession: true,
    readStaleTargets: options.waitReady,
  });
  if (result.refusal) throw result.refusal;
  if (!result.opened) throw reopenFailedError(platform, result.sessionId, result.reason);
  return {
    sessionId: result.sessionId,
    // Expo Go's route link only moves the loaded app, so its target stays and none is stale.
    staleTargetIds: expoGo ? [] : (result.targetsBeforeOpen ?? []),
  };
}

function reopenFailedError(
  platform: 'ios' | 'android',
  sessionId: string | null,
  reason: string | null
): CommandError {
  const retry = `${PROGRAM_PREFIX} dev --${platform} --eas --detach`;
  const error = new CommandError(
    'DEVICE_UNAVAILABLE',
    [
      `The app was not opened on EAS Simulator session ${sessionId ?? '(id unknown)'}: ${reason ?? 'no reason was given'}.`,
      `How: run "${retry}" again. If it fails again, read "${PROGRAM_PREFIX} dev:logs".`,
    ].join('\n')
  );
  error.suggestedCommand = retry;
  return error;
}

function noTunnelError(platform: 'ios' | 'android'): CommandError {
  const error = new CommandError(
    'DEVICE_UNAVAILABLE',
    [
      'The running dev server has no tunnel, so no EAS Simulator session was started or opened.',
      'Why: an EAS session runs on a machine in a datacenter, and it reaches the dev server only through a tunnel. This dev server advertises none.',
      `How: run "${PROGRAM_PREFIX} dev:stop", then "${PROGRAM_PREFIX} dev --${platform} --eas --detach".`,
    ].join('\n')
  );
  error.suggestedCommand = `${PROGRAM_PREFIX} dev:stop`;
  return error;
}
