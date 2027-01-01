// @ref llp/0005-runtime-loop-tools.rfc.md §The smoke gate
// `smoke` names the focused screen of an app that has no path to read.
import { APP_LOADED_EXPRESSION } from '../../src/runtime/appLoaded';
import { devToolsHook, routerScreen } from '../../src/runtime/interact/__tests__/fiberTree';
import { appRuntime, expoGoRuntimeTarget } from '../runtimeTargetFixtures';
import { executeAgentCliAsync, setupFixtureAsync, stubExpoEnv } from '../utils';
import { NO_ANSWER, startStubDevServerAsync } from '../stubDevServer';
import { attachArgs } from './smokeFixtures';

const HOOK = '__REACT_DEVTOOLS_GLOBAL_HOOK__';
/** What the error window evaluates when it opens. The `runtime` phase sends it inside a wrapper. */
const WINDOW_PROBE = APP_LOADED_EXPRESSION;

const tabs = (focused: string) =>
  devToolsHook([
    routerScreen(
      'SceneView',
      '(tabs)',
      true,
      ['index', 'explore'].map((name) =>
        routerScreen('Screen', name, name === focused, [{ name: 'RCTView' }])
      )
    ),
  ]);

/** An app on `index` that reloads on `explore` when the error window opens. */
function reloadingApp() {
  const globals: Record<string, unknown> = { __r() {}, [HOOK]: tabs('index') };
  const { evaluate } = appRuntime(globals);
  return (expression: string) => {
    if (expression === WINDOW_PROBE) {
      globals[HOOK] = tabs('explore');
      globals.__BUNDLE_START_TIME__ ??= Date.now();
    }
    return evaluate(expression);
  };
}

const appWithoutHook = appRuntime({ __r() {} }).evaluate;

it.concurrent.each([
  {
    name: 'names the screen that has the focus after the window',
    platform: 'ios' as const,
    evaluate: reloadingApp(),
    focusedScreen: 'explore',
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
