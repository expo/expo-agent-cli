// @ref llp/0005-runtime-loop-tools.rfc.md §The app under test is the build of the project on disk

import { restartCommand } from '../dev/runPhase';
import { rerunDevCommand } from '../plan/rerun';
import { PROGRAM_PREFIX } from '../programName';
import type { FollowUp } from './types';

export function staleBuildFollowUps(
  platform: 'ios' | 'android',
  /** The saved request's flags and the port, so the re-run takes the route the server took. */
  devArgs: readonly string[],
  { serverStopped, onSession = false }: { serverStopped: boolean; onSession?: boolean }
): FollowUp[] {
  if (onSession) {
    const eas = ['--eas', ...devArgs.filter((arg) => arg !== '--eas' && arg !== '--local')];
    return [
      {
        id: 'dev-rebuild',
        command: restartCommand(rerunDevCommand(platform, eas), { eas: true }),
        why: 'The EAS Simulator session keeps the app it started with, and this project needs another one. This ends the session and starts one with a matching app.',
      },
    ];
  }
  const dev = rerunDevCommand(platform, devArgs);
  return [
    {
      id: 'dev-rebuild',
      command: serverStopped ? dev : restartCommand(dev),
      why: 'The app on the device was built before a native change, and "dev" builds it again. A dev server that runs must stop first, because "dev" starts no build beside it.',
    },
    {
      id: 'status',
      command: `${PROGRAM_PREFIX} status`,
      why: 'Its "installed" line names the fingerprint of the app on the device and the project sources that moved since.',
    },
  ];
}

// @ref llp/0035-one-device-per-worktree.rfc.md §Lifecycle smoke
export function localDeviceRestartFollowUp(start: string): FollowUp {
  return {
    id: 'dev-restart',
    command: restartCommand(`${start} --local`),
    why: 'This run released its device while the dev server it found still runs. This restarts the dev server and binds a device again.',
  };
}
