import { describe, expect, it, vi } from 'vitest';

import { createAppDeps } from '../deps/app';
import type { SmokeDepsContext } from '../deps/shared';

vi.mock('../../project/expoGo', () => ({
  checkExpoGoCompatibilityAsync: vi.fn(async () => ({})),
  decidesAgainstExpoGo: () => false,
}));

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
    // `dev` starts nothing beside the dev server that Expo Go is attached to.
    ['fallback', /about this project$/],
    ['required', /"npx @expo\/agent-cli dev --ios --eas" makes/],
  ] as const)('names "dev" only on the EAS route (%s)', async (cloud, sentence) => {
    const result = await createAppDeps(ctxOn(cloud)).checkAppFitsProject('http://localhost:8081');
    expect(result.kind).toBe('expo-go-incompatible');
    expect(result.mismatch).toMatch(sentence);
  });
});
