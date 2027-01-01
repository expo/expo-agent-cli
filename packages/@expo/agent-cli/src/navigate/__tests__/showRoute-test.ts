// @ref llp/0005-runtime-loop-tools.rfc.md §The screen that the app shows
import type { ShownRoute, ShownScreen } from '../../runtime/shownScreen';
import type { SentLink } from '../openRoute';
import { isRouteMissing, readFirstViewAsync, showRouteAsync } from '../showRoute';

const LINK: SentLink = {
  url: 'app://x',
  command: 'open app://x',
  exitCode: 0,
  stdout: '',
  stderr: '',
};

function at(href: string, overrides: Partial<ShownRoute> = {}): ShownRoute {
  return {
    shows: 'route',
    pathname: href.split('?')[0]!,
    href,
    focused: null,
    errorOverlay: null,
    unmatched: false,
    ready: true,
    rendered: 'screen',
    bundleStart: 1,
    ...overrides,
  };
}
const only = (shows: 'nothing' | 'other' | 'unreadable'): ShownScreen => ({
  shows,
  focused: null,
  errorOverlay: null,
  bundleStart: 1,
});

/** React removed the tree of the app, and LogBox shows why. */
const FAILED: ShownScreen = { ...only('nothing'), errorOverlay: 'x is null' };

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

/** Milliseconds since the start, and since the last link (null before it). */
type App = (sinceStart: number, sinceLink: number | null, links: number) => ShownScreen | null;

async function openAsync(route: string, app: App, { sent = false, exitCode = 0 } = {}) {
  const start = Date.now();
  const links: number[] = sent ? [start] : [];
  const run = showRouteAsync({
    route,
    sent: sent ? LINK : null,
    sendAsync: async () => {
      links.push(Date.now());
      return { ...LINK, exitCode };
    },
    readAsync: async () => {
      const last = links.at(-1);
      return app(Date.now() - start, last == null ? null : Date.now() - last, links.length);
    },
  });
  await vi.runAllTimersAsync();
  const { shown } = await run;
  return {
    ...shown,
    linksAt: links.map((time) => time - start),
    ms: Date.now() - start,
    missing: isRouteMissing(route, shown),
  };
}

