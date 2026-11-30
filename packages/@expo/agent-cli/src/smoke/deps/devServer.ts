import chalk from 'chalk';

import { devDetachAsync } from '../../dev/detachAsync';
import type { DetachedRun } from '../../dev/detachReport';
import { readDevServerLockAsync } from '../../devLock';
import { resolveDevOptions } from '../../dev/resolveOptions';
import { resolveDevStopOptions } from '../../dev/resolveStopOptions';
import { isProcessAlive } from '../../dev/processLiveness';
import { POLL_INTERVAL_MS, signalProcessAsync } from '../../dev/processStop';
import { devStopAsync, type DevStopResultJson } from '../../dev/stopAsync';
import { inspectBindingAsync } from '../../deviceBinding';
import { event } from '../../events';
import * as Log from '../../log';
import { checkEntryBundleAsync } from '../../runtime/bundleCheck';
import { discoverDevServerAsync } from '../../runtime/discoverDevServer';
import { waitForBundlerReadyAsync } from '../../runtime/waitReady';
import { localRequirement } from '../../toolchain/runsOn';
import { NATIVE_BUILD_TIMEOUT_MS } from '../../utils/nativeBuild';
import { firstLine } from '../../utils/text';
import type { SmokeDeps, SmokeReleaseResult } from '../contract';
import { smokeCommand } from '../suggest';
import { whatAndHow } from './reasons';
import { deviceBoundByStart, START_DEV_SERVER_ARGV, startPortArgs } from './startArgs';
import type { SmokeDepsContext } from './shared';

