// @ref llp/0005-runtime-loop-tools.rfc.md §The screen that the app shows
// A link that a device took is not a route that the app shows: the app can drop the link, reload, or
// redirect. So the open asks the app.
import { normalizeRequestedRoute } from '../project/routes';
import { hasLostTree, isBlank, type ShownRoute, type ShownScreen } from '../runtime/shownScreen';
import { isFullUrlRoute } from './deepLink';
import type { SentLink } from './openRoute';

/** What the app shows after a route link. */
export interface RouteShown {
  /** Whether the app shows the route. Null when this run did not ask the app, or cannot ask it. */
  shown: boolean | null;
  /** The route that the app shows, with its query. Null when the app did not tell one. App text. */
  screen: string | null;
  /** Why the route is not shown or not confirmed, or null. Has no app text. */
  reason: string | null;
  /** The error that LogBox shows in place of the app, or null. App text. */
  error: string | null;
}

/** How long an app that ran its bundle has to take a link, and then to show the route. */
const SHOW_SCREEN_MS = 20_000;
/** How long another screen stays before it is the answer. */
const OTHER_SCREEN_MS = 5_000;
const POLL_MS = 500;
/** A guard redirects after the first render of the route, so the route has to stay for one more read. */
const CONFIRM_MS = 400;

/**
 * Send the route link when Expo Router can take it, and wait until the app shows the route.
 *
 * Expo Router drops a link that comes before its first render. A runtime that starts after the link
 * never saw the link, so that runtime gets the link too.
 *
 * @param sent the link, when it is also the link that loaded the app.
 */
