import * as Log from '../../log';
import { classifyInstallImpactAsync } from '../../project/impact';
import type { InstallImpactReport } from '../../project/types';
import { reportInstallImpactAsync } from '../impactReport';
import { printed } from '../../utils/__tests__/printed';

vi.mock('../../log');
vi.mock('../../project/impact', () => ({ classifyInstallImpactAsync: vi.fn() }));

const projectRoot = '/project';

function report(overrides: Partial<InstallImpactReport> = {}): InstallImpactReport {
  return {
    packageName: 'expo-camera',
    impact: 'native-module',
    expoGoBundled: false,
    action: 'native-build',
    platforms: ['ios', 'android'],
    nativeModules: ['expo-camera'],
    configPlugin: null,
    isDev: false,
    missingPeers: [],
    homepage: null,
    ...overrides,
  };
}

describe(reportInstallImpactAsync, () => {
  it(`should classify the installed packages and print one line each`, async () => {
    vi.mocked(classifyInstallImpactAsync).mockResolvedValue([
      report(),
      report({ packageName: 'zod', impact: 'js-only', action: 'reload', nativeModules: [] }),
    ]);

    await reportInstallImpactAsync(projectRoot, ['expo-camera', 'zod']);

    expect(classifyInstallImpactAsync).toHaveBeenCalledWith(projectRoot, ['expo-camera', 'zod']);
    const lines = printed(Log.log).split('\n');
    expect(lines.filter((line) => line.includes('expo-camera'))).toHaveLength(1);
    expect(lines.filter((line) => line.includes('zod'))).toHaveLength(1);
  });

  const homepage = 'https://docs.expo.dev/sdk/camera/';
  it.each<[string, Partial<InstallImpactReport>, string]>([
    [
      'a module that Expo Go has',
      { action: 'reload' },
      'native module that Expo Go has or does not need: reload',
    ],
    ['the SDK in Expo Go', { packageName: 'expo', action: 'restart' }, 'start the app again'],
    ['a module of one platform', { platforms: ['android'] }, 'the Android app needs a build'],
    [
      'a plugin that a build applies',
      { impact: 'config-plugin', nativeModules: [], configPlugin: 'declared' },
      'the app needs a build that applies it',
    ],
    [
      'a plugin that no build applies',
      { impact: 'config-plugin', action: 'reload', configPlugin: 'not-applied', homepage },
      `add it to "plugins" in the app config: ${homepage}`,
    ],
    [
      'a plugin in a bare project',
      { configPlugin: 'bare-project' },
      'because ios/ and android/ are in the repository',
    ],
    [
      'a plugin when the app config has an error',
      { impact: 'config-plugin', configPlugin: 'unknown', homepage },
      `The app config could not be evaluated, so nothing shows if a build applies it: ${homepage}`,
    ],
    [
      'a required package that is missing',
      { missingPeers: ['expo-asset', 'expo-file-system'] },
      'packages that are not in package.json: expo-asset, expo-file-system.',
    ],
  ])(`should describe %s`, async (_name, overrides, text) => {
    vi.mocked(classifyInstallImpactAsync).mockResolvedValue([report(overrides)]);

    await reportInstallImpactAsync(projectRoot, ['expo-camera']);

    expect(printed(Log.log)).toContain(text);
  });

  it(`should print nothing when there is nothing to classify`, async () => {
    vi.mocked(classifyInstallImpactAsync).mockResolvedValue([]);

    await expect(reportInstallImpactAsync(projectRoot, [])).resolves.toEqual([]);

    expect(Log.log).not.toHaveBeenCalled();
  });

  it(`should warn but never throw when the classification fails`, async () => {
    vi.mocked(classifyInstallImpactAsync).mockRejectedValue(new Error('node_modules disappeared'));

    await expect(reportInstallImpactAsync(projectRoot, ['expo-camera'])).resolves.toEqual([]);
    expect(Log.warn).toHaveBeenCalled();
  });

  // The classifications are the input of the follow-up builder (llp/0009), so they are returned
  // rather than recomputed by the caller.
  it(`should return the classifications it printed`, async () => {
    const reports = [report(), report({ packageName: 'zod', impact: 'js-only' })];
    vi.mocked(classifyInstallImpactAsync).mockResolvedValue(reports);

    await expect(reportInstallImpactAsync(projectRoot, ['expo-camera', 'zod'])).resolves.toEqual(
      reports
    );
  });
});
