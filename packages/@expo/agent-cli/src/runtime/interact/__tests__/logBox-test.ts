// @ref llp/0018-interaction-commands.rfc.md §What covers the app
import { buildSnapshotExpression, buildTreeExpression } from '../expression';
import {
  appRoot,
  errorLog,
  evaluateExpression,
  installHook,
  logBoxRoot,
  routerScreen,
} from './fiberTree';

const tree = buildTreeExpression({ full: false, allScreens: false, testID: null, maxNodes: null });

const app = appRoot([
  routerScreen('SceneView', 'home', true, [
    { name: 'Pressable', props: { testID: 'open', onPress() {} } },
  ]),
]);
const FIRST_LINE = "Cannot read property 'map' of undefined";

let restore: (() => void) | null = null;
afterEach(() => restore?.());

// An uncaught error removes the app's root, and the user can close LogBox after it.
it.each([
  { roots: [app], appMounted: true, errorOverlay: null },
  { roots: [app, logBoxRoot(-1)], appMounted: true, errorOverlay: null },
  { roots: [app, logBoxRoot(0)], appMounted: true, errorOverlay: FIRST_LINE },
  { roots: [logBoxRoot(0)], appMounted: false, errorOverlay: FIRST_LINE },
  { roots: [logBoxRoot(-1)], appMounted: false, errorOverlay: null },
])('lists only the app: appMounted $appMounted, errorOverlay $errorOverlay', (app) => {
  const { roots, ...expected } = app;
  restore = installHook(...roots);
  const answer = evaluateExpression<{ nodes: { testID: string }[] }>(tree);
  expect(answer).toMatchObject(expected);
  expect(answer.nodes.map(({ testID }) => testID)).toEqual(expected.appMounted ? ['open'] : []);
});

// A tap can cause a `console.error`, and its toast is then the only thing that changed.
it(`reports the toast of an error as one row with its words`, () => {
  restore = installHook(appRoot([], [errorLog('Save failed: 500'), errorLog('Ignore me', 'warn')]));
  const { nodes } = evaluateExpression<{ nodes: object[] }>(
    buildSnapshotExpression({ allScreens: false })
  );
  expect(nodes).toEqual([
    expect.objectContaining({
      component: 'LogBox',
      text: 'Save failed: 500',
      accessibilityRole: 'alert',
      handlers: [],
    }),
  ]);
});

it.each([
  { content: '\n  Two lines\nmore', line: 'Two lines' },
  { content: '', line: '(no message)' },
  // A bundler error can have its code frame, or a whole object, in one line.
  { content: 'x'.repeat(9_000), line: `${'x'.repeat(300)}…` },
])(`reads the first line with words, up to a limit: $line`, ({ content, line }) => {
  restore = installHook(logBoxRoot(0, [errorLog(content)]));
  expect(evaluateExpression(tree)).toMatchObject({ errorOverlay: line });
});
