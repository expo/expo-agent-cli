import type { ExpoGoCompatibility, ProjectState } from '../types';

/** What the probe says about Expo Go for a project with native directories in git. */
const BARE_EXPO_GO: ExpoGoCompatibility = {
  compatible: false,
  reasons: [{ kind: 'custom-native-code', detail: 'native directories are checked in' }],
};

/**
 * The one builder of a `ProjectState` fixture: a ready CNG app at `/project` that Expo Go can run.
 * Pass only the fields a test is about, so a new `ProjectState` field is a change to this file.
 */
export function createProjectState(overrides: Partial<ProjectState> = {}): ProjectState {
  const isBare = overrides.nativeDirs?.ios || overrides.nativeDirs?.android;
  return {
    projectRoot: '/project',
    app: 'ready',
    sdkVersion: '54.0.0',
    nativeDirs: { ios: false, android: false },
    usesDevClient: false,
    hasWeb: true,
    versionMismatches: [],
    expoGo: isBare ? BARE_EXPO_GO : { compatible: true, reasons: [] },
    fingerprint: { hash: 'abc123def4567890' },
    ...overrides,
  };
}

/** A managed project that cannot run in Expo Go, so its plan contains a development build. */
export function createDevClientState(overrides: Partial<ProjectState> = {}): ProjectState {
  return createProjectState({
    usesDevClient: true,
    expoGo: {
      compatible: false,
      reasons: [
        {
          kind: 'unbundled-native-module',
          packageName: 'react-native-mmkv',
          detail: 'react-native-mmkv is not bundled in Expo Go',
        },
      ],
    },
    ...overrides,
  });
}
