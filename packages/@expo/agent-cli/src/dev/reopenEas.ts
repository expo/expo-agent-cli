// @ref llp/0035-one-device-per-worktree.rfc.md §Preserved sessions
import type { DevServerLockInfo } from '../devLock';
import { readLastBuildRecord } from '../plan/lastBuild';
import { resolveStartPlanAsync } from '../plan/resolveAsync';
import type { NativePlatform } from '../plan/types';
import { probeReadyProjectAsync } from '../project/probe';
import { PROGRAM_PREFIX } from '../programName';
import type { RunTarget } from '../settings/types';
import { CommandError } from '../utils/errors';
import { openAppOnEasAsync, otherPlatformRefusalAsync } from './openAppEas';
import { easOpenPlatform, type DevOptions } from './resolveOptions';
import { assertSessionAppAsync } from './sessionApp';

/**
 * Why a detached run would open nothing on EAS, or null. `--plan` and the run both ask this, so
 * they give the same answer. `devServer` is null when none serves.
 */
export async function easOpenRefusalAsync(
  projectRoot: string,
  platform: NativePlatform,
  devServer: { lock: DevServerLockInfo; tunnelUrl: string | null } | null
): Promise<CommandError | null> {
  const noTunnel = devServer && !devServer.tunnelUrl ? noTunnelError(platform) : null;
  // The tunnel of a run that still opens its own session can be on its way.
  const opening = devServer?.lock.easPlatform != null && !devServer.lock.easOpenFinished;
  if (noTunnel && !opening) return noTunnel;
  const other = await otherPlatformRefusalAsync(projectRoot, platform, {
    devServerRunning: devServer != null,
  });
  return other ?? noTunnel;
}

/** Null when the run opens nothing. Throws the refusal of the open. */
export async function reopenEasAsync(
  projectRoot: string,
  options: DevOptions,
  lock: DevServerLockInfo,
  tunnelUrl: string | null
): Promise<{ app: RunTarget; sessionId: string | null; staleTargetIds: string[] } | null> {
  const platform = easOpenPlatform(options);
  if (!platform) return null;
  const refusal = await easOpenRefusalAsync(projectRoot, platform, { lock, tunnelUrl });
  if (refusal) throw refusal;
  const state = await probeReadyProjectAsync(projectRoot, {
    fingerprintCache: options.fingerprintCache,
  });
  const { plan } = await resolveStartPlanAsync(projectRoot, state, {
    platform,
    requestedPlatform: platform,
    open: true,
    requestedBackend: options.buildBackend,
    requestedTarget: options.runTarget,
    deviceBackend: 'eas',
    lastBuild: readLastBuildRecord(projectRoot),
    fingerprintCache: options.fingerprintCache,
  });
  const expoGo = plan.target === 'expo-go';
  await assertSessionAppAsync(projectRoot, options, { expoGo, lock });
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
    app: expoGo ? 'expo-go' : 'dev-build',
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
