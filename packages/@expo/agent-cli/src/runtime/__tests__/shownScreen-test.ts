// @ref llp/0005-runtime-loop-tools.rfc.md §The screen that the app shows
// The shipped expression against a tree of each SDK, through the function that reads the answer.
import {
  evaluateExpression,
  installHook,
  installRenderers,
  logBoxRoot,
  removeHook,
  routeNode,
  routerRoot,
  routerScreen,
  type FiberSpec,
} from '../interact/__tests__/fiberTree';
import { isBlank, readShownScreenAsync } from '../shownScreen';

const view: FiberSpec = { name: 'RCTView' };
let restore = () => {};
beforeEach(() => void Object.assign(globalThis, { __r() {}, __BUNDLE_START_TIME__: 1 }));
afterEach(() => restore());

const layout = (children: FiberSpec[]) => routeNode('_layout', children, ['index', 'explore']);
const tab = (name: string, isFocused: boolean) =>
  routerScreen('Screen', name, isFocused, [routeNode(name)]);

const readAsync = () => readShownScreenAsync(async (source) => evaluateExpression(source));

describe.each([53, 58] as const)('Expo Router of SDK %s', (sdk) => {
  it('does not call an app blank when it knows no route node', async () => {
    const children: FiberSpec[] = [{ name: 'Renamed', children: [view] }];
    restore = installHook(routerRoot({ sdk, children }));
    expect(await readAsync()).toMatchObject({ shows: 'other' });
  });

  it.each<[string, Parameters<typeof routerRoot>[0], object]>([
    [
      'the route with its query',
      { href: '/search?q=shoes' },
      { pathname: '/search', href: '/search?q=shoes', ready: true, rendered: 'screen' },
    ],
    ['a router that takes no link yet', { ready: false }, { ready: false }],
    ['a router before its first layout', { ready: false, children: [] }, { rendered: 'nothing' }],
    [
      'a path that the app has no route for',
      { href: '/gone', segments: ['+not-found'] },
      { pathname: '/gone', unmatched: true },
    ],
    [
      'a path that a nested layout has no route for',
      { href: '/blog/gone', segments: ['blog', '+not-found'] },
      { pathname: '/blog/gone', unmatched: true },
    ],
    ['a layout that renders nothing', { children: [layout([])] }, { rendered: 'nothing' }],
    [
      'a layout that shows a login form in place of its screen',
      { children: [layout([view])] },
      { rendered: 'layout' },
    ],
    [
      'a view only in a tab that has no focus',
      { children: [layout([view, tab('explore', false)])] },
      { rendered: 'layout' },
    ],
    [
      'the name of the focused screen',
      { children: [layout([tab('explore', true)])] },
      { focused: 'explore', rendered: 'screen' },
    ],
  ])('reads %s', async (_name, options, expected) => {
    restore = installHook(routerRoot({ sdk, ...options }), logBoxRoot(-1));
    expect(await readAsync()).toMatchObject({ shows: 'route', ...expected });
  });
});

it.each<[string, FiberSpec[], string]>([
  ['an app without Expo Router', [{ name: 'App', children: [view] }], 'other'],
  ['Expo Router of SDK 52', [routerRoot({ sdk: 52 })], 'other'],
  ['an app that mounted no root', [], 'nothing'],
  ['an app with only the error screen of React Native', [logBoxRoot(0)], 'nothing'],
])('reads %s', async (_name, trees, shows) => {
  restore = installHook(...trees);
  const screen = await readAsync();
  expect(screen).toMatchObject({ shows });
  expect(isBlank(screen!)).toBe(shows === 'nothing');
});

it('reads the tree when another renderer registered first', async () => {
  restore = installRenderers([], [routerRoot({ href: '/settings' })]);
  expect(await readAsync()).toMatchObject({ shows: 'route', pathname: '/settings' });
});

it.each([
  ['ran no bundle', { __r: undefined }],
  ['starts', { __BUNDLE_START_TIME__: Date.now() }],
])('tells that an app that %s is starting, until it shows a route', async (_name, globals) => {
  Object.assign(globalThis, globals);
  restore = removeHook();
  expect(await readAsync()).toMatchObject({ shows: 'starting' });
  restore();
  restore = installHook({ name: 'ExpoRoot', children: [view] });
  expect(await readAsync()).toMatchObject({ shows: 'starting' });
  restore();
  restore = installHook(routerRoot());
  expect(await readAsync()).toMatchObject({ shows: 'route' });
});

it.each([
  ['/blog/7?pop=true&initial=true&state=undefined&path=blog%2F7', '/blog/7'],
  ['/blog/7?tab=a&pop=true&initial=true&state=open&path=blog%2F7', '/blog/7?tab=a'],
  ['/files?path=src', '/files?path=src'],
])('reads %s without the parameters of a nested navigation', async (href, expected) => {
  restore = installHook(routerRoot({ sdk: 53, href }));
  expect(await readAsync()).toMatchObject({ href: expected });
});

it('tells an app without a React tree from an app that gave no answer', async () => {
  restore = removeHook();
  expect(await readAsync()).toMatchObject({ shows: 'unreadable' });
  expect(await readShownScreenAsync(async () => undefined)).toBeNull();
});
