// @ref llp/0021-honest-reports.rfc.md §How they show up
// The `next` line of `status`: which platform it is for, which port a re-run keeps, and the command
// that gets this worktree a device. Pure: `statusAsync` reads the facts, and this decides.

import type { DevRunInfo, DevServerLockInfo } from '../devLock';
import { localPortOf } from '../devLock/port';
import { withDevServerPort, withoutPortArgs } from '../dev/forwardedArgs';
import type { LastDevRequest } from '../dev/lastRequest';
import { RUN_PHASE } from '../dev/runPhase';
import { deviceCommand } from '../deviceBinding/errors';
import type { BindingSummary } from '../deviceBinding/summary';
import type { BindingFault, DevicePlatform } from '../deviceBinding/types';
import type { CheckStatus } from '../installedApp/installedAppAsync';
import type { LastBuildRecord } from '../plan/lastBuild';
import { rebuildNeed } from '../plan/rebuildNeed';
import { rerunDevCommand, savedRequestArgs } from '../plan/rerun';
import type { DeviceBackend, NativePlatform, PlanPlatform, RebuildNeed } from '../plan/types';
import { PROGRAM_PREFIX } from '../programName';
import { INSTALL_DEPENDENCIES_COMMAND } from '../project/expoApp';
import { describeVersionMismatches } from '../project/versionMismatches';
import type { ProjectState, StartPlan } from '../project/types';
import { buildNextActionStatus, resolveDefaultPlatform } from './sections';
import type { DevServerStatus, LocalDeviceStatus, NextActionStatus } from './types';

/**
 * The cloud bindings `status` acts on. Recorded evidence only: a live cloud binding, never a
 * `gone` one. Status makes no session service call. A cloud binding is `gone` only when its lease
 * expired; the session itself is not checked.
 */
export function cloudBindings(bindings: BindingSummary[]): {
  cloud: BindingSummary[];
  expiredCloud: BindingSummary[];
} {
  return {
    cloud: bindings.filter((entry) => entry.backend === 'cloud' && entry.state === 'recorded'),
    expiredCloud: bindings.filter((entry) => entry.backend === 'cloud' && entry.state === 'gone'),
  };
}

/** What the recorded bindings say about one platform's device. */
function bindingsFor(
  bindings: BindingSummary[],
  platform: PlanPlatform,
  now: number
): {
  cloud: BindingSummary[];
  /** The platform of the cloud session `next` can verify against: this one's, else any. */
  cloudPlatform: BindingSummary['platform'] | null;
  bound: BindingSummary[];
  liveBound: boolean;
  /** This platform's EAS Simulator session whose lease expired, when nothing else is bound. */
  expiredSession: BindingSummary | undefined;
} {
  const { cloud, expiredCloud } = cloudBindings(bindings);
  const bound = bindings.filter((entry) => entry.platform === platform);
  const liveBound = bound.some((entry) => Date.parse(entry.expiresAt) > now);
  return {
    cloud,
    cloudPlatform:
      (cloud.find((entry) => entry.platform === platform) ?? cloud[0])?.platform ?? null,
    bound,
    liveBound,
    expiredSession:
      cloud.length === 0 && !liveBound
        ? expiredCloud.find((entry) => entry.platform === platform)
        : undefined,
  };
}

export interface NextTargetFacts {
  /** The platform the caller named, if any. */
  platform?: PlanPlatform;
  /** Explicit --dev-server-url. */
  devServerUrl: string | null;
  /** This project's dev-server lock, in any phase. */
  ownLock: DevRunInfo | null;
  request: LastDevRequest | null;
  bindings: BindingSummary[];
  devServer: DevServerStatus | null;
  state: ProjectState;
  /** Whether something listens on the port, or the `dev` run of another worktree has it. */
  isPortHeldAsync(port: number): Promise<boolean>;
}