it.each<[string, string, App, object]>([
  [
    'shows the route',
    '/(tabs)/explore',
    (_ms, sinceLink) => at(sinceLink == null ? '/' : '/explore'),
    { shown: true, screen: '/explore', linksAt: [0], missing: false },
  ],
  [
    'gets the link only when its router takes one',
    '/explore',
    (ms, sinceLink) => (ms < 3000 ? at('/', { ready: false }) : at(sinceLink ? '/explore' : '/')),
    { shown: true, linksAt: [3000] },
  ],
  [
    'gets the link late and removes the parameter that it read',
    '/search?q=shoes',
    (ms, sinceLink) => at(sinceLink == null ? '/' : '/search', { ready: ms >= 19_000 }),
    { shown: true, screen: '/search', linksAt: [19_000] },
  ],
  [
    'never takes the link',
    '/explore',
    () => at('/', { ready: false }),
    {
      shown: null,
      reason: expect.stringContaining('took no link'),
      linksAt: [20_000],
      missing: false,
    },
  ],
  [
    'takes the link and stays on its screen while the route loads',
    '/explore',
    (_ms, sinceLink) => at('/', { ready: sinceLink == null }),
    { shown: false, screen: '/', linksAt: [0], missing: true },
  ],
  [
    'starts again and loses the link',
    '/explore',
    (ms, _sinceLink, links) =>
      ms < 2000 ? at('/') : at(links < 2 ? '/' : '/explore', { bundleStart: 2 }),
    { shown: true, linksAt: [0, 2000] },
  ],
  [
    'starts again late, and shows the route after the second link',
    '/explore',
    (ms, sinceLink, links) =>
      ms < 1000
        ? at('/')
        : at(links < 2 || sinceLink! < 2000 ? '/' : '/explore', {
            bundleStart: 2,
            ready: ms >= 19_000,
          }),
    { shown: true, linksAt: [0, 19_000] },
  ],
  [
    'starts again and again',
    '/explore',
    (ms) => at('/', { bundleStart: Math.floor(ms / 3000) }),
    { shown: false, screen: '/', ms: 40_000 },
  ],
  [
    'loads in a layout, on the screen of before the link',
    '/explore',
    (_ms, sinceLink) =>
      sinceLink == null || sinceLink < 8000 ? at('/', { rendered: 'layout' }) : at('/explore'),
    { shown: true, screen: '/explore', linksAt: [0] },
  ],
  [
    'shows a login form in a layout in place of the route',
    '/explore',
    () => at('/explore', { rendered: 'layout' }),
    { shown: null, screen: '/explore', reason: expect.stringContaining('layout'), missing: false },
  ],
  [
    'stays on another screen',
    '/explore',
    () => at('/'),
    { shown: false, screen: '/', linksAt: [0], missing: true },
  ],
  [
    'shows the route for a moment and then redirects',
    '/settings',
    (_ms, sinceLink) => at(sinceLink == null ? '/' : sinceLink < 600 ? '/settings' : '/login'),
    { shown: false, screen: '/login', missing: true },
  ],
  [
    'has no route for the path',
    '/explore',
    () => at('/explore', { unmatched: true }),
    { shown: false, reason: expect.stringContaining('Unmatched Route'), missing: true },
  ],
  [
    'removes a parameter that it read',
    '/search?q=shoes',
    () => at('/search'),
    { shown: true, screen: '/search', missing: false },
  ],
  [
    'decodes a delimiter in its path',
    '/book/C%23/why%3F',
    () => at('/book/C#/why?', { pathname: '/book/C#/why?' }),
    { shown: true, missing: false },
  ],
  [
    'encodes a delimiter in a parameter',
    '/login?next=/book?id=1',
    () => at('/login?next=%2Fbook%3Fid%3D1'),
    { shown: true, missing: false },
  ],
  [
    'keeps another value of a parameter',
    '/search?q=new',
    () => at('/search?q=old'),
    { shown: false, screen: '/search?q=old', missing: true },
  ],
  [
    'shows a login on its first screen',
    '/',
    () => at('/login'),
    { shown: false, screen: '/login', missing: false },
  ],
  [
    'mounts no view',
    '/explore',
    () => only('nothing'),
    { shown: false, screen: null, linksAt: [20_000], missing: true },
  ],
  [
    'throws when it renders the route',
    '/explore',
    (_ms, sinceLink) => (sinceLink == null ? at('/') : FAILED),
    { shown: false, screen: null, error: 'x is null', linksAt: [0], ms: 5500, missing: true },
  ],
  [
    'shows an error until it starts again',
    '/explore',
    (ms, sinceLink) =>
      ms < 4000 ? FAILED : at(sinceLink == null ? '/' : '/explore', { bundleStart: 2 }),
    { shown: true, linksAt: [4000], error: null },
  ],
  [
    'has a log in front of a layout that has no view yet',
    '/explore',
    (ms) => ({
      ...at('/explore', { rendered: ms < 8000 ? 'nothing' : 'screen' }),
      errorOverlay: 'x is null',
    }),
    { shown: true, linksAt: [0], error: null },
  ],
  [
    'mounts no view for its first screen',
    '/',
    () => at('/', { rendered: 'nothing' }),
    { shown: false, screen: null, linksAt: [0], missing: true },
  ],
  [
    'has no Expo Router route to read',
    '/explore',
    () => only('other'),
    { shown: null, screen: null, linksAt: [0], ms: 0, missing: false },
  ],
  [
    'has no React tree to read',
    '/explore',
    () => only('unreadable'),
    { shown: null, screen: null, linksAt: [0], ms: 0, missing: false },
  ],
  [
    'never answers',
    '/explore',
    () => null,
    {
      shown: null,
      reason: expect.stringContaining('no answer'),
      linksAt: [20_000],
      missing: false,
    },
  ],
])('an app that %s', async (_name, route, app, expected) => {
  expect(await openAsync(route, app)).toMatchObject(expected);
});

it('does not send the link again when that link loaded the app', async () => {
  const opened = await openAsync('/explore', () => at('/explore'), { sent: true });
  expect(opened).toMatchObject({ shown: true, linksAt: [0] });
});

it('waits for a session check when the link that loaded the app named the route', async () => {
  const app: App = (ms) =>
    ms < 6000 ? at('/', { rendered: 'nothing' }) : at(ms < 7500 ? '/sign-in' : '/explore');
  expect(await openAsync('/explore', app, { sent: true })).toMatchObject({ shown: true });
});

it('stops when the device refuses the link', async () => {
  const opened = await openAsync('/explore', () => at('/'), { exitCode: 1 });
  expect(opened).toMatchObject({ shown: null, linksAt: [0], ms: 0 });
});

it.each<[string, ShownScreen, Partial<ShownScreen>, number]>([
  ['as long as for a route', only('nothing'), { shows: 'route' }, 19_000],
  [
    'also behind LogBox',
    at('/', { rendered: 'nothing', errorOverlay: 'x is null' }),
    { shows: 'route' },
    19_000,
  ],
  ['for 5 s when an error removed the tree', FAILED, { shows: 'nothing' }, 5000],
])('waits for a first view %s', async (_name, first, expected, ms) => {
  const start = Date.now();
  const readAsync = async () => (Date.now() - start < 19_000 ? first : at('/'));
  const screen = readFirstViewAsync(readAsync, 0);
  await vi.runAllTimersAsync();
  expect(await screen).toMatchObject(expected);
  expect(Date.now() - start).toBe(ms);
});
