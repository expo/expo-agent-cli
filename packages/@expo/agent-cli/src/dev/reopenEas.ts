// @ref llp/0035-one-device-per-worktree.rfc.md §Preserved sessions
import { releaseStartedSessionAsync } from '../deviceBinding/cloudRelease';
import * as Log from '../log';
import { resolveStartPlanAsync } from '../plan/resolveAsync';
import { readLastBuildRecord } from '../plan/lastBuild';
import { probeProjectStateAsync } from '../project/probe';
import { PROGRAM_PREFIX } from '../programName';
import { CommandError } from '../utils/errors';
import { openAppOnEasAsync } from './openAppEas';
import { easOpenPlatform, type DevOptions } from './resolveOptions';

/** Null when the run opens nothing. Throws the refusal of the open. */
export async function reopenEasAsync(
  projectRoot: string,
  options: DevOptions,
  devServerUrl: string,
  tunnelUrl: string | null,
  stillWanted?: () => boolean
): Promise<{ sessionId: string | null; staleTargetIds: string[] } | null> {
  const platform = easOpenPlatform(options);
  if (!platform) return null;
  if (!tunnelUrl) throw noTunnelError(platform);
  const state = await probeProjectStateAsync(projectRoot, {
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
  if (stillWanted?.() === false) throw stoppedDuringReopen();
  const expoGo = plan.target === 'expo-go';
  const result = await openAppOnEasAsync(projectRoot, {
    platform,
    expoGo,
    devServerUrl,
    buildId: plan.easBuild?.id ?? null,
    fingerprintCache: options.fingerprintCache,
    keepSession: true,
    stillWanted,
    readStaleTargets: options.waitReady,
  });
  if (stillWanted?.() === false) {
    if (result.started && result.sessionId) {
      const release = await releaseStartedSessionAsync(projectRoot, result.sessionId, 'dev');
      if (release.outcome === 'failed') Log.warn(release.reason);
    }
    throw stoppedDuringReopen();
  }
  if (result.refusal) throw result.refusal;
  if (!result.opened) throw reopenFailedError(platform, result.sessionId, result.reason);
  return {
    sessionId: result.sessionId,
    // Expo Go's route link only moves the loaded app, so its target stays and none is stale.
    staleTargetIds: expoGo ? [] : (result.targetsBeforeOpen ?? []),
  };
}

function stoppedDuringReopen(): CommandError {
  return new CommandError('DEV_DETACH_DIED', 'The dev server stopped while reopening the EAS app.');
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
