// @ref llp/0004-smart-start-and-project-state.rfc.md §Dev-server lock — the transition table.
// What the run's lock says after each event. Pure: the writer (`RunLock`) does the socket work.

import type { ResolvedDevServerPort } from './port';
import type { DevServerLockInfo } from './types';

/** The run's EAS open: not started, running, or returned (bound or failed). */
export type EasOpen = 'none' | 'running' | 'returned';

/** Where the lock points: the last `published` port, or the port Metro reported since. */
export interface LockPort {
  port: number;
  source: ResolvedDevServerPort['source'];
  since: number;
  easPlatform: DevServerLockInfo['easPlatform'];
  expoGo: boolean;
}

/** A state in which the run holds the lock; its phase is the one the lock answers. */
export type HeldRunState = LockPort &
  (
    | { phase: 'building'; easOpen: EasOpen; sharedBuildWaiting?: boolean }
    | { phase: 'serving'; easOpen: EasOpen }
    /** Metro exited while the EAS open runs. */
    | { phase: 'finishing'; easOpen: 'running' }
  );

export type RunState =
  /** The run holds no lock: before the take, after a foreign port, or when the take failed. */
  | { phase: 'unlocked'; easOpen: EasOpen }
  /** The run plans: it holds the lock's address and names no dev server. No EAS open started. */
  | { phase: 'reserved' }
  | HeldRunState
  /** The run ended and let go of its lock. Nothing moves it again. */
  | { phase: 'released' };

export type RunEvent =
  /** The run took the lock's address at its start, with no port to name. */
  | { type: 'reserved' }
  /** The run's plan serves nothing, so the run names no dev server. */
  | { type: 'unreserved' }
  /** The run holds a lock for a step: the take before a build, a dev-server spawn, a port retry. */
  | ({ type: 'published'; phase: 'building' | 'serving' } & LockPort)
  /** The step's only port to name is another project's dev server. */
  | { type: 'foreign-port' }
  | { type: 'shared-build-wait'; waiting: boolean }
  /** Metro reported the port it listens on. */
  | { type: 'port-reported'; port: number }
  /** `/status` answers for this project while the step runs. */
  | { type: 'status-answered' }
  | { type: 'eas-open-started' }
  | { type: 'eas-open-returned' }
  /** The dev-server step's child exited, and its port watch ended. */
  | { type: 'server-exited' }
  | { type: 'run-ended' };

export function isHeld(state: RunState): state is HeldRunState {
  return state.phase !== 'unlocked' && state.phase !== 'reserved' && state.phase !== 'released';
}

const NOT_STARTED: RunState = { phase: 'unlocked', easOpen: 'none' };

/** The next state, or null for an illegal pair: one that no caller should produce. */
export function nextRunState(state: RunState, event: RunEvent): RunState | null {
  if (state.phase === 'released') {
    return event.type === 'published' || event.type === 'reserved' ? null : state;
  }
  if (state.phase === 'reserved') {
    // Only a `published` keeps the address. Each other event leaves the run as if it never held it.
    return event.type === 'reserved' ? null : nextRunState(NOT_STARTED, event);
  }
  const finishing = state.phase === 'finishing';
  const { easOpen } = state;
  switch (event.type) {
    case 'reserved':
      return state.phase === 'unlocked' && easOpen === 'none' ? { phase: 'reserved' } : null;
    case 'unreserved':
      return state.phase === 'unlocked' ? state : null;
    case 'published': {
      if (finishing) return null;
      const { type: _, ...published } = event;
      return { ...published, easOpen };
    }
    case 'shared-build-wait':
      return state.phase === 'building' ? { ...state, sharedBuildWaiting: event.waiting } : state;
    case 'foreign-port':
      return finishing ? null : { phase: 'unlocked', easOpen };
    case 'port-reported':
      return isHeld(state) ? { ...state, port: event.port, source: 'reported' } : state;
    case 'status-answered':
      return state.phase === 'building' ? { ...state, phase: 'serving' } : state;
    case 'eas-open-started':
      return easOpen !== 'none' || finishing ? null : { ...state, easOpen: 'running' };
    case 'eas-open-returned':
      if (easOpen !== 'running') return null;
      return finishing ? { phase: 'released' } : { ...state, easOpen: 'returned' };
    case 'server-exited':
      if (finishing) return null;
      if (state.phase === 'unlocked' || easOpen === 'none') return state;
      return easOpen === 'running'
        ? { ...state, phase: 'finishing', easOpen }
        : { phase: 'released' };
    case 'run-ended':
      return { phase: 'released' };
  }
}
