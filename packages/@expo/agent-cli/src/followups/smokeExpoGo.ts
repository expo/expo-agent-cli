// @ref llp/0005-runtime-loop-tools.rfc.md §Two mismatches, two next actions

import { restartCommand } from '../dev/runPhase';
import { rerunDevCommand } from '../plan/rerun';
import { PROGRAM_PREFIX } from '../programName';
import { EXPO_GO_APP_ID } from '../runtime/appId';
import { reconnectEasDevCommand } from '../smoke/suggest';
import type { SmokeFollowUpInput } from './smoke';
import type { FollowUp } from './types';

type ExpoGoInput = Pick<
  SmokeFollowUpInput,
  | 'platform'
  | 'expoGoPlace'
  | 'port'
  | 'screenshotPath'
  | 'serverStopped'
  | 'deviceReleased'
  | 'savedDevArgs'
>;

export function expoGoIncompatibleFollowUps(
  input: ExpoGoInput,
  /** The caller's own `smoke` command. */
  retry: string
): FollowUp[] {
  return [
    leaveExpoGo(input, retry),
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

function leaveExpoGo(input: ExpoGoInput, retry: string): FollowUp {
  const { platform, port } = input;
  // The cleanup of the run can release the device that `smoke` read.
  const place =
    input.expoGoPlace === 'bound-device' && input.deviceReleased
      ? 'unbound-device'
      : input.expoGoPlace;
  switch (place) {
    case 'eas-session':
      // Not the stops: `smoke` installs nothing on a session. Not a bare `dev --eas`: beside the
      // running dev server it starts nothing and names `smoke` again.
      return {
        id: 'dev-build',
        command: reconnectEasDevCommand(platform, port),
        why: 'Expo Go cannot load the native code of this project. This opens the development build on the EAS session. When this CLI started that session with Expo Go, it names the command that replaces the session.',
      };
    case 'bound-device': {
      // Not `dev`: beside the dev server that Expo Go is attached to, it starts nothing. The second
      // stop ends a build that runs behind Expo Go: iOS suspends that build, and it stays attached.
      // It exits 0 when no build runs.
      const stop = `${PROGRAM_PREFIX} runtime:stop --${platform}${port == null ? '' : ` --port ${port}`}`;
      return {
        id: 'smoke-without-expo-go',
        command: `${stop} --app-id ${EXPO_GO_APP_ID[platform]} && ${stop} && ${retry}`,
        why: 'Expo Go cannot load the native code of this project, and while it is attached, smoke reads it. With both apps stopped, the same smoke opens the development build in front, and without --no-start it builds one when the device has none.',
      };
    }
    case 'unbound-device':
    case undefined: {
      // Not the stops: `runtime:stop` needs a bound device. No `--port`: `dev:stop` does not stop a
      // server that `expo start` runs, so that port can stay in use. `--local` after a local run:
      // the config can name EAS, which bills. No other saved flag: `--go` opens Expo Go again.
      const local = input.deviceReleased || input.savedDevArgs.includes('--local');
      const dev = rerunDevCommand(platform, local ? ['--local'] : []);
      return {
        id: 'dev-build',
        command: input.serverStopped ? dev : restartCommand(dev),
        why: 'Expo Go cannot load the native code of this project, and no device is bound to this worktree, so no command can stop Expo Go there. "dev" binds a device and opens the development build on it. A dev server that runs must stop first, because "dev" binds no device beside it.',
      };
    }
  }
}
