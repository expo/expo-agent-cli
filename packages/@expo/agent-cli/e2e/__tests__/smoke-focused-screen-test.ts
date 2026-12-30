// @ref llp/0005-runtime-loop-tools.rfc.md §The smoke gate
// `smoke` names the screen it checked. A screen that it cannot read never changes the verdict.
import { buildFiber, routerScreen } from '../../src/runtime/interact/__tests__/fiberTree';
import { appRuntime, expoGoRuntimeTarget } from '../runtimeTargetFixtures';
import { executeAgentCliAsync, setupFixtureAsync, stubExpoEnv } from '../utils';
import { NO_ANSWER, startStubDevServerAsync } from '../stubDevServer';
import { attachArgs } from './smokeFixtures';

const HOOK = '__REACT_DEVTOOLS_GLOBAL_HOOK__';

const explore = buildFiber(
  routerScreen('SceneView', '(tabs)', true, [
    routerScreen('Screen', 'index', false),
    routerScreen('Screen', 'explore', true),
  ])
);
const app = appRuntime({
  __r() {},
  [HOOK]: { getFiberRoots: () => new Set([{ current: explore }]) },
});

it.concurrent.each([
  {
    name: 'names the focused screen',
    platform: 'ios' as const,
    evaluate: app.evaluate,
    focusedScreen: 'explore',
    untrusted: ['errors.records', 'focusedScreen'],
  },
  {
    name: 'passes when the app never answers the screen read',
    platform: 'android' as const,
    evaluate: (expression: string) =>
      expression.includes(HOOK) ? NO_ANSWER : app.evaluate(expression),
    focusedScreen: null,
    untrusted: ['errors.records'],
  },
])('smoke $name ($platform)', async ({ platform, evaluate, focusedScreen, untrusted }) => {
  const projectRoot = await setupFixtureAsync('go-app');
  const stub = await startStubDevServerAsync({
    projectRoot,
    targets: [expoGoRuntimeTarget(platform)],
    inspectorEvaluate: evaluate,
  });
  try {
    const result = await executeAgentCliAsync(
      projectRoot,
      ['smoke', `--${platform}`, ...attachArgs(stub.url), '--no-start', '--no-reload'],
      { env: stubExpoEnv(projectRoot), reject: false }
    );

    expect(JSON.parse(result.stdout)).toMatchObject({
      outcome: 'passed',
      focusedScreen,
      untrusted,
    });
    expect(result.exitCode).toBe(0);
  } finally {
    await stub.close();
  }
});
