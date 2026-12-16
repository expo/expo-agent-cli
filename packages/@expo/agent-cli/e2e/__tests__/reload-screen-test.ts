import { buildFiber, routerScreen } from '../../src/runtime/interact/__tests__/fiberTree';
import { appRuntime, expoGoRuntimeTarget } from '../runtimeTargetFixtures';
import { NO_ANSWER, startStubDevServerAsync } from '../stubDevServer';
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

it.each([
  { command: 'runtime:reload', failing: false },
  { command: 'smoke', failing: false },
  { command: 'smoke', failing: true },
])(
  '$command reports a lost screen and prioritizes diagnostics (failing=$failing)',
  async ({ command, failing }) => {
    const projectRoot = await setupFixtureAsync('go-app');
    await writeRoutesAsync(projectRoot, ['index.tsx', 'notes/[id].tsx']);
    const before = screen('/notes/42');
    const after = screen('/');
    const stub = await startStubDevServerAsync({
      projectRoot,
      targets: [expoGoRuntimeTarget('android', { appId: 'dev.expo.easexample' })],
      messageSocket: 'v2',
      inspectorErrors: failing
        ? { android: 'Error: Home failed\n    at Home (src/app/index.tsx:9:12)' }
        : undefined,
      inspectorEvaluate: (expression) => (stub.broadcasts() ? after : before).evaluate(expression),
    });
    const release = await holdLockForAsync(projectRoot, stub);
    try {
      const extra =
        command === 'smoke'
          ? ['--no-start', '--no-screenshot', '--window', '100ms']
          : ['--timeout', '2s'];
      const result = await executeAgentCliAsync(
        projectRoot,
        [command, '--android', '--json', ...extra, '--'],
        {
          env: stubExpoEnv(projectRoot),
          reject: false,
        }
      );
      const report = JSON.parse(result.stdout);
      expect(result.exitCode, result.all).toBe(failing ? 20 : 0);
      if (failing) expect(report.followups[0].id).toBe('runtime-errors');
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
            '--',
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

it('reserves a short deadline for reload even when the screen read would stall', async () => {
  const projectRoot = await setupFixtureAsync('go-app');
  const app = screen('/');
  let stalled = false;
  const stub = await startStubDevServerAsync({
    projectRoot,
    targets: [expoGoRuntimeTarget('android')],
    messageSocket: 'v2',
    inspectorEvaluate: (expression) => {
      const answer = app.evaluate(expression);
      if (answer !== '/') return answer;
      stalled = true;
      return NO_ANSWER;
    },
  });
  try {
    const result = await executeAgentCliAsync(
      projectRoot,
      ['runtime:reload', '--android', '--dev-server-url', stub.url, '--timeout', '1s', '--json'],
      { env: stubExpoEnv(projectRoot), reject: false }
    );
    expect(stalled).toBe(false);
    expect(JSON.parse(result.stdout)).toMatchObject({ reloaded: true, screenChange: null });
  } finally {
    await stub.close();
  }
});
