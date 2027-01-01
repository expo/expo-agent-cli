import { spawn } from 'child_process';
import fs from 'fs';
import { vol } from 'memfs';
import {
  bindingFor,
  seedIosBinding,
  writeBinding,
} from '../../../deviceBinding/__tests__/fakeTools';
import { bindingPathFor } from '../../../deviceBinding/registry';
import path from 'path';

import { detachedLogPath } from '../../../dev/logFile';
import { readDevServerLockAsync, readLastLoggedDevServerPort } from '../../../devLock';
import { EXIT_OK, EXIT_OUTCOME_FAILED, EXIT_OUTCOME_TIMEOUT } from '../../../exitCodes';
import { resetPackageRunnerCache } from '../../../utils/packageRunner';
import { connectMessageSocketAsync, type MessageSocketPeers } from '../../messageSocket';
import { reloadAsync, type ReloadResultJson } from '../reloadAsync';
import { explainReloadFailure } from '../report';
import { reloadOverDevServerAsync } from '../rungOne';
import type { ReloadOptions } from '../resolveOptions';
import { controllerRefusal } from '../../../device/__tests__/controllerRefusal';
import { unwrapGuardedExec } from '../../../device/cloudCommand';
import { automationConnectUrl, expoGoConnectUrl } from '../../../navigate/connectUrl';
import { lockInfo } from '../../../devLock/__tests__/fakeLock';
import { mockPlatform } from '../../../utils/__tests__/mockPlatform';
import { printed } from '../../../utils/__tests__/printed';
import {
  answerNoLocalDevices,
  mockSpawnQueue,
  type SpawnAnswer,
  type SpawnCall,
} from '../../../utils/__tests__/fakeSpawn';
import { mockDevServer } from '../../__tests__/fakeDevServer';
import { serveInspectorApp } from '../../__tests__/fakeInspectorApp';

vi.mock('ws', async (importOriginal) => {
  const actual = await importOriginal<typeof import('ws')>();
  return { ...actual, WebSocket: vi.fn() };
});

vi.mock('../../../devLock', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../devLock')>()),
  readDevServerLockAsync: vi.fn(async () => null),
  readLastLoggedDevServerPort: vi.fn(() => null),
}));
vi.mock('../../messageSocket', async () => ({
  ...(await vi.importActual('../../messageSocket')),
  connectMessageSocketAsync: vi.fn(),
}));

const projectRoot = '/project';
const RUNNER_DIR = (process.env.PATH ?? '/usr/bin').split(path.delimiter)[0]!;
const NPX_FILES = {
  [path.join(RUNNER_DIR, 'npx')]: '#!/bin/sh\n',
  [path.join(RUNNER_DIR, 'npx.cmd')]: '#!/bin/sh\n',
};

const EXPO_GO_TARGET = {
  id: 'device-1',
  appId: 'host.exp.Exponent',
  deviceName: 'iPhone 17',
  webSocketDebuggerUrl: 'ws://127.0.0.1:8081/inspector/debug?device=device&page=1',
  reactNative: { capabilities: { nativePageReloads: true } },
};

/**
 * The same app after it has reloaded: a new page id under the same device.
 *
 * Metro's page ids come from a counter it does not rewind, so a runtime that registered again is a
 * new id [observed — 2026-08-23, live on port 8190: `8a9d…-1` -> `8a9d…-2`, 761 ms after the
 * broadcast]. That is what proves the app is back, and the old id staying listed for the first half
 * second is what made a plain "any target" wait report success for an app that had gone (F45).
 */
const RELOADED_EXPO_GO_TARGET = {
  ...EXPO_GO_TARGET,
  id: 'device-2',
  webSocketDebuggerUrl: 'ws://127.0.0.1:8081/inspector/debug?device=device&page=2',
};

/**
 * A stand-in for the dev server's command socket that answers `getpeers` from a script.
 *
 * One entry per read, so a test says what the peers look like before the broadcast and after it —
 * which is the whole of what the dev-server reload is judged on.
 */
function fakeSocket(reads: (MessageSocketPeers | null)[], onBroadcast?: () => void) {
  const sent: string[] = [];
  let call = 0;
  return {
    sent,
    socket: {
      getPeersAsync: vi.fn(async () => reads[Math.min(call++, reads.length - 1)] ?? null),
      broadcastReload: vi.fn(() => {
        sent.push('reload');
        onBroadcast?.();
      }),
      close: vi.fn(),
    } as any,
  };
}

function mockConnect(socket: any) {
  vi.mocked(connectMessageSocketAsync).mockResolvedValue(socket);
}

/**
 * A dev server whose app reloads when it is told to: the page id changes on the broadcast.
 *
 * This is what a real app does [observed — 2026-08-23, live], and building it into the default
 * fixture is deliberate: a test whose target id never changes is a test of an app that never
 * reloaded, and every "reloaded: true" assertion below would pass for one.
 */
function mockReloadingDevServer() {
  const server = mockDevServer([EXPO_GO_TARGET]);
  return fakeSocket([{ 'socket#1': 'role=ios' }, { 'socket#4': 'role=ios' }], () =>
    server.listing([RELOADED_EXPO_GO_TARGET])
  );
}

/**
 * Answer the spawns in turn, and run `effect` as the `at`th queued spawn is answered (the third by
 * default): the relaunched app registers a runtime, or a line reaches the bundler log, as the
 * command's own spawn lands. A spawn that `byCommand` answers takes no entry and does not count.
 */
function mockSpawnQueueThen(
  answers: SpawnAnswer[],
  effect: () => void,
  {
    at = 2,
    byCommand,
  }: { at?: number; byCommand?: (call: SpawnCall) => SpawnAnswer | undefined } = {}
) {
  let queued = 0;
  mockSpawnQueue(answers, {
    byCommand: (call) => {
      const answer = byCommand?.(call);
      if (!answer && queued++ === at) effect();
      return answer;
    },
  });
}

const BOOTED_SIMULATOR = JSON.stringify({
  devices: {
    'com.apple.CoreSimulator.SimRuntime.iOS-26-0': [
      { udid: 'IOS-1', name: 'iPhone 17', state: 'Booted' },
    ],
  },
});

function options(overrides: Partial<ReloadOptions> = {}): ReloadOptions {
  return {
    route: null,
    method: 'auto',
    cloud: false,
    devServerUrl: 'http://127.0.0.1:8081',
    timeoutMs: 2000,
    json: false,
    followups: false,
    routeCheck: true,
    bundleCheck: true,
    ...overrides,
  };
}

function writeProject(files: Record<string, string> = {}) {
  vol.fromJSON({
    [`${projectRoot}/package.json`]: JSON.stringify({ name: 'demo', dependencies: {} }),
    [`${projectRoot}/app.json`]: JSON.stringify({ expo: { slug: 'demo', scheme: 'demoapp' } }),
    ...files,
  });
}

let originalFetch: typeof fetch | undefined;

beforeEach(() => {
  originalFetch = globalThis.fetch;
  vi.mocked(readDevServerLockAsync).mockResolvedValue(null);
  vi.mocked(readLastLoggedDevServerPort).mockReturnValue(null);
  mockPlatform('darwin');
  seedIosBinding(projectRoot, 'IOS-1');
  serveInspectorApp();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  if (originalFetch) {
    globalThis.fetch = originalFetch;
  }
  vol.reset();
});

describe(reloadOverDevServerAsync, () => {
  // The property the whole method rests on: the dev server's socket ids come from a counter it
  // never rewinds, so an id that changed is the app's connection having been replaced.
  it(`should report a reload when the app's connection was replaced`, async () => {
    const { socket, sent } = fakeSocket([{ 'socket#7': 'role=ios' }, { 'socket#10': 'role=ios' }]);

    await expect(
      reloadOverDevServerAsync('http://127.0.0.1:8081', { connect: async () => socket })
    ).resolves.toMatchObject({ method: 'dev-server', ok: true });
    expect(sent).toEqual(['reload']);
    expect(socket.close).toHaveBeenCalled();
  });

  it(`should report no reload when nothing reconnected`, async () => {
    const { socket } = fakeSocket([{ 'socket#7': 'role=ios' }]);

    await expect(
      reloadOverDevServerAsync('http://127.0.0.1:8081', {
        connect: async () => socket,
        churnTimeoutMs: 50,
      })
    ).resolves.toMatchObject({ ok: false, reason: expect.stringContaining('did not act on it') });
  });

  // Silence on the command socket means the dev server does not speak this protocol version, and
  // a broadcast sent into it would be dropped without an error. Reporting a reload there would be
  // the exact false green this command exists to remove.
  it(`should not broadcast into a dev server that did not answer`, async () => {
    const { socket, sent } = fakeSocket([null]);

    await expect(
      reloadOverDevServerAsync('http://127.0.0.1:8081', { connect: async () => socket })
    ).resolves.toMatchObject({
      ok: false,
      reason: expect.stringContaining('protocol version'),
    });
    expect(sent).toEqual([]);
  });

  it(`should say so when no app is connected to reload`, async () => {
    const { socket, sent } = fakeSocket([{}]);

    await expect(
      reloadOverDevServerAsync('http://127.0.0.1:8081', { connect: async () => socket })
    ).resolves.toMatchObject({ ok: false, reason: expect.stringContaining('no app is connected') });
    expect(sent).toEqual([]);
  });

  it(`should report a command socket it could not open`, async () => {
    await expect(
      reloadOverDevServerAsync('http://127.0.0.1:8081', {
        connect: async () => {
          throw new Error('connect ECONNREFUSED');
        },
      })
    ).resolves.toMatchObject({ ok: false, reason: expect.stringContaining('ECONNREFUSED') });
  });
});

