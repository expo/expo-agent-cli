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
    ['a log that cannot be read back', null, null],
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
      'the iOS install line',
      captured,
      false,
      1,
      '› Installing /build/dcapp.app\nError: osascript',
      true,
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
        '/project',
        { platform: 'ios', device: null },
        { captured: isCaptured, stoppedInBuild: () => stopped, onInstalled },
        async () => ({ exitCode, stdout, stderr: '' })
      );
      expect(installed).toBe(expected);
      expect(onInstalled).toHaveBeenCalledTimes(expected ? 1 : 0);
    }
  );
});
