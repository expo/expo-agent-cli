import type { DevRunInfo, DevServerLockHandle, DevServerLockInfo, PlanningRunInfo } from '../types';

const RUN = {
  pid: 4242,
  startedAt: '2026-08-23T00:00:00.000Z',
  projectRoot: '/project',
  easPlatform: null,
  localOpenPlatform: null,
  easOpenFinished: false,
  app: null,
};

/** A dev-server lock as a run writes it; a test names only the fields it is about. */
export function lockInfo(overrides: Partial<DevServerLockInfo> = {}): DevServerLockInfo {
  return {
    ...RUN,
    url: 'http://127.0.0.1:8081',
    port: 8081,
    portReported: true,
    expoGo: false,
    phase: 'serving',
    ...overrides,
  };
}

/** The lock of a run that has no dev server yet. */
export function planningInfo(overrides: Partial<PlanningRunInfo> = {}): PlanningRunInfo {
  return {
    ...RUN,
    phase: 'planning',
    port: null,
    url: null,
    namedPort: null,
    planningStep: 'project',
    ...overrides,
  };
}

/** A held lock with no socket, for a suite whose `fs` is memfs. */
export function fakeLockHandle(info: DevRunInfo): DevServerLockHandle {
  let current = info;
  return {
    address: '/project/.expo/fake.sock',
    replacedStale: false,
    release: () => {},
    get info() {
      return current;
    },
    update: (next) => {
      current = next;
    },
    noteServerPid: () => {},
  };
}
