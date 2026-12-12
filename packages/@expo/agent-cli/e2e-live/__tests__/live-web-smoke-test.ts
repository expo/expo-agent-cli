import path from 'node:path';

import { signalAndWaitAsync } from '../../src/dev/processStop';
import { readDevServerLockAsync } from '../../src/devLock';
import { builtBinGate, describeLive, type Gate } from '../prereq';
import { expectExit, findFreePortAsync, LiveRun, parseJson, runLiveAsync } from '../utils';

const gate: Gate =
  process.env.AGENT_CLI_LIVE_WEB === '1'
    ? builtBinGate()
    : { ok: false, reason: 'Set AGENT_CLI_LIVE_WEB=1 to run against real Metro and Chrome.' };

describeLive('live-web-smoke', gate)('web smoke against real Metro', () => {
  const run = new LiveRun('live-web-smoke');
  const app = path.resolve(__dirname, '../../../../../apps/eas-example');

  it('starts on the requested port and leaves it free after the check', async () => {
    run.prepare();
    const port = await findFreePortAsync();
    expect(
      await readDevServerLockAsync(app),
      'Stop the example app dev server before running this suite'
    ).toBeNull();

    try {
      const flags = ['--web', '--port', String(port), '--json'];
      const smoke = await runLiveAsync(run, app, ['smoke', ...flags], { label: 'cold-smoke' });
      expectExit(smoke, 0);
      const report = parseJson(smoke);
      expect(report).toMatchObject({
        started: true,
        devServerUrl: `http://127.0.0.1:${port}`,
        page: { status: 200 },
      });
      expect(report.page.scripts).toBeGreaterThan(0);
      const subsequent = await runLiveAsync(run, app, ['smoke', ...flags, '--no-start'], {
        label: 'check-cleanup',
      });
      expectExit(subsequent, 20);
      expect(parseJson(subsequent).errors).toContainEqual(
        expect.stringContaining('No Expo dev server answered')
      );
      expect(await readDevServerLockAsync(app)).toBeNull();
      expect(await findFreePortAsync(port, 1)).toBe(port);
    } finally {
      const lock = await readDevServerLockAsync(app);
      if (lock?.port === port) {
        const stopped = await signalAndWaitAsync(
          lock.pid,
          port,
          { signal: 'SIGTERM', timeoutMs: 10000 },
          Date.now()
        );
        expect(stopped.stopped, stopped.detail ?? '').toBe(true);
      }
    }
  });
});
