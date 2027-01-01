// @ref llp/0004-smart-start-and-project-state.rfc.md §Summary
// The project-state probe: one read of everything the decision table needs. Every field is
// observable from the project itself, so a probe needs no device, no dev server and no network.
import { readAppStateSync } from './expoApp';
import { versionMismatchesSync } from './versionMismatches';
import { checkExpoGoCompatibilityAsync } from './expoGo';
import { generateFingerprintAsync } from './fingerprint';
import { readProjectNativeDirsAsync } from './nativeCode';
import {
  isInstalledDependencyAsync,
  listDependencyNames,
  readProjectPackageJsonAsync,
  readSdkVersionAsync,
} from './nodeModules';
import type { ProjectProbe, ProjectState } from './types';

export interface ProbeOptions {
  /**
   * Whether the fingerprint may be answered out of the project's `.expo` record.
   *
   * Undefined leaves the decision to `AGENT_CLI_NO_FINGERPRINT_CACHE`; false is what
   * `--no-fingerprint-cache` sets, and makes this probe spawn the fingerprint CLI.
   *
   * @see llp/0023-fingerprint-caching.rfc.md
   */
  fingerprintCache?: boolean;
}

/**
 * Gather the state of a project.
 *
 * Never throws for a missing tool or an unreadable project: a field the probe cannot determine
 * is reported as `null` (with an error for the fingerprint), so an agent always receives a
 * complete state object it can reason about. With no app to act on, nothing reads the facts that
 * only `node_modules` has: the answer would describe the missing install, not the project.
 */
export async function probeProjectStateAsync(
  projectRoot: string,
  options: ProbeOptions = {}
): Promise<ProjectProbe> {
  // @ref llp/0004-smart-start-and-project-state.rfc.md §Not an Expo app — the same read as the
  // stops at the top of a command that acts on the app, which refuse what this describes.
  const app = readAppStateSync(projectRoot);
  if (app === 'ready') {
    return await probeReadyProjectAsync(projectRoot, options);
  }
  const packageJson = await readProjectPackageJsonAsync(projectRoot);
  const dependencyNames = listDependencyNames(packageJson);
  const hasPackageAsync = async (name: string): Promise<boolean | null> => {
    if (packageJson && !dependencyNames.includes(name)) return false;
    return (await isInstalledDependencyAsync(projectRoot, dependencyNames, name)) || null;
  };
  const [sdkVersion, nativeDirs, usesDevClient, hasWeb] = await Promise.all([
    readSdkVersionAsync(projectRoot),
    readProjectNativeDirsAsync(projectRoot),
    hasPackageAsync('expo-dev-client'),
    hasPackageAsync('react-native-web'),
  ]);
  return {
    projectRoot,
    app,
    sdkVersion,
    nativeDirs,
    usesDevClient,
    hasWeb,
    versionMismatches: null,
    expoGo: null,
    fingerprint: null,
  };
}

/** The probe of a command that stops first when there is no app to act on. */
export async function probeReadyProjectAsync(
  projectRoot: string,
  options: ProbeOptions = {}
): Promise<ProjectState> {
  const packageJson = await readProjectPackageJsonAsync(projectRoot);
  const dependencyNames = listDependencyNames(packageJson);

  const [sdkVersion, nativeDirs, usesDevClient, hasWeb, expoGo, fingerprint] = await Promise.all([
    readSdkVersionAsync(projectRoot),
    readProjectNativeDirsAsync(projectRoot),
    isInstalledDependencyAsync(projectRoot, dependencyNames, 'expo-dev-client'),
    isInstalledDependencyAsync(projectRoot, dependencyNames, 'react-native-web'),
    checkExpoGoCompatibilityAsync(projectRoot),
    generateFingerprintAsync(projectRoot, { cache: options.fingerprintCache }),
  ]);

  return {
    projectRoot,
    app: 'ready',
    sdkVersion,
    nativeDirs,
    usesDevClient,
    hasWeb,
    versionMismatches: versionMismatchesSync(projectRoot),
    expoGo,
    fingerprint,
  };
}
