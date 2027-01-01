// @ref llp/0005-runtime-loop-tools.rfc.md §The screen that the app shows
import type { RouteShown } from '../navigate/showRoute';
import { PROGRAM_PREFIX } from '../programName';
import { shellWord } from '../utils/shellLine';
import type { SmokeFollowUpInput } from './smoke';
import type { FollowUp } from './types';

/** The app does not show the screen under test. */
export function notShownFollowUps(
  { screen }: RouteShown,
  { platform, port, screenshotPath }: SmokeFollowUpInput
): FollowUp[] {
  const flags = `--${platform}${port == null ? '' : ` --port ${port}`}`;
  return [
    screen == null
      ? {
          id: 'runtime-errors',
          command: `${PROGRAM_PREFIX} runtime:errors ${flags}`,
          why: 'The bundle ran and the app has no view. An error at the start of the app can cause this, and this command reads it.',
        }
      : {
          id: 'runtime-tree',
          command: `${PROGRAM_PREFIX} runtime:tree ${flags}`,
          why: 'Lists what is on the screen that the app shows, so you can see why it is not the route.',
        },
    ...(screenshotPath == null
      ? []
      : [
          {
            id: 'screenshot',
            command: `open ${shellWord(screenshotPath)}`,
            why: 'The picture of the screen that the app shows.',
          },
        ]),
  ];
}
