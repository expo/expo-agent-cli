import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';

import { resolveAdb } from '../device/adb';
import type { DevOptions } from '../dev/resolveOptions';
import { deviceIdOf } from '../deviceBinding';
import type { BoundDevice } from '../deviceBinding/types';
import type { ProjectState, StartPlan } from '../project/types';
import { buildKey, findBuildAsync, type LocalBuildKey } from './store';

export function storedAndroidInstallArgs(id: string, artifact: string): string[] {
  return ['-s', id, 'install', '-r', '-d', '--user', process.env.EXPO_ADB_USER || '0', artifact];
}

export function sharedBuildKey(
  state: ProjectState,
  plan: StartPlan,
  options: Pick<DevOptions, 'platform' | 'deviceBackend' | 'buildBackend'>
): LocalBuildKey | null {
  const { platform } = options;
  if (
    (platform !== 'ios' && platform !== 'android') ||
    options.deviceBackend === 'eas' ||
    options.buildBackend === 'eas' ||
    !state.usesDevClient ||
    !plan.steps.some(
      ({ argv, id }) =>
        (id === 'run' || id === 'install') &&
        argv[1] === `run:${platform}` &&
        argv.includes('--no-bundler')
    ) ||
    !plan.steps.some(({ argv }) => argv[1] === 'start' && argv.includes('--dev-client'))
  ) {
    return null;
  }
  return buildKey(platform, state.fingerprint.hash);
}

function storedBuildPlan(
  plan: StartPlan,
  platform: 'ios' | 'android',
  artifact: string,
  device?: BoundDevice
): StartPlan {
  const id = device ? deviceIdOf(device) : '<bound-device>';
  const argv =
    platform === 'ios'
      ? ['xcrun', 'simctl', 'install', id, artifact]
      : [resolveAdb().bin, ...storedAndroidInstallArgs(id, artifact)];
  return {
    ...plan,
    rule: `${plan.target}-stored-build`,
    buildLocation: null,
    steps: [
      {
        id: 'install-stored-build',
        argv,
        reason: 'Installs the stored local development build that matches this fingerprint.',
        timeClass: 'seconds',
        runsOn: null,
      },
      ...plan.steps
        .filter((step) => !['prebuild', 'run', 'install'].includes(step.id))
        .map((step) => ({ ...step, reason: 'Starts Metro for the development build.' })),
    ],
    reasons: [
      'A stored local development build matches the native fingerprint.',
      'If the stored build cannot be installed, dev falls back to a local build.',
    ],
  };
}

/**
 * Expo CLI names the exact binary passed to the installer here on both platforms. Gradle's
 * install task (used when Expo cannot name a standalone APK) produces no cacheable path.
 */
export function installedBuildPath(output: string, platform: 'ios' | 'android'): string | null {
  const lines = stripVTControlCharacters(output);
  const extension = platform === 'ios' ? '.app' : '.apk';
  for (const match of lines.matchAll(/^\s*› Installing (.+)$/gm)) {
    const file = match[1]?.trim();
    if (file && path.isAbsolute(file) && file.endsWith(extension)) return file;
  }
  return null;
}

export function resolveLocalBuildPlan(
  plan: StartPlan,
  platform: 'ios' | 'android',
  artifact: string | null,
  device?: BoundDevice
): StartPlan {
  return artifact
    ? storedBuildPlan(plan, platform, artifact, device)
    : {
        ...plan,
        reasons: [
          ...plan.reasons,
          'No usable stored local development build. A local build is needed.',
        ],
      };
}

export async function previewLocalBuildAsync(
  plan: StartPlan,
  state: ProjectState,
  options: Pick<DevOptions, 'platform' | 'deviceBackend' | 'buildBackend'>,
  findBuild = findBuildAsync
): Promise<StartPlan> {
  const { platform } = options;
  const key = sharedBuildKey(state, plan, options);
  return key && (platform === 'ios' || platform === 'android')
    ? resolveLocalBuildPlan(plan, platform, await findBuild(key))
    : plan;
}
