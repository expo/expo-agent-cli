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

  it('keeps the requested origin and leaves the port free after the check', async () => {
    run.prepare();
    const port = await findFreePortAsync();
    expect(
      await readDevServerLockAsync(app),
      'Stop the example app dev server before running this suite'
    ).toBeNull();

    try {
      const httpsUrl = `https://localhost:${port}`;
      const https = await runLiveAsync(
        run,
        app,
        ['smoke', '--web', '--dev-server-url', httpsUrl, '--timeout', '15s', '--json'],
        { label: 'unavailable-https' }
      );
      expectExit(https, 20);
      expect(parseJson(https)).toMatchObject({
        started: false,
        errors: [expect.stringContaining(httpsUrl)],
      });

      const httpUrl = `http://localhost:${port}`;
      const flags = ['--web', '--dev-server-url', httpUrl, '--json'];
      const smoke = await runLiveAsync(run, app, ['smoke', ...flags], { label: 'cold-smoke' });
      expectExit(smoke, 0);
      const report = parseJson(smoke);
      expect(report).toMatchObject({
        started: true,
        devServerUrl: httpUrl,
        page: { status: 200, url: `${httpUrl}/` },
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