/** The platform `next` is for, and the local port a re-run of `dev` keeps when the caller typed one. */
export async function resolveNextTargetAsync({
  platform: named,
  devServerUrl,
  ownLock,
  request,
  bindings,
  devServer,
  state,
  isPortHeldAsync,
}: NextTargetFacts): Promise<{ platform: PlanPlatform; recoveryPort: number | null }> {
  const ownServer = servingLock(ownLock);
  const boundPlatforms = [...new Set(bindings.map((entry) => entry.platform))];
  const platform =
    named ??
    ownServer?.easPlatform ??
    request?.platform ??
    (boundPlatforms.length === 1 ? boundPlatforms[0]! : resolveDefaultPlatform(state));
  const typedPort = request?.port ?? null;
  const requestedPort =
    devServerUrl != null ? localPortOf(devServerUrl) : typedPort && (ownServer?.port ?? typedPort);
  if (requestedPort == null) return { platform, recoveryPort: null };
  // `dev` refuses a `--port` that something else holds. The lock names its port before Metro binds
  // it, so another project's server can answer there.
  const isOwnPort =
    (ownLock?.port === requestedPort &&
      !devServer?.foreignServers?.some(({ port }) => port === requestedPort)) ||
    (devServer?.running &&
      devServer.projectRootMatched !== false &&
      localPortOf(devServer.url) === requestedPort);
  const keepsPort = isOwnPort || !(await isPortHeldAsync(requestedPort));
  return { platform, recoveryPort: keepsPort ? requestedPort : null };
}

/** What the next line reads from the machine, kept out of the choice so the choice stays pure. */
export interface NextActionHost {
  now: number;
  devicesDisabled: boolean;
  bindsPlatform(platform: DevicePlatform): boolean;
  childStartsSession(lock: DevServerLockInfo, platform: NativePlatform): boolean;
  /** The fault of an own local binding file that gives no binding, or null. */
  bindingFault(platform: DevicePlatform): BindingFault | null;
  /** Whether the run writes the log that `dev:logs` reads. A run in a terminal does not. */
  runHasLog(pid: number): boolean;
}

export interface NextActionFacts {
  state: ProjectState;
  record: LastBuildRecord;
  platform: PlanPlatform;
  recoveryPort: number | null;
  devServer: DevServerStatus | null;
  device: LocalDeviceStatus | null;
  /** Null when the binding registry could not be read. */
  bindings: BindingSummary[] | null;
  /** This project's dev-server lock, in any phase. */
  ownLock: DevRunInfo | null;
  request: LastDevRequest | null;
  deviceBackend: DeviceBackend;
  /** The plan `@expo/agent-cli dev` would make here, or null when it could not be made. */
  plan: StartPlan | null;
  /** The installed check's verdict for {@link platform}, or null when it did not run. */
  installed: CheckStatus | null;
  host: NextActionHost;
}

