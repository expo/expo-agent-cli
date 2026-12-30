// @ref llp/0005-runtime-loop-tools.rfc.md §Two mismatches, two next actions

import { PROGRAM_PREFIX } from '../programName';
import { stopExpoGoAndBuildCommand } from '../smoke/suggest';
import type { SmokeFollowUpInput } from './smoke';
import type { FollowUp } from './types';

export function expoGoIncompatibleFollowUps(
  input: Pick<SmokeFollowUpInput, 'platform' | 'cloud' | 'screenshotPath'>,
  /** The caller's own `smoke` command. */
  retry: string
): FollowUp[] {
  return [
    input.cloud
      ? {
          id: 'dev-build',
          command: `${PROGRAM_PREFIX} dev --${input.platform} --eas`,
          why: 'This project needs a development build to run at all, and that is the command that makes one and starts the dev server for it. Expo Go cannot load its native code, so no reading taken through Expo Go is about this project.',
        }
      : {
          // Not `dev`: beside the dev server that Expo Go is attached to, it starts nothing.
          id: 'smoke-without-expo-go',
          command: `${stopExpoGoAndBuildCommand(input.platform)} && ${retry}`,
          why: 'Expo Go cannot load the native code of this project, and while it is attached, smoke reads it. With both apps stopped, the same smoke opens the development build in front.',
        },
    {
      id: 'status',
      command: `${PROGRAM_PREFIX} status`,
      why: 'Names every reason this project cannot run in Expo Go.',
    },
    ...(input.screenshotPath
      ? [
          {
            id: 'screenshot',
            command: `open ${input.screenshotPath}`,
            why: 'What Expo Go had on screen while it was read, which is evidence about Expo Go rather than about this project.',
          },
        ]
      : []),
  ];
}
