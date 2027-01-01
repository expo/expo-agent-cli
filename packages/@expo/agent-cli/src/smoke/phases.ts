// @ref llp/0005-runtime-loop-tools.rfc.md §The smoke gate
// @ref llp/0010-agent-conventions.rfc.md §Exit codes
// Every phase asks the function an existing command already calls, never a subprocess of itself.
//
// The phases and where each one comes from:
//
// | phase              | the command whose question it is | the function                |
// | ------------------ | -------------------------------- | --------------------------- |
// | `start-dev-server` | `dev --detach` (conditional)     | `devDetachAsync`            |
// | `dev-server`       | every runtime command            | `discoverDevServerAsync`    |
// | `bundler-ready`    | this command only                | `waitForBundlerReadyAsync`  |
// | `bundle`           | this command, `runtime:reload`   | `checkEntryBundleAsync`     |
// | `start-session`    | `dev --eas` (conditional)        | `ensureEasSessionAsync`     |
// | `boot-device`      | `dev` (conditional)              | `acquireDeviceAsync`        |
// | `install-app`      | (new, conditional)               | `installExpoGoAsync`        |
// | `app`              | this command only                | `waitForAppConnectionAsync` |
// | `reload`           | `runtime:reload`                 | `runRungOneAsync`           |
// | `route`            | `navigate`                       | `openRouteAsync`            |
// | `runtime`          | `runtime:eval`                   | `CdpClient.evaluateAsync`   |
// | `errors`           | `runtime:errors`                 | `CdpRuntimeErrorCollector`  |
// | `screenshot`       | (new)                            | `captureScreenshotAsync`    |
//
// The conditional phases are acts: reported only when performed, never charged to `--timeout`, and
// each registers its undo before it acts. A booted device registers its release only after a reused
// dev server; after a started one, `dev:stop --release` releases it (llp/0035 §Lifecycle smoke).

import type { ReleasedDevice } from '../deviceBinding';
import { EXIT_OK, EXIT_OUTCOME_FAILED, EXIT_OUTCOME_TIMEOUT } from '../exitCodes';
import type { RuntimeAppObservation } from '../runtime/cdpClient';
import { selectedDeviceId } from '../runtime/targetSelection';
import { firstLine } from '../utils/text';
import type { RegisteredCleanup, SmokeDeps, SmokeRun, SmokeRunContext } from './contract';
import { stopWithPicture } from './walk/capture';
import type { SmokeOptions } from './resolveOptions';
import { appendReason, isFailingRecord } from './results';
import type { SmokeCleanupJson, SmokeEnvironmentJson, SmokeOutcome } from './types';
import { appFitStep, appStep } from './walk/app';
import { bundlerReadyStep, bundleStep } from './walk/bundle';
import { prepareDeviceStep } from './walk/device';
import { devServerStep } from './walk/devServer';
import { reloadStep, routeStep, runtimeAndErrorsStep } from './walk/reads';
import { screenStep } from './walk/screen';
import { createPhaseWalk, type WalkRun } from './walk/walk';
import type { OutcomeExitCode } from '../exitCodes';

// llp/0010 §Exit codes: after `20` fix something, after `22` look again.
export function smokeExitCode(outcome: SmokeOutcome): OutcomeExitCode {
  switch (outcome) {
    case 'passed':
      return EXIT_OK;
    case 'failed':
      return EXIT_OUTCOME_FAILED;
    default:
      return EXIT_OUTCOME_TIMEOUT;
  }
}

async function addNativeCrashEvidenceAsync(
  deps: SmokeDeps,
  run: WalkRun,
  startedAt: number
): Promise<void> {
  const scanStartedAt = deps.now();
  const native = await deps.readNativeCrashes(run, startedAt);
  if (native.check) run.nativeCrashCheck = native.check;
  const errors = run.phases.find((phase) => phase.id === 'errors');
  if (errors && native.check) {
    errors.ms += deps.now() - scanStartedAt;
    if (errors.status === 'skipped') {
      errors.status = 'inconclusive';
      appendReason(errors, 'checked the bound device for native crashes');
    }
  }
  if (native.records.length > 0) {
    run.errors = [...run.errors, ...native.records];
    run.outcome = 'failed';
    if (errors) {
      const reason = `${native.records.length} native crash ${native.records.length === 1 ? 'report' : 'reports'} matched the app on its bound device`;
      if (errors.status === 'failed') appendReason(errors, reason);
      else errors.reason = reason;
      errors.status = 'failed';
    }
  }
}

// Never throws about the app. A tool failure (a bad route, a bad URL) propagates as exit `1`.
export async function runSmokePhasesAsync(
  deps: SmokeDeps,
  options: SmokeOptions
): Promise<SmokeRun> {
  const startedAt = deps.now();
  const cleanups: RegisteredCleanup[] = [];
  const environment: SmokeEnvironmentJson = {
    devServer: 'absent',
    device: 'absent',
    deviceChoice: null,
    boundDevice: null,
    cleanup: [],
  };

  // `durationMs` includes the cleanup: the caller waited for it too.
  try {
    const run = await runPhasesAsync(deps, options, {
      startedAt,
      cleanups,
      environment,
    });
    const app = run.phases.find((phase) => phase.id === 'app');
    if (
      app &&
      app.status !== 'skipped' &&
      run.projectRootMatched !== false &&
      run.cloudRoute !== 'required' &&
      run.deviceBackend !== 'cloud'
    ) {
      await addNativeCrashEvidenceAsync(deps, run, startedAt);
    }
    // Read off the run rather than probed, so a healthy run touches no device tool.
    if (environment.device === 'absent' && run.deviceId != null) {
      environment.device = 'reused';
    }
    if (environment.device === 'reused' && environment.boundDevice == null) {
      const existing = deps.readBoundDevice();
      if (existing != null && existing.id === run.deviceId) {
        environment.boundDevice = {
          ...existing,
          action: 'existing',
          released: null,
          shutDown: false,
        };
      }
    }
    await releaseAsync(deps, cleanups, environment);
    return { ...run, environment, durationMs: deps.now() - startedAt };
  } catch (error: unknown) {
    await releaseAsync(deps, cleanups, environment);
    throw error;
  }
}