/** What the start phase tells the stop phase. */
interface DevServerState {
  /** Whether the device the start found was already running. */
  keepBoundDevice: boolean;
  /** The pid of the `dev` child this run spawned. Null when it spawned none. */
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

/** How long this run's child gets after each signal. */
const CHILD_STOP_TIMEOUT_MS = 10_000;

/**
 * Stop this run's child that does not hold the lock. A `dev` run ends its current step on SIGTERM,
 * and that ends its `expo run:*` child too (@ref ../../dev/runSteps §withSignalsAsync).
 */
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

/** How long discovery may spend on each candidate port. Short: a dev server that is up answers. */
const DISCOVERY_TIMEOUT_MS = 800;

function discoverDevServer(
  ctx: SmokeDepsContext,
  explicitUrl: string | null
): ReturnType<SmokeDeps['discoverDevServer']> {
  const { projectRoot } = ctx;
  return discoverDevServerAsync(explicitUrl ?? undefined, {
    timeoutMs: DISCOVERY_TIMEOUT_MS,
    projectRoot,
  });
}

// The detach path of `@expo/agent-cli dev`, with the readiness wait on: a foreground start would never
// return, and this run has seven more phases to perform (llp/0004 §Daemonization).
// The argv is `START_DEV_SERVER_ARGV`, whose documentation says why it carries `--no-open`.
async function startDevServer(
  ctx: SmokeDepsContext,
  server: DevServerState
): ReturnType<SmokeDeps['startDevServer']> {
  const { projectRoot, options } = ctx;
  // @ref llp/0005-runtime-loop-tools.rfc.md §It builds what the app needs, and says so first
  //
  // This used to refuse. The detached child runs whatever plan it makes, and for a project
  // whose development build is missing or stale that plan is a compiler — so the gate named
  // `dev` and stopped, which is a correct instruction and a dead end for a loop that cannot
  // leave itself to take it.
  //
  // It now runs the plan, and **says so before it starts**. A command that silently blocks for
  // twenty minutes is indistinguishable from one that has hung, so the one thing the caller
  // needs is the sentence that tells them which it is. On stderr, because stdout carries one
  // JSON object and nothing else (llp/0006 §Output contract), and as an event too so a reader
  // of the stream sees it without parsing English.
  server.keepBoundDevice = true;
  const target = await ctx.targetAsync();
  // @ref llp/0015-backend-selection-and-config.rfc.md §The selection — named, not taken. A
  // build that would land on EAS because this machine cannot build, and that nobody asked for,
  // uses EAS credits: the gate says so and stops, before anything is spawned. `--eas` takes it.
  if (target.buildLocation?.runsOn === 'eas' && target.buildLocation.selection?.implicit) {
    return {
      ok: false,
      devServerUrl: null,
      built: false,
      started: false,
      reason: `this machine cannot build for ${options.platform} (${target.buildLocation.selection.because}) and the build would land on EAS, which uses EAS credits — so it is not started without being asked. Run "${smokeCommand(options.platform)} --eas" to build there and gate the app on an EAS Simulator session, or install ${localRequirement(options.platform)} and run this again`,
    };
  }
  if (target.buildLocation != null) {
    // `runsOn` is where it compiles: this machine, or EAS. Worth saying, because the two have
    // very different costs and the caller may not have chosen either on purpose.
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
    // @ref ./shared §forgetTarget — the build below rewrites the app config, so the answer
    // read above is about the project as it was before it.
    ctx.forgetTarget();
  }
  const before = ctx.ownBinding();
  const state =
    before &&
    (await inspectBindingAsync(projectRoot, options.platform, before.device.backend)).state;
  const beforeUp = state === 'up' || state === 'unknown';
  server.keepBoundDevice = beforeUp;
  const argv = [
    `--${options.platform}`,
    ...START_DEV_SERVER_ARGV,
    // @ref llp/0027-everything-on-eas.rfc.md §smoke — the device is on EAS, so the dev server
    // is tunnelled and a build the plan needs is the simulator profile on EAS Build. `--no-open`
    // above keeps the session start this run's own (`ensureEasSession`).
    ...(ctx.cloudRoute.current === 'required' ? ['--eas'] : []),
    ...startPortArgs(options.devServerUrl),
  ];
  let detached: DetachedRun;
  try {
    // `print: false`: the detached start is one phase of this run, and this run prints one
    // report. Its `cli:dev_detach` event is still emitted, so nothing about it is hidden.
    //
    // The budgets are not `--timeout`, which bounds the phases that read the app. A plan that builds
    // gets the build budget from the spawn, so the steps before the child's `building` lock count
    // against it too. Otherwise the budget is `dev --detach --wait-ready`'s own
    // (@ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization).
    const devOptions = resolveDevOptions(argv);
    if (built) devOptions.detachTimeoutMs = NATIVE_BUILD_TIMEOUT_MS;
    detached = await devDetachAsync(projectRoot, devOptions, {
      print: false,
      reuseRunning: true,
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
  // Discovery finds it through the lock the detached run publishes, which is the same way
  // every other command finds a dev server this CLI started.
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

// `dev:stop`'s own act, through `dev:stop`'s own function, with its report suppressed: this
// run prints one report and the stop is a line in it. Everything that makes the stop safe is
// that command's — it signals the pid the project's lock names, and with no lock only the dev
// server a killed run of this project left, so a cleanup never takes down a server a person started.
async function stopDevServer(
  ctx: SmokeDepsContext,
  server: DevServerState
): ReturnType<SmokeDeps['stopDevServer']> {
  const { projectRoot, options } = ctx;
  // The lock can change hands during the run: a run that took it after this one's child ended is
  // not this run's to stop. This run's child that lost the lock is, and nothing else stops it.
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

function waitForBundlerReady(
  ctx: SmokeDepsContext,
  devServerUrl: string,
  timeoutMs: number
): ReturnType<SmokeDeps['waitForBundlerReady']> {
  const { projectRoot } = ctx;
  return waitForBundlerReadyAsync(devServerUrl, { timeoutMs, projectRoot });
}

function checkEntryBundle(
  ctx: SmokeDepsContext,
  devServerUrl: string,
  timeoutMs: number
): ReturnType<SmokeDeps['checkEntryBundle']> {
  const { projectRoot, options } = ctx;
  return checkEntryBundleAsync(devServerUrl, {
    platform: options.platform,
    timeoutMs,
    projectRoot,
  });
}

/** The dev-server deps of one run. `keepBoundDevice` is the start phase's note to the stop phase. */
export function createDevServerDeps(ctx: SmokeDepsContext) {
  const server: DevServerState = { keepBoundDevice: false, spawnedPid: null };
  return {
    discoverDevServer: (explicitUrl) => discoverDevServer(ctx, explicitUrl),
    startDevServer: () => startDevServer(ctx, server),
    stopDevServer: () => stopDevServer(ctx, server),
    waitForBundlerReady: (devServerUrl, timeoutMs) =>
      waitForBundlerReady(ctx, devServerUrl, timeoutMs),
    checkEntryBundle: (devServerUrl, timeoutMs) => checkEntryBundle(ctx, devServerUrl, timeoutMs),
  } satisfies Partial<SmokeDeps>;
}
