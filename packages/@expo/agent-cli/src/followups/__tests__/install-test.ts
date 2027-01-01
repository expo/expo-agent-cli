import { restartCommand } from '../../dev/runPhase';
import type { InstallImpactReport } from '../../project/types';
import { devCommand, hostPlatform } from '../../smoke/suggest';
import { buildInstallFollowUps } from '../install';

function ids(followups: { id: string }[]): string[] {
  return followups.map((followup) => followup.id);
}

function report(overrides: Partial<InstallImpactReport> = {}): InstallImpactReport {
  return {
    packageName: 'plain-js',
    impact: 'js-only',
    expoGoBundled: false,
    action: 'reload',
    platforms: [],
    nativeModules: [],
    configPlugin: null,
    isDev: false,
    missingPeers: [],
    homepage: null,
    ...overrides,
  };
}

describe(buildInstallFollowUps, () => {
  it('combines stopping Metro and building while preserving the other follow-ups', () => {
    const input = {
      reports: [report({ impact: 'native-module', action: 'native-build' })],
      packagesWithSkills: ['plain-js'],
      metroRunning: true,
    };
    const followups = buildInstallFollowUps(input);
    expect(ids(followups)).toEqual(['dev', 'skills-show', 'typecheck']);
    expect(followups[0]?.command).toBe(restartCommand(devCommand(hostPlatform())));
  });

  it('names the web setup and the web check for expo-sqlite', () => {
    const followups = buildInstallFollowUps({
      reports: [report({ packageName: 'expo-sqlite' })],
      packagesWithSkills: ['expo-sqlite'],
    });
    expect(followups.find(({ id }) => id === 'sqlite-web-metro')).toMatchObject({
      command: 'npx @expo/agent-cli smoke --web',
      why: expect.stringContaining('/sdk/sqlite/#web-setup'),
    });
  });

  it(`should offer nothing when nothing was classified`, () => {
    expect(buildInstallFollowUps({ reports: [], packagesWithSkills: [] })).toEqual([]);
  });

  it.each([
    [['ios'], 'ios'],
    [['android'], 'android'],
    [['ios', 'android'], hostPlatform()],
  ] as const)(`should name a platform that the module has: %j`, (platforms, expected) => {
    const followups = buildInstallFollowUps({
      reports: [report({ action: 'native-build', platforms: [...platforms] })],
      packagesWithSkills: [],
    });

    expect(followups[0]!.command).toBe(devCommand(expected));
  });

  // The running Expo Go can be the one of the SDK before the install, and a reload keeps it.
  it(`should start the app again after an install of expo in an Expo Go project`, () => {
    const followups = buildInstallFollowUps({
      reports: [report({ packageName: 'expo', impact: 'native-module', action: 'restart' })],
      packagesWithSkills: [],
      metroRunning: true,
    });

    expect(ids(followups)).toEqual(['dev', 'typecheck']);
    expect(followups[0]!.command).toBe(restartCommand(devCommand(hostPlatform())));
    expect(followups[0]!.why).not.toContain('build');
  });

  it(`should name every package that needs the build, and leave the way to dev`, () => {
    const followups = buildInstallFollowUps({
      reports: [
        report({ packageName: 'expo-camera', impact: 'native-module', action: 'native-build' }),
        report({ packageName: 'zod' }),
        report({ packageName: 'some-plugin', impact: 'config-plugin', action: 'native-build' }),
      ],
      packagesWithSkills: [],
    });

    expect(followups[0]!.why).toBe(
      'The app needs a build with expo-camera, some-plugin. This finds one or makes it.'
    );
  });

  it(`should add a missing peer one time, and before the build`, () => {
    const needsAsset = { impact: 'native-module', action: 'native-build' } as const;
    const followups = buildInstallFollowUps({
      reports: [
        report({ packageName: 'expo-audio', missingPeers: ['expo-asset'], ...needsAsset }),
        report({ packageName: 'expo-video', missingPeers: ['expo-asset'], ...needsAsset }),
      ],
      packagesWithSkills: [],
    });

    expect(ids(followups)).toEqual(['install-peers', 'dev', 'typecheck']);
    expect(followups[0]).toMatchObject({
      command: 'npx @expo/agent-cli install expo-asset',
      why: expect.stringContaining('expo-audio, expo-video'),
    });
  });

  // The report of the peer says if the app needs a build.
  it(`should not say that a reload is enough when a peer is missing`, () => {
    const followups = buildInstallFollowUps({
      reports: [report({ missingPeers: ['react-native-svg'] })],
      packagesWithSkills: [],
    });

    expect(ids(followups)).toEqual(['install-peers', 'typecheck']);
  });

  it(`should add a peer as a dependency when one of the packages is not a dev dependency`, () => {
    const followups = buildInstallFollowUps({
      reports: [
        report({ packageName: 'a', missingPeers: ['peer'], isDev: true }),
        report({ packageName: 'b', missingPeers: ['peer'] }),
      ],
      packagesWithSkills: [],
    });

    expect(followups[0]!.command).toBe('npx @expo/agent-cli install peer');
  });

  it(`should say a reload is enough for a JavaScript only install`, () => {
    const followups = buildInstallFollowUps({
      reports: [report()],
      packagesWithSkills: [],
    });

    expect(ids(followups)).toEqual(['reload-app', 'typecheck']);
    expect(followups[0]!.command).toBe('npx @expo/agent-cli runtime:reload');
    expect(followups[0]!.why).toContain('added no native code');
  });

  // F134 [live, wave 31]: `install expo-haptics` on an Expo Go project printed one object saying
  // both `impact: "native-module"` with `ships an ios/ directory` among its reasons **and** "Only
  // JavaScript changed" in the follow-up beside it [`wave31-open-cells/evidence/
  // 03-install-haptics.out`]. The rung is right and the sentence under it was not: the reason a
  // reload is enough here is that the runtime already carries the module, which is a different
  // fact from nothing native having been added — and it is the fact that stops holding the moment
  // the project builds its own runtime.
  it(`should say a reload is enough for a native module Expo Go already bundles`, () => {
    const followups = buildInstallFollowUps({
      reports: [
        report({
          packageName: 'expo-haptics',
          impact: 'native-module',
          expoGoBundled: true,
          action: 'reload',
        }),
      ],
      packagesWithSkills: [],
    });

    expect(ids(followups)).toEqual(['reload-app', 'typecheck']);
    expect(followups[0]!.command).toBe('npx @expo/agent-cli runtime:reload');
    expect(followups[0]!.why).toContain('expo-haptics');
    expect(followups[0]!.why).toContain('Expo Go');
    // The claim that has to go: this package ships native code, and the report says so.
    expect(followups[0]!.why).not.toContain('added no native code');
  });

  // A mixed install: one package Expo Go carries and one that ships nothing native. Neither
  // sentence is true of both, so the rung falls back to what is true of the set.
  it(`should not claim either reason when the reload covers both kinds`, () => {
    const followups = buildInstallFollowUps({
      reports: [
        report({ packageName: 'plain-js' }),
        report({
          packageName: 'expo-haptics',
          impact: 'native-module',
          expoGoBundled: true,
          action: 'reload',
        }),
      ],
      packagesWithSkills: [],
    });

    expect(ids(followups)).toEqual(['reload-app', 'typecheck']);
    expect(followups[0]!.why).not.toContain('added no native code');
    expect(followups[0]!.why).toContain('reload');
  });

  it(`should point at the skill the installed package ships`, () => {
    const followups = buildInstallFollowUps({
      reports: [report({ packageName: '@expo/ui' })],
      packagesWithSkills: ['@expo/ui'],
    });

    expect(ids(followups)).toEqual(['reload-app', 'skills-show', 'typecheck']);
    expect(followups[1]!.command).toBe('npx @expo/agent-cli skills:show @expo/ui');
  });

  it(`should list the skills when more than one package ships one`, () => {
    const followups = buildInstallFollowUps({
      reports: [report({ packageName: '@expo/ui' }), report({ packageName: 'expo-camera' })],
      packagesWithSkills: ['@expo/ui', 'expo-camera'],
    });

    expect(ids(followups)).toEqual(['reload-app', 'skills-list', 'typecheck']);
    expect(followups[1]!.command).toBe('npx @expo/agent-cli skills:list');
  });

  it(`should keep the skill pointer next to the build warning`, () => {
    const followups = buildInstallFollowUps({
      reports: [
        report({ packageName: '@expo/ui', impact: 'native-module', action: 'native-build' }),
      ],
      packagesWithSkills: ['@expo/ui'],
    });

    expect(ids(followups)).toEqual(['dev', 'skills-show', 'typecheck']);
  });

  it(`should never offer more than three follow-ups`, () => {
    const followups = buildInstallFollowUps({
      reports: [
        report({ packageName: 'a', impact: 'native-module', action: 'native-build' }),
        report({ packageName: 'b' }),
        report({ packageName: 'c' }),
        report({ packageName: 'd' }),
      ],
      packagesWithSkills: ['a', 'b', 'c'],
    });

    expect(followups.length).toBeLessThanOrEqual(3);
  });
});