// Newest first: an app left on a stopped dev server is worse than the reverse.
// @ref llp/0005-runtime-loop-tools.rfc.md §The run brings its own environment
// Never throws: a failed cleanup is reported, not folded into the verdict.
async function releaseAsync(
  deps: SmokeDeps,
  cleanups: RegisteredCleanup[],
  environment: SmokeEnvironmentJson
): Promise<void> {
  const released: SmokeCleanupJson[] = [];
  const devices: ReleasedDevice[] = [];
  for (const cleanup of [...cleanups].reverse()) {
    const at = deps.now();
    try {
      const result = await cleanup.release();
      devices.push(...(result.devices ?? []));
      released.push({
        resource: cleanup.resource,
        target: result.target ?? cleanup.target,
        ok: result.ok,
        reason: result.ok ? null : (result.reason ?? 'no reason was given'),
        ms: deps.now() - at,
      });
      if (cleanup.resource === 'dev-server') {
        for (const device of result.devices ?? []) {
          released.push({
            resource: 'device',
            target: device.id,
            ok: device.released === true,
            reason: device.released ? null : (device.reason ?? 'no reason was given'),
            ms: deps.now() - at,
          });
        }
      }
    } catch (error: unknown) {
      released.push({
        resource: cleanup.resource,
        target: cleanup.target,
        ok: false,
        reason: `the cleanup itself failed: ${error instanceof Error ? firstLine(error.message) : String(error)}`,
        ms: deps.now() - at,
      });
    }
  }
  environment.cleanup = released;
  const bound = environment.boundDevice;
  const device = bound && devices.find(({ id }) => id === bound.id);
  if (bound && device) {
    bound.released = device.released;
    bound.shutDown = device.shutDown;
  }
}

function sameObservedApp(probe: RuntimeAppObservation, window: RuntimeAppObservation): boolean {
  const left = probe.scope;
  const right = window.scope;
  return (
    probe.appId === window.appId &&
    left.platform?.value === right.platform?.value &&
    left.bound === right.bound &&
    left.boundAt === right.boundAt &&
    left.device?.backend === right.device?.backend &&
    (left.device && selectedDeviceId(left.device)) ===
      (right.device && selectedDeviceId(right.device))
  );
}

async function runPhasesAsync(
  deps: SmokeDeps,
  options: SmokeOptions,
  ctx: SmokeRunContext
): Promise<WalkRun> {
  const walk = createPhaseWalk(deps, options, ctx);

  const found = await devServerStep(walk);
  if ('stop' in found) return found.stop;
  const ready = await bundlerReadyStep(walk);
  if ('stop' in ready) return ready.stop;
  const bundled = await bundleStep(walk);
  if ('stop' in bundled) return bundled.stop;
  const device = await prepareDeviceStep(walk);
  if ('stop' in device) return device.stop;
  const attached = await appStep(walk, device.next);
  if ('stop' in attached) return attached.stop;
  const appFit = await appFitStep(walk, attached.next);
  await reloadStep(walk);
  const routed = await routeStep(walk);
  if ('stop' in routed) return routed.stop;
  const { runtime, collected } = await runtimeAndErrorsStep(walk);
  await screenStep(walk, runtime);

  // `passed` needs a readable runtime, a window of the code on disk (@ref ./walk/reads §reloadStep),
  // an app that fits, and the screen under test. An error the app reported wins over all of them.
  const threw = collected.records.some(isFailingRecord);
  const sessionKnown = walk.report.reload.disposition !== 'unproved';
  // @ref llp/0005 §Expo Go is only a target for a project that fits in it, and §The screen that
  // the app shows. These two rows hold the findings.
  const isAppUnderTest = walk.phases.every(
    ({ id, status }) => (id !== 'app' && id !== 'route') || status !== 'inconclusive'
  );
  const outcome = threw
    ? 'failed'
    : runtime.ok && collected.ok && sessionKnown && isAppUnderTest
      ? 'passed'
      : 'inconclusive';

  const probe = runtime.observation;
  const window = collected.observation;
  let observation = window ?? probe;
  if (probe && window && probe.answeredAt != null && sameObservedApp(probe, window)) {
    observation = {
      ...window,
      answeredAt: Math.max(probe.answeredAt, window.answeredAt ?? probe.answeredAt),
    };
  }

  // The settle already ran before the runtime read on this path.
  return stopWithPicture(walk, outcome, 'project', {
    observation,
    runtimeSupported: runtime.unsupported ? false : runtime.ok ? true : null,
    ...appFit,
    windowMs: options.windowMs,
    errors: collected.records,
  });
}
