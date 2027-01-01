// @ref llp/0005-runtime-loop-tools.rfc.md §The screen that the app shows
import { SHOWN_SCREEN_EXPRESSION } from './interact/expression';

interface Answer {
  /** The name of the focused screen in its own navigator, as in `runtime:tree`. */
  focused: string | null;
  /** The first line of the log that LogBox shows in front of the app, or null. */
  errorOverlay: string | null;
  /** Identifies the JavaScript runtime that answered. */
  bundleStart: number | null;
}

/** The route that Expo Router shows, as the app tells it. */
export interface ShownRoute extends Answer {
  shows: 'route';
  pathname: string;
  /** The pathname with its query. */
  href: string;
  /** Expo Router has no route for the path, so it shows its own "Unmatched Route" screen. */
  unmatched: boolean;
  /** Whether a link that comes now is handled. */
  ready: boolean;
  /** What has a view: the screen of a route, only a layout above it, or nothing. */
  rendered: 'screen' | 'layout' | 'nothing';
}

/**
 * What the app shows.
 *
 * - `nothing`: the app mounted no view.
 * - `other`: the app has views, and no Expo Router route that this CLI can read.
 * - `starting`: the bundle started some seconds ago, so `other` or `unreadable` is not known yet.
 * - `unreadable`: the runtime answered, and it has no React tree to read.
 */
export type ShownScreen =
  | ShownRoute
  | (Answer & { shows: 'nothing' | 'other' | 'starting' | 'unreadable' });

/** Whether the app has nothing to look at: no view, or a router with no screen in it. */
export function isBlank(screen: ShownScreen): boolean {
  return screen.shows === 'nothing' || (screen.shows === 'route' && screen.rendered === 'nothing');
}

/** Whether an error removed the tree of the app. A layout that has no view yet still has its tree. */
export function hasLostTree(screen: ShownScreen): boolean {
  return screen.shows === 'nothing' && screen.errorOverlay != null;
}

/** Ask the app once. Null when the app gave no answer. */
export async function readShownScreenAsync(
  evaluateAsync: (expression: string) => Promise<unknown>
): Promise<ShownScreen | null> {
  return shownScreenFromAnswer(await evaluateAsync(SHOWN_SCREEN_EXPRESSION));
}

function shownScreenFromAnswer(answer: unknown): ShownScreen | null {
  if (typeof answer !== 'string') return null;
  let value: Record<string, unknown>;
  try {
    value = JSON.parse(answer);
  } catch {
    return null;
  }
  const told: Answer = {
    focused: typeof value.focused === 'string' ? value.focused : null,
    errorOverlay: typeof value.errorOverlay === 'string' ? value.errorOverlay : null,
    bundleStart: typeof value.bundleStart === 'number' ? value.bundleStart : null,
  };
  switch (value.shows) {
    case 'nothing':
    case 'other':
    case 'starting':
      return { ...told, shows: value.shows };
    case 'route':
      return {
        ...told,
        shows: 'route',
        pathname: String(value.pathname),
        href: withoutNestedParams(String(value.href)),
        unmatched: value.unmatched === true,
        ready: value.ready === true,
        rendered:
          value.rendered === 'screen' || value.rendered === 'layout' ? value.rendered : 'nothing',
      };
    default:
      return { ...told, shows: 'unreadable' };
  }
}

/** SDK 53 to 57 put these in the query of a nested route, and can replace the app's own with them. */
const NESTED_PARAMS = ['pop', 'initial', 'state', 'path'];

function withoutNestedParams(href: string): string {
  const [path, ...query] = href.split('?');
  const params = new URLSearchParams(query.join('?'));
  if (!NESTED_PARAMS.every((name) => params.has(name))) return href;
  for (const name of NESTED_PARAMS) params.delete(name);
  return params.size > 0 ? `${path}?${params}` : path!;
}
