import { fork } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';

import { detachedLogPath } from '../../src/dev/logFile';
import { expoGoRuntimeTarget } from '../runtimeTargetFixtures';
import { startStubDevServerAsync } from '../stubDevServer';
import { executeAgentCliAsync, holdDevLockAsync, setupFixtureAsync } from '../utils';

// The `metro:client_log` payload emitted by expo/expo#55207. Older Expo omits app and platform;
// the new reporter sets them to null when Metro does not know the source.
function clientLog(
  message: string,
  source: { app?: string | null; platform?: string | null } = {},
  level = 'error'
) {
  return { level, mode: 'BRIDGELESS', data: [message], ...source };
}

it.each([
  { platform: 'android', scenario: 'mirrored', exitCode: 0 },
  { platform: 'ios', scenario: 'mirrored', exitCode: 20 },
  { platform: 'android', scenario: 'historical only', exitCode: 20 },
  { platform: 'android', scenario: 'partial replay', exitCode: 20 },
  { platform: 'android', scenario: 'no terminal log', exitCode: 22 },
] as const)(
  'gates on Metro errors for $platform ($scenario)',
  async ({ platform, scenario, exitCode }) => {
    const root = await fs.promises.realpath(await setupFixtureAsync('go-app'));
    const textLog = detachedLogPath(root);
    fs.mkdirSync(path.dirname(textLog), { recursive: true });
    if (scenario !== 'no terminal log') fs.writeFileSync(textLog, 'Starting Metro Bundler\n');
    const otherPlatform = platform === 'ios' ? 'android' : 'ios';
    const target = expoGoRuntimeTarget(platform);
    const otherTarget = expoGoRuntimeTarget(otherPlatform);
    const source = { platform, app: target.appId };
    const other = { platform: otherPlatform, app: otherTarget.appId };
    const records = [
      clientLog('another platform', { app: null, platform: other.platform }),
      clientLog('another app', { app: 'dev.other', platform: null }),
      clientLog('warning', source, 'warn'),
    ];
    // In the Android window only another client fails; the text copy alone would fail this gate.
    if (platform === 'ios') {
      records.push(
        clientLog('own error', source),
        clientLog('known platform', { app: null, platform }),
        clientLog('known app', { app: source.app, platform: null }),
        clientLog('old Expo'),
        clientLog('old Metro', { app: null, platform: null })
      );
    }
    const env = { ...process.env };
    delete env.LOG_EVENTS;
    delete env.__eventLogIpc;
    const producer = fork(
      path.join(__dirname, '../stubs/metro-events.cjs'),
      [require.resolve('2g')],
      { cwd: root, env, execArgv: [] }
    );
    const closed = once(producer, 'close');
    let server: Awaited<ReturnType<typeof startStubDevServerAsync>> | undefined;
    let release: (() => void) | undefined;
    let inWindowFlushed = false;
    try {
      server = await startStubDevServerAsync({
        projectRoot: root,
        targets: [otherTarget, target],
        inspectorSocket: 'no-debugger',
        onBlindLogEnable() {
          if (scenario === 'historical only') {
            fs.appendFileSync(textLog, ' ERROR  missing from structured log\n');
            return;
          }
          producer.once('message', () => {
            inWindowFlushed = true;
          });
          producer.send({ records });
          if (scenario !== 'no terminal log') {
            fs.appendFileSync(textLog, ' ERROR  another platform\n');
          }
          if (scenario === 'partial replay') {
            fs.appendFileSync(textLog, ' ERROR  another platform\n');
          }
        },
      });
      const lock = {
        url: server.url,
        port: server.port,
        pid: producer.pid!,
        startedAt: new Date().toISOString(),
        projectRoot: root,
        phase: 'serving' as const,
        portReported: true,
      };
      release = await holdDevLockAsync(root, lock);
      const flushed = once(producer, 'message');
      producer.send({
        port: server.port,
        records: [clientLog('own prior error', source), clientLog('foreign prior error', other)],
      });
      await flushed;
      const result = await executeAgentCliAsync(
        root,
        [
          'runtime:errors',
          `--${platform}`,
          '--duration',
          '400ms',
          '--fail-on-error',
          '--no-followups',
          '--json',
        ],
        { reject: false }
      );
      if (scenario !== 'historical only') expect(inWindowFlushed).toBe(true);
      const errors =
        scenario === 'historical only'
          ? [{ source: 'dev-server-log', message: 'missing from structured log' }]
          : scenario === 'partial replay'
            ? [{ source: 'dev-server-log', message: 'another platform', app: null, platform: null }]
            : platform === 'ios'
              ? [
                  { source: 'dev-server-log', message: 'own error', ...source },
                  { message: 'known platform', app: null, platform },
                  { message: 'known app', app: source.app, platform: null },
                  { message: 'old Expo', app: null, platform: null },
                  { message: 'old Metro', app: null, platform: null },
                ]
              : [];
      expect(result.exitCode, result.all).toBe(exitCode);
      expect(JSON.parse(result.stdout)).toMatchObject({
        count: errors.length,
        errors,
        devServerLog: {
          read: true,
          count: errors.length,
          ...(scenario === 'historical only' ? {} : { older: 1 }),
          otherPlatformsConnected: [other.platform],
        },
      });
    } finally {
      release?.();
      producer.kill();
      await closed;
      await server?.close();
    }
  }
);
