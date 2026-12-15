import { PROGRAM_PREFIX } from '../programName';
import type { SmokeOptions } from '../smoke/resolveOptions';
import { quoteArgument } from '../utils/consent';
import { MAX_FOLLOWUPS, type FollowUp } from './types';

export function appendScreenshotRetry(
  followups: FollowUp[],
  { platform, cloud, devServerUrl }: Pick<SmokeOptions, 'platform' | 'cloud' | 'devServerUrl'>
): FollowUp[] {
  // Adding --eas would require a linked project. Pinning a discovered URL would bypass the tunnel.
  const eas = cloud === 'required' ? ' --eas' : '';
  const server = devServerUrl == null ? '' : ` --dev-server-url ${quoteArgument(devServerUrl)}`;
  return [
    ...followups.slice(0, MAX_FOLLOWUPS - 1),
    {
      id: 'retry-screenshot',
      command: `${PROGRAM_PREFIX} smoke --${platform}${eas} --no-start --no-reload${server}`,
      why: 'Retries the screenshot from this project using the running EAS Simulator session and a new output file under .expo/agent-cli/.',
    },
  ];
}
