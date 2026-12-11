// @ref llp/0005-runtime-loop-tools.rfc.md §Two mismatches, two next actions

import { PROGRAM_PREFIX } from '../programName';
import { EXPO_GO_APP_ID } from '../runtime/appId';
import { quoteArgument } from '../utils/consent';
import type { SmokeFollowUpInput } from './smoke';
import { capFollowUps, type FollowUp } from './types';

export function incompatibleExpoGoFollowUps(
  input: Pick<
    SmokeFollowUpInput,
    'platform' | 'route' | 'cloud' | 'expoGoRecovery' | 'screenshotPath'
  >
): FollowUp[] {
  const onCloud = input.cloud ? ' --eas' : '';
  const recovery = input.expoGoRecovery;
  const server = recovery?.devServerUrl
    ? ` --dev-server-url ${quoteArgument(recovery.devServerUrl)}`
    : '';
  const routeCheck = recovery?.routeCheck === false ? ' --no-route-check' : '';
  const platform = `--${input.platform}`;
  return capFollowUps([
    ...(recovery
      ? [
          {
            id: 'switch-to-development-build',
            command: `${PROGRAM_PREFIX} runtime:stop ${platform} --app-id ${EXPO_GO_APP_ID[input.platform]}${server} && ${PROGRAM_PREFIX} navigate ${quoteArgument(input.route ?? '/')} ${platform}${server}${routeCheck}`,
            why: 'A current development build is installed. Stop Expo Go on this device and open the project in that build, then rerun smoke.',
          },
        ]
      : [
          {
            id: 'dev-build',
            command: `${PROGRAM_PREFIX} dev --${input.platform}${onCloud}`,
            why: 'This project needs a development build to run at all, and that is the command that makes one and starts the dev server for it. Expo Go cannot load its native code, so no reading taken through Expo Go is about this project.',
          },
          {
            id: 'status',
            command: `${PROGRAM_PREFIX} status`,
            why: 'Names every reason this project cannot run in Expo Go, which is what decides whether the build above is the whole of what is needed.',
          },
        ]),
    ...(input.screenshotPath
      ? [
          {
            id: 'screenshot',
            command: `open ${input.screenshotPath}`,
            why: 'What Expo Go had on screen while it was read, which is evidence about Expo Go rather than about this project.',
          },
        ]
      : []),
  ]);
}
