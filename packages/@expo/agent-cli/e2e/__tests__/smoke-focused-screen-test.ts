// @ref llp/0005-runtime-loop-tools.rfc.md §The smoke gate
// `smoke` names the screen it checked. A screen that it cannot read never changes the verdict.
import { buildFiber, routerScreen } from '../../src/runtime/interact/__tests__/fiberTree';
import { appRuntime, expoGoRuntimeTarget } from '../runtimeTargetFixtures';
import { executeAgentCliAsync, setupFixtureAsync, stubExpoEnv } from '../utils';
import { NO_ANSWER, startStubDevServerAsync } from '../stubDevServer';
import { attachArgs } from './smokeFixtures';

const HOOK = '__REACT_DEVTOOLS_GLOBAL_HOOK__';
/** What the error window evaluates when it opens. */
const WINDOW_PROBE = '1';

const tabs = (focused: string) =>
  buildFiber(
    routerScreen(
      'SceneView',
      '(tabs)',
      true,
      ['index', 'explore'].map((name) => routerScreen('Screen', name, name === focused))
    )
  );

/** An app on `index` that goes to `explore` when the error window opens, as a redirect does. */
function redirectingApp() {
  let current = tabs('index');
  const { evaluate } = appRuntime({
    __r() {},
    [HOOK]: { getFiberRoots: () => new Set([{ current }]) },
  });
  return (expression: string) => {
    if (expression === WINDOW_PROBE) current = tabs('explore');
    return evaluate(expression);
  };
}

const appWithoutHook = appRuntime({ __r() {} }).evaluate;

it.concurrent.each([
  {
    name: 'names the screen that has the focus after the window',
    platform: 'ios' as const,
    evaluate: redirectingApp(),
    focusedScreen: 'explore',
  },
  {
    name: 'passes when the app has no React hook',
    platform: 'ios' as const,
    evaluate: appWithoutHook,
    focusedScreen: null,
  },
  {
    name: 'passes when the app never answers the screen read',
    platform: 'android' as const,
    evaluate: (expression: string) =>
      expression.includes(HOOK) ? NO_ANSWER : appWithoutHook(expression),
    focusedScreen: null,
  },
])('smoke $name ($platform)', async ({ platform, evaluate, focusedScreen }) => {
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

    const report = JSON.parse(result.stdout);
    expect(report).toMatchObject({ outcome: 'passed', focusedScreen });
    expect(result.exitCode).toBe(0);
    // The read is in no phase, so it takes most of the time outside the phases.
    const inPhases = report.phases.reduce((sum: number, { ms }: { ms: number }) => sum + ms, 0);
    expect(report.durationMs - inPhases).toBeLessThan(5_000);
  } finally {
    await stub.close();
  }
});
