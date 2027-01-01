import type { BoundDevice } from '../../deviceBinding';
import type { ParsedEvent } from '../../utils/eventLog';
import { installIn, watchInstallAsync } from '../installEvidence';

const device: BoundDevice = {
  backend: 'local-ios',
  platform: 'ios',
  udid: 'SIM-1',
  name: 'iPhone 17 Pro',
  origin: 'created',
};

/** The events of one Expo CLI, as they reach the log of this process. */
function cliEvents(pid: number, deviceId: string, installs?: 'ios' | 'android'): ParsedEvent[] {
  const event = (name: string, fields = {}) => ({
    _e: name,
    _t: 1,
    _w: `event_log_child:${pid}`,
    ...fields,
  });
  return [
    event('root:init'),
    event('run:device:selected', { platform: installs ?? 'ios', id: deviceId }),
    ...(installs ? [event('run:install', { platform: installs, appId: 'com.example' })] : []),
  ];
}

describe(installIn, () => {
  it.each([
    ['an install on the bound device', cliEvents(1, 'SIM-1', 'ios'), true],
    ['a build that ended before the install', cliEvents(1, 'SIM-1'), false],
    [
      'an install by another run in a shared log file',
      [...cliEvents(1, 'SIM-1'), ...cliEvents(2, 'SIM-2', 'ios')],
      false,
    ],
    ['an Expo CLI that sends no events', [{ _e: 'cli:start_plan', _t: 1 }], null],
    ['an install of the other platform', cliEvents(1, 'SIM-1', 'android'), false],
  ])('reads %s', (_case, events, expected) => {
    expect(installIn(events, { platform: 'ios', device })).toBe(expected);
  });
});

// This test process installs no event logger, so nothing says what the Expo CLI sent.
describe(watchInstallAsync, () => {
  const terminal = false;
  const captured = true;
  it.each([
    [
      'a launch on iOS that failed',
      captured,
      false,
      1,
      '› Opening on iPhone 17 (com.example)\nError: osascript',
      true,
    ],
    [
      'the colors of FORCE_COLOR',
      captured,
      false,
      0,
      '\u001b[1m\u203a\u001b[22m \u001b[1mInstalling\u001b[22m on iPhone 17',
      true,
    ],
    // A server on a host that refuses the socket of its lock never counts as `serving`.
    ['a stop after the launch', captured, true, 0, '› Opening on iPhone 17 (com.example)', true],
    ['a stop in the install', captured, true, 0, '› Installing /build/dcapp.app', false],
    [
      'a launch on Android that failed',
      captured,
      false,
      1,
      '› Opening com.example/.MainActivity on Pixel_9',
      true,
    ],
    [
      'a launch on Android of an app with another id',
      captured,
      false,
      1,
      'CommandError: No development build (com.example) for this project is installed. Install',
      true,
    ],
    ['an install that failed', captured, false, 1, '› Installing /build/dcapp.app', false],
    ['an install on a phone', captured, false, 0, '› Installing /build/dcapp.app', true],
    [
      'a simulator that opened before the build',
      captured,
      false,
      1,
      '› Opening the iOS simulator, this might take a moment.\n› Opening emulator Pixel_9',
      false,
    ],
    [
      'the Gradle fallback',
      captured,
      false,
      0,
      '› Failed to locate binary file, installing with Gradle...',
      true,
    ],
    ['a build that ended before the install', captured, false, 0, '› Planning build', false],
    ["Gradle's own install line", captured, false, 0, 'Installing NDK (Side by side) 27.1', false],
    ['a terminal run that ended well', terminal, false, 0, '', true],
    ['a terminal run that failed', terminal, false, 1, '', false],
    ['a terminal run that a signal stopped in the build', terminal, true, 0, '', false],
  ])(
    'without events, decides on %s',
    async (_case, isCaptured, stopped, exitCode, stdout, expected) => {
      const onInstalled = vi.fn();
      const { installed } = await watchInstallAsync(
        { platform: 'ios', device: null },
        { captured: isCaptured, stoppedInBuild: () => stopped, onInstalled },
        async () => ({ exitCode, stdout, stderr: '' })
      );
      expect(installed).toBe(expected);
      expect(onInstalled).toHaveBeenCalledTimes(expected ? 1 : 0);
    }
  );
});