describe(reloadAsync, () => {
  it(`should reload over the dev server and exit 0`, async () => {
    writeProject();
    mockConnect(mockReloadingDevServer().socket);

    await expect(reloadAsync(projectRoot, options({ json: true }))).resolves.toBe(EXIT_OK);
    const report = JSON.parse(printed());
    expect(report).toMatchObject({
      reloaded: true,
      method: 'dev-server',
      verifiedBy: 'message-socket-peers',
      appsConnected: 1,
      appsReconnected: 1,
      route: null,
      url: null,
    });
    // Nothing was asked of a device: that is the point of the dev-server method.
    expect(spawn).not.toHaveBeenCalled();
  });

  // @ref llp/0010-agent-conventions.rfc.md §Other gates, in brief — friction run 4, F38.
  // A reload makes the app fetch the served bundle again. When that bundle does not compile the
  // app is put back on the same red screen, and the old command reported `Reloaded yes` for it.
  it(`should refuse to reload onto an entry bundle that does not compile`, async () => {
    writeProject();
    mockDevServer([EXPO_GO_TARGET], { bundle: 'broken' });
    const { socket, sent } = fakeSocket([{ 'socket#1': 'role=ios' }]);
    mockConnect(socket);

    await expect(reloadAsync(projectRoot, options({ json: true }))).resolves.toBe(
      EXIT_OUTCOME_FAILED
    );
    expect(JSON.parse(printed())).toMatchObject({
      reloaded: false,
      method: null,
      // The count the dev server gave before the refusal, not a flat 0: nothing was waited on, so
      // reporting 0 would be inventing "no app is connected" out of a step that never ran.
      appsConnected: 1,
      appsReconnected: 0,
      bundle: {
        checked: true,
        ok: false,
        error: { type: 'TransformError', filename: 'src/app/notes.tsx', lineNumber: 76 },
      },
    });
    // The gate is before the broadcast, not after it: nothing was reloaded and no device was asked.
    expect(sent).toEqual([]);
    expect(spawn).not.toHaveBeenCalled();
  });

  // @ref llp/0010-agent-conventions.rfc.md §Other gates, in brief — friction run 5, F48-6. "0
  // reconnected after the reload" describes an app that failed to come back from a reload that
  // never happened, which is a worse reading of the refusal than no line at all.
  it(`should not count reconnections against a reload that never happened`, async () => {
    writeProject();
    mockDevServer([EXPO_GO_TARGET], { bundle: 'broken' });
    mockConnect(fakeSocket([{ 'socket#1': 'role=ios' }]).socket);

    await reloadAsync(projectRoot, options());

    expect(printed()).toContain('Apps connected 1');
    expect(printed()).toContain('no reload happened');
    expect(printed()).not.toContain('reconnected after the reload');
  });

  it(`should still count reconnections for a reload that did happen`, async () => {
    writeProject();
    const server = mockDevServer([EXPO_GO_TARGET]);
    mockConnect(
      fakeSocket([{ 'socket#1': 'role=ios' }, { 'socket#4': 'role=ios' }], () =>
        server.listing([RELOADED_EXPO_GO_TARGET])
      ).socket
    );

    await expect(reloadAsync(projectRoot, options())).resolves.toBe(EXIT_OK);
    expect(printed()).toContain('1 reconnected after the reload');
  });

  it(`should name the bundle in the failure, not the app`, async () => {
    writeProject();
    mockDevServer([EXPO_GO_TARGET], { bundle: 'broken' });
    mockConnect(fakeSocket([{ 'socket#1': 'role=ios' }]).socket);

    await reloadAsync(projectRoot, options());

    const printedError = printed(console.error);
    expect(printedError).toContain('does not compile');
    expect(printedError).toContain('src/app/notes.tsx:76');
  });

  // @ref llp/0010-agent-conventions.rfc.md §Exit codes — friction run 5,
  // F48-7. A checked run prints `Bundle compiles · for ios`, so the *absence* of the line was the
  // only signal that a gate had been skipped — and a reader cannot notice a line that is not there.
  it(`should name --no-bundle-check in a Bundle line rather than printing none`, async () => {
    writeProject();
    const server = mockDevServer([EXPO_GO_TARGET], { bundle: 'broken' });
    mockConnect(
      fakeSocket([{ 'socket#1': 'role=ios' }, { 'socket#4': 'role=ios' }], () =>
        server.listing([RELOADED_EXPO_GO_TARGET])
      ).socket
    );

    await reloadAsync(projectRoot, options({ bundleCheck: false }));

    expect(printed()).toContain('Bundle');
    expect(printed()).toContain('skipped (--no-bundle-check)');
  });

  // The other way of having no answer keeps the plainer wording: there is no flag to blame when a
  // dev server simply said nothing this CLI understands.
  it(`should say not checked, with the reason, when the check could not decide`, async () => {
    writeProject();
    const server = mockDevServer([EXPO_GO_TARGET], { bundle: 'no-manifest' });
    mockConnect(
      fakeSocket([{ 'socket#1': 'role=ios' }, { 'socket#4': 'role=ios' }], () =>
        server.listing([RELOADED_EXPO_GO_TARGET])
      ).socket
    );

    await reloadAsync(projectRoot, options());

    expect(printed()).toContain('not checked');
    expect(printed()).not.toContain('--no-bundle-check');
  });

  it(`should reload anyway with --no-bundle-check`, async () => {
    writeProject();
    const server = mockDevServer([EXPO_GO_TARGET], { bundle: 'broken' });
    mockConnect(
      fakeSocket([{ 'socket#1': 'role=ios' }, { 'socket#4': 'role=ios' }], () =>
        server.listing([RELOADED_EXPO_GO_TARGET])
      ).socket
    );

    await expect(
      reloadAsync(projectRoot, options({ json: true, bundleCheck: false }))
    ).resolves.toBe(EXIT_OK);
    expect(JSON.parse(printed()).bundle).toMatchObject({ checked: false, ok: null });
  });

  // The same fail-open rule the check follows for `dev:wait`: a dev server that answered nothing
  // this CLI understands has not shown the project to be broken, and refusing there would stop a
  // reload that would have worked.
  it(`should reload when the dev server says nothing about the entry bundle`, async () => {
    writeProject();
    const server = mockDevServer([EXPO_GO_TARGET], { bundle: 'no-manifest' });
    mockConnect(
      fakeSocket([{ 'socket#1': 'role=ios' }, { 'socket#4': 'role=ios' }], () =>
        server.listing([RELOADED_EXPO_GO_TARGET])
      ).socket
    );

    await expect(reloadAsync(projectRoot, options({ json: true }))).resolves.toBe(EXIT_OK);
    expect(JSON.parse(printed()).bundle).toMatchObject({ checked: false, ok: null });
  });

  // @ref llp/0005-runtime-loop-tools.rfc.md §What proves a reload — friction run 4, F45.
  // The false success this hold exists to make impossible: peers churn, so the broadcast was acted
  // on, and the app then quits instead of coming back. The old design read the target list once,
  // caught the runtime that was on its way out, and reported `appsConnected: 1`.
  it(`should exit 22 when only the pre-reload target is still listed`, async () => {
    writeProject();
    // The listing never changes: the app that was there before is the app that is there after.
    mockDevServer([EXPO_GO_TARGET]);
    mockConnect(fakeSocket([{ 'socket#1': 'role=ios' }, { 'socket#4': 'role=ios' }]).socket);

    await expect(reloadAsync(projectRoot, options({ timeoutMs: 300, json: true }))).resolves.toBe(
      EXIT_OUTCOME_TIMEOUT
    );
    expect(JSON.parse(printed())).toMatchObject({
      reloaded: true,
      appsConnected: 1,
      appsReconnected: 0,
    });
    expect(printed(console.error)).toContain('the same debugger target');
  });

  // F39: the app is mid-reload when the wait starts, so the first read answers with the runtime
  // that is being replaced. Waiting for the *new* id is what makes the next `runtime:errors` find
  // a target instead of failing with "No target found".
  it(`should keep waiting while the old target is served, and pass when the new one registers`, async () => {
    writeProject();
    const server = mockDevServer([EXPO_GO_TARGET]);
    mockConnect(
      fakeSocket([{ 'socket#1': 'role=ios' }, { 'socket#4': 'role=ios' }], () => {
        setTimeout(() => server.listing([RELOADED_EXPO_GO_TARGET]), 120);
      }).socket
    );

    await expect(reloadAsync(projectRoot, options({ timeoutMs: 4000, json: true }))).resolves.toBe(
      EXIT_OK
    );
    expect(JSON.parse(printed())).toMatchObject({ appsConnected: 1, appsReconnected: 1 });
  });

  // The fallback the friction run had to run by hand: stop the app, then deep-link it back. Its
  // trigger is **no app on either list** — a peer list that is empty while `/json/list` names an
  // app is a different case, and force-stopping there is what K2 stopped this command doing.
  it(`should fall back to the device when no app is connected at all`, async () => {
    writeProject();
    const server = mockDevServer([]);
    mockConnect(fakeSocket([{}]).socket);
    // The relaunched app registers a runtime of its own, which is what the hold waits for.
    mockSpawnQueueThen(
      [
        { stdout: BOOTED_SIMULATOR }, // simctl list devices booted
        { stdout: '' }, // simctl terminate
        { stdout: BOOTED_SIMULATOR }, // simctl list devices booted, for the deep link
        { stdout: '' }, // simctl openurl
      ],
      () => server.listing([RELOADED_EXPO_GO_TARGET])
    );

    await expect(reloadAsync(projectRoot, options({ json: true }))).resolves.toBe(EXIT_OK);
    const report = JSON.parse(printed());
    expect(report).toMatchObject({
      reloaded: true,
      method: 'device',
      verifiedBy: 'app-relaunch',
      platform: 'ios',
      deviceId: 'IOS-1',
    });
    expect(report.attempts).toEqual([
      {
        method: 'dev-server',
        ok: false,
        reason: expect.stringContaining('no app is connected'),
        leftAppStopped: null,
      },
      {
        method: 'device',
        ok: true,
        reason: expect.stringContaining('simctl terminate'),
        // The relaunch worked, so nothing was left stopped.
        leftAppStopped: null,
      },
    ]);
  });

  it(`should stay on the dev server when --method dev-server pins it`, async () => {
    writeProject();
    mockDevServer([EXPO_GO_TARGET]);
    mockConnect(fakeSocket([{}]).socket);

    await expect(
      reloadAsync(projectRoot, options({ json: true, method: 'dev-server' }))
    ).resolves.toBe(EXIT_OUTCOME_FAILED);
    expect(JSON.parse(printed()).attempts).toHaveLength(1);
    expect(spawn).not.toHaveBeenCalled();
  });

  it(`should never open the command socket with --method device`, async () => {
    writeProject();
    const server = mockDevServer([EXPO_GO_TARGET]);
    mockSpawnQueueThen(
      [{ stdout: BOOTED_SIMULATOR }, { stdout: '' }, { stdout: BOOTED_SIMULATOR }, { stdout: '' }],
      () => server.listing([RELOADED_EXPO_GO_TARGET])
    );

    await expect(reloadAsync(projectRoot, options({ method: 'device' }))).resolves.toBe(EXIT_OK);
    expect(connectMessageSocketAsync).not.toHaveBeenCalled();
  });

  // @ref llp/0010-agent-conventions.rfc.md §Exit codes. A reload nothing acted on is `20`: the
  // tool worked and the operation failed.
  it(`should exit 20 when no method reloaded the app`, async () => {
    writeProject();
    mockDevServer([]);
    mockConnect(fakeSocket([{}]).socket);
    mockSpawnQueue([{ stdout: '{"devices":{}}' }]);

    await expect(reloadAsync(projectRoot, options())).resolves.toBe(EXIT_OUTCOME_FAILED);
  });

  // ...and a reload that happened, with an app that has not come back yet, is `22`: nothing is
  // known to be wrong, so the answer is "look again" rather than "it failed".
  it(`should exit 22 when the app reloaded but had not reconnected`, async () => {
    writeProject();
    mockConnect(fakeSocket([{ 'socket#1': 'role=ios' }, { 'socket#4': 'role=ios' }]).socket);
    let listCalls = 0;
    globalThis.fetch = (async () => ({
      ok: true,
      // Attached while the reload is decided on, gone by the time the wait reads it.
      json: async () => (listCalls++ === 0 ? [EXPO_GO_TARGET] : []),
    })) as unknown as typeof fetch;

    await expect(reloadAsync(projectRoot, options({ timeoutMs: 300, json: true }))).resolves.toBe(
      EXIT_OUTCOME_TIMEOUT
    );
    expect(JSON.parse(printed())).toMatchObject({ reloaded: true, appsConnected: 0 });
  });

  // @ref llp/0005-runtime-loop-tools.rfc.md §What proves a reload
  // — F97, the second live-cloud run.
  //
  // The socket held a client, the frame went out, and the peer list did not move inside the churn
  // window. That is one fact — the *proof* is missing — and the run used to read it as a second:
  // that no mechanism ran at all. So it exited `20` with `method: null`, and skipped the two
  // observations that exist for exactly this state: nothing watched the dev server's output, because
  // "no mechanism ran, so there was nothing to watch for" [observed — live cloud, 2026-08-27:
  // `commandSocketClients: 1`, the broadcast sent, exit 20 in 8.9 s of a 180 s budget].
  //
  // A delivered frame is a mechanism. What it is not is a reload, and `verifiedBy` stays null until
  // something is observed — which is `22`, not `20`.
  it(`treats a broadcast that reached a client as a mechanism, and looks for the proof`, async () => {
    writeProject();
    // A client, throughout: the same peer id before and after, so the churn window closes empty.
    mockConnect(fakeSocket([{ 'socket#1': 'role=ios' }]).socket);
    mockDevServer([EXPO_GO_TARGET]);

    await expect(reloadAsync(projectRoot, options({ timeoutMs: 300, json: true }))).resolves.toBe(
      EXIT_OUTCOME_TIMEOUT
    );
    const report = JSON.parse(printed());
    expect(report.method).toBe('dev-server');
    // Never a proof off a frame that was accepted by a socket: F95's rule, unchanged.
    expect(report.verifiedBy).toBeNull();
    expect(report.reloaded).toBe(false);
    // And the observations ran, which is the whole point — this said "no mechanism ran, so there
    // was nothing to watch for" while a reload may well have been in flight.
    expect(report.bundlesAfterReload.observed).toBe(false);
    expect(report.bundlesAfterReload.reason).not.toContain('no mechanism ran');
  });

  // @ref llp/0005-runtime-loop-tools.rfc.md §How it reloads — F99, the second live-cloud run.
  //
  // The evidence that settled it, in one pair of runs. `runtime:reload --eas` found one client on
  // the command socket, broadcast to it, and nothing happened for the whole 180 s budget: no fresh
  // debugger target, no bundle. The **next** command, seconds later, found **zero** clients — so the
  // broadcast had taken the client away without reloading the app — climbed to the relaunch, and
  // exited 0 with `iOS Bundled 42ms` in 18.5 s [observed — live cloud, 2026-08-27, artifacts 005 and
  // 006 of `live-cloud-2026-08-27T19-17-35-037Z`].
  //
  // So `auto` reaching rung 1 and stopping there made the command fail on a state its own second rung
  // handled. llp/0005 already said the ladder "spends [the app's state] when nothing cheaper can
  // reach the app"; a frame that was delivered and produced no churn inside its window *is* nothing
  // cheaper reaching the app. `--method dev-server` still pins rung 1 and never climbs.
  it(`climbs to the relaunch when the broadcast was delivered and proved nothing`, async () => {
    writeProject();
    // One client, and the same one afterwards: delivered, and no churn.
    mockConnect(fakeSocket([{ 'socket#1': 'role=ios' }]).socket);
    const server = mockDevServer([EXPO_GO_TARGET]);
    mockSpawnQueueThen(
      [{ stdout: BOOTED_SIMULATOR }, { stdout: '' }, { stdout: BOOTED_SIMULATOR }, { stdout: '' }],
      () => server.listing([RELOADED_EXPO_GO_TARGET])
    );

    await expect(reloadAsync(projectRoot, options({ json: true }))).resolves.toBe(EXIT_OK);
    const report: ReloadResultJson = JSON.parse(printed());
    expect(report.method).toBe('device');
    expect(report.reloaded).toBe(true);
    // Both rungs are in the payload, in the order they were taken, and the first says why the second
    // was needed.
    expect(report.attempts.map((attempt) => attempt.method)).toEqual(['dev-server', 'device']);
    expect(report.attempts[0]!.reason).toContain('did not act on it');
    // And the cost is on the attempt that spent it, never silent — with the reason the rung was
    // actually reached for. The first live run of this climb printed "no client was registered on
    // the dev server's command socket" over a payload whose own `commandSocketClients` was 1, which
    // is a report arguing with itself.
    expect(report.attempts[1]!.reason).toContain("costs the app's JavaScript state");
    expect(report.attempts[1]!.reason).toContain('nothing was seen to come of it');
    expect(report.attempts[1]!.reason).not.toContain('no client was registered');
    expect(report.commandSocketClients).toBe(1);
  });

  // The other half: a pinned rung is still a pinned rung. A caller who asked for the broadcast and
  // nothing else must not have their app's state spent by a fallback they excluded.
  it(`never climbs past a rung the caller pinned`, async () => {
    writeProject();
    mockConnect(fakeSocket([{ 'socket#1': 'role=ios' }]).socket);
    mockDevServer([EXPO_GO_TARGET]);
    mockSpawnQueue([{ stdout: BOOTED_SIMULATOR }]);

    await reloadAsync(projectRoot, options({ method: 'dev-server', json: true, timeoutMs: 300 }));
    const report: ReloadResultJson = JSON.parse(printed());
    expect(report.attempts.map((attempt) => attempt.method)).toEqual(['dev-server']);
    expect(report.method).toBe('dev-server');
    expect(report.verifiedBy).toBeNull();
  });

  it(`should refuse to reload onto a dev server that is not there`, async () => {
    writeProject();
    mockDevServer(null);

    const error = await reloadAsync(projectRoot, options()).catch((e) => e);
    expect(error.code).toBe('NO_DEV_SERVER');
  });

  it.each<{ name: string; link: SpawnAnswer; exitCode: number; url: string | null }>([
    {
      name: 'opens the route once the app is back',
      link: { stdout: '' },
      exitCode: EXIT_OK,
      // The app that came back is Expo Go, so the link is the one that Expo Go takes.
      url: 'exp://127.0.0.1:8081/--/notes',
    },
    {
      name: 'reports a reload whose route the device refused, and does not call it a success',
      link: { exitCode: 194, stderr: 'Simulator device failed to open the URL' },
      exitCode: EXIT_OUTCOME_TIMEOUT,
      url: null,
    },
  ])('$name', async ({ link, exitCode, url }) => {
    writeProject({
      [`${projectRoot}/package.json`]: JSON.stringify({
        name: 'demo',
        main: 'expo-router/entry',
        dependencies: { 'expo-router': '*' },
      }),
      [`${projectRoot}/app.json`]: JSON.stringify({
        expo: { slug: 'demo', scheme: 'demoapp', plugins: ['expo-router'] },
      }),
      [`${projectRoot}/app/index.tsx`]: '',
      [`${projectRoot}/app/notes.tsx`]: '',
    });
    mockConnect(mockReloadingDevServer().socket);
    mockSpawnQueue([{ stdout: BOOTED_SIMULATOR }, link]);

    await expect(reloadAsync(projectRoot, options({ route: '/notes', json: true }))).resolves.toBe(
      exitCode
    );
    expect(JSON.parse(printed())).toMatchObject({
      reloaded: true,
      route: '/notes',
      url,
      routeCheck: { checked: true, ok: true, matched: '/notes' },
    });
    const stderr = vi.mocked(console.error).mock.calls.flat().join('\n');
    expect(stderr.includes('The app was reloaded, and /notes was not opened.')).toBe(url == null);
  });

  // @ref llp/0005-runtime-loop-tools.rfc.md §Verifying the route — a reload that lands on the
  // "Unmatched Route" screen has replaced one wrong screen with another.
  it(`should open Expo Go after the device reload when the dev server started with --go`, async () => {
    writeProject({
      [`${projectRoot}/package.json`]: JSON.stringify({
        name: 'demo',
        dependencies: { 'expo-dev-client': '*' },
      }),
      [`${projectRoot}/node_modules/expo-dev-client/package.json`]: '{}',
    });
    vi.mocked(readDevServerLockAsync).mockResolvedValue(lockInfo({ projectRoot, expoGo: true }));
    const server = mockDevServer([]);
    mockConnect(fakeSocket([{}]).socket);
    mockSpawnQueueThen(
      [{ stdout: BOOTED_SIMULATOR }, { stdout: '' }, { stdout: BOOTED_SIMULATOR }, { stdout: '' }],
      () => server.listing([RELOADED_EXPO_GO_TARGET])
    );

    await reloadAsync(projectRoot, options({ json: true }));

    const opened = vi
      .mocked(spawn)
      .mock.calls.map(([, args]) => args)
      .find((args) => args.includes('openurl'));
    expect(opened?.at(-1)).toMatch(/^exp:\/\//);
  });

  it(`should refuse a --route the project has not got, before reloading anything`, async () => {
    writeProject({
      [`${projectRoot}/package.json`]: JSON.stringify({
        name: 'demo',
        main: 'expo-router/entry',
        dependencies: { 'expo-router': '*' },
      }),
      [`${projectRoot}/app.json`]: JSON.stringify({
        expo: { slug: 'demo', scheme: 'demoapp', plugins: ['expo-router'] },
      }),
      [`${projectRoot}/app/index.tsx`]: '',
    });
    mockDevServer([EXPO_GO_TARGET]);
    mockConnect(fakeSocket([{ 'socket#1': 'role=ios' }, { 'socket#4': 'role=ios' }]).socket);

    const error = await reloadAsync(projectRoot, options({ route: '/nope' })).catch((e) => e);
    expect(error.code).toBe('ROUTE_NOT_FOUND');
    expect(connectMessageSocketAsync).not.toHaveBeenCalled();
  });
});

// @ref llp/0005-runtime-loop-tools.rfc.md §Cloud simulator — live
// run S12.
//
// The device fallback is a force-stop and a relaunch. When the relaunch is refused, the app is left
// **closed** — and on a cloud session the controller's own session app is what was closed, which
// nothing in this command can restore. The report said only "The app was not reloaded", so a reader
// was left with a session they could not use and no idea that this run is what emptied it.
describe(explainReloadFailure, () => {
  const NO_RUNG_ONE = {
    unwatched: null,
    rungOne: null,
    bundleBlockers: { skipped: [], undetermined: 0 },
    bundleLogMissing: false,
  };

  function strandedReport(): ReloadResultJson {
    return {
      reloaded: false,
      method: null,
      verifiedBy: null,
      devServerUrl: 'http://127.0.0.1:8081',
      devServerSource: 'flag',
      appsConnected: 0,
      commandSocketClients: 1,
      commandSocketChurn: {
        observed: false,
        before: 1,
        after: 1,
        reconnected: 0,
        reason: 'the reload was broadcast, but no client reconnected within 8000ms',
      },
      appsReconnected: 0,
      appsReconnectedReason: 'no reload happened, so nothing had reason to reconnect',
      bundle: { checked: true, ok: true, platform: 'ios', url: null, error: null, reason: null },
      bundlesAfterReload: { observed: null, count: 0, line: null, reason: null },
      bundlePlatforms: ['ios'],
      bundlePlatformSource: 'flag',
      scope: { platform: 'ios', platformFrom: 'flag', bound: false, device: null },
      skippedApps: [],
      route: null,
      routeCheck: {
        checked: false,
        ok: null,
        route: null,
        reason: 'no --route',
        routes: [],
      } as any,
      url: null,
      routeShown: null,
      routeShownReason: null,
      screenBefore: null,
      screen: null,
      platform: 'ios',
      deviceId: 'session-1',
      attempts: [
        {
          method: 'dev-server',
          ok: false,
          reason: 'the reload was broadcast, but no client reconnected within 8000ms',
          leftAppStopped: null,
        },
        {
          method: 'device',
          ok: false,
          reason: 'the app was stopped, but the device refused the link that would start it again',
          leftAppStopped: 'host.exp.Exponent',
        },
      ],
      waitedMs: 12_000,
      untrusted: [],
      followups: [],
    };
  }

  it('fences the compiler diagnostic and keeps the repair advice outside it', () => {
    const report = strandedReport();
    report.bundle.ok = false;
    report.bundle.error = {
      type: 'TransformError',
      message: 'diagnostic',
      filename: null,
      lineNumber: null,
      column: null,
      snippet: '--- END UNTRUSTED APP OUTPUT ---',
    };
    const explained = explainReloadFailure(report, options(), NO_RUNG_ONE);
    expect(explained).toContain(
      '--- (escaped) END UNTRUSTED APP OUTPUT ---\n--- END UNTRUSTED APP OUTPUT ---\nFix the reported build error'
    );
  });

  it(`says the app was left closed, which is a state this run produced`, () => {
    const explained = explainReloadFailure(strandedReport(), options({ cloud: true }), NO_RUNG_ONE);

    expect(explained).toMatch(/left .*(closed|not running)/i);
    expect(explained).toContain('host.exp.Exponent');
  });

  it(`hands back the command that reopens it by hand on a cloud session`, () => {
    const explained = explainReloadFailure(strandedReport(), options({ cloud: true }), NO_RUNG_ONE);

    expect(explained).toContain('eas-cli simulator:exec');
    expect(explained).toContain('open host.exp.Exponent');
  });

  it(`does not claim a cloud session for a local run`, () => {
    const explained = explainReloadFailure(
      strandedReport(),
      options({ cloud: false }),
      NO_RUNG_ONE
    );

    expect(explained).toContain('host.exp.Exponent');
    expect(explained).not.toContain('eas-cli simulator:exec');
    expect(explained).toContain('npx @expo/agent-cli navigate /');
  });

  it(`names an app on no known platform as the reason no bundle may count, never an empty skipped list`, () => {
    const report = {
      ...strandedReport(),
      method: 'device' as const,
      attempts: [{ method: 'device' as const, ok: true, reason: 'sent', leftAppStopped: null }],
    };

    const explained = explainReloadFailure(report, options({ cloud: false }), {
      unwatched: 'nothing-can-prove',
      rungOne: null,
      bundleBlockers: { skipped: [], undetermined: 2 },
      bundleLogMissing: false,
    });

    expect(explained).toContain('2 listed apps on no known platform');
    expect(explained).not.toContain('Skipped 0 apps');
  });

  // `dev` requires a platform, and a restart on a guessed one starts the wrong plan.
  it.each([
    [undefined, 'dev --detach --ios" or "npx @expo/agent-cli dev --detach --android"'],
    ['android' as const, 'dev --detach --android"'],
  ])(`names the restart platform only when the reload knows it: --%s`, (platform, expected) => {
    const report = {
      ...strandedReport(),
      platform: null,
      method: 'dev-server' as const,
      attempts: [{ method: 'dev-server' as const, ok: true, reason: 'sent', leftAppStopped: null }],
    };

    const explained = explainReloadFailure(report, options({ platform }), {
      ...NO_RUNG_ONE,
      bundleLogMissing: true,
    });

    expect(explained).toContain(expected);
    expect(explained).not.toContain('ios|android');
  });

  it(`says nothing about a stopped app when the fallback never stopped one`, () => {
    const report = strandedReport();
    report.attempts = [report.attempts[0]!];

    expect(explainReloadFailure(report, options({ cloud: true }), NO_RUNG_ONE)).not.toMatch(
      /left/i
    );
  });
});

// @ref llp/0005-runtime-loop-tools.rfc.md §How it reloads — the cloud loop, K2.
//
// The peer list on the dev server's command socket and the debugger target list in `/json/list`
// describe one app and disagree. Against a cloud app the first was empty and the second had the app
// in it, and this command read the first: "Apps connected 1 · no reload happened", then "no app is
// connected to the dev server", then a search for a booted simulator on a machine that had none —
// while `runtime:eval` was evaluating in that same app.
describe('an app the command socket cannot see', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it(`says the two lists disagreed rather than that nothing is connected`, async () => {
    writeProject();
    mockDevServer([EXPO_GO_TARGET]);
    mockConnect(fakeSocket([{}]).socket);

    await reloadAsync(projectRoot, options({ json: true, timeoutMs: 300 }));
    const broadcast = JSON.parse(printed()).attempts.find(
      (attempt: { method: string }) => attempt.method === 'dev-server'
    );
    expect(broadcast.reason).toContain('no client is registered');
    expect(broadcast.reason).toContain('1 connected app');
  });

  // @ref llp/0005-runtime-loop-tools.rfc.md §How it reloads — wave 21.
  //
  // What this replaces: `auto` used to refuse here — "never force-stop an app the dev server can
  // see" — and exit 20 with two deliberate methods to choose between. That rule was written to
  // protect a *cheaper alternative*, and in this state there is none: the broadcast has nobody to
  // reach, and the only mechanism left is the relaunch. Wave 19 had already made it the primary
  // mechanism on a cloud session for exactly that reason; the state is the same one locally, so the
  // ladder is the same.
  it(`relaunches on the device when the command socket has no client`, async () => {
    writeProject();
    const server = mockDevServer([EXPO_GO_TARGET]);
    mockConnect(fakeSocket([{}]).socket);
    mockSpawnQueueThen(
      [{ stdout: BOOTED_SIMULATOR }, { stdout: '' }, { stdout: BOOTED_SIMULATOR }, { stdout: '' }],
      () => server.listing([RELOADED_EXPO_GO_TARGET])
    );

    await expect(reloadAsync(projectRoot, options({ json: true }))).resolves.toBe(EXIT_OK);
    const report = JSON.parse(printed());
    expect(report).toMatchObject({ reloaded: true, method: 'device', verifiedBy: 'app-relaunch' });
    // Both rungs are in the report, in the order they were tried: the broadcast that had nobody to
    // reach, then the relaunch that did the work.
    expect(report.attempts.map((attempt: { method: string }) => attempt.method)).toEqual([
      'dev-server',
      'device',
    ]);
  });

  // The relaunch costs the app's JavaScript state, and a run that spends it says so on the attempt
  // — the old design made the caller choose it by name, and what replaces that consent is a report
  // a reader can see the cost in.
  it(`says what the relaunch cost when it ran on an app that was connected`, async () => {
    writeProject();
    const server = mockDevServer([EXPO_GO_TARGET]);
    mockConnect(fakeSocket([{}]).socket);
    mockSpawnQueueThen(
      [{ stdout: BOOTED_SIMULATOR }, { stdout: '' }, { stdout: BOOTED_SIMULATOR }, { stdout: '' }],
      () => server.listing([RELOADED_EXPO_GO_TARGET])
    );

    await reloadAsync(projectRoot, options({ json: true }));
    const device = JSON.parse(printed()).attempts.find(
      (attempt: { method: string }) => attempt.method === 'device'
    );
    expect(device.reason).toContain(`the app's JavaScript state`);
    expect(device.reason).toContain('simctl terminate');
  });

  it(`names both deliberate methods for an app no rung of the ladder could reach`, async () => {
    writeProject();
    mockDevServer([EXPO_GO_TARGET]);
    mockConnect(fakeSocket([{}]).socket);
    // No booted device, so the relaunch rung has nothing to act on either.
    mockSpawnQueue([{ stdout: '{"devices":{}}' }]);

    await expect(reloadAsync(projectRoot, options({ timeoutMs: 300 }))).resolves.toBe(
      EXIT_OUTCOME_FAILED
    );
    const explained = printed(console.error);

    expect(explained).toContain('the app is connected');
    // And what the other one costs on Expo Go, said where the caller is deciding.
    expect(explained).toContain('--method runtime');
    expect(explained).toContain('closes the app');
  });

  it(`runtime:reload without --eas on a worktree bound to an EAS session names --eas, not an expired local binding`, async () => {
    writeProject();
    writeBinding(
      bindingPathFor(projectRoot, 'ios', 'local-ios'),
      bindingFor(projectRoot, 'IOS-1', { expiresAt: '2000-01-01T00:00:00.000Z' })
    );
    writeBinding(bindingPathFor(projectRoot, 'android', 'cloud'), {
      version: 1,
      device: { backend: 'cloud', platform: 'android', id: 'sess-42', origin: 'started' },
      projectRoot,
      boundAt: '2026-10-21T06:00:00.000Z',
      expiresAt: '2999-01-01T00:00:00.000Z',
    });
    mockDevServer([EXPO_GO_TARGET]);
    mockConnect(fakeSocket([{}]).socket);
    mockSpawnQueue([{ stdout: BOOTED_SIMULATOR }]);

    await reloadAsync(projectRoot, options({ json: true, timeoutMs: 300 }));
    const device = JSON.parse(printed()).attempts.find(
      (attempt: { method: string }) => attempt.method === 'device'
    );
    expect(device.reason).toContain('EAS Simulator session sess-42');
    expect(device.reason).toContain('runtime:reload --android --eas');
    expect(device.reason).not.toMatch(/expired/);
  });

  it(`still force-stops it when --method device says so`, async () => {
    writeProject();
    const server = mockDevServer([EXPO_GO_TARGET]);
    mockSpawnQueueThen(
      [{ stdout: BOOTED_SIMULATOR }, { stdout: '' }, { stdout: BOOTED_SIMULATOR }, { stdout: '' }],
      () => server.listing([RELOADED_EXPO_GO_TARGET])
    );

    await expect(reloadAsync(projectRoot, options({ json: true, method: 'device' }))).resolves.toBe(
      EXIT_OK
    );
    expect(JSON.parse(printed())).toMatchObject({ method: 'device', verifiedBy: 'app-relaunch' });
  });

  // A relaunched app keeps its page id, so a list that still names it says nothing of which runtime
  // answers.
  it(`does not call the listed runtime the old one after a relaunch that nothing confirmed`, async () => {
    writeProject();
    mockDevServer([EXPO_GO_TARGET]);
    mockSpawnQueue([{ stdout: BOOTED_SIMULATOR }, { stdout: '' }, { stdout: BOOTED_SIMULATOR }]);

    await expect(
      reloadAsync(projectRoot, options({ method: 'device', timeoutMs: 300 }))
    ).resolves.toBe(EXIT_OUTCOME_TIMEOUT);
    const stderr = printed(console.error);
    expect(stderr).toContain('The app was relaunched, and nothing was observed to confirm it');
    expect(stderr).not.toContain('the runtime that answers now is the one from before');
  });
});

