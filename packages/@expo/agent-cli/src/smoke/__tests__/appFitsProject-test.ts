import { describe, expect, it, vi } from 'vitest';

import {
  checkInstalledAppAsync,
  type CheckStatus,
  type PlatformCheck,
} from '../../installedApp/installedAppAsync';
import { localBuildLocation } from '../../toolchain/planLocation';
import { createAppDeps } from '../deps/app';
import type { SmokeDepsContext } from '../deps/shared';

vi.mock('../../project/expoGo', () => ({
  checkExpoGoCompatibilityAsync: vi.fn(async () => ({})),
  decidesAgainstExpoGo: () => false,
}));

vi.mock('../../deviceBinding', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../deviceBinding')>()),
  devicesDisabled: () => false,
}));
vi.mock('../../installedApp/installedAppAsync', () => ({ checkInstalledAppAsync: vi.fn() }));

/** A development build answers, and the device says `installed` about it. */
function devBuildCtx(
  installed: CheckStatus,
  {
    cloud = 'fallback',
    read = 'emulator-5554',
  }: { cloud?: 'required' | 'fallback'; read?: string } = {}
): SmokeDepsContext {
  vi.mocked(checkInstalledAppAsync).mockResolvedValue({
    outcome: installed,
    platforms: { android: { status: installed } as PlatformCheck },
  });
  return {
    projectRoot: '/project',
    options: { platform: 'android' },
    cloudRoute: { current: cloud },
    targetSelectionAsync: async () => ({
      classifiedTargets: { read: [{ appId: 'com.example.app' }] },
    }),
    deviceAsync: async () => ({ device: { backend: 'local-android', deviceId: read } }),
    ownBinding: () => ({ device: { backend: 'local-android', serial: 'emulator-5554' } }),
    targetAsync: async () => ({
      installWithKind: 'native-build',
      buildLocation: localBuildLocation('android'),
    }),
  } as unknown as SmokeDepsContext;
}

function ctxOn(cloud: 'required' | 'fallback'): SmokeDepsContext {
  return {
    projectRoot: '/project',
    options: { platform: 'ios' },
    cloudRoute: { current: cloud },
    targetSelectionAsync: async () => ({
      classifiedTargets: { read: [{ appId: 'host.exp.Exponent' }] },
    }),
  } as unknown as SmokeDepsContext;
}

describe('checkAppFitsProject', () => {
  it.each([
    ['fallback', '"npx @expo/agent-cli dev --ios" makes'],
    ['required', '"npx @expo/agent-cli dev --ios --eas" makes'],
  ] as const)('names the build on the run route (%s)', async (cloud, command) => {
    const result = await createAppDeps(ctxOn(cloud)).checkAppFitsProject('http://localhost:8081');
    expect(result.kind).toBe('expo-go-incompatible');
    expect(result.mismatch).toContain(command);
  });

  // @ref llp/0005-runtime-loop-tools.rfc.md §The app under test is the build of the project on disk
  it.each([
    [
      'an app with another fingerprint under a plan that builds',
      'rebuild-required',
      {},
      'stale-build',
    ],
    ['a device that cannot say, which decides nothing', 'unknown', {}, null],
    ['an app on an EAS session', 'rebuild-required', { cloud: 'required' }, null],
    ['an app on a device this worktree did not bind', 'rebuild-required', { read: 'other' }, null],
  ] as const)('judges %s', async (_name, installed, options, kind) => {
    const result = await createAppDeps(devBuildCtx(installed, options)).checkAppFitsProject(
      'http://localhost:8081'
    );

    expect(result.kind).toBe(kind);
  });
});
