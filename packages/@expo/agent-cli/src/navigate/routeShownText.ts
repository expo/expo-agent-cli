// @ref llp/0005-runtime-loop-tools.rfc.md §The screen that the app shows
// One text for each command that opened a route which the app does not show.
import { PROGRAM_PREFIX } from '../programName';
import { deviceFlags } from '../runtime/appLoadedText';
import { shellLine } from '../utils/shellLine';
import type { NavigatePlatform } from './device';
import type { RouteShown } from './showRoute';

/** The reason with the screen. The quotes keep the text of the app on one line. */
export function describeRouteShown({ screen, reason }: RouteShown): string {
  const shown = screen == null ? null : JSON.stringify(screen);
  if (reason == null) return `the app shows ${shown}`;
  return shown == null ? reason : `${reason}: ${shown}`;
}

/** The `Why:` and the `How:` for a route that is not on the screen. */
export function explainRouteMissing(
  { screen, error }: RouteShown,
  {
    platform,
    cloud,
    devServerUrl,
    again,
  }: {
    platform?: NavigatePlatform;
    cloud: boolean;
    devServerUrl: string | null;
    again: string;
  }
): { why: string; how: string } {
  const server = devServerUrl ? ` ${shellLine(['--dev-server-url', devServerUrl])}` : '';
  // The commands that only read the app have no `--eas`.
  const command = (name: string, flags = deviceFlags({ platform, cloud: false })) =>
    `"${PROGRAM_PREFIX} ${name}${flags}${server}"`;
  if (error != null) {
    return {
      why: `an error stopped the app. LogBox shows ${JSON.stringify(error)}.`,
      how: `read the error and its stack with ${command('runtime:errors')}. After you correct the error, run "${again}" again.`,
    };
  }
  return screen == null
    ? {
        why: 'the bundle ran in the app, and no screen came. An error at the start of the app can cause this, and also a layout that renders nothing while it waits.',
        how: `read the errors with ${command('runtime:errors')}, and the output of the bundler with "${PROGRAM_PREFIX} dev:logs". Then run "${again}" again.`,
      }
    : {
        why: 'the app got the link. A redirect, such as a login guard, can replace the route. An app with a bundle from before the route was added shows "Unmatched Route".',
        how: `see what is on the screen with ${command('runtime:tree')}. When the app can show the route, run "${again}" again. If the bundle is old, first run ${command('runtime:reload', deviceFlags({ platform, cloud }))}.`,
      };
}
