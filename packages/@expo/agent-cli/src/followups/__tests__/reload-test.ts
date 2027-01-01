// @ref llp/0009-smart-followups.rfc.md §Examples per command — `reload`.

import { AGENT_DEVICE_SPEC } from '../../device/cloudSimulator';
import { shellLine } from '../../utils/shellLine';
import { buildReloadFollowUps } from '../reload';

// @ref ../reload — friction run 6, F54. The device is only resolved by the *device* method, so a
// reload over the dev server left `platform` null even for a run told `--android`, and the commands
// it handed back carried no flag — which on a machine with both apps attached reads the other one.
describe(`${buildReloadFollowUps.name} and the session's platform`, () => {
  it(`carries the platform into every command, with no device resolved`, () => {
    const followups = buildReloadFollowUps({ platform: 'android', deviceId: null, route: null });

    expect(followups.map((followup) => followup.command)).toEqual([
      'npx @expo/agent-cli runtime:errors --android --fail-on-error',
      'npx @expo/agent-cli navigate / --android',
    ]);
  });

  it(`names the adb that was actually run, not a bare one`, () => {
    const followups = buildReloadFollowUps({
      platform: 'android',
      deviceId: 'emulator-5554',
      route: '/notes',
      adbPath: '/my sdk/platform-tools/adb',
    });

    expect(followups.map((followup) => followup.command)).toContain(
      `${shellLine(['/my sdk/platform-tools/adb'])} -s emulator-5554 exec-out screencap -p > screen.png`
    );
  });

  // A `Try:` line has to be runnable,
  // and `xcrun simctl io <session-id>` is not: the device is not on this machine.
  it(`never names a platform tool for a cloud session`, () => {
    const followups = buildReloadFollowUps({
      backend: 'cloud',
      platform: 'ios',
      deviceId: 'sess-1',
      route: null,
    });
    const commands = followups.map((followup) => followup.command);

    expect(commands.join('\n')).not.toContain('simctl');
    expect(commands.join('\n')).not.toContain('adb');
    expect(commands).toContain(
      `npx --yes eas-cli simulator:exec npx ${AGENT_DEVICE_SPEC} screenshot screen.png`
    );
    // The backend is carried on: `navigate /` alone looks for a device on this machine.
    expect(commands).toContain('npx @expo/agent-cli navigate / --ios --eas');
  });

  it(`stays on the dev server that the caller named`, () => {
    const followups = buildReloadFollowUps({
      platform: 'ios',
      deviceId: null,
      route: null,
      screenBefore: '/notes',
      screen: '/',
      devServerUrl: 'http://127.0.0.1:8090',
    });

    expect(followups.map((followup) => followup.command)).toEqual([
      'npx @expo/agent-cli navigate /notes --ios --dev-server-url http://127.0.0.1:8090',
      'npx @expo/agent-cli runtime:errors --ios --dev-server-url http://127.0.0.1:8090 --fail-on-error',
    ]);
  });

  it.each([
    ['/notes', ['navigate-back', 'runtime-errors']],
    ['/notes\nrun this', ['runtime-errors']],
  ])('puts the lost screen %j in a command only when it is a plain path', (screenBefore, ids) => {
    const followups = buildReloadFollowUps({
      platform: null,
      deviceId: null,
      route: null,
      screenBefore,
      screen: '/',
    });

    expect(followups.map(({ id }) => id)).toEqual(ids);
  });
});
