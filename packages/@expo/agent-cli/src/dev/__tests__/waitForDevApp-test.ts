import { lockInfo } from '../../devLock/__tests__/fakeLock';
import { appWaitOf, assertAppBundleAsync, type DevRun, type ReuseSession } from '../waitForDevApp';

const spawned = (run: Partial<Extract<DevRun, { kind: 'child-opens' }>> = {}): DevRun => ({
  kind: 'child-opens',
  easPlatform: null,
  boundPlatform: null,
  open: true,
  ...run,
});
const reused = (session: ReuseSession): DevRun => ({ kind: 'reused', easPlatform: 'ios', session });
const reopened: ReuseSession = { kind: 'reopened', sessionId: 'sess-1', staleTargetIds: ['old'] };

// @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization — ready includes the app.
describe(appWaitOf, () => {
  it.each([
    [
      'a start on EAS',
      true,
      spawned({ easPlatform: 'ios' }),
      { on: 'eas', platform: 'ios', byRun: true, staleTargetIds: [] },
    ],
    [
      'a local open',
      true,
      spawned({ boundPlatform: 'android' }),
      { on: 'local', platform: 'android', byRun: true, staleTargetIds: [] },
    ],
    ['a run without --wait-ready', false, spawned({ easPlatform: 'ios' }), null],
    ['--no-open', true, spawned({ boundPlatform: 'android', open: false }), null],
    ['a run with no bound device', true, spawned(), null],
    [
      'an EAS re-run that reopened its session, past the targets from before the reopen',
      true,
      reused(reopened),
      { on: 'eas', platform: 'ios', byRun: false, staleTargetIds: ['old'] },
    ],
    [
      'an EAS re-run that followed the starting child',
      true,
      reused({ kind: 'followed', sessionId: 'sess-1' }),
      { on: 'eas', platform: 'ios', byRun: true, staleTargetIds: [] },
    ],
    ['an EAS re-run without --wait-ready', false, reused(reopened), null],
    ['a re-run with no session', true, reused({ ...reopened, sessionId: null }), null],
    ['a smoke reuse', true, reused({ kind: 'none' }), null],
  ] as const)('%s', (_case, waitReady, run, expected) => {
    expect(appWaitOf(waitReady, run)).toEqual(expected);
  });
});

describe(assertAppBundleAsync, () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  // A tool that runs beside the start can write a file after the first request for the bundle.
  it.each(['ios', 'android', 'web'] as const)(
    'accepts a %s bundle that fails one time and then compiles',
    async (platform) => {
      vi.useFakeTimers();
      const bundle = `http://127.0.0.1:8081/index.bundle?platform=${platform}`;
      const statuses: number[] = [];
      vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
        if (new URL(url).pathname === '/')
          return platform === 'web'
            ? new Response(`<script src="${bundle}"></script>`)
            : Response.json({ launchAsset: { url: bundle } });
        if (init.method === 'HEAD') statuses.push(statuses.length ? 200 : 500);
        return Response.json({ message: 'Unable to resolve ./gen' }, { status: statuses.at(-1) });
      });

      const checked = assertAppBundleAsync(
        '/project',
        lockInfo(),
        { on: 'local', platform, byRun: true },
        { timeoutMs: 120_000, rerun: 'dev' }
      );
      await Promise.all([checked, vi.advanceTimersByTimeAsync(10_000)]);

      expect(statuses).toEqual([500, 200]);
    }
  );

  it('says that the page does not render when the server fails to render it', async () => {
    vi.useFakeTimers();
    const overlay = JSON.stringify({ logs: [{ message: { content: 'window is not defined' } }] });
    vi.stubGlobal(
      'fetch',
      async () =>
        new Response(`<script id="_expo-static-error">${overlay}</script>`, { status: 500 })
    );

    const checked = assertAppBundleAsync(
      '/project',
      lockInfo(),
      { on: 'local', platform: 'web', byRun: true },
      { timeoutMs: 120_000, rerun: 'dev' }
    ).catch((error) => error);
    await vi.advanceTimersByTimeAsync(10_000);

    expect(await checked).toMatchObject({
      code: 'DEV_BUNDLE_FAILED',
      message: expect.stringMatching(
        /the page \/ of this project does not render[\s\S]*window is not/
      ),
    });
  });
});
