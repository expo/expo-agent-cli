// @ref llp/0005-runtime-loop-tools.rfc.md §The Expo Go on the device is not the Expo Go the SDK wants
//
// `smoke` and the Expo Go already on the device: what it installs, replaces or leaves alone.
import fs from 'node:fs';
import path from 'node:path';

import { installStubPackageAsync, setupFixtureAsync } from '../utils';
import { simulatorDeviceDir } from '../../src/device/installedApps';
import {
  bindingFixture,
  installStubXcrunAsync as installStatefulXcrunAsync,
} from './installedAppStubs';
import {
  devClientFixtureAsync,
  installStubAdbAsync,
  installStubNpxAsync,
  phaseOf,
  runSmokeAsync,
} from './smokeFixtures';

const ANDROID_ARGS = ['--android', '--json', '--no-screenshot', '--timeout', '4s'];

describe.concurrent('@expo/agent-cli smoke', () => {
  // A development build is the app of a `native-build` project, so the Expo Go beside it is not
  // part of the install decision.
  describe('a stale Expo Go beside an installed development build', () => {
    const APP_ID = 'com.example.devclientfreshapp';

    it('builds nothing for Android', async () => {
      const projectRoot = await devClientFixtureAsync({ ios: APP_ID, android: APP_ID });
      const adb = await installStubAdbAsync(projectRoot, '54.0.8');
      const readNpx = await installStubNpxAsync(projectRoot);

      const { report } = await runSmokeAsync(projectRoot, ANDROID_ARGS, { env: adb.env });

      expect(readNpx().some((argv) => argv.includes('run:android'))).toBe(false);
      expect(report.phases.some((entry: any) => entry.id === 'install-app')).toBe(false);
    });

    it.skipIf(process.platform !== 'darwin')('builds nothing for iOS', async () => {
      const projectRoot = await devClientFixtureAsync({ ios: APP_ID, android: APP_ID });
      await installStatefulXcrunAsync(projectRoot, {
        simulators: [{ udid: 'E2E-BOOTED', name: 'dogfood-explicit', state: 'Booted' }],
      });
      await bindingFixture(projectRoot, 'E2E-BOOTED', 'dogfood-explicit');
      const home = path.join(projectRoot, '.stub-home');
      const apps = path.join(
        simulatorDeviceDir('E2E-BOOTED', { homedir: home }),
        'data/Containers/Bundle/Application'
      );
      for (const [dir, id, version] of [
        ['dev', APP_ID, '1.0.0'],
        ['go', 'host.exp.Exponent', '54.0.8'],
      ] as const) {
        const bundle = path.join(apps, dir, 'App.app');
        await fs.promises.mkdir(bundle, { recursive: true });
        await fs.promises.writeFile(
          path.join(bundle, 'Info.plist'),
          '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>' +
            `<key>CFBundleIdentifier</key><string>${id}</string>` +
            `<key>CFBundleShortVersionString</key><string>${version}</string></dict></plist>`
        );
      }
      const readNpx = await installStubNpxAsync(projectRoot);

      const { report } = await runSmokeAsync(
        projectRoot,
        ['--ios', '--json', '--no-screenshot', '--timeout', '4s'],
        { env: { AGENT_CLI_NO_DEVICE: '0', HOME: home } }
      );

      expect(readNpx().some((argv) => argv.includes('run:ios'))).toBe(false);
      expect(report.phases.some((entry: any) => entry.id === 'install-app')).toBe(false);
    });
  });

  // @ref llp/0005-runtime-loop-tools.rfc.md §Android
  describe('the Expo Go on an Android device', () => {
    it.each([
      ['a project without expo-dev-client', false],
      ['a project with expo-dev-client that dev --go serves', true],
    ])('replaces an Expo Go built from another SDK for %s', async (_name, usesDevClient) => {
      const projectRoot = await setupFixtureAsync('go-app');
      if (usesDevClient) await installStubPackageAsync(projectRoot, 'expo-dev-client', '6.0.0');
      // The fixture is on SDK 57, so 54.0.8 is another release line.
      const adb = await installStubAdbAsync(projectRoot, '54.0.8');
      const readNpx = await installStubNpxAsync(projectRoot);

      const { report } = await runSmokeAsync(projectRoot, ANDROID_ARGS, {
        env: adb.env,
        lock: { expoGo: usesDevClient },
      });

      expect(adb.read().some((argv) => argv.includes('dumpsys'))).toBe(true);
      expect(readNpx().some((argv) => argv.includes('download') && argv.includes('android'))).toBe(
        true
      );
      // `-r` keeps the data and `-d` allows a downgrade.
      const install = adb.read().find((argv) => argv.includes('install'))!;
      expect(install).toContain('-r');
      expect(install).toContain('-d');
      expect(phaseOf(report, 'install-app')).toMatchObject({ status: 'ok' });
      expect(phaseOf(report, 'install-app').reason).toContain('replacing 54.0.8');
    });

    it('installs nothing when the Expo Go on the device is the one this SDK ships', async () => {
      const projectRoot = await setupFixtureAsync('go-app');
      const adb = await installStubAdbAsync(projectRoot, '57.0.9');
      const readNpx = await installStubNpxAsync(projectRoot);

      const { report } = await runSmokeAsync(projectRoot, ANDROID_ARGS, { env: adb.env });

      expect(readNpx().some((argv) => argv.includes('download'))).toBe(false);
      expect(adb.read().some((argv) => argv.includes('install'))).toBe(false);
      // Not `skipped`: a skipped row reads as work that was owed.
      expect(report.phases.some((entry: any) => entry.id === 'install-app')).toBe(false);
    });

    // @ref src/smoke/contract §SmokeDeps.explainSilentApp
    // A stale Expo Go takes the link and registers no debugger target. `--no-start` reaches this
    // state: a run allowed to install has already fixed it.
    it('names the stale Expo Go when nothing attaches, rather than only the wait', async () => {
      const projectRoot = await setupFixtureAsync('go-app');
      const adb = await installStubAdbAsync(projectRoot, '54.0.8');
      await installStubNpxAsync(projectRoot);

      const { report } = await runSmokeAsync(projectRoot, [...ANDROID_ARGS, '--no-start'], {
        env: adb.env,
      });

      expect(phaseOf(report, 'app').reason).toContain('no app had attached');
      expect(phaseOf(report, 'app').reason).toContain('54.0.8');
      expect(report.appMismatchKind).toBe('expo-go-version');
      const commands = report.followups.map((followup: any) => followup.command);
      expect(commands[0]).toBe('npx @expo/agent-cli smoke --android');
      expect(commands.join(' ')).not.toContain('dev --android');
    });
  });
});