export function chooseNextAction(facts: NextActionFacts): NextActionStatus {
  const {
    state,
    record,
    platform,
    recoveryPort,
    devServer,
    device,
    bindings,
    ownLock,
    request,
    deviceBackend,
    plan,
    host,
  } = facts;
  const { cloud, cloudPlatform, bound, liveBound, expiredSession } = bindingsFor(
    bindings ?? [],
    platform,
    host.now
  );
  const recoveryPlan = plan && recoveryPort != null ? withDevServerPort(plan, recoveryPort) : plan;
  let next = buildNextActionStatus(
    state,
    record,
    platform,
    devServer,
    device,
    cloudPlatform,
    // @ref llp/0015-backend-selection-and-config.rfc.md §What `status` reports
    // The plan `@expo/agent-cli dev` would make *here* — the developer's config, this host and the
    // toolchain probe folded in — rather than the one the project's state alone implies. The two
    // differ on exactly the machines where it matters, and a `status` that reported
    // "expo run:ios" on a Linux box would be the report disagreeing with the command.
    recoveryPlan
  );
  const devNext = buildNextActionStatus(state, record, platform, null, device, null, recoveryPlan);
  const noRun =
    unservedRunNext(facts, devNext) ?? endedRunNext(devServer, cloud, platform, devNext);
  if (noRun) return noRun;
  const ownServer = servingLock(ownLock);
  // A recorded EAS session is the device, and a restart would build for a local one.
  const rebuild = cloud.length ? 'none' : rebuildBesideOwnServer(facts, ownServer, devNext);
  const { backend, devArgs, devCommand } = devRerun(platform, request, recoveryPort, devNext);
  if ((request || recoveryPort != null) && next.command.startsWith(`${PROGRAM_PREFIX} dev `))
    next.command =
      platform === 'web'
        ? `${PROGRAM_PREFIX} dev --web${devArgs.map((arg) => ` ${arg}`).join('')}`
        : devCommand;
  // An own server that runs this platform's EAS session needs no restart: dev --eas waits for it.
  const easServer = ownServer?.easPlatform === platform ? ownServer : null;
  if (expiredSession) {
    // @ref llp/0021-honest-reports.rfc.md §How they show up
    next = {
      ...devNext,
      command: deviceCommand(expiredSession.platform, { eas: true }),
      why: `The lease on the bound ${expiredSession.platform} EAS Simulator session ${expiredSession.id} expired. This command binds a session again.`,
    };
  } else if (
    platform !== 'web' &&
    (rebuild !== 'none' ||
      (bindings &&
        !liveBound &&
        // An app on an own EAS server can load from Metro while the session is not bound.
        !(
          devServer?.running &&
          devServer.appsConnected > 0 &&
          devServer.projectRootMatched !== false &&
          ownServer?.easPlatform !== platform
        ) &&
        cloud.length === 0 &&
        // `dev --eas` binds a cloud session and needs no local device tools. A project whose
        // config puts this platform on EAS gets no local-device step.
        (easServer != null ||
          (deviceBackend !== 'eas' && !host.devicesDisabled && host.bindsPlatform(platform)))))
  ) {
    // @ref llp/0021-honest-reports.rfc.md §How they show up
    const restart = ownServer != null && easServer == null ? restartStop(ownServer) : null;
    const fault = host.bindingFault(platform);
    // A re-run finds the running EAS Metro through its lock, which names its port: no --port.
    const command = easServer
      ? rerunDevCommand(platform, ['--eas', ...withoutPortArgs(devArgs.slice(backend ? 1 : 0))])
      : restart
        ? `${restart.stop} && ${devCommand}`
        : devCommand;
    const easWhy = easServer ? easServerWhy(host, easServer, platform) : null;
    next = {
      ...devNext,
      command: fault?.remove ? `${fault.remove} && ${command}` : command,
      why:
        ((fault?.remove === null ? `${fault.why} Let the CLI read it first.` : fault?.why) ??
          easWhy ??
          REBUILD_WHY[rebuild]?.(platform) ??
          (bound.length
            ? `The lease on the bound ${platform} device expired.`
            : `No ${platform} device is bound to this worktree.${restart ? ' The running dev server must restart to bind one.' : ''}`)) +
        (restart?.ends ?? ''),
    };
  }
  return installFirst(state, next);
}

/**
 * Whether the command of {@link chooseNextAction} installs an app. {@link installFirst} leaves the
 * steps out, so this reads the steps without it.
 */
export function installsApp(facts: NextActionFacts): boolean {
  const state = { ...facts.state, versionMismatches: [] };
  const { steps } = chooseNextAction({ ...facts, state });
  return steps.some(({ id, runsOn }) => runsOn != null || id === 'install-stored-build');
}

/**
 * The bare install before `next`, while an installed version is not the declared one. The steps are
 * left out: the install can change the plan.
 */
function installFirst(state: ProjectState, next: NextActionStatus): NextActionStatus {
  const mismatch = describeVersionMismatches(state.versionMismatches);
  if (!mismatch) return next;
  return {
    ...next,
    // A URL opens on another device, so no command can go in front of it.
    command: URL.canParse(next.command)
      ? next.command
      : `${INSTALL_DEPENDENCIES_COMMAND} && ${next.command}`,
    steps: [],
    why: [mismatch, next.why].filter(Boolean).join(' · '),
  };
}

const MUST_STOP = 'The plan builds, and the running dev server must stop first.';
const REBUILD_WHY: Partial<Record<RebuildNeed, (platform: NativePlatform) => string>> = {
  stored: (platform) =>
    `A stored ${platform} development build matches. The dev server must stop before dev installs it.`,
  missing: (platform) =>
    `The development build is not installed on the ${platform} device. The dev server must stop before dev installs it.`,
  proven: (platform) =>
    `The ${platform} app on the device was built before a native change. ${MUST_STOP}`,
  likely: (platform) =>
    `No recorded ${platform} build matches the project, and the device did not say what it has. ${MUST_STOP}`,
};

/**
 * The rebuild need beside an own server. A server with an EAS session is left alone, because its
 * stop ends the session.
 *
 * @ref llp/0004-smart-start-and-project-state.rfc.md §A native change beside a running dev server
 */
