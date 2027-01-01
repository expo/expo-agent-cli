// @ref llp/0005-runtime-loop-tools.rfc.md §Loading the app is not navigating it
// A development build loads this project only from the link that names the dev server. Each command
// that starts the app has to send that link first, and the route link only to the loaded app.
import { deviceAppAsync } from '../deviceAppFixture';
import { NO_ANSWER } from '../stubDevServer';

describe.each(['local-ios', 'local-android', 'cloud'] as const)(
  'a development build that is not loaded, %s',
  (backend) => {
    it('runtime:reload relaunches it with the load link, then opens the route', async () => {
      await using app = await deviceAppAsync(backend);
      const reload = ['runtime:reload', '--method', 'device', '--route', '/explore'];
      const result = await app.runAsync(...reload, '--no-route-check');

      expect(app.acts(), result.all).toEqual(['stop', app.loadLink, 'demoapp://explore']);
      expect(result.exitCode, result.all).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({
        method: 'device',
        url: 'demoapp://explore',
      });
    });

    it('navigate --no-wait-attach loads it, and names the command that opens the route', async () => {
      await using app = await deviceAppAsync(backend);
      const navigate = ['navigate', '/explore', '--no-route-check'];
      const result = await app.runAsync(...navigate, '--no-wait-attach');

      expect(app.acts(), result.all).toEqual([app.loadLink]);
      expect(result.exitCode, result.all).toBe(22);
      expect(JSON.parse(result.stdout)).toMatchObject({ routeSent: false, attached: null });
      expect(result.stderr).toContain('/explore was not opened');

      const suggested = result.stderr.match(/How: run "npx @expo\/agent-cli ([^"]+)"/)?.[1];
      const next = await app.runAsync(...suggested!.split(' '));
      expect(next.exitCode, next.all).toBe(0);
      expect(app.acts(), next.all).toEqual([app.loadLink, 'demoapp://explore']);
    });

    it.each([
      {
        name: 'opens its --route',
        flags: ['--route', '/explore', '--no-route-check'],
        route: true,
      },
      { name: 'stays on the first screen with no --route', flags: [], route: false },
    ])('smoke loads it, and $name', async ({ flags, route }) => {
      await using app = await deviceAppAsync(backend);
      const smoke = ['smoke', '--no-start', '--no-screenshot', '--window', '100ms'];
      const result = await app.runAsync(...smoke, ...flags);

      expect(app.acts(), result.all).toEqual(
        route ? [app.loadLink, 'demoapp://explore'] : [app.loadLink]
      );
      expect(result.exitCode, result.all).toBe(0);
    });

    it('navigate / --no-wait-attach loads it, which opens the first screen', async () => {
      await using app = await deviceAppAsync(backend);
      const result = await app.runAsync('navigate', '/', '--no-wait-attach', '--no-route-check');

      expect(app.acts(), result.all).toEqual([app.loadLink]);
      expect(result.exitCode, result.all).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ routeSent: true, attached: null });
    });
  }
);

it('navigate does not stop an Android app that loads inside --attach-timeout', async () => {
  await using app = await deviceAppAsync('local-android', { loadMs: 3200 });
  const result = await app.runAsync('navigate', '/', '--attach-timeout', '4s');

  expect(app.acts(), result.all).toEqual([app.loadLink, 'demoapp://']);
  expect(result.exitCode, result.all).toBe(0);
});

describe('an attached app that ran no bundle', () => {
  const navigate = ['navigate', '/explore', '--attach-timeout', '1s', '--no-route-check'];
  const empty = { attached: true, globals: () => ({}) };

  it.concurrent('gets the load link, and a device that can reach the dev server', async () => {
    await using app = await deviceAppAsync('local-android', empty);
    const result = await app.runAsync(...navigate);

    expect(app.acts(), result.all).toEqual([app.loadLink]);
    expect(app.reversedPorts(), result.all).toContain(`tcp:${app.port}`);
    expect(JSON.parse(result.stdout)).toMatchObject({ reversedPort: Number(app.port) });
    expect(result.exitCode, result.all).toBe(22);
  });

  // On an EAS session the first wait ends early, to look for a dialog. The second one goes on from it.
  it.concurrent('gets no load link when its bundle runs in the second wait', async () => {
    let askedAt: number | null = null;
    const globals = () => {
      askedAt ??= Date.now();
      const ms = Date.now() - askedAt;
      return ms < 3_000 ? {} : ms < 5_500 ? NO_ANSWER : { __r() {} };
    };
    await using app = await deviceAppAsync('cloud', { attached: true, globals });
    const wait = ['--attach-timeout', '8s', '--no-route-check'];
    const result = await app.runAsync('navigate', '/explore', ...wait);

    expect(app.acts(), result.all).toEqual([app.exploreLink]);
    expect(JSON.parse(result.stdout), result.all).toMatchObject({ appLoaded: true });
  });

  it.concurrent('gets no load link that its session cannot reach', async () => {
    await using app = await deviceAppAsync('cloud', { ...empty, tunnel: false });
    const result = await app.runAsync(...navigate);

    expect(app.acts(), result.all).toEqual([]);
    expect(result.exitCode, result.all).toBe(1);
    expect(JSON.parse(result.stdout).error.code).toBe('CLOUD_SIMULATOR_UNREACHABLE_DEV_SERVER');
  });
});

