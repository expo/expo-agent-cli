// @ref llp/0004-smart-start-and-project-state.rfc.md §Dev-server lock

/**
 * What the dev-server lock answers with: where the dev server of this project listens, and who
 * is holding the address open.
 *
 * A reader that gets this object got it from a process
 * that was alive a moment ago, because the answer travelled over a connection to that process —
 * there is no file to read, and so nothing to read out of date.
 */
export interface DevServerLockInfo {
  /** Origin the dev server listens on, e.g. `http://127.0.0.1:8082`. */
  url: string;
  /** Port of {@link url}, split out so a caller does not have to parse it back. */
  port: number;
  /**
   * Whether {@link port} is the one the dev server reported binding. False while it is only the
   * port the run asked for, which the dev server has not confirmed yet.
   */
  portReported: boolean;
  /** PID of the `@expo/agent-cli` process holding the lock, for a report that names the owner. */
  pid: number;
  /** When the step that serves on the lock was spawned, as an ISO 8601 timestamp. */
  startedAt: string;
  /** Project the dev server was started for, as the lock holder resolved it. */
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
  readonly info: DevServerLockInfo;
  /** Answer every later connection with `info` instead. */
  update(info: DevServerLockInfo): void;
  /**
   * Record the pid found listening on `port`, so a killed run's dev server can be proved
   * (`./runRecord`). Ignored when the lock answers for another port by now.
   */
  noteServerPid(port: number, serverPid: number): void;
}

/**
 * A held address that answers nothing: its run plans, and has no dev server to name.
 *
 * @ref llp/0004-smart-start-and-project-state.rfc.md §Dev-server lock — a run that plans.
 */
export interface DevServerLockReservation {
  address: string;
  /** Whether a stale socket file of a dead dev server had to be removed to take the address. */
  replacedStale: boolean;
  /** Let go of the address. Safe to call more than once. */
  release(): void;
  /** Answer every later connection with `info`. The address is the returned lock from then on. */
  publish(info: DevServerLockInfo): DevServerLockHandle;
}