function rebuildBesideOwnServer(
  { platform, deviceBackend, devServer, installed }: NextActionFacts,
  ownServer: DevServerLockInfo | null,
  devNext: NextActionStatus
): RebuildNeed {
  const beside =
    platform !== 'web' &&
    deviceBackend !== 'eas' &&
    ownServer?.easPlatform === null &&
    devServer?.running &&
    devServer.projectRootMatched !== false &&
    localPortOf(devServer.url) === ownServer.port;
  return beside ? rebuildNeed(devNext, installed) : 'none';
}

/** Why `dev --eas` is the next step beside this platform's own EAS server. */
function easServerWhy(
  host: NextActionHost,
  easServer: DevServerLockInfo,
  platform: NativePlatform
) {
  return `${
    host.childStartsSession(easServer, platform)
      ? `The dev server's EAS Simulator session for ${platform} is starting.`
      : `The dev server's EAS Simulator session for ${platform} is not bound yet.`
  } This command waits for it, or reopens the app on the running Metro. No restart is needed.`;
}

/**
 * The stop before a local `dev` beside this project's own server. A plain `dev:stop` leaves a run
 * that still starts its EAS session holding the lock, so the `dev` after it would refuse; `--eas`
 * waits for that start and ends the session.
 */
function restartStop({ easPlatform }: DevServerLockInfo): { stop: string; ends: string } {
  return easPlatform == null
    ? { stop: `${PROGRAM_PREFIX} dev:stop`, ends: '' }
    : {
        stop: `${PROGRAM_PREFIX} dev:stop --eas`,
        ends: ` The stop also ends the dev server's ${easPlatform} EAS Simulator session, which bills until it stops.`,
      };
}

/** The live cloud binding this CLI started for `platform`, else any it started; null for none. */
function startedSession(cloud: BindingSummary[], platform: PlanPlatform): BindingSummary | null {
  const started = cloud.filter((entry) => entry.origin === 'started');
  return started.find((entry) => entry.platform === platform) ?? started[0] ?? null;
}

/**
 * `dev:stop --eas` for a dev server a killed `dev --eas` left beside its session
 * (`DevServerStatus.ownerEnded`); null otherwise.
 *
 * @ref llp/0004-smart-start-and-project-state.rfc.md §Status
 */
function endedRunNext(
  devServer: DevServerStatus | null,
  cloud: BindingSummary[],
  platform: PlanPlatform,
  devNext: NextActionStatus
): NextActionStatus | null {
  const session = devServer?.ownerEnded ? startedSession(cloud, platform) : null;
  if (!session) return null;
  return {
    ...devNext,
    command: `${PROGRAM_PREFIX} dev:stop --eas`,
    why: `the run that started this dev server and EAS session ${session.id} ended; this stops both`,
  };
}

/** The lock of a dev server that serves, or null for none or a run that does not serve. */
function servingLock(lock: DevRunInfo | null): DevServerLockInfo | null {
  return lock?.phase === 'serving' ? lock : null;
}

/**
 * The next step beside a run that does not serve, from its row of the phase table; null for no run
 * or one that serves.
 *
 * @ref llp/0004-smart-start-and-project-state.rfc.md §Dev-server lock — a run with no dev server
 * outranks every device step: each of them runs `dev`, which this run's lock refuses.
 */
function unservedRunNext(
  { ownLock, devServer, host }: NextActionFacts,
  devNext: NextActionStatus
): NextActionStatus | null {
  if (!ownLock) return null;
  const phase = devServer?.run?.phase ?? ownLock.phase;
  if (phase === 'serving') return null;
  const row = RUN_PHASE[phase];
  const prepares = phase === 'planning' || phase === 'building';
  const { command, does } = prepares && !host.runHasLog(ownLock.pid) ? RUN_PHASE.starting : row;
  return { ...devNext, command, why: `${row.state(ownLock)}. ${does}` };
}

/** The `dev` re-run that keeps the saved request's flags and the recovery port. */
function devRerun(
  platform: PlanPlatform,
  request: LastDevRequest | null,
  recoveryPort: number | null,
  devNext: NextActionStatus
): { backend: string | null; devArgs: string[]; devCommand: string } {
  const backend = request?.buildBackend ?? (devNext.command.includes(' --eas') ? 'eas' : null);
  const devArgs = [
    ...savedRequestArgs(request, backend),
    ...(recoveryPort != null ? ['--port', String(recoveryPort)] : []),
  ];
  const devCommand = rerunDevCommand(platform, devArgs, {
    device: backend === 'eas' ? undefined : request?.device,
  });
  return { backend, devArgs, devCommand };
}
