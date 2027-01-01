// @ref llp/0004-smart-start-and-project-state.rfc.md §Dev-server lock
// What a step publishes when another project's dev server answers on its planned port. Against a
// real lock address.

import { readDevServerLockAsync } from '../client';
import { publishDevServerPortAsync, publishPlannedPortAsync } from '../publishPort';
import { RunLock } from '../runLock';
import { cleanupTempProjects, makeTempProject } from './tempProject';

// The suite-wide `fs` mock is memfs, which the kernel cannot bind a socket inside.
vi.unmock('fs');
vi.unmock('node:fs');

// A build can take many minutes. With no lock in that time, `dev:stop` and a `--detach` parent see
// no run. A `building` lock claims no server, so it is right beside another project's server.
it.each([
  { phase: 'building', names: 'its run' },
  { phase: 'serving', names: 'nothing' },
] as const)(
  'a $phase step names $names on a port that another project serves',
  async ({ phase }) => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response('packager-status:running', {
          headers: { 'X-React-Native-Project-Root': '/another/project' },
        })
    );
    const projectRoot = makeTempProject();
    const lock = new RunLock(projectRoot);
    const port = 8090;
    const expected =
      phase === 'building' ? expect.objectContaining({ phase, port, portReported: false }) : null;
    let running = true;

    try {
      await publishPlannedPortAsync(lock, projectRoot, { port, phase, easPlatform: null });
      expect(await readDevServerLockAsync(projectRoot)).toEqual(expected);

      const step = publishDevServerPortAsync(projectRoot, ['run:ios', '--port', `${port}`], {
        lock,
        phase,
        since: Date.now(),
        isRunning: () => running,
        intervalMs: 10,
        timeoutMs: 30,
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(await readDevServerLockAsync(projectRoot)).toEqual(expected);
      running = false;
      await step;
    } finally {
      lock.apply({ type: 'run-ended' });
      cleanupTempProjects();
      vi.restoreAllMocks();
    }
  }
);
