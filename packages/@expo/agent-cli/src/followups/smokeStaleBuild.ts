// @ref llp/0005-runtime-loop-tools.rfc.md §The app under test is the build of the project on disk

import { restartCommand } from '../dev/runPhase';
import { PROGRAM_PREFIX } from '../programName';
import type { FollowUp } from './types';

/** After a gate that read a build from before a native change: build again, never look again. */
export function staleBuildFollowUps(
  platform: 'ios' | 'android',
  onPort: string,
  /** The run stopped the server it started, so nothing is left to stop. */
  serverStopped: boolean
): FollowUp[] {
  const dev = `${PROGRAM_PREFIX} dev --${platform} --detach --wait-ready${onPort}`;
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
