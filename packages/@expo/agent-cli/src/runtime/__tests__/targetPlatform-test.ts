import type { CdpTarget } from '../cdpClient';
import { platformOfTarget, platformsOfTargets } from '../targetPlatform';
import { makeDeviceInventory } from './targetSelectionFixtures';

/**
 * The live payload of one dev server with an iOS simulator and an Android emulator both attached
 * [captured — 2026-08-25, notesapp on SDK 57, port 8250]. Kept as a file rather than as a literal
 * because everything this module decides is decided from these exact fields.
 */
const LIVE_TARGETS: CdpTarget[] = require('./fixtures/json-list-ios-and-android.json');

const iosTarget = LIVE_TARGETS.find((target) => target.appId === 'host.exp.Exponent')!;
const androidTarget = LIVE_TARGETS.find((target) => target.appId === 'host.exp.exponent')!;

describe(platformOfTarget, () => {
  it('reads the platform of both live targets with no device index at all', () => {
    // The point of the two index-free rules: a machine with no `adb` still tells them apart.
    expect(platformOfTarget(iosTarget).platform).toBe('ios');
    expect(platformOfTarget(androidTarget).platform).toBe('android');
  });

  it('names what decided it', () => {
    expect(platformOfTarget(androidTarget).evidence).toContain('sdk_gphone64_arm64 - 15 - API 35');
    expect(platformOfTarget(iosTarget).evidence).toContain('host.exp.Exponent');
  });

  it('prefers a booted simulator this machine just named', () => {
    const verdict = platformOfTarget(
      { appId: 'com.example.app', deviceName: 'iPhone 17 Pro' },
      makeDeviceInventory({ booted: [{ name: 'iPhone 17 Pro', udid: 'SIM-1' }] })
    );
    expect(verdict.platform).toBe('ios');
    expect(verdict.evidence).toContain('booted iOS simulator');
  });

  it.each(['Pixel_9', 'Pixel 9 - 15 - API 35'])(
    'matches %s to the attached Android device adb names model:Pixel_9',
    (deviceName) => {
      const verdict = platformOfTarget(
        { appId: 'com.example.app', deviceName },
        makeDeviceInventory({ androidDevices: [{ serial: 'R5CR10ABCDE', model: 'Pixel_9' }] })
      );
      expect(verdict.platform).toBe('android');
      expect(verdict.evidence).toContain('attached Android device');
    }
  );

  const pixel = { serial: 'R5CR10ABCDE', model: 'Pixel_9' };
  it.each([
    { adb: 'answered with no device', androidDevices: [], deviceName: 'iPhone', platform: 'ios' },
    { adb: 'named another model', androidDevices: [pixel], deviceName: 'iPhone', platform: 'ios' },
    { adb: 'gave no answer', androidDevices: null, deviceName: 'iPhone', platform: null },
    { adb: 'answered', androidDevices: [pixel], deviceName: 'Unknown', platform: null },
    { adb: 'answered', androidDevices: [pixel], deviceName: '', platform: null },
  ])(
    'places a development build named $deviceName on $platform when adb $adb',
    ({ androidDevices, deviceName, platform }) => {
      const verdict = platformOfTarget(
        { appId: 'com.example.app', deviceName },
        makeDeviceInventory({ androidDevices })
      );
      expect(verdict.platform).toBe(platform);
    }
  );

  it('does not read the Expo Go ids case-insensitively, because the case is the whole difference', () => {
    expect(platformOfTarget({ appId: 'HOST.EXP.EXPONENT', deviceName: '' }).platform).toBeNull();
  });
});

describe(platformsOfTargets, () => {
  it('reports both platforms of a mixed dev server', () => {
    expect(platformsOfTargets(LIVE_TARGETS)).toEqual({
      platforms: ['ios', 'android'],
      undetermined: 0,
    });
  });

  it('counts the targets it could not place', () => {
    expect(
      platformsOfTargets([{ appId: 'com.example.app', deviceName: 'x' } as CdpTarget])
    ).toEqual({
      platforms: [],
      undetermined: 1,
    });
  });
});