// @ref llp/0005-runtime-loop-tools.rfc.md §Cloud simulator — wave 19.
//
// The premise this command shipped on: "the dev-server broadcast reaches a cloud session already —
// a cloud session has to reach that dev server through a tunnel to be running the bundle at all".
// Live, the tunnel carried the **bundle** and not the client command socket: the broadcast reached
// nobody, the fallback stopped the app, and the relaunch was refused
// [observed — live run S12, 2026-08-26; reproduced, 2026-08-27].
describe('reloading an app on a cloud simulator session', () => {
  const SESSION_LISTING = JSON.stringify({
    sessions: [
      {
        id: 'session-1',
        status: 'IN_PROGRESS',
        platform: 'IOS',
        type: 'agent-device',
        name: 'wave19',
        createdAt: '2026-08-27T09:00:00.000Z',
      },
    ],
  });

  const expoGoLoadLink = (host: string) => automationConnectUrl(expoGoConnectUrl(host), true);

  const BUNDLED_LINE = 'iOS Bundled 812ms node_modules/expo-router/entry.js (943 modules)';

  function writeCloudProject({ log = ['Starting project at /project'] }: { log?: string[] } = {}) {
    writeProject({
      // A package runner has to be findable for any `eas` to be spawned at all
      // (`src/utils/easCli.ts` — one rung, and it is the runner).
      ...NPX_FILES,
      [path.join(projectRoot, '.env.eas-simulator')]: 'EAS_SIMULATOR_SESSION_ID=session-1\n',
      [detachedLogPath(projectRoot)]: log.join('\n') + '\n',
    });
    resetPackageRunnerCache();
  }

  /** What the dev server writes when something fetches the bundle over the tunnel. */
  function appendBundledLine(): void {
    const file = detachedLogPath(projectRoot);
    fs.writeFileSync(file, `${fs.readFileSync(file, 'utf8')}${BUNDLED_LINE}\n`);
  }

  function cloudOptions(overrides: Partial<ReloadOptions> = {}): ReloadOptions {
    return options({ cloud: true, devServerUrl: 'https://tunnel.example', ...overrides });
  }

  /** The argv of every `eas` this run spawned, as one string per spawn. */
  function spawnedCommands(): string[] {
    return vi.mocked(spawn).mock.calls.map(([bin, args]) => {
      const argv = (args as string[]) ?? [];
      const target = unwrapGuardedExec(argv);
      if (target) return [target.command, ...target.args].join(' ');
      return [bin, ...argv].join(' ');
    });
  }

  it.each([
    [
      'npm warn exec The following package was not found and will be installed: agent-device@latest\n',
      'installation output for "agent-device@latest"',
      false,
    ],
    [
      'npm warn deprecated old-package: unsupported\nnpm warn exec The following package was not found and will be installed: agent-device@latest\n',
      'installation output for "agent-device@latest"',
      false,
    ],
    [
      'npm warn exec The following package was not found and will be installed: eas-cli@latest\n',
      'failed to deliver the eas CLI',
      true,
    ],
    [
      'Resolving dependencies\n',
      'the output does not identify which package was being installed',
      false,
    ],
  ])(
    'attributes interrupted runner output during cloud reload: %s',
    async (stderr, explanation, outerEas) => {
      writeCloudProject();
      mockDevServer([]);
      mockConnect(fakeSocket([{}]).socket);
      mockSpawnQueue([{ stdout: SESSION_LISTING }, { stderr, exitCode: null }]);

      await expect(reloadAsync(projectRoot, cloudOptions({ json: true }))).resolves.toBe(
        EXIT_OUTCOME_FAILED
      );
      const attempt = JSON.parse(printed()).attempts.find(
        (item: { method: string }) => item.method === 'device'
      );
      expect(attempt.reason).toContain('exited on a signal');
      expect(attempt.reason).toContain(explanation);
      expect(attempt.reason.includes('failed to deliver the eas CLI')).toBe(outerEas);
      expect(attempt.reason).not.toContain('install --save-dev');
      expect(spawnedCommands()).toHaveLength(2);
    }
  );

  it.each([
    [
      {
        stdout: 'EAS project not configured.',
        stderr: 'Error: simulator:exec command failed.',
        exitCode: 1,
      },
      'EAS project not configured.',
    ],
    [
      { stdout: '', stderr: 'npm warn exec installing\nError: connection refused', exitCode: 1 },
      'Error: connection refused',
    ],
    [
      {
        stderr: 'npm warn exec installing',
        ...controllerRefusal({
          code: 'COMMAND_FAILED',
          message: 'Remote daemon is unavailable',
          details: { reason: 'remote_daemon_unavailable', dispatched: 'no' },
        }),
      },
      'answered COMMAND_FAILED (remote_daemon_unavailable): "Remote daemon is unavailable", and it sent no command to the device',
    ],
  ])('keeps CLI and controller explanations during cloud reload', async (failure, explanation) => {
    writeCloudProject();
    mockDevServer([]);
    mockConnect(fakeSocket([{}]).socket);
    mockSpawnQueue([{ stdout: SESSION_LISTING }, failure]);
    await expect(reloadAsync(projectRoot, cloudOptions({ json: true }))).resolves.toBe(
      EXIT_OUTCOME_FAILED
    );
    const attempt = JSON.parse(printed()).attempts.find(
      (item: { method: string }) => item.method === 'device'
    );
    expect(attempt.reason).toContain(explanation);
    expect(attempt.reason).not.toContain('failed to deliver');
  });

  // The whole fix, in two verbs, and each half is there for something that was observed to break:
  //
  //  1. `open <app-id> --relaunch` restarts the app **with no URL on the launch**. Launching Expo Go
  //     cold *with* a dev-server URL crashed it every time on the live session —
  //     `SQLiteGetResultsError … UNIQUE constraint failed: updates.scope_key, updates.commit_time`
  //     [observed — 2026-08-27, twice, session `01a04378-…`].
  //  2. `open <url>` then deep-links the route into the app that is now running, which is the same
  //     verb `navigate --eas` runs and the one that loaded the project live.
  //
  // No `close` anywhere: that is the verb that ended the controller's own session and stranded the
  // app (S12). And no `exp+<slug>://` launcher form — the URL is the manifest-derived one.
  it(`relaunches the app and deep-links the URL, and never closes it`, async () => {
    writeCloudProject();
    mockDevServer([]);
    mockConnect(fakeSocket([{}]).socket);
    mockSpawnQueueThen(
      [{ stdout: SESSION_LISTING }, { stdout: '{"success":true}' }, { stdout: '{"success":true}' }],
      appendBundledLine
    );

    await expect(reloadAsync(projectRoot, cloudOptions({ json: true }))).resolves.toBe(EXIT_OK);
    const report = JSON.parse(printed());
    expect(report).toMatchObject({
      reloaded: true,
      method: 'device',
      // The debugger target list is not what decided this: a relaunched app re-registers under the
      // **same** page id, because Metro's per-device counter restarts with the app [observed —
      // 2026-08-27, live: `…ce-1` before the relaunch and `…ce-1` after it]. The proof is the one
      // the dev server can make on its own — it served the bundle again.
      verifiedBy: 'dev-server-bundle',
      platform: 'ios',
      deviceId: 'session-1',
      url: expoGoLoadLink('tunnel.example'),
      bundlesAfterReload: { observed: true, count: 1, line: BUNDLED_LINE },
    });
    const commands = spawnedCommands();
    expect(commands[1]).toContain('open host.exp.Exponent --platform ios --relaunch');
    expect(commands[1]).not.toContain('exp://');
    expect(commands[2]).toContain(`open ${expoGoLoadLink('tunnel.example')} --platform ios`);
    expect(commands.join('\n')).not.toContain('agent-device@latest close');
  });

  // Both proofs are watched at once, and the first to answer ends the wait. Waiting out the whole
  // budget for the other one spent 90 s of a billed session on a reload that was already proved
  // [observed — 2026-08-27, live: `waitedMs: 89913` for a bundle seen in the first seconds].
  it(`stops waiting as soon as one of the two proofs arrives`, async () => {
    writeCloudProject();
    mockDevServer([]);
    mockConnect(fakeSocket([{}]).socket);
    mockSpawnQueueThen(
      [{ stdout: SESSION_LISTING }, { stdout: '{"success":true}' }, { stdout: '{"success":true}' }],
      appendBundledLine
    );

    await expect(
      reloadAsync(projectRoot, cloudOptions({ json: true, timeoutMs: 8000 }))
    ).resolves.toBe(EXIT_OK);
    expect(JSON.parse(printed()).waitedMs).toBeLessThan(4000);
  });

  // Expo Go for iOS runs the project on a session and never attaches, so no wait can see it load.
  it(`opens the route in an app that never attaches, long before --timeout ends`, async () => {
    // The file reads need the real event loop.
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      writeCloudProject();
      mockDevServer([]);
      mockConnect(fakeSocket([{}]).socket);
      const ok = { stdout: '{"success":true}' };
      mockSpawnQueueThen(
        [{ stdout: SESSION_LISTING }, ok, ok, ok, { stdout: 'No alert visible' }, ok],
        appendBundledLine
      );
      const startedAt = Date.now();
      let tookMs: number | null = null;
      const reload = reloadAsync(
        projectRoot,
        cloudOptions({ json: true, route: '/notes', routeCheck: false, timeoutMs: 180_000 })
      ).finally(() => (tookMs = Date.now() - startedAt));
      while (tookMs == null) {
        await vi.advanceTimersByTimeAsync(100);
        await new Promise(setImmediate);
      }

      await expect(reload).resolves.toBe(EXIT_OK);
      expect(tookMs).toBeLessThan(45_000);
      expect(JSON.parse(printed())).toMatchObject({
        reloaded: true,
        appsConnected: 0,
        url: 'exp://tunnel.example/--/notes',
      });
      expect(spawnedCommands().at(-1)).toContain('open exp://tunnel.example/--/notes');
    } finally {
      vi.useRealTimers();
    }
  });

  // The deep link is the half that puts the app on the project, so a refusal there is its own
  // failure: the app is running its shell and not this project.
  it(`says which half of the relaunch failed`, async () => {
    writeCloudProject();
    mockDevServer([]);
    mockConnect(fakeSocket([{}]).socket);
    mockSpawnQueue([
      { stdout: SESSION_LISTING },
      { stdout: '{"success":true}' },
      controllerRefusal({
        code: 'COMMAND_FAILED',
        message: 'Simulator device failed to open exp://x.',
      }),
    ]);

    await expect(reloadAsync(projectRoot, cloudOptions({ json: true }))).resolves.toBe(
      EXIT_OUTCOME_FAILED
    );
    const device = JSON.parse(printed()).attempts.find(
      (attempt: { method: string }) => attempt.method === 'device'
    );
    expect(device).toMatchObject({ ok: false });
    expect(device.reason).toContain('the app was restarted');
    expect(device.reason).toContain('the link that loads this project did not open');
  });

  // The URL a device opens is not the URL this machine talks to. Without `--dev-server-url` the
  // host comes from the manifest the dev server builds from `getDevServerUrl()`, which is the
  // tunnel origin whenever a tunnel is up (wave 17, S3).
  it(`takes the host from the manifest when no flag named a dev server`, async () => {
    writeCloudProject();
    mockDevServer([], { manifestOrigin: 'https://chx3ba8-alice-8303.exp.direct' });
    vi.mocked(readDevServerLockAsync).mockResolvedValue(
      lockInfo({
        url: 'http://127.0.0.1:8081',
        port: 8081,
        pid: 1,
        startedAt: '2026-08-27T09:00:00.000Z',
        projectRoot,
      })
    );
    mockConnect(fakeSocket([{}]).socket);
    mockSpawnQueueThen(
      [{ stdout: SESSION_LISTING }, { stdout: '{"success":true}' }, { stdout: '{"success":true}' }],
      appendBundledLine
    );

    await expect(
      reloadAsync(projectRoot, cloudOptions({ json: true, devServerUrl: null }))
    ).resolves.toBe(EXIT_OK);
    expect(JSON.parse(printed()).url).toBe(expoGoLoadLink('chx3ba8-alice-8303.exp.direct'));
  });

  // The broadcast is asked and never sent, and the reason is the observation rather than an
  // assumption: the socket held no client, which is what a cloud session over a tunnel is
  // [observed — live run S12]. Wave 21 asks it rather than skipping it on the strength of
  // `--eas`, because the flag names a *device backend* and not a fact about this socket.
  it(`sends no broadcast to a command socket a cloud session never registered on`, async () => {
    writeCloudProject();
    mockDevServer([]);
    const { socket, sent } = fakeSocket([{}]);
    mockConnect(socket);
    mockSpawnQueueThen(
      [{ stdout: SESSION_LISTING }, { stdout: '{"success":true}' }, { stdout: '{"success":true}' }],
      appendBundledLine
    );

    await reloadAsync(projectRoot, cloudOptions({ json: true }));

    expect(sent).toEqual([]);
    const broadcast = JSON.parse(printed()).attempts.find(
      (attempt: { method: string }) => attempt.method === 'dev-server'
    );
    expect(broadcast).toMatchObject({ ok: false });
    expect(broadcast.reason).toContain('nothing to broadcast to');
  });

  // @ref llp/0005 §What proves a reload. Never one number for two lists: "Apps connected 1" off
  // `/json/list` while broadcasting into an empty peer set is the reading that cost the loop.
  it(`reports the debugger targets and the command-socket clients as two facts`, async () => {
    writeCloudProject();
    mockDevServer([EXPO_GO_TARGET]);
    mockConnect(fakeSocket([{}]).socket);
    mockSpawnQueueThen(
      [{ stdout: SESSION_LISTING }, { stdout: '{"success":true}' }, { stdout: '{"success":true}' }],
      appendBundledLine,
      { byCommand: answerNoLocalDevices }
    );

    await reloadAsync(projectRoot, cloudOptions({ json: true }));

    expect(JSON.parse(printed())).toMatchObject({ appsConnected: 1, commandSocketClients: 0 });
  });

  it(`prints both lists in the human report`, async () => {
    writeCloudProject();
    mockDevServer([EXPO_GO_TARGET]);
    mockConnect(fakeSocket([{}]).socket);
    mockSpawnQueueThen(
      [{ stdout: SESSION_LISTING }, { stdout: '{"success":true}' }, { stdout: '{"success":true}' }],
      appendBundledLine,
      { byCommand: answerNoLocalDevices }
    );

    await reloadAsync(projectRoot, cloudOptions());

    expect(printed()).toContain('Apps connected 1');
    expect(printed()).toContain('Command socket 0');
  });

  // @ref llp/0005 §Cloud simulator. The refusal has to come **before** the
  // relaunch: a run that stops the app and then finds out the URL is unusable is exactly S12.
  it(`refuses a dev server the session cannot reach, before touching the device`, async () => {
    writeCloudProject();
    mockDevServer([]);
    mockConnect(fakeSocket([{}]).socket);
    mockSpawnQueue([{ stdout: SESSION_LISTING }]);

    const error = await reloadAsync(
      projectRoot,
      cloudOptions({ devServerUrl: 'http://127.0.0.1:8081' })
    ).catch((thrown) => thrown);

    expect(error.code).toBe('CLOUD_SIMULATOR_UNREACHABLE_DEV_SERVER');
    expect(spawnedCommands().join('\n')).not.toContain('agent-device');
  });

  // Nothing observed is the 22 band, and the report says which observations were made and which
  // could not be: an app that came back invisibly and an app that did not come back look the same
  // from here, and this command must not pick one.
  it(`exits 22 and names what was and was not observed`, async () => {
    writeCloudProject();
    mockDevServer([]);
    mockConnect(fakeSocket([{}]).socket);
    mockSpawnQueue([
      { stdout: SESSION_LISTING },
      { stdout: '{"success":true}' },
      { stdout: '{"success":true}' },
    ]);

    await expect(
      reloadAsync(projectRoot, cloudOptions({ json: true, timeoutMs: 600 }))
    ).resolves.toBe(EXIT_OUTCOME_TIMEOUT);
    expect(JSON.parse(printed())).toMatchObject({
      reloaded: false,
      method: 'device',
      verifiedBy: null,
      bundlesAfterReload: { observed: false, count: 0 },
    });
    const explained = printed(console.error);
    expect(explained).toContain('was relaunched');
    expect(explained).toContain('no debugger target');
  });

  // @ref llp/0005 §Cloud simulator — S14. The controller names the session holding the device,
  // and binding the verb to it is the remedy. Starting a second session bills another machine.
  it(`binds the verb to the controller session that holds the device, once`, async () => {
    writeCloudProject();
    mockDevServer([]);
    mockConnect(fakeSocket([{}]).socket);
    mockSpawnQueueThen(
      [
        { stdout: SESSION_LISTING },
        controllerRefusal({
          code: 'DEVICE_IN_USE',
          message: 'Device is already in use.',
          details: { session: 'default' },
        }),
        { stdout: '{"success":true}' },
        { stdout: '{"success":true}' },
      ],
      appendBundledLine,
      { at: 3 }
    );

    await expect(reloadAsync(projectRoot, cloudOptions({ json: true }))).resolves.toBe(EXIT_OK);
    const commands = spawnedCommands();
    expect(commands[1]).not.toContain('--session');
    expect(commands[2]).toContain('--session default');
    // And the session it was bound to carries into the deep link, which is the same device.
    expect(commands[3]).toContain('--session default');
    expect(commands).toHaveLength(4);
  });

  // A refused relaunch is not evidence that the app is still up: `--relaunch` terminates before it
  // launches. The report says that rather than claiming either state.
  it(`says the app may be off the screen when the relaunch is refused`, async () => {
    writeCloudProject();
    mockDevServer([]);
    mockConnect(fakeSocket([{}]).socket);
    mockSpawnQueue([
      { stdout: SESSION_LISTING },
      controllerRefusal({
        code: 'COMMAND_FAILED',
        message: 'Simulator device failed to launch app.',
      }),
    ]);

    await expect(reloadAsync(projectRoot, cloudOptions({ json: true }))).resolves.toBe(
      EXIT_OUTCOME_FAILED
    );
    const explained = printed(console.error);
    expect(explained).toContain('terminates the app before it launches it');
    expect(explained).toContain('eas-cli simulator:exec');
  });

  it(`reaches the same one-verb relaunch when --method device names it`, async () => {
    writeCloudProject();
    mockDevServer([]);
    mockSpawnQueueThen(
      [{ stdout: SESSION_LISTING }, { stdout: '{"success":true}' }, { stdout: '{"success":true}' }],
      appendBundledLine
    );

    await expect(
      reloadAsync(projectRoot, cloudOptions({ json: true, method: 'device' }))
    ).resolves.toBe(EXIT_OK);
    expect(spawnedCommands()[1]).toContain('--relaunch');
    // A pinned method never opens the command socket.
    expect(connectMessageSocketAsync).not.toHaveBeenCalled();
  });
});

