import { PROGRAM_PREFIX } from '../programName';
import { quoteArgument } from '../utils/consent';
import { MAX_FOLLOWUPS, type FollowUp } from './types';

export function appendScreenshotRetry(
  followups: FollowUp[],
  platform: 'ios' | 'android',
  devServerUrl: string
): FollowUp[] {
  return [
    ...followups.slice(0, MAX_FOLLOWUPS - 1),
    {
      id: 'retry-screenshot',
      command: `${PROGRAM_PREFIX} smoke --${platform} --eas --no-start --no-reload --dev-server-url ${quoteArgument(devServerUrl)}`,
      why: 'Retries the screenshot from this project using the running EAS Simulator session and a new output file under .expo/agent-cli/.',
    },
  ];
}
