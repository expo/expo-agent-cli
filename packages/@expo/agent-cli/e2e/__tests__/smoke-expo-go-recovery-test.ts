import fs from 'node:fs/promises';
import path from 'node:path';

import { recordLastDevRequest } from '../../src/dev/lastRequest';
import { resolveDevOptions } from '../../src/dev/resolveOptions';
import { expoGoRuntimeTarget, runtimeTarget } from '../runtimeTargetFixtures';
import { startStubDevServerAsync } from '../stubDevServer';
import { writeCloudBindingAsync } from '../stubEas';
import { executeAgentCliAsync, expoHomeOf, installStubFingerprintAsync } from '../utils';
import { EMBEDDED_HASH, installStubAdbAsync } from './installedAppStubs';
import { devClientFixtureAsync } from './smokeFixtures';

const APP_ID = 'com.example.recovery';

it.each([
  { name: 'explicit server', hash: EMBEDDED_HASH, next: 'switch-to-development-build' },
  {
    name: 'discovered server',
    discovered: true,
    hash: EMBEDDED_HASH,
    next: 'switch-to-development-build',
  },
  {
    name: 'Expo Go URL',
    expoGoUrl: true,
    hash: EMBEDDED_HASH,
    next: 'switch-to-development-build',
  },
  { name: 'last dev used EAS', cloud: true, hash: EMBEDDED_HASH, next: 'dev-build' },
  { name: 'stale local build', hash: 'changed-fingerprint', next: 'dev-build' },
  { name: 'hidden follow-ups', hash: 'changed-fingerprint', next: undefined },
])('checks Expo Go recovery with $name', async ({ cloud, discovered, expoGoUrl, hash, next }) => {
  const projectRoot = await devClientFixtureAsync({ android: APP_ID });
  expect(await installStubFingerprintAsync(projectRoot)).toBe(true);
  const adb = await installStubAdbAsync(projectRoot, APP_ID);
  if (cloud) {
    await writeCloudBindingAsync(expoHomeOf(projectRoot), projectRoot, {
      id: 'sess-recovery',
      platform: 'android',
    });
    recordLastDevRequest(projectRoot, resolveDevOptions(['--android', '--eas']), {
      easOpened: true,
    });
  }
  const go = expoGoRuntimeTarget(
    'android',
    cloud
      ? {
          deviceName: 'sdk_gphone64_cloud - 16 - API 36',
        }
      : {}
  );
  const server = await startStubDevServerAsync({
    projectRoot,
    targets: () => [
      go,
      ...(adb.calls().some((args) => args.includes(APP_ID) && args.includes('start'))
        ? [runtimeTarget('development-build', { appId: APP_ID, deviceName: go.deviceName })]
        : []),
    ],
    inspectorEvaluate: () => 1,
  });
  const env = { ...adb.env, AGENT_CLI_NO_DEVICE: '0', STUB_FINGERPRINT_HASH: hash };
  try {
    if (discovered) {
      const logDir = path.join(projectRoot, '.expo', 'dev', 'logs');
      await fs.mkdir(logDir, { recursive: true });
      await fs.writeFile(
        path.join(logDir, 'start.log'),
        JSON.stringify({ _e: 'metro:instantiate', port: Number(new URL(server.url).port) })
      );
    }
    const result = await executeAgentCliAsync(
      projectRoot,
      [
        'smoke',
        '--android',
        '--no-start',
        '--timeout',
        '10s',
        '--no-screenshot',
        '--window',
        '100ms',
        '--json',
        ...(discovered ? [] : ['--dev-server-url', server.url]),
        ...(next == null ? ['--no-followups'] : []),
        ...(next === 'switch-to-development-build'
          ? [
              '--route',
              expoGoUrl ? server.url.replace('http:', 'exp:') + '/--/unchecked' : '/unchecked',
              '--no-route-check',
            ]
          : []),
      ],
      { reject: false, env }
    );
    const report = JSON.parse(result.stdout);
    expect(report.appMismatchKind, result.all).toBe('expo-go-incompatible');
    expect(report.followups[0]?.id, result.all).toBe(next);
    if (next === 'switch-to-development-build') {
      const [stop, navigate] = String(report.followups[0].command).split(' && ');
      expect(stop).toContain('runtime:stop --android --app-id host.exp.exponent');
      expect(navigate).toContain('navigate /unchecked --android');
      const stopped = await executeAgentCliAsync(projectRoot, stop!.split(' ').slice(2), { env });
      expect(stopped.exitCode).toBe(0);
      const opened = await executeAgentCliAsync(
        projectRoot,
        [...navigate!.split(' ').slice(2), '--json', '--attach-timeout', '2s'],
        { env, reject: false }
      );
      expect(JSON.parse(opened.stdout), opened.all).toMatchObject({
        appId: APP_ID,
        url: 'exp+dev-client-fresh-app://unchecked',
        devServerSource: discovered ? 'log' : 'flag',
        connect: [{ target: 'dev-build' }],
        routeCheck: { checked: false },
      });
      expect(adb.calls().some((args) => args.includes('start') && args.includes(APP_ID))).toBe(
        true
      );
    }
    if (next == null) {
      expect(result.stderr).toContain('npx @expo/agent-cli dev --android');
    }
  } finally {
    await server.close();
  }
});
