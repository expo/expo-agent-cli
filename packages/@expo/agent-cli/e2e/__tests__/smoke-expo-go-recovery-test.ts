import fs from 'node:fs/promises';
import path from 'node:path';

import { recordLastDevRequest } from '../../src/dev/lastRequest';
import { resolveDevOptions } from '../../src/dev/resolveOptions';
import { expoGoRuntimeTarget } from '../runtimeTargetFixtures';
import { startStubDevServerAsync } from '../stubDevServer';
import { writeCloudBindingAsync } from '../stubEas';
import { executeAgentCliAsync, expoHomeOf, installStubFingerprintAsync } from '../utils';
import { EMBEDDED_HASH, installStubAdbAsync } from './installedAppStubs';
import { devClientFixtureAsync } from './smokeFixtures';

it.each([
  { name: 'explicit server', hash: EMBEDDED_HASH, next: 'switch-to-development-build' },
  {
    name: 'discovered server',
    discovered: true,
    hash: EMBEDDED_HASH,
    next: 'switch-to-development-build',
  },
  { name: 'last dev used EAS', cloud: true, hash: EMBEDDED_HASH, next: 'dev-build' },
  { name: 'stale local build', hash: 'changed-fingerprint', next: 'dev-build' },
  { name: 'hidden follow-ups', hash: 'changed-fingerprint', next: undefined },
])('checks Expo Go recovery with $name', async ({ cloud, discovered, hash, next }) => {
  const projectRoot = await devClientFixtureAsync({ android: 'com.example.recovery' });
  expect(await installStubFingerprintAsync(projectRoot)).toBe(true);
  const adb = await installStubAdbAsync(projectRoot, 'com.example.recovery');
  if (cloud) {
    await writeCloudBindingAsync(expoHomeOf(projectRoot), projectRoot, {
      id: 'sess-recovery',
      platform: 'android',
    });
    recordLastDevRequest(projectRoot, resolveDevOptions(['--android', '--eas']), {
      easOpened: true,
    });
  }
  const server = await startStubDevServerAsync({
    projectRoot,
    targets: [
      expoGoRuntimeTarget(
        'android',
        cloud
          ? {
              deviceName: 'sdk_gphone64_cloud - 16 - API 36',
            }
          : {}
      ),
    ],
    inspectorEvaluate: () => 1,
  });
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
          ? ['--route', '/unchecked', '--no-route-check']
          : []),
      ],
      { reject: false, env: { ...adb.env, AGENT_CLI_NO_DEVICE: '0', STUB_FINGERPRINT_HASH: hash } }
    );
    const report = JSON.parse(result.stdout);
    expect(report.appMismatchKind, result.all).toBe('expo-go-incompatible');
    expect(report.followups[0]?.id, result.all).toBe(next);
    if (next === 'switch-to-development-build') {
      expect(report.followups[0].command).toContain(
        `navigate /unchecked --android${discovered ? '' : ` --dev-server-url ${server.url}`} --no-route-check`
      );
    }
    if (next == null) {
      expect(result.stderr).toContain('npx @expo/agent-cli dev --android');
    }
  } finally {
    await server.close();
  }
});
