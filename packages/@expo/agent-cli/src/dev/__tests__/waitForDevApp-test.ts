import { readDevServerLockAsync, type DevServerLockInfo } from '../../devLock';
import { lockInfo } from '../../devLock/__tests__/fakeLock';
import { openRouteAsync } from '../../navigate/openRoute';
import { scopedAppReaderAsync, type ScopedApp } from '../../runtime/scopedAppReader';
import {
  appWaitOf,
  assertAppBundleAsync,
  waitForDevAppAsync,
  type DevRun,
  type ReuseSession,
} from '../waitForDevApp';

vi.mock('../../devLock', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../devLock')>()),
  readDevServerLockAsync: vi.fn(),
}));
vi.mock('../../navigate/openRoute', () => ({ openRouteAsync: vi.fn() }));
vi.mock('../../runtime/resolveTargetSelection', () => ({ resolveScopeAsync: vi.fn() }));
vi.mock('../../runtime/scopedAppReader', () => ({ scopedAppReaderAsync: vi.fn() }));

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

describe(waitForDevAppAsync, () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  /** A wait of 8 s beside a run whose lock answers `ended` after 4 s. The app attaches after a learn step. */
  async function waitBesideOpenAsync(ended: Partial<DevServerLockInfo>) {
    vi.useFakeTimers();
    vi.stubEnv('AGENT_CLI_DEV_APP_WAIT_MS', '8000');
    vi.mocked(openRouteAsync).mockReset();
    const endsAt = Date.now() + 4000;
    vi.mocked(readDevServerLockAsync).mockImplementation(async () =>
      lockInfo({ phase: 'serving', ...(Date.now() < endsAt ? {} : ended) })
    );
    vi.mocked(scopedAppReaderAsync).mockResolvedValue({
      possibleSessionApps: () => [{ id: 'unplaced' }],
      waitAsync: async (deadline, { stillWanted = () => true } = {}) => {
        while (Date.now() < deadline) {
          if (!stillWanted()) return { kind: 'abandoned' };
          if (vi.mocked(openRouteAsync).mock.calls.length) break;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        return { kind: 'not-attached', devServerAnswered: true };
      },
    } as Partial<ScopedApp> as ScopedApp);
    const wait = waitForDevAppAsync('/project', {
      lock: lockInfo({ phase: 'serving' }),
      opened: { on: 'eas', platform: 'ios', byRun: true, staleTargetIds: [] },
      budgetMs: 8000,
      rerun: 'npx @expo/agent-cli dev --ios --eas --detach --wait-ready',
      stillWanted: () => true,
    }).catch((error) => error);
    await vi.runAllTimersAsync();
    return { error: await wait, learns: vi.mocked(openRouteAsync).mock.calls.length };
  }

  // @ref llp/0026-dev-owns-the-open.rfc.md §A failed open
  // The learn step closes the app and opens it again, so it does not run beside the open of the run.
  it('names the cause of an open that fails after the time of the learn step', async () => {
    const open = { opened: false, sessionId: 'sess-1', reason: 'the daemon refused' } as const;

    expect(
      await waitBesideOpenAsync({ app: { platform: 'ios', device: null, open } })
    ).toMatchObject({
      error: { code: 'DEV_APP_NOT_OPENED', exitCode: 20, data: { reason: open.reason } },
      learns: 0,
    });
  });

  it.each([
    ['this CLI', { app: { platform: 'ios', device: null, open: { opened: true } } }],
    ['an older CLI, whose lock has no `app`', { easPlatform: 'ios', easOpenFinished: true }],
  ] as const)('does the learn step after the open of %s', async (_case, ended) => {
    expect(await waitBesideOpenAsync(ended)).toMatchObject({ learns: 1 });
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