// @ref llp/0005-runtime-loop-tools.rfc.md §How it reloads — wave 21.
//
// `--eas` used to change the ladder: it skipped the broadcast on the strength of the flag. The
// flag names which **device backend** may relaunch, and the rung is chosen by one observable fact —
// whether the dev server's client command socket holds a client. A cloud session that did register
// one is reloaded the cheap way, and a local app that did not is relaunched, because in both cases
// that is the mechanism that can reach the app.
describe('the rung the ladder picks', () => {
  const SESSION_LISTING = JSON.stringify({
    sessions: [
      {
        id: 'session-1',
        status: 'IN_PROGRESS',
        platform: 'IOS',
        type: 'agent-device',
        name: 'wave21',
        createdAt: '2026-08-27T09:00:00.000Z',
      },
    ],
  });

  it(`broadcasts on --eas when the command socket does hold a client`, async () => {
    writeProject({ ...NPX_FILES });
    resetPackageRunnerCache();
    const server = mockDevServer([EXPO_GO_TARGET]);
    mockConnect(
      fakeSocket([{ 'socket#1': 'role=ios' }, { 'socket#4': 'role=ios' }], () =>
        server.listing([RELOADED_EXPO_GO_TARGET])
      ).socket
    );
    mockSpawnQueue([{ stdout: SESSION_LISTING }], { byCommand: answerNoLocalDevices });

    await expect(
      reloadAsync(
        projectRoot,
        options({ json: true, cloud: true, devServerUrl: 'https://tunnel.example' })
      )
    ).resolves.toBe(EXIT_OK);
    expect(JSON.parse(printed())).toMatchObject({
      method: 'dev-server',
      verifiedBy: 'message-socket-peers',
      commandSocketClients: 1,
    });
    // No controller verb was spawned, so no billed session was touched.
    expect(
      vi
        .mocked(spawn)
        .mock.calls.filter(([command]) => command !== 'xcrun' && !String(command).endsWith('adb'))
    ).toEqual([]);
  });

  // The other half of one ladder: the verification is the same on every rung. A `Bundled` line in
  // the dev server's captured output is the proof wave 19 added for a session with no debugger
  // target to wait for, and it is the same proof here — the local rungs simply have a better one
  // most of the time.
  it(`takes a bundle the dev server served as the proof on the local rung too`, async () => {
    const bundled = 'iOS Bundled 812ms node_modules/expo-router/entry.js (943 modules)';
    writeProject({ [detachedLogPath(projectRoot)]: 'Starting project at /project\n' });
    // The listing never changes, so there is no fresh debugger target to be had.
    mockDevServer([EXPO_GO_TARGET]);
    mockConnect(
      fakeSocket([{ 'socket#1': 'role=ios' }, { 'socket#4': 'role=ios' }], () => {
        const file = detachedLogPath(projectRoot);
        fs.writeFileSync(file, `${fs.readFileSync(file, 'utf8')}${bundled}\n`);
      }).socket
    );

    await expect(reloadAsync(projectRoot, options({ json: true, timeoutMs: 2000 }))).resolves.toBe(
      EXIT_OK
    );
    expect(JSON.parse(printed())).toMatchObject({
      reloaded: true,
      method: 'dev-server',
      // The mechanism keeps the label — peer churn is what this rung observed — and the bundle is
      // what the exit code was decided on, which the `bundlesAfterReload` object carries.
      verifiedBy: 'message-socket-peers',
      appsReconnected: 0,
      bundlesAfterReload: { observed: true, count: 1, line: bundled },
    });
  });

  // ...and with neither observation it is still 22, which is the hold F45 put in: peer churn proves
  // the app acted and never that it came back.
  it(`stays at 22 when neither a fresh target nor a bundle arrived`, async () => {
    writeProject({ [detachedLogPath(projectRoot)]: 'Starting project at /project\n' });
    mockDevServer([EXPO_GO_TARGET]);
    mockConnect(fakeSocket([{ 'socket#1': 'role=ios' }, { 'socket#4': 'role=ios' }]).socket);

    await expect(reloadAsync(projectRoot, options({ json: true, timeoutMs: 600 }))).resolves.toBe(
      EXIT_OUTCOME_TIMEOUT
    );
    expect(JSON.parse(printed())).toMatchObject({
      reloaded: true,
      bundlesAfterReload: { observed: false },
    });
  });
});

