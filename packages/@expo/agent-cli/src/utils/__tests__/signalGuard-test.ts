// The guard of `vitest.setup.ts`: a unit test cannot signal a process that it did not start.
import { spawn } from 'node:child_process';
import { once } from 'node:events';

vi.unmock('child_process');
vi.unmock('node:child_process');

it('refuses a signal to a process that the test did not start', () => {
  // SIGCONT does nothing to a process that runs.
  for (const pid of [process.pid, process.ppid, -process.ppid]) {
    expect(() => process.kill(pid, 'SIGCONT')).toThrow(
      `"refuses a signal to a process that the test did not start" sent SIGCONT to process ${pid}, which it did not start.`
    );
  }
  expect(process.kill(process.ppid, 0)).toBe(true);
});

it.skipIf(process.platform === 'win32')(
  'lets a test stop its own child and its group',
  async () => {
    for (const toPid of [(pid: number) => pid, (pid: number) => -pid]) {
      const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30_000)'], {
        detached: true,
      });
      const exit = once(child, 'exit');
      process.kill(toPid(child.pid!), 'SIGTERM');
      expect(await exit).toEqual([null, 'SIGTERM']);
    }
  }
);
