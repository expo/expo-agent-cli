// @ref llp/0004-smart-start-and-project-state.rfc.md §Dev-server lock
// The dev-server lock: a listening socket that answers where this project's dev server is.
//
// Why a socket and not a file: a file records a fact, and a record of a running process outlives
// the process. Every reader then has to guess whether what it read is still true, which is the
// bug the legacy `packager-info.json` had. A socket cannot lie about liveness — a reader that got
// an answer got it from a process that was alive when it answered.

export { DEV_LOCK_PIPE_PREFIX, DEV_LOCK_SOCKET_NAME, lockAddressFor } from './address';
export type { DevLockAddress } from './address';
export {
  DEV_LOCK_CONNECT_TIMEOUT_MS,
  holderOf,
  lockServesExpoGo,
  probeDevServerLockAsync,
  readDevRunAsync,
  readDevServerLockAsync,
  servedTarget,
} from './client';
export type { DevLockProbe } from './client';
export { publishDevServerPortAsync, publishPlannedPortAsync } from './publishPort';
export { RunLock, withRunLockAsync } from './runLock';
export type { PublishOutcome } from './runLock';
export { namesServer } from './runState';
export {
  DEFAULT_DEV_SERVER_PORT,
  PORT_WATCH_TIMEOUT_MS,
  hasGoFlag,
  readLastLoggedDevServerPort,
  readPortArg,
  resolveDevServerPortAsync,
} from './port';
export type { ResolvedDevServerPort, ResolveDevServerPortOptions } from './port';
export { acquireDevServerLockAsync } from './server';
export type { DevServerLockResult } from './server';
export type {
  DevAppOpenResult,
  DevRunApp,
  DevRunInfo,
  DevServerLockHandle,
  DevServerLockInfo,
  FailedAppOpen,
  PlanningRunInfo,
} from './types';
