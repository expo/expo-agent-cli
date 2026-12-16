import { buildFiber, routerScreen } from '../../src/runtime/interact/__tests__/fiberTree';
import { appRuntime, expoGoRuntimeTarget } from '../runtimeTargetFixtures';
import { startStubDevServerAsync } from '../stubDevServer';
import { executeAgentCliAsync, holdLockForAsync, setupFixtureAsync, stubExpoEnv } from '../utils';
import { writeRoutesAsync } from './smokeFixtures';

function screen(pathname: string) {
  const segments = pathname === '/' ? [] : ['notes', '[id]'];
  const current = buildFiber({
    name: 'Provider',
    props: {
      value: { pathname, segments, pathnameWithParams: pathname, isIndex: !segments.length },
    },
    children: [routerScreen('SceneView', segments.join('/') || 'index', true)],
  });
  return appRuntime({
    __r() {},
    __REACT_DEVTOOLS_GLOBAL_HOOK__: { getFiberRoots: () => [{ current }] },
  });
}

it.each(['runtime:reload', 'smoke'])(
  '%s reports a lost screen and offers its concrete path',
  async (command) => {
    const projectRoot = await setupFixtureAsync('go-app');
    await writeRoutesAsync(projectRoot, ['index.tsx', 'notes/[id].tsx']);
    const before = screen('/notes/42');
    const after = screen('/');
    const stub = await startStubDevServerAsync({
      projectRoot,
      targets: [expoGoRuntimeTarget('android', { appId: 'dev.expo.easexample' })],
      messageSocket: 'v2',
      inspectorEvaluate: (expression) => (stub.broadcasts() ? after : before).evaluate(expression),
    });
    const release = await holdLockForAsync(projectRoot, stub);
    try {
      const extra =
        command === 'smoke' ? ['--no-start', '--no-screenshot', '--window', '100ms'] : [];
      const result = await executeAgentCliAsync(
        projectRoot,
        [command, '--android', '--json', ...extra],
        {
          env: stubExpoEnv(projectRoot),
          reject: false,
        }
      );
      const report = JSON.parse(result.stdout);
      expect(result.exitCode, result.all).toBe(0);
      expect((report.reload ?? report).screenChange).toEqual({ before: '/notes/42', after: '/' });
      expect(report.route).toBeNull();
      expect(report.followups).toContainEqual(
        expect.objectContaining({
          command: [
            'npx @expo/agent-cli',
            command,
            '--android',
            '--json',
            ...extra,
            '--route',
            '/notes/42',
          ].join(' '),
        })
      );
    } finally {
      release();
      await stub.close();
    }
  }
);

it('does not attribute another device’s screen to the reloaded app', async () => {
  const projectRoot = await setupFixtureAsync('go-app');
  const before = screen('/notes/42');
  const after = screen('/');
  const original = expoGoRuntimeTarget('ios');
  const replacement = expoGoRuntimeTarget('ios', {
    id: 'another-page',
    reactNative: { logicalDeviceId: 'another-device', capabilities: { nativePageReloads: true } },
  });
  const stub = await startStubDevServerAsync({
    projectRoot,
    targets: () => [stub.broadcasts() ? replacement : original],
    messageSocket: 'v2',
    inspectorEvaluate: (expression) => (stub.broadcasts() ? after : before).evaluate(expression),
  });
  try {
    const result = await executeAgentCliAsync(
      projectRoot,
      ['runtime:reload', '--ios', '--dev-server-url', stub.url, '--json'],
      { env: stubExpoEnv(projectRoot) }
    );
    expect(JSON.parse(result.stdout)).toMatchObject({ reloaded: true, screenChange: null });
    expect(result.stdout).not.toContain('/notes/42');
  } finally {
    await stub.close();
  }
});
