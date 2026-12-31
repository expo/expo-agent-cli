import { describeSkippedApps } from '../../runtime/targetSelection';
import type { AppConnectionResult } from '../../runtime/waitReady';
import { stopWithPicture } from './capture';
import type { SmokeAppFit, SmokeRun } from '../contract';
import { appendReason } from '../results';
import { APP_PROBE_MS } from '../timeouts';
import type { SmokePhase, SmokePhaseStatus } from '../types';
import type { DeviceReady } from './device';
import type { PhaseWalk, Step, WalkRun } from './walk';

const ROOT_ROUTE = '/';

interface AppOpen {
  pendingRoute?: string;
  connection: AppConnectionResult;
  /** @ref llp/0005-runtime-loop-tools.rfc.md §A refused link is a device without the app */
  refused: { fit: SmokeAppFit | null } | null;
}

export async function appStep(walk: PhaseWalk, ready: DeviceReady): Promise<Step<SmokePhase>> {
  const {
    value: { connection, refused, pendingRoute },
    phase,
  } = await walk.record('app', () => openAppAsync(walk, ready), {
    bootstrap: () => walk.app.openedByThisRun && walk.coldEnvironment(),
  });

  const { appsConnected, skippedApps } = connection;
  Object.assign(walk.report, { appsConnected, skippedApps });
  if (appsConnected === 0) {
    return { stop: await noAppExit(walk, phase, refused) };
  }
  if (pendingRoute != null) {
    walk.skipRest('reload', 'the project was not ready for the requested route', 'screenshot');
    return { stop: await stopWithPicture(walk, 'inconclusive', 'route-pending') };
  }
  return { next: phase };
}

async function openAppAsync(
  walk: PhaseWalk,
  { firstConnection, appReplaced }: DeviceReady
): Promise<{ status: SmokePhaseStatus; reason?: string | null; value: AppOpen }> {
  const { deps, options, environment } = walk;
  const { devServerUrl } = walk.report;
  const first =
    firstConnection ??
    (await deps.waitForAppConnection(devServerUrl, Math.min(walk.remaining(), APP_PROBE_MS)));
  // After an install, an attached count describes the process the install ended. A session we
  // created needs one normal open to bind the agent-device controller for screenshots.
  const needsCloudController =
    walk.deps.cloudRoute.current === 'required' && environment.device === 'booted';
  if (!appReplaced && first.appsConnected > 0 && !needsCloudController) {
    return { status: 'ok' as const, value: { connection: first, refused: null } };
  }

  const device = await walk.deps.probeDevice();
  if (device.deviceId == null) {
    return {
      status: 'inconclusive' as const,
      reason: `no app is connected to the dev server, and ${device.reason ?? 'no device was found to open one on'}`,
      value: { connection: first, refused: null },
    };
  }

  // One budget across the open and the wait after it. The open already waits for the app to attach,
  // so two budgets would double a cold run's wait for an app that never comes.
  // @ref llp/0005-runtime-loop-tools.rfc.md §The gate says what it is doing while it does it
  const attachDeadline = deps.now() + walk.attachBudget();
  deps.progress('app', Math.max(0, attachDeadline - deps.now()));
  const opened = await deps.openRoute(
    options.route ?? ROOT_ROUTE,
    devServerUrl,
    Math.max(0, attachDeadline - deps.now()),
    options.route == null ? 'project-only' : 'project-then-route'
  );
  walk.app.noteOpened(opened);
  if (opened.exitCode !== 0) {
    // @ref llp/0005-runtime-loop-tools.rfc.md §A refused link is a device without the app
    const fit = await deps.explainSilentApp(opened.deviceId, opened.deviceBackend);
    return {
      status: 'failed' as const,
      reason: [
        `no app was connected, and the device refused the deep link that would have opened one ("${opened.command}" exited ${opened.exitCode ?? 'on a signal'})`,
        fit?.mismatch,
      ]
        .filter(Boolean)
        .join(' · '),
      value: {
        connection: appReplaced ? { ...first, appsConnected: 0 } : first,
        refused: { fit },
      },
    };
  }

  // @ref ../timeouts §APP_ATTACH_TIMEOUT_MS
  const second = await deps.waitForAppConnection(
    devServerUrl,
    Math.max(0, attachDeadline - deps.now())
  );
  if (
    opened.expoGoProjectOpen === 'project-then-route' &&
    second.appsConnected > 0 &&
    opened.attach.loaded !== true
  ) {
    return {
      status: 'inconclusive',
      reason: opened.attach.reason ?? 'could not confirm that the Expo Go project loaded',
      value: { connection: second, refused: null, pendingRoute: opened.route },
    };
  }
  return second.appsConnected > 0
    ? {
        status: 'ok' as const,
        reason: `opened ${opened.url} to connect one`,
        value: { connection: second, refused: null },
      }
    : {
        status: 'inconclusive' as const,
        reason: `${opened.url} was opened on the device and no app had attached when the budget ran out`,
        value: { connection: second, refused: null },
      };
}

async function noAppExit(
  walk: PhaseWalk,
  appPhase: SmokePhase,
  refused: AppOpen['refused']
): Promise<WalkRun> {
  const { deps, report } = walk;
  const { skippedApps } = report;
  if (skippedApps.length > 0) appendReason(appPhase, describeSkippedApps(skippedApps));
  // @ref ../contract §SmokeDeps.explainSilentApp
  // The refused-open path already asked and already said it, so it is not appended twice.
  const silent = refused
    ? refused.fit
    : await deps.explainSilentApp(report.deviceId, report.deviceBackend);
  if (refused == null && silent?.mismatch != null) {
    appendReason(appPhase, silent.mismatch);
  }

  walk.skipRest('reload', 'no app is connected, so there was nothing to read', 'screenshot');
  return stopWithPicture(
    walk,
    appPhase.status === 'failed' ? 'failed' : 'inconclusive',
    walk.app.showingWithoutApp(),
    {
      appMismatch: silent?.mismatch ?? null,
      appMismatchKind: silent?.kind ?? null,
      mismatchOnSession: silent?.onSession,
    }
  );
}

// @ref llp/0005-runtime-loop-tools.rfc.md §Expo Go is only a target for a project that fits in it
// Downgrades the `app` row rather than stopping: later phases still read and photograph the app.
// Returned rather than written into the report: an exit before the verdict does not report it.
export async function appFitStep(
  walk: PhaseWalk,
  appPhase: SmokePhase
): Promise<
  Pick<SmokeRun, 'appMismatch' | 'appMismatchKind' | 'expoGoPlace' | 'mismatchOnSession'>
> {
  const appFit = await walk.deps.checkAppFitsProject(walk.report.devServerUrl);
  const appMismatch = appFit.mismatch;
  if (appMismatch != null) {
    appPhase.status = 'inconclusive';
    appPhase.reason = appMismatch;
  } else if (appFit.note != null) {
    appendReason(appPhase, appFit.note);
  }
  return {
    appMismatch,
    appMismatchKind: appFit.kind,
    expoGoPlace: appFit.expoGoPlace,
    mismatchOnSession: appFit.onSession,
  };
}
