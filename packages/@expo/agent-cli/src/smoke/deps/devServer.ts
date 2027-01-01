import chalk from 'chalk';

import { devDetachAsync } from '../../dev/detachAsync';
import { lastDevSession } from '../../dev/lastRequest';
import { lastEasRequest } from '../../dev/sessionTarget';
import type { DetachedRun } from '../../dev/detachReport';
import { readDevServerLockAsync } from '../../devLock';
import { resolveDevOptions } from '../../dev/resolveOptions';
import { resolveDevStopOptions } from '../../dev/resolveStopOptions';
import { isProcessAlive } from '../../dev/processLiveness';
import { POLL_INTERVAL_MS, signalProcessAsync } from '../../dev/processStop';
import { devStopAsync, type DevStopResultJson } from '../../dev/stopAsync';
import { inspectBindingAsync } from '../../deviceBinding';
import { cloudSessionRefusalAsync } from '../../deviceBinding/cloudRung';
import { event } from '../../events';
import * as Log from '../../log';
import { savedRequestArgs } from '../../plan/rerun';
import { checkEntryBundleAsync } from '../../runtime/bundleCheck';
import { discoverDevServerAsync } from '../../runtime/discoverDevServer';
import { waitForBundlerReadyAsync } from '../../runtime/waitReady';
import { localRequirement } from '../../toolchain/runsOn';
import { NATIVE_BUILD_TIMEOUT_MS } from '../../utils/nativeBuild';
import { firstLine } from '../../utils/text';
import type { SmokeDeps, SmokeReleaseResult } from '../contract';
import { reconnectEasDevCommand, smokeCommand } from '../suggest';
import { whatAndHow } from './reasons';
import { sessionAppMismatchAsync } from './sessionFit';
import { deviceBoundByStart, START_DEV_SERVER_ARGV, startPortArgs } from './startArgs';
import type { SmokeDepsContext } from './shared';

interface DevServerState {
  keepBoundDevice: boolean;
  spawnedPid: number | null;
}

/**
 * What this run owns: `lock` when its child holds this project's lock, or no lock answers; `child`
 * when another run holds the lock and this run's child still runs; null when it owns nothing.
 */
async function ownedAsync(
  projectRoot: string,
  server: DevServerState
): Promise<'lock' | 'child' | null> {
  if (server.spawnedPid == null) return null;
  const lock = await readDevServerLockAsync(projectRoot);
  if (lock == null || lock.pid === server.spawnedPid) return 'lock';
  return isProcessAlive(server.spawnedPid) ? 'child' : null;
}

const CHILD_STOP_TIMEOUT_MS = 10_000;

// SIGTERM ends a `dev` run's `expo run:*` child too (@ref ../../dev/runSteps §withSignalsAsync).
async function stopChildAsync(pid: number): Promise<SmokeReleaseResult> {
  const target = `dev child ${pid}`;
  for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
    await signalProcessAsync(pid, signal);
    const deadline = Date.now() + CHILD_STOP_TIMEOUT_MS;
    while (isProcessAlive(pid) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
    }
    if (!isProcessAlive(pid)) return { ok: true, target, reason: null };
  }
  return { ok: false, target, reason: `${target} still ran after SIGTERM and SIGKILL` };
}

// A dev server that is up answers fast.
const DISCOVERY_TIMEOUT_MS = 800;

/** A run without `--eas` starts no server for the session of the last `dev`. It says what to do. */
async function lastSessionStopAsync(
  ctx: SmokeDepsContext
): ReturnType<SmokeDeps['startDevServer']> {
  const { projectRoot, options } = ctx;
  const refusal = await cloudSessionRefusalAsync(projectRoot, options.platform);
  if (refusal) return startFailed(whatAndHow(refusal.message));
  const appFit = await sessionAppMismatchAsync(ctx);
  if (appFit) return { ...startFailed(appFit.mismatch), appFit };
  const port = startPortArgs(options.devServerUrl)[1] ?? null;
  return startFailed(
    `the last dev opened the ${options.platform} app on EAS and its dev server is stopped. Run "${reconnectEasDevCommand(options.platform, port)}" to reconnect, then retry smoke`
  );
}

