// @ref llp/0004-smart-start-and-project-state.rfc.md §Dev-server lock
import type { StartPlan } from '../project/types';

/** What the lock of a `dev` run answers in every phase. */
interface DevRunFacts {
  /** PID of the `@expo/agent-cli` process holding the lock, for a report that names the owner. */
  pid: number;
  /** Project the run was started for, as the lock holder resolved it. */
  projectRoot: string;
  /**
   * The platform of the EAS session this run opens the app on; null when the run opens no EAS
   * session.
   */
  easPlatform: 'ios' | 'android' | null;
  /**
   * The platform of the local device this run opens its app on; null when it opens none there
   * (`--no-open`, `--eas`, web, `start`, devices off), and for a lock held by an older CLI. A `dev --wait-ready`
   * follows only a build whose app is for its own platform.
   */
  localOpenPlatform: 'ios' | 'android' | null;
  /**
   * Whether this run's EAS open returned, bound or failed. False before that, and for a run with
   * no EAS open.
   */
  easOpenFinished: boolean;
  /** The plan the run announced. Absent before that, and for a lock held by an older CLI. */
  plan?: StartPlan;
  /** Null before the run has a device or an open, and for a lock held by an older CLI. */
  app: DevRunApp | null;
}

/**
 * What the lock answers while the run plans: it reads the project and gets its device ready, and
 * it has no dev server to name.
 *
 * @ref llp/0004-smart-start-and-project-state.rfc.md §Dev-server lock — a run that plans.
 */
export interface PlanningRunInfo extends DevRunFacts {
  phase: 'planning';
  /** Null, so a CLI that does not know this phase reads no dev server here. */
  port: null;
  url: null;
  /** When the run took the lock, as an ISO 8601 timestamp. */
  startedAt: string;
  /** The port the caller named with `--port`, or null. */
  namedPort: number | null;
  planningStep: DevPlanningStep;
}

/** What a run that plans does now: it reads the `project`, or gets its `device` ready. */
export type DevPlanningStep = 'project' | 'device';

/**
 * What the dev-server lock answers with: where the dev server of this project listens, and who
 * is holding the address open.
 *
 * A reader that gets this object got it from a process
 * that was alive a moment ago, because the answer travelled over a connection to that process —
 * there is no file to read, and so nothing to read out of date.
 */
export interface DevServerLockInfo extends DevRunFacts {
  /** Origin the dev server listens on, e.g. `http://127.0.0.1:8082`. */
  url: string;
  /** Port of {@link url}, split out so a caller does not have to parse it back. */
  port: number;
  /**
   * Whether {@link port} is the one the dev server reported binding. False while it is only the
   * port the run asked for, which the dev server has not confirmed yet.
   */
  portReported: boolean;
  /** When the step that serves on the lock was spawned, as an ISO 8601 timestamp. */
  startedAt: string;
  /**
   * Whether the dev server started with `--go`, so its links open Expo Go. False for a lock held by
   * an older CLI, and when no flag named the app.
   */
  expoGo: boolean;
  /**
   * What the run that holds the lock does now.
   *
   * @ref llp/0004-smart-start-and-project-state.rfc.md §Dev-server lock — the phase table.
   */
  phase: DevServerLockPhase;
  /** Present while this build is waiting to acquire a peer's local artifact lock. */
  sharedBuildWaiting?: true;
  /** The plan step while the run is building, when the holder publishes it. */
  step?: DevBuildStep;
}

/** The run that holds the lock, in any phase. */
export type DevRunInfo = PlanningRunInfo | DevServerLockInfo;

/** What a run did for the app on its one platform. */
export interface DevRunApp {
  platform: 'ios' | 'android';
  /** How the run got its local device; null when it has none (`--eas`). */
  device: 'created' | 'reused' | 'spawned' | 'explicit' | null;
  /** How the run's open of the app ended; null before that. */
  open: DevAppOpenResult | null;
}

export type DevAppOpenResult = { opened: true } | FailedAppOpen;

export interface FailedAppOpen {
  opened: false;
  /** The EAS session that was up when the open returned, or null. */
  sessionId: string | null;
  reason: string;
}

export interface DevBuildStep {
  name: string;
  index: number;
  total: number;
}

/**
 * `building`: a step before the dev-server step runs. `serving`: the dev-server step runs.
 * `finishing`: the dev-server step exited, and the run's EAS open has not returned.
 */
export type DevServerLockPhase = 'building' | 'serving' | 'finishing';

/** A held lock. Releasing it frees the address for the next dev server of this project. */
export interface DevServerLockHandle {
  /** Address the lock answers on, for reports and assertions. */
  address: string;
  /** Whether a stale socket file of a dead dev server had to be removed to take the address. */
  replacedStale: boolean;
  /** Stop answering and clean up the address. Safe to call more than once. */
  release(): void;
  /** What the lock answers now. */
  readonly info: DevRunInfo;
  /** Answer every later connection with `info` instead. */
  update(info: DevRunInfo): void;
  /**
   * Record the pid found listening on `port`, so a killed run's dev server can be proved
   * (`./runRecord`). Ignored when the lock answers for another port by now.
   */
  noteServerPid(port: number, serverPid: number): void;
}
