// @ref llp/0035-one-device-per-worktree.rfc.md §Android boot — the start of a real process.
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { defaultTools } from '../tools';

vi.unmock('fs');
vi.unmock('node:fs');
vi.unmock('child_process');
vi.unmock('node:child_process');

let sdk: string;
beforeEach(() => {
  sdk = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-cli-sdk-'));
  for (const tool of ['platform-tools/adb', 'emulator/emulator']) {
    fs.mkdirSync(path.join(sdk, path.dirname(tool)));
    fs.writeFileSync(path.join(sdk, tool), '#!/bin/sh\necho "args: $*"\nexec sleep 2\n');
    fs.chmodSync(path.join(sdk, tool), 0o755);
  }
  vi.stubEnv('ANDROID_HOME', sdk);
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(sdk, { recursive: true });
});

// The stub is a shell script. `dev-detach-outcome-test` shows the same on Windows.
describe.skipIf(process.platform === 'win32')('spawnEmulator', () => {
  it('starts an emulator that is not a child of this process, and reports its last output', async () => {
    const emulator = defaultTools().spawnEmulator(['-avd', 'Pixel 9', '-ports', '5999,6000']);
    const ps = spawnSync('ps', ['-o', 'ppid=', '-p', String(emulator.pid)], { encoding: 'utf8' });
    expect(ps.stdout.trim()).toMatch(/^\d+$/);
    expect(Number(ps.stdout)).not.toBe(process.pid);
    await vi.waitFor(() =>
      expect(emulator.lastOutput()).toMatch(/^args: -avd Pixel 9 -ports 5999,6000 /)
    );
  });

  it('has no pid and names the error when the emulator does not start', () => {
    fs.chmodSync(path.join(sdk, 'emulator/emulator'), 0o644);

    const emulator = defaultTools().spawnEmulator(['-ports', '5999,6000']);

    expect(emulator.pid).toBeUndefined();
    expect(emulator.lastOutput()).toMatch(/EACCES/);
  });
});