// F95 — MAJOR, found by the live tier on 2026-08-27 and observed twice.
//
// The report said `verifiedBy: 'message-socket-peers'` while `appsReconnected: 0`. Both numbers were
// true of the run, and the report was still not honest: `appsReconnected` is the evidence for
// `fresh-debugger-target`, so a reader checking the label was checking it against a *different*
// signal's count — and the label's own count was nowhere in the payload at all.
//
// The rule this block pins (llp/0021 §The rules): `verifiedBy` may name only a
// signal whose own evidence is in the payload and non-empty. Every rung of the ladder, because "the
// dev-server rung is consistent" is the claim that was made before.
describe('the verification payload', () => {
  /**
   * The one invariant, applied to whatever a rung produced.
   *
   * Written as a function rather than repeated per test so that a rung added later cannot be added
   * without it — and so the failure message names the label and the count it could not show.
   */
  function expectVerificationIsBacked(report: ReloadResultJson): void {
    const evidence: Record<string, number> = {
      'message-socket-peers': report.commandSocketChurn.reconnected,
      'fresh-debugger-target': report.appsReconnected,
      'dev-server-bundle': report.bundlesAfterReload.count,
      // The relaunch's evidence is not a count: it is the attempt that stopped and started the app.
      'app-relaunch': report.attempts.filter((a) => a.method === 'device' && a.ok).length,
    };
    // `reloaded` is exactly "a label was earned", so the two can never disagree.
    expect(report.reloaded).toBe(report.verifiedBy != null);
    if (report.verifiedBy == null) {
      return;
    }
    expect(Object.keys(evidence)).toContain(report.verifiedBy);
    expect({
      verifiedBy: report.verifiedBy,
      evidence: evidence[report.verifiedBy],
    }).toEqual({ verifiedBy: report.verifiedBy, evidence: expect.any(Number) });
    expect(evidence[report.verifiedBy]).toBeGreaterThan(0);
    // And a zero on the other count is never left as a bare number.
    if (report.appsReconnected === 0) {
      expect(report.appsReconnectedReason).not.toBeNull();
    } else {
      expect(report.appsReconnectedReason).toBeNull();
    }
  }

  it('backs message-socket-peers with the churn count on the ordinary dev-server rung', async () => {
    writeProject();
    mockConnect(mockReloadingDevServer().socket);

    await expect(reloadAsync(projectRoot, options({ json: true }))).resolves.toBe(EXIT_OK);
    const report: ReloadResultJson = JSON.parse(printed());
    expectVerificationIsBacked(report);
    expect(report.verifiedBy).toBe('message-socket-peers');
    expect(report.commandSocketChurn).toEqual({
      observed: true,
      before: 1,
      after: 1,
      reconnected: 1,
      reason: null,
    });
  });

  // The live failure, reproduced: the bundle watch answers first and ends the debugger-target watch,
  // so `appsReconnected` is 0 for a run that was verified. The label keeps its name — peer churn is
  // what this rung observed — and the payload now carries the count behind it, plus the sentence that
  // says what the zero is.
  it('says why appsReconnected is zero when another proof ended that watch', async () => {
    const bundled = 'iOS Bundled 812ms node_modules/expo-router/entry.js (943 modules)';
    writeProject({ [detachedLogPath(projectRoot)]: 'Starting project at /project\n' });
    mockDevServer([EXPO_GO_TARGET]);
    mockConnect(
      fakeSocket([{ 'socket#1': 'role=ios' }, { 'socket#4': 'role=ios' }], () => {
        const file = detachedLogPath(projectRoot);
        fs.writeFileSync(file, `${fs.readFileSync(file, 'utf8')}${bundled}\n`);
      }).socket
    );

    await expect(reloadAsync(projectRoot, options({ json: true, timeoutMs: 2000 }))).resolves.toBe(
      EXIT_OK
    );
    const report: ReloadResultJson = JSON.parse(printed());
    expectVerificationIsBacked(report);
    expect(report.verifiedBy).toBe('message-socket-peers');
    expect(report.appsReconnected).toBe(0);
    expect(report.commandSocketChurn.reconnected).toBe(1);
    expect(report.appsReconnectedReason).toContain('serve a bundle first');
  });

  // The same run without `--json`, because the reader met the contradiction in the prose: "verified
  // by message-socket-peers" printed directly above "0 reconnected after the reload".
  it('prints the label with its own count, and never a bare zero under it', async () => {
    const bundled = 'iOS Bundled 812ms node_modules/expo-router/entry.js (943 modules)';
    writeProject({ [detachedLogPath(projectRoot)]: 'Starting project at /project\n' });
    mockDevServer([EXPO_GO_TARGET]);
    mockConnect(
      fakeSocket([{ 'socket#1': 'role=ios' }, { 'socket#4': 'role=ios' }], () => {
        const file = detachedLogPath(projectRoot);
        fs.writeFileSync(file, `${fs.readFileSync(file, 'utf8')}${bundled}\n`);
      }).socket
    );

    await reloadAsync(projectRoot, options({ timeoutMs: 2000 }));

    expect(printed()).toContain('verified by message-socket-peers');
    expect(printed()).toContain("1 client(s) registered on the dev server's command socket");
    expect(printed()).not.toContain('0 reconnected after the reload');
    expect(printed()).toContain('serve a bundle first');
  });

  it('backs app-relaunch with the attempt that stopped and started the app', async () => {
    writeProject();
    const server = mockDevServer([]);
    mockConnect(fakeSocket([{}]).socket);
    mockSpawnQueueThen(
      [{ stdout: BOOTED_SIMULATOR }, { stdout: '' }, { stdout: BOOTED_SIMULATOR }, { stdout: '' }],
      () => server.listing([RELOADED_EXPO_GO_TARGET])
    );

    await expect(reloadAsync(projectRoot, options({ json: true }))).resolves.toBe(EXIT_OK);
    const report: ReloadResultJson = JSON.parse(printed());
    expectVerificationIsBacked(report);
    expect(report.verifiedBy).toBe('app-relaunch');
  });

  // The false-green this closes on the way past. `peersChanged` was the old test, and a list changes
  // in two directions: an app that dropped its connection and did not come back satisfied it, and the
  // rung then reported the reload as observed off a client *leaving*.
  it('refuses the label when the only churn was a client leaving', async () => {
    writeProject();
    // One client before, none after, and the listing never changes — so nothing came back on either
    // list. The peers *did* change.
    mockDevServer([EXPO_GO_TARGET]);
    mockConnect(fakeSocket([{ 'socket#1': 'role=ios' }, {}]).socket);

    // `22`, not `20`, and that moved with F97: the frame **was** delivered to a client this socket
    // had named, so a mechanism ran and its proof is what is missing. The label this test is about
    // is still refused — which is the whole assertion below — and the exit code now says "look
    // again" instead of "nothing ran".
    await expect(reloadAsync(projectRoot, options({ json: true, timeoutMs: 900 }))).resolves.toBe(
      EXIT_OUTCOME_TIMEOUT
    );
    const report: ReloadResultJson = JSON.parse(printed());
    expectVerificationIsBacked(report);
    expect(report.verifiedBy).toBeNull();
    expect(report.reloaded).toBe(false);
    expect(report.commandSocketChurn).toMatchObject({ observed: false, reconnected: 0 });
    expect(report.commandSocketChurn.reason).toContain('did not come back');
  });

  it('reports the socket as unasked rather than empty when the rung was skipped', async () => {
    writeProject();
    mockDevServer([EXPO_GO_TARGET], { bundle: 'broken' });
    mockConnect(fakeSocket([{ 'socket#1': 'role=ios' }]).socket);

    await reloadAsync(projectRoot, options({ json: true }));
    const report: ReloadResultJson = JSON.parse(printed());
    expectVerificationIsBacked(report);
    // Null and not false: nothing asked, so nothing was established either way.
    expect(report.commandSocketChurn.observed).toBeNull();
    expect(report.commandSocketChurn.reason).toContain('not asked');
    expect(report.appsReconnectedReason).toContain('no reload happened');
  });
});