// llp/0004 §Daemonization
async function startDevServer(
  ctx: SmokeDepsContext,
  server: DevServerState
): ReturnType<SmokeDeps['startDevServer']> {
  const { projectRoot, options } = ctx;
  const useEas = ctx.cloudRoute.current === 'required';
  // @ref llp/0035-one-device-per-worktree.rfc.md §Lifecycle smoke
  if (!useEas) {
    const expired = ctx.expiredCloudReason();
    if (expired) return startFailed(expired);
  }
  if (!useEas && lastDevSession(projectRoot, options.platform)) {
    return await lastSessionStopAsync(ctx);
  }
  // @ref llp/0005-runtime-loop-tools.rfc.md §It builds what the app needs, and says so first
  // It says so before it starts: a silent twenty-minute build looks hung.
  server.keepBoundDevice = true;
  const target = await ctx.targetAsync();
  // @ref llp/0015-backend-selection-and-config.rfc.md §The selection — named, not taken.
  // An implicit EAS build spends credits nobody asked for.
  if (target.buildLocation?.runsOn === 'eas' && target.buildLocation.selection?.implicit) {
    return startFailed(
      `this machine cannot build for ${options.platform} (${target.buildLocation.selection.because}) and the build would land on EAS, which uses EAS credits — so it is not started without being asked. Run "${smokeCommand(options.platform)} --eas" to build there and gate the app on an EAS Simulator session, or install ${localRequirement(options.platform)} and run this again`
    );
  }
  // Asked before the start, so that a session with an old app costs no build.
  const appFit = useEas ? await sessionAppMismatchAsync(ctx) : null;
  if (appFit) return { ...startFailed(appFit.mismatch), appFit };
  if (target.buildLocation != null) {
    const where = target.buildLocation.runsOn;
    event('smoke_building', { platform: options.platform, where });
    Log.progress(
      chalk.dim(
        [
          `Building the ${options.platform} development build first, ${where === 'eas' ? 'on EAS' : 'on this machine'}.`,
          `This project has none for its current fingerprint, and a native build takes some minutes — nothing is stuck.`,
        ].join(' ')
      )
    );
  }
  const built = target.buildLocation != null;
  if (built) {
    // @ref ./shared §forgetTarget
    ctx.forgetTarget();
  }
  const before = ctx.ownBinding();
  const state =
    before &&
    (await inspectBindingAsync(projectRoot, options.platform, before.device.backend)).state;
  const beforeUp = state === 'up' || state === 'unknown';
  server.keepBoundDevice = beforeUp;
  const last = useEas ? lastEasRequest(projectRoot, options.platform) : null;
  // `expo start` refuses `--go` beside the `--dev-client` of a plan that Expo Go is ruled out for.
  const dropsGo = last?.runTarget === 'expo-go' && target.installWithKind !== 'expo-go';
  const argv = [
    `--${options.platform}`,
    ...START_DEV_SERVER_ARGV,
    // @ref llp/0027-everything-on-eas.rfc.md §smoke
    ...(useEas ? ['--eas', ...savedRequestArgs(dropsGo ? null : last, null)] : []),
    ...startPortArgs(options.devServerUrl),
  ];
  let detached: DetachedRun;
  try {
    // Not `--timeout`: a plan that builds gets the build budget from the spawn, otherwise `dev`'s
    // own (@ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization).
    const devOptions = resolveDevOptions(argv);
    if (built) devOptions.detachTimeoutMs = NATIVE_BUILD_TIMEOUT_MS;
    detached = await devDetachAsync(projectRoot, devOptions, {
      print: false,
      // The build runs in a detached child; its log is the only progress during those minutes.
      printLogPath: built,
      reuseRunning: true,
      preserveEasRequest: true,
      onSpawn: (pid) => {
        server.spawnedPid = pid;
      },
    });
  } catch (error: unknown) {
    return {
      ok: false,
      devServerUrl: null,
      built,
      // A child that refused beside another run's lock leaves that run holding it.
      started: (await ownedAsync(projectRoot, server)) === 'lock',
      spawned: server.spawnedPid != null,
      reason: `a dev server could not be started (${error instanceof Error ? firstLine(error.message) : String(error)})`,
    };
  }
  const found = await discoverDevServerAsync(undefined, {
    timeoutMs: DISCOVERY_TIMEOUT_MS,
    projectRoot,
  });
  return {
    ok: found.reachable,
    devServerUrl: found.devServerUrl,
    built,
    bound: deviceBoundByStart(before, ctx.ownBinding(), beforeUp),
    started: detached.run === 'started',
    spawned: server.spawnedPid != null,
    reason: found.reachable
      ? null
      : `a dev server was started and nothing answered at ${found.devServerUrl} afterwards (${found.reason ?? 'no answer'})`,
  };
}

