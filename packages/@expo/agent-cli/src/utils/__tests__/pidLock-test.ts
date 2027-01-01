import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { tryPidLock } from '../pidLock';
import { mockPlatform } from './mockPlatform';

// The lock is a directory rename, which memfs lets replace a non-empty directory and the kernel
// refuses. Real processes show the errors of a Windows delete that another process has started.
vi.unmock('node:child_process');
vi.unmock('node:fs');
vi.unmock('node:os');

const GONE = { isHolderGone: () => true };
const ALIVE = { isHolderGone: () => false };
const errno = (code: string) => Object.assign(new Error(`${code}: refused`), { code });

let directory: string;
let lock: string;
beforeEach(() => {
  directory = fs.mkdtempSync(path.join(tmpdir(), 'agent-cli pid lock '));
  lock = path.join(directory, 'store', '.lock');
  fs.mkdirSync(path.dirname(lock));
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(directory, { recursive: true, force: true });
});

function leaveLock(marker: string | null): void {
  fs.mkdirSync(lock);
  if (marker) fs.writeFileSync(path.join(lock, marker), '');
}

const SECTIONS = 40;
/** Adds 1 to a counter under the lock. Without the lock, other processes write between its read and its write. */
const WORKER = `
const fs = require('node:fs');
const { tryPidLock } = require(process.env.PID_LOCK_MODULE);
const sleepAsync = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const { LOCK, COUNTER } = process.env;
const isHolderGone = ({ pid, marker }) => {
  fs.statSync(marker);
  try { process.kill(pid, 0); return false; } catch (error) { return error.code === 'ESRCH'; }
};
(async () => {
  for (let done = 0; done < ${SECTIONS}; ) {
    const release = tryPidLock(LOCK, { prefix: 'pid-' + process.pid + '-', isHolderGone });
    if (release) {
      const count = Number(fs.readFileSync(COUNTER, 'utf8'));
      await sleepAsync(1);
      fs.writeFileSync(COUNTER, String(count + 1));
      release();
      done += 1;
    }
    await sleepAsync(Math.random() * 3);
  }
})();
`;

it('lets one process at a time in, after a holder that died', { timeout: 60_000 }, async () => {
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  leaveLock(`pid-${dead}-dead`);
  const counter = path.join(directory, 'counter');
  fs.writeFileSync(counter, '0');
  const env = {
    ...process.env,
    NODE_OPTIONS: '',
    PID_LOCK_MODULE: path.join(__dirname, '../pidLock.ts'),
    LOCK: lock,
    COUNTER: counter,
  };

  const failures = await Promise.all(
    Array.from(
      { length: 6 },
      () =>
        new Promise((resolve) => {
          execFile(process.execPath, ['-e', WORKER], { env }, (error) => resolve(error?.message));
        })
    )
  );

  expect(failures.filter(Boolean)).toEqual([]);
  expect(fs.readFileSync(counter, 'utf8')).toBe(String(6 * SECTIONS));
  expect(fs.readdirSync(path.dirname(lock))).toEqual([]);
});

it.each([
  ['leaves the lock of a live holder', 'pid-7-a', ALIVE, false],
  ['leaves the lock of a live holder in the build store', '7-.lock-a', ALIVE, false],
  ['takes the lock of a dead holder', 'pid-7-a', GONE, true],
  ['takes the lock of a dead holder in the build store', '7-.lock-a', GONE, true],
  ['takes a lock with no marker', null, ALIVE, true],
])('%s', (_name, marker, holder, taken) => {
  leaveLock(marker);

  const release = tryPidLock(lock, { prefix: 'pid-8-', ...holder });

  expect(release != null).toBe(taken);
  expect(fs.readdirSync(lock)).toEqual([taken ? expect.stringMatching(/^pid-8-/) : marker]);
  release?.();
  expect(fs.existsSync(lock)).toBe(!taken);
});

// Windows refuses a call on a directory that another process deletes at that time.
it.each(['renameSync', 'readdirSync', 'unlinkSync', 'rmdirSync'] as const)(
  'takes and releases the lock when Windows refuses %s for a moment',
  (call) => {
    mockPlatform('win32');
    leaveLock('pid-7-a');
    const refused = vi.spyOn(fs, call).mockImplementationOnce(() => {
      throw errno('EPERM');
    });

    let release: (() => void) | null = null;
    for (let attempt = 0; !release && attempt < 3; attempt++) {
      release = tryPidLock(lock, { prefix: 'pid-8-', ...GONE });
    }

    expect(refused).toHaveBeenCalled();
    expect(release).not.toBeNull();
    vi.spyOn(fs, 'rmdirSync').mockImplementationOnce(() => {
      throw errno('EPERM');
    });
    release!();
    expect(tryPidLock(lock, { prefix: 'pid-9-', ...ALIVE })).not.toBeNull();
  }
);

// A `sudo` run has the home of its user. That user must see that the process still runs, and wait.
it.skipIf(process.platform === 'win32')('lets another user read which process has the lock', () => {
  tryPidLock(lock, { prefix: 'pid-8-', ...ALIVE });

  expect(fs.statSync(lock).mode & 0o777).toBe(0o777 & ~process.umask());
});

// A mode of a directory stops no write on Windows, and none by root.
it.skipIf(process.platform === 'win32' || process.getuid?.() === 0).each([
  ['the directory of the lock', () => path.dirname(lock)],
  ['a lock that a dead holder left', () => lock],
])('throws at once when this user cannot write %s', (_name, target) => {
  leaveLock('pid-7-a');
  fs.chmodSync(target(), 0o555);
  try {
    expect(() => tryPidLock(lock, { prefix: 'pid-8-', ...GONE })).toThrow('EACCES');
  } finally {
    fs.chmodSync(target(), 0o755);
  }
});
