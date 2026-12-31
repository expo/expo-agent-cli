// @ref llp/0005-runtime-loop-tools.rfc.md §Two mismatches, two next actions

import { PROGRAM_PREFIX } from '../programName';
import { EXPO_GO_APP_ID } from '../runtime/appId';
import { reconnectEasDevCommand } from '../smoke/suggest';
import type { SmokeFollowUpInput } from './smoke';
import type { FollowUp } from './types';

export function expoGoIncompatibleFollowUps(
  input: Pick<SmokeFollowUpInput, 'platform' | 'expoGoOnEas' | 'port' | 'screenshotPath'>,
  /** The caller's own `smoke` command. */
  retry: string
): FollowUp[] {
  const { platform, port } = input;
  const stop = `${PROGRAM_PREFIX} runtime:stop --${platform}${port == null ? '' : ` --port ${port}`}`;
  return [
    input.expoGoOnEas
      ? {
          // Not the stops: `smoke` installs nothing on a session. Not a bare `dev --eas`: beside
          // the running dev server it starts nothing and names `smoke` again.
          id: 'dev-build',
          command: reconnectEasDevCommand(platform, port),
          why: 'Expo Go cannot load the native code of this project. This opens the development build on the EAS session, or names the command that replaces a session that has only Expo Go.',
        }
      : {
          // Not `dev`: beside the dev server that Expo Go is attached to, it starts nothing.
          // The second stop ends a build that runs behind Expo Go: iOS suspends that build, and it
          // stays attached. It exits 0 when no build runs.
          id: 'smoke-without-expo-go',
          command: `${stop} --app-id ${EXPO_GO_APP_ID[platform]} && ${stop} && ${retry}`,
          why: 'Expo Go cannot load the native code of this project, and while it is attached, smoke reads it. With both apps stopped, the same smoke opens the development build in front, and without --no-start it builds one when the device has none.',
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
