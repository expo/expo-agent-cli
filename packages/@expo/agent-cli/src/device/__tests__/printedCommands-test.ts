// The CLI spawns an argv, so its own runs never need quoting. The printed line goes through the
// reader's shell, so each line here goes through a real one.

import { captureScreenshotAsync, buildScreenshotCommand } from '../screenshot';
import { buildOpenUrlCommand } from '../../navigate/deepLink';
import { cloudExecArgs, cloudExecCommand } from '../cloudSimulator';

const { execFileSync } = process.getBuiltinModule('child_process');
const realFs = process.getBuiltinModule('fs');
const FILE = "/tmp/it's my app/.expo/agent-cli/smoke.png";
const URL = 'exp://abc.exp.direct/--/item?id=1&tab=$HOME';

/** Runs the line with every tool replaced by a recorder, and returns the argv the tool received. */
function replay(line: string): string[] {
  const record = ['eas', 'npx', 'bunx', 'xcrun', 'adb']
    .map((tool) => `${tool}() { printf '%s\\n' "$@"; }`)
    .join('\n');
  return execFileSync('/bin/sh', ['-c', `${record}\n${line}\nwait`], { encoding: 'utf8' })
    .trimEnd()
    .split('\n');
}

describe.skipIf(process.platform === 'win32')('a printed device command, run in a shell', () => {
  const cloud = { backend: 'cloud', platform: 'ios', deviceId: 'sess-1' } as const;

  it.each([
    ['open', buildOpenUrlCommand({ ...cloud, url: URL }), URL],
    [
      'screenshot',
      {
        args: cloudExecArgs(['screenshot', FILE]),
        display: cloudExecCommand(['screenshot', FILE]),
      },
      FILE,
    ],
  ])('gives EAS CLI the same arguments for %s', (_name, { args, display }, value) => {
    expect(args).toContain(value);
    const received = replay(display);
    expect(received.slice(received.indexOf('simulator:exec'))).toEqual(args);
  });

  // `adb shell` joins its arguments into one line for the shell on the device, so two shells read it.
  it.each([URL, "exp://h/--/item?name=o'brien&tab=2"])('gives the device shell %s', (url) => {
    const { args, display } = buildOpenUrlCommand({
      platform: 'android',
      deviceId: 'emulator-5554',
      url,
      launchActivity: 'com.example.demo/.Main$Launcher',
    });
    const received = replay(display);
    expect(received).toEqual(args);
    const onDevice = replay(`adb ${received.slice(received.indexOf('am')).join(' ')}`);
    expect(onDevice).toContain(url);
    expect(onDevice).toContain('com.example.demo/.Main$Launcher');
  });

  it('gives simctl the same path', () => {
    const { args, display } = buildScreenshotCommand({
      platform: 'ios',
      deviceId: 'SIM-1',
      filePath: FILE,
    });
    expect(replay(display)).toEqual(args);
  });

  it('redirects the adb picture to the same path', () => {
    const directory = realFs.mkdtempSync(`${realFs.realpathSync('/tmp')}/agent cli `);
    try {
      const filePath = `${directory}/shot.png`;
      const { args, display } = buildScreenshotCommand({
        platform: 'android',
        deviceId: 'emulator-5554',
        filePath,
      });
      replay(display);
      expect(realFs.readFileSync(filePath, 'utf8').trimEnd().split('\n')).toEqual(args);
    } finally {
      realFs.rmSync(directory, { recursive: true });
    }
  });

  it('is the line that a failed cloud capture reports', async () => {
    // No project, so the capture stops before it spawns anything.
    const { command } = await captureScreenshotAsync({ ...cloud, filePath: FILE });
    expect(command).toBe(cloudExecCommand(['screenshot', FILE]));
  });
});
