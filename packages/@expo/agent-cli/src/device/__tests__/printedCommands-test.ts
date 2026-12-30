// The CLI spawns an argv, so its own runs never need quoting. The printed line goes through the
// reader's shell, so each line here goes through a real one.

import { devClientConnectUrl } from '../../navigate/connectUrl';
import { buildOpenUrlCommand } from '../../navigate/deepLink';
import { buildScreenshotCommand } from '../screenshot';

const { execFileSync } = process.getBuiltinModule('child_process');
const realFs = process.getBuiltinModule('fs');
const FILE = "/tmp/it's my app/.expo/agent-cli/smoke.png";
const URL = 'exp://abc.exp.direct/--/item?id=1&tab=$HOME';
const RECORD = `printf '%s\\n' "$@"`;

/** Runs the line with every tool replaced by a recorder, and returns the argv the tool received. */
function replay(line: string): string[] {
  const tools = ['xcrun', 'adb'].map((tool) => `${tool}() { ${RECORD}; }`).join('\n');
  return execFileSync('/bin/sh', ['-c', `${tools}\n${line}\nwait`], { encoding: 'utf8' })
    .trimEnd()
    .split('\n');
}

describe.skipIf(process.platform === 'win32')('a printed device command, run in a shell', () => {
  it.each([
    [
      'openurl',
      buildOpenUrlCommand({
        platform: 'ios',
        deviceId: 'SIM-1',
        url: devClientConnectUrl('demoapp', 'localhost:8081', 'localhost', true),
      }),
    ],
    ['screenshot', buildScreenshotCommand({ platform: 'ios', deviceId: 'SIM-1', filePath: FILE })],
  ])('gives simctl %s the same arguments', (_name, { args, display }) => {
    expect(replay(display)).toEqual(args);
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

  it('runs an adb, and writes a picture, in a folder with a space', () => {
    const directory = realFs.mkdtempSync(`${realFs.realpathSync('/tmp')}/agent cli `);
    try {
      const bin = `${directory}/adb`;
      const filePath = `${directory}/shot.png`;
      realFs.writeFileSync(bin, `#!/bin/sh\n${RECORD}\n`, { mode: 0o755 });
      const { args, display } = buildScreenshotCommand({
        platform: 'android',
        deviceId: 'emulator-5554',
        filePath,
        adb: { bin },
      });
      replay(display);
      expect(realFs.readFileSync(filePath, 'utf8').trimEnd().split('\n')).toEqual(args);
    } finally {
      realFs.rmSync(directory, { recursive: true });
    }
  });
});
