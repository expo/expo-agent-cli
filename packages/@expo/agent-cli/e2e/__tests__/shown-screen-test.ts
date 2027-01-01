// @ref llp/0005-runtime-loop-tools.rfc.md §The screen that the app shows
// A link that the device took is not a screen. Each command that opens a route asks the app.
import { deviceAppAsync } from '../deviceAppFixture';
import { NO_ANSWER, METHOD_NOT_FOUND } from '../stubDevServer';
import {
  devToolsHook,
  logBoxRoot,
  routerRoot,
  type FiberSpec,
} from '../../src/runtime/interact/__tests__/fiberTree';

type Globals = NonNullable<Parameters<typeof deviceAppAsync>[1]>['globals'];

const appWith =
  (rootsOf: (links: string[], bundleStart: number) => FiberSpec[]): Globals =>
  ({ links, bundleStart }) => ({
    __r() {},
    __BUNDLE_START_TIME__: bundleStart,
    __REACT_DEVTOOLS_GLOBAL_HOOK__: devToolsHook(rootsOf(links, bundleStart)),
  });

/** An Expo Router app: it shows the route of the last link, and `redirects` changes some routes. */
const routerApp = (redirects: Record<string, string> = {}) =>
  appWith((links) => {
    const path = links.at(-1)?.replace(/^demoapp:\/\/|^exp:.*\/--\//, '/') ?? '/';
    return [routerRoot({ href: redirects[path] ?? path })];
  });

const COMMANDS = {
  navigate: ['navigate', '/settings'],
  smoke: ['smoke', '--route', '/settings', '--no-start', '--no-screenshot', '--window', '100ms'],
  'runtime:reload': ['runtime:reload', '--method', 'device', '--route', '/settings'],
};
const SMOKE = ['smoke', '--no-start', '--no-screenshot', '--window', '100ms'];
const rowOf = (report: { phases: { id: string }[] }, id: string) =>
  report.phases.find((phase) => phase.id === id);

const NAVIGATE = [...COMMANDS.navigate, '--attach-timeout', '8s'];
/** What the app answers some time after the first question. Null is an app that can answer. */
const busy = (ms: number) => (ms < 5_000 ? NO_ANSWER : null);
// @ref llp/0005-runtime-loop-tools.rfc.md §A reloading runtime answers like one with no debugger
const reloads = (ms: number) => busy(ms) ?? (ms < 8_000 ? METHOD_NOT_FOUND : null);

// A link that comes while the bundle runs is lost, and a short question near the end of a wait fails.
it.concurrent.each([
  ['navigate', 'a build on EAS that is busy', NAVIGATE, 'cloud', false, busy],
  ['navigate', 'an Expo Go for Android that is busy', NAVIGATE, 'local-android', true, busy],
  ['runtime:reload', 'an iOS build that is busy', null, 'local-ios', false, busy],
  ['runtime:reload', 'an Android build that reloads', null, 'local-android', false, reloads],
] as const)(
  '%s waits for %s, and then confirms the route',
  async (_command, _name, args, backend, expoGo, answerAfter) => {
    let askedAt: number | null = null;
    await using app = await deviceAppAsync(backend, {
      expoGo,
      globals: (running) => {
        askedAt ??= Date.now();
        return answerAfter(Date.now() - askedAt) ?? routerApp()!(running);
      },
    });
    const command = args ?? COMMANDS['runtime:reload'];
    const result = await app.runAsync(...command, '--no-route-check');

    expect(JSON.parse(result.stdout), result.all).toMatchObject({ routeShown: true });
  }
);

describe.each(['local-ios', 'local-android'] as const)('an app on %s', (backend) => {
  describe.each(Object.entries(COMMANDS))('%s to a route', (command, args) => {
    it.concurrent('passes when the app shows it', async () => {
      await using app = await deviceAppAsync(backend, { globals: routerApp() });
      const result = await app.runAsync(...args, '--no-route-check');

      expect(result.exitCode, result.all).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ routeShown: true, screen: '/settings' });
    });

    it.concurrent('names the screen that the app shows instead', async () => {
      const globals = routerApp({ '/settings': '/login?next=settings' });
      await using app = await deviceAppAsync(backend, { globals });
      const result = await app.runAsync(...args, '--no-route-check');

      expect(result.exitCode, result.all).toBe(22);
      expect(JSON.parse(result.stdout)).toMatchObject({
        routeShown: false,
        screen: '/login?next=settings',
      });
      expect(result.stderr).toContain('"/login?next=settings"');

      const suggested = result.stderr.match(/"npx @expo\/agent-cli (runtime:tree [^"]+)"/)?.[1];
      const next = await app.runAsync(...suggested!.split(' '));
      expect(next.exitCode, next.all).toBe(0);
    });

    it.concurrent('does not fail an app that it cannot read', async () => {
      await using app = await deviceAppAsync(backend);
      const result = await app.runAsync(...args, '--no-route-check');

      expect(result.exitCode, result.all).toBe(0);
      const report = JSON.parse(result.stdout);
      expect(report).toMatchObject({ routeShown: null, screen: null });
      if (command === 'smoke') {
        expect(rowOf(report, 'route')).toMatchObject({
          status: 'ok',
          reason: expect.stringContaining('not confirmed'),
        });
      }
    });
  });

  it.concurrent('smoke names a redirect that comes after the route showed', async () => {
    let shownAt = Infinity;
    const globals = appWith((links) => {
      if (links.length > 0) shownAt = Math.min(shownAt, Date.now());
      const isRedirected = Date.now() - shownAt > 2_000;
      return [routerRoot({ href: isRedirected ? '/login' : links.length > 0 ? '/settings' : '/' })];
    });
    await using app = await deviceAppAsync(backend, { globals });
    const window = ['--window', '3s'];
    const result = await app.runAsync(
      ...COMMANDS.smoke.slice(0, -2),
      ...window,
      '--no-route-check'
    );

    expect(result.exitCode, result.all).toBe(22);
    const report = JSON.parse(result.stdout);
    expect(report).toMatchObject({ routeShown: false, screen: '/login' });
    expect(rowOf(report, 'route')).toMatchObject({ status: 'inconclusive' });
  });

  it.concurrent('navigate / passes on the screen that the app starts with', async () => {
    const globals = routerApp({ '/': '/login' });
    await using app = await deviceAppAsync(backend, { attached: true, globals });
    const result = await app.runAsync('navigate', '/', '--no-route-check');

    expect(result.exitCode, result.all).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ routeShown: false, screen: '/login' });
  });

  it.concurrent.each([
    ['smoke', SMOKE],
    ['runtime:reload', ['runtime:reload', '--method', 'device']],
  ])('%s does not pass an app with no view', async (command, args) => {
    const globals = appWith(() => [logBoxRoot(-1)]);
    await using app = await deviceAppAsync(backend, { attached: true, globals });
    const result = await app.runAsync(...args, ...(command === 'smoke' ? ['--no-reload'] : []));

    expect(result.exitCode, result.all).toBe(22);
    const report = JSON.parse(result.stdout);
    expect(report).toMatchObject({ routeShown: false, screen: null });
    expect(result.stderr).toContain('the app has no view on the screen');
    if (command === 'smoke') expect(rowOf(report, 'app')).toMatchObject({ status: 'inconclusive' });
  });

  it.concurrent('runtime:reload names a lost screen, and the command that opens it again', async () => {
    await using app = await deviceAppAsync(backend, {
      attached: true,
      globals: routerApp(),
    });
    await app.runAsync('navigate', '/settings', '--no-route-check');
    const reload = ['runtime:reload', '--method', 'device'];
    const result = await app.runAsync(...reload);

    expect(result.exitCode, result.all).toBe(0);
    const report = JSON.parse(result.stdout);
    expect(report).toMatchObject({ screenBefore: '/settings', screen: '/', routeShown: null });
    const [next] = report.followups;
    const back = await app.runAsync(...next.command.split(' ').slice(2), '--no-route-check');
    expect(JSON.parse(back.stdout), back.all).toMatchObject({ screen: '/settings' });
  });

  it.concurrent('runtime:reload does not suggest a path that the app has no route for', async () => {
    const gone = { href: '/gone', segments: ['+not-found'] };
    const globals = appWith((_links, bundleStart) => [
      routerRoot(bundleStart === 0 ? gone : { href: '/' }),
    ]);
    await using app = await deviceAppAsync(backend, { attached: true, globals });
    const result = await app.runAsync('runtime:reload', '--method', 'device');

    expect(result.exitCode, result.all).toBe(0);
    const report = JSON.parse(result.stdout);
    expect(report).toMatchObject({ screenBefore: '/gone', screen: '/' });
    expect(JSON.stringify(report.followups)).not.toContain('/gone');
  });
});

// @ref llp/0035-one-device-per-worktree.rfc.md §Readers. Nothing said before the reload where it runs.
it.concurrent.each([0, 1_000])(
  'runtime:reload does not pass an app with no view that attaches beside a twin after %i ms',
  async (loadMs) => {
    const globals = appWith(() => [logBoxRoot]);
    await using app = await deviceAppAsync('local-android', { twin: true, loadMs, globals });
    const result = await app.runAsync('runtime:reload', '--method', 'device');

    expect(result.exitCode, result.all).toBe(22);
    expect(JSON.parse(result.stdout)).toMatchObject({ routeShown: false, screen: null });
  }
);
