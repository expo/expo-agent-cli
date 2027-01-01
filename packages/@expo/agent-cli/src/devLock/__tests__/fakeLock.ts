import type { DevServerLockHandle, DevServerLockInfo, DevServerLockReservation } from '../types';

/** A dev-server lock as a run writes it; a test names only the fields it is about. */
export function lockInfo(overrides: Partial<DevServerLockInfo> = {}): DevServerLockInfo {
  return {
    url: 'http://127.0.0.1:8081',
    port: 8081,
    portReported: true,
    pid: 4242,
    startedAt: '2026-08-23T00:00:00.000Z',
    projectRoot: '/project',
    easPlatform: null,
    localOpenPlatform: null,
    easOpenFinished: false,
    expoGo: false,
    phase: 'serving',
    ...overrides,
  };
}

/**
 * A reserved address with no socket, for a suite whose `fs` is memfs. Its `publish` gives a lock
 * that answers in memory.
 */
export function fakeReservation(address = '/project/.expo/fake.sock'): DevServerLockReservation {
  const held = { address, replacedStale: false, release: () => {} };
  return {
    ...held,
    publish: (info): DevServerLockHandle => {
      let current = info;
      return {
        ...held,
        get info() {
          return current;
        },
        update: (next) => {
          current = next;
        },
        noteServerPid: () => {},
      };
    },
  };
}
