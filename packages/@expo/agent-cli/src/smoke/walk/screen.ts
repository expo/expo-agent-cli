// @ref llp/0005-runtime-loop-tools.rfc.md §The screen that the app shows
import { describeRouteShown } from '../../navigate/routeShownText';
import {
  isRouteMissing,
  readFirstViewAsync,
  shownOn,
  type RouteShown,
} from '../../navigate/showRoute';
import type { SmokeEvaluateResult } from '../contract';
import { appendReason } from '../results';
import type { SmokePhase, SmokePhaseId } from '../types';
import type { PhaseWalk } from './walk';

/**
 * Read the screen and correct the `app` and `route` rows. This comes after the error window: until
 * then, a redirect can still change the screen, and the screenshot shows the later one.
 */
export async function screenStep(
  walk: PhaseWalk,
  { readShownScreen }: SmokeEvaluateResult
): Promise<void> {
  const { route } = walk.options;
  const screen = readShownScreen == null ? null : await readFirstViewAsync(readShownScreen, 0);
  walk.report.focusedScreen = screen?.focused ?? null;
  const shown = shownOn(screen, route);
  // An app that tells nothing now does not change what the open saw.
  if (shown.shown == null && shown.screen == null) return;

  walk.report.shown = shown;
  if (shown.shown === false && shown.screen == null) {
    const app = rowOf(walk, 'app');
    app.status = 'inconclusive';
    appendReason(app, describeRouteShown(shown));
  }
  if (route != null) Object.assign(rowOf(walk, 'route'), routeRow(route, shown));
}

/** The `route` row for what the app shows. */
export function routeRow(route: string, shown: RouteShown): Pick<SmokePhase, 'status' | 'reason'> {
  if (shown.shown == null) {
    return { status: 'ok', reason: `sent ${route}, not confirmed: ${shown.reason}` };
  }
  return {
    status: isRouteMissing(route, shown) ? 'inconclusive' : 'ok',
    reason: describeRouteShown(shown),
  };
}

function rowOf(walk: PhaseWalk, id: SmokePhaseId): SmokePhase {
  return walk.phases.find((phase) => phase.id === id)!;
}