export async function showRouteAsync({
  route,
  sent,
  sendAsync,
  readAsync,
}: {
  route: string;
  sent: SentLink | null;
  sendAsync: () => Promise<SentLink>;
  readAsync: () => Promise<ShownScreen | null>;
}): Promise<{ link: SentLink; shown: RouteShown }> {
  const end = Date.now() + 2 * SHOW_SCREEN_MS;
  let deadline = Date.now() + SHOW_SCREEN_MS;
  let link = sent;
  /** The runtime that has the link, by the start time of its bundle. */
  let linkedRuntime: number | null | undefined;
  /** Whether the app is at the route, and since when. Null while no screen has a view. */
  let isAt: boolean | null = null;
  let since = 0;
  /** Since when the app has lost its tree. */
  let failedAt: number | null = null;
  let last: ShownScreen | null = null;

  while (Date.now() < deadline) {
    const screen = await readAsync();
    last = screen;
    failedAt = screen != null && hasLostTree(screen) ? (failedAt ?? Date.now()) : null;
    if (failedAt != null && Date.now() - failedAt >= OTHER_SCREEN_MS) break;
    if (screen?.shows === 'other' || screen?.shows === 'unreadable') {
      return { link: link ?? (await sendAsync()), shown: notAsked(NO_ROUTE[screen.shows]) };
    }
    if (screen?.shows === 'route' && screen.ready) {
      const isNewRuntime = linkedRuntime !== undefined && screen.bundleStart !== linkedRuntime;
      linkedRuntime = screen.bundleStart;
      if (link == null || isNewRuntime) {
        link = await sendAsync();
        if (link.exitCode !== 0) return { link, shown: notAsked('the device refused the link') };
        deadline = Math.min(Date.now() + SHOW_SCREEN_MS, end);
        isAt = null;
        last = null;
      } else {
        const now = Date.now();
        const isAtNow = screen.rendered === 'screen' ? isAtRoute(screen, route) : null;
        if (isAtNow !== isAt) since = now;
        isAt = isAtNow;
        const staysMs = isAt && hasQueryOf(route, screen) ? CONFIRM_MS : OTHER_SCREEN_MS;
        if (isAt != null && now - since >= staysMs) {
          return { link, shown: routeShownOn(screen, route) };
        }
      }
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  if (link != null) return { link, shown: shownOn(last, route) };
  const tookNoLink = last != null && !isBlank(last);
  return {
    link: await sendAsync(),
    shown: tookNoLink ? notAsked('Expo Router took no link') : shownOn(last, route),
  };
}

/**
 * Read the screen of an app that gets no link now. An app renders some time after its bundle ran, so
 * an app with no view gets more time, and less when it lost its tree. An app that gives no answer, or
 * that starts, gets `answerMs`.
 */
export async function readFirstViewAsync(
  readAsync: () => Promise<ShownScreen | null>,
  answerMs: number
): Promise<ShownScreen | null> {
  const startedAt = Date.now();
  for (;;) {
    const screen = await readAsync();
    const isUnknown = screen == null || screen.shows === 'starting';
    if (!isUnknown && !isBlank(screen)) return screen;
    const limitMs = isUnknown ? answerMs : hasLostTree(screen) ? OTHER_SCREEN_MS : SHOW_SCREEN_MS;
    if (Date.now() - startedAt >= limitMs) return screen;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

/** What `screen` says about `route`. Without a route, only an app with no view is a finding. */
export function shownOn(screen: ShownScreen | null, route: string | null): RouteShown {
  if (screen == null) return notAsked('the app gave no answer about its screen');
  if (isBlank(screen)) {
    const { errorOverlay: error } = screen;
    const reason =
      error == null ? NO_ROUTE.nothing : 'the app shows an error in place of its screen';
    return { shown: false, screen: null, reason, error };
  }
  if (screen.shows !== 'route') return notAsked(NO_ROUTE[screen.shows]);
  const unasked =
    route == null
      ? 'no route was named'
      : isFullUrlRoute(route)
        ? 'the route is a full URL'
        : screen.rendered === 'layout'
          ? 'a layout shows its own view in place of the screen'
          : null;
  return route == null || unasked != null
    ? { shown: null, screen: screen.href, reason: unasked, error: null }
    : routeShownOn(screen, route);
}

const NO_ROUTE = {
  nothing: 'the app has no view on the screen',
  other: 'the app has no Expo Router route that this command can read',
  starting: 'the app still starts',
  unreadable: 'the app runs no React development build, so its screen cannot be read',
};

/** A route that this run sent and did not confirm. */
export function notAsked(reason: string): RouteShown {
  return { shown: null, screen: null, reason, error: null };
}

/**
 * Whether the app does not show what the caller asked for. `/` asks for the first screen of the app,
 * and an app with a login shows another route there. No route asks for any screen.
 */
export function isRouteMissing(route: string | null, { shown, screen }: RouteShown): boolean {
  return shown === false && (screen == null || normalizeRequestedRoute(route ?? '/') !== '/');
}

/** Whether `screen` is the screen of `route`. */
function routeShownOn(screen: ShownRoute, route: string): RouteShown {
  const shown = isAtRoute(screen, route);
  return {
    shown,
    screen: screen.href,
    reason: shown
      ? null
      : screen.unmatched
        ? 'the app shows its "Unmatched Route" screen'
        : 'the app shows another screen',
    error: null,
  };
}

function isAtRoute(screen: ShownRoute, route: string): boolean {
  const shown = queryOf(screen.href);
  const isOther = [...queryOf(route)].some(
    ([name, value]) => shown.has(name) && !shown.getAll(name).includes(value)
  );
  // The router gives a decoded path, so a delimiter in it is a part of a segment.
  const path = screen.pathname.replace(/[?#]/g, encodeURIComponent);
  return (
    !isOther &&
    !screen.unmatched &&
    normalizeRequestedRoute(path) === normalizeRequestedRoute(route)
  );
}

/** An app can remove a parameter that it read, so a missing parameter only delays the answer. */
function hasQueryOf(route: string, screen: ShownRoute): boolean {
  const shown = queryOf(screen.href);
  return [...queryOf(route).keys()].every((name) => shown.has(name));
}

function queryOf(href: string): URLSearchParams {
  return new URLSearchParams(href.split('#')[0]!.split('?').slice(1).join('?'));
}