it.concurrent('runtime:reload does not stop an app again that is slow to attach', async () => {
  await using app = await deviceAppAsync('local-android', { attaches: false });
  const reload = ['runtime:reload', '--method', 'device', '--route', '/explore'];
  const result = await app.runAsync(...reload, '--timeout', '8s', '--no-route-check');

  expect(app.acts(), result.all).toEqual(['stop', app.loadLink]);
  expect(result.exitCode, result.all).toBe(22);
  expect(result.stderr).toContain('no android app registered a debugger target');
});

// Expo Go for Android opens its link one time, so the link that starts it has to name the route.
it.concurrent('runtime:reload starts Expo Go for Android on the route', async () => {
  await using app = await deviceAppAsync('local-android', { expoGo: true, attaches: false });
  const reload = ['runtime:reload', '--method', 'device', '--route', '/explore'];
  const result = await app.runAsync(...reload, '--timeout', '4s', '--no-route-check');

  expect(app.acts().slice(0, 2), result.all).toEqual(['stop', app.exploreLink]);
});

// Expo Go for iOS on an EAS session runs the project and never gets on the target list. Its route link
// names the dev server, so that link is also safe for an app that is still not loaded.
describe.each(['local-ios', 'cloud'] as const)('an app that never attaches, %s', (backend) => {
  it.each([
    {
      name: 'navigate',
      args: ['navigate', '/explore', '--attach-timeout', '2s'],
      exitCode: 22,
      report: { routeSent: true, attached: false },
    },
    {
      name: 'runtime:reload',
      args: ['runtime:reload', '--method', 'device', '--route', '/explore', '--timeout', '8s'],
      exitCode: 0,
      report: { reloaded: true, appsConnected: 0 },
    },
  ])('$name opens the route in Expo Go', async ({ args, exitCode, report }) => {
    await using app = await deviceAppAsync(backend, { expoGo: true, attaches: false });
    const result = await app.runAsync(...args, '--no-route-check');

    expect(app.acts().slice(-2), result.all).toEqual([app.loadLink, app.exploreLink]);
    expect(result.exitCode, result.all).toBe(exitCode);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ...report,
      url: app.exploreLink,
      routeShown: null,
      routeShownReason: 'no app is connected to the dev server',
    });
  });

  it('a development build gets no route link, because the dev launcher loses the route', async () => {
    await using app = await deviceAppAsync(backend, { attaches: false });
    const navigate = ['navigate', '/explore', '--attach-timeout', '2s', '--no-route-check'];
    const result = await app.runAsync(...navigate);

    expect(app.acts(), result.all).toEqual([app.loadLink]);
    expect(result.exitCode, result.all).toBe(22);
    expect(JSON.parse(result.stdout)).toMatchObject({ routeSent: false, attached: false });
  });
});

it.each([
  ['navigate', '/explore', '--no-route-check'],
  ['runtime:reload', '--method', 'device'],
])(
  '%s refuses a session that cannot reach the dev server, and leaves its app alone',
  async (...args) => {
    await using app = await deviceAppAsync('cloud', { tunnel: false });
    const result = await app.runAsync(...args);

    expect(app.acts(), result.all).toEqual([]);
    expect(result.exitCode, result.all).toBe(1);
    expect(JSON.parse(result.stdout).error.code).toBe('CLOUD_SIMULATOR_UNREACHABLE_DEV_SERVER');
  }
);