function startFailed(reason: string | null) {
  return { ok: false, devServerUrl: null, built: false, started: false, reason };
}

// `dev:stop` owns the safety: it never stops a dev server a person started.
async function stopDevServer(
  ctx: SmokeDepsContext,
  server: DevServerState
): ReturnType<SmokeDeps['stopDevServer']> {
  const { projectRoot, options } = ctx;
  // The lock can change hands during the run; only this run's own child is ours to stop.
  const owned = await ownedAsync(projectRoot, server);
  if (owned === 'child') return await stopChildAsync(server.spawnedPid!);
  if (owned == null) return { ok: true, target: null, reason: null };
  const captured: { report: DevStopResultJson | null } = { report: null };
  const release = ctx.cloudRoute.current !== 'required' && !server.keepBoundDevice;
  await devStopAsync(
    projectRoot,
    {
      ...resolveDevStopOptions(['--no-followups']),
      release,
      platform: options.platform,
    },
    {
      print: false,
      onReport: (stopped) => {
        captured.report = stopped;
      },
    }
  );
  const stopped = captured.report;
  const serverStopped = stopped != null && (stopped.stopped || stopped.reason === 'not-running');
  return {
    ok: serverStopped,
    target: stopped?.url ?? (stopped?.port == null ? null : `port ${stopped.port}`),
    reason: serverStopped ? null : (stopped?.detail ?? 'the dev server did not stop'),
    // A refused release leaves each kept row without a reason; dev:stop's refusal is that reason.
    devices: release
      ? stopped?.devices?.map((device) =>
          device.released || device.reason != null || stopped.deviceError == null
            ? device
            : { ...device, reason: whatAndHow(stopped.deviceError) }
        )
      : undefined,
  };
}

export function createDevServerDeps(ctx: SmokeDepsContext) {
  const { projectRoot, options } = ctx;
  const server: DevServerState = { keepBoundDevice: false, spawnedPid: null };
  return {
    discoverDevServer: (explicitUrl) =>
      discoverDevServerAsync(explicitUrl ?? undefined, {
        timeoutMs: DISCOVERY_TIMEOUT_MS,
        projectRoot,
      }),
    startDevServer: () => startDevServer(ctx, server),
    stopDevServer: () => stopDevServer(ctx, server),
    waitForBundlerReady: (devServerUrl, timeoutMs) =>
      waitForBundlerReadyAsync(devServerUrl, { timeoutMs, projectRoot }),
    checkEntryBundle: (devServerUrl, timeoutMs) =>
      checkEntryBundleAsync(devServerUrl, { platform: options.platform, timeoutMs, projectRoot }),
  } satisfies Partial<SmokeDeps>;
}
