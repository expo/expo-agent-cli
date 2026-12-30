import { shellLine } from '../shellLine';
import { mockPlatform } from './mockPlatform';

const { execFileSync } = process.getBuiltinModule('child_process');

describe(shellLine, () => {
  // PowerShell on Windows, `sh` on every other machine: the shell of the reader.
  const [shell, flags] =
    process.platform === 'win32'
      ? ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command']]
      : ['/bin/sh', ['-c']];

  it('gives the program the same arguments through a real shell', { timeout: 60_000 }, () => {
    const args = [
      "/tmp/it's my app/smoke.png",
      'exp://h/--/item?id=1&tab=$HOME',
      `'exp://h/--/item?id=1&tab=2'`,
      'agent-device@latest',
      '@scope/name',
      '--platform',
      '100%',
      'a,b',
    ];
    const print = 'process.stdout.write(JSON.stringify(process.argv.slice(1)))';
    const line = shellLine([process.execPath, '-e', print, '--', ...args]);

    expect(JSON.parse(execFileSync(shell, [...flags, line], { encoding: 'utf8' }))).toEqual(args);
  });

  it('leaves a plain Windows path as it is, because PowerShell runs no quoted program', () => {
    mockPlatform('win32');
    const adb = String.raw`C:\Users\Me\AppData\Local\Android\Sdk\platform-tools\adb.exe`;

    expect(shellLine([adb, '-s', 'emulator-5554'])).toBe(`${adb} -s emulator-5554`);
    expect(shellLine([String.raw`C:\My SDK\adb.exe`, 'devices'])).toBe(
      String.raw`& 'C:\My SDK\adb.exe' devices`
    );
  });
});
