/** How long the first look for an attached app gets before the run opens one itself. */
export const APP_PROBE_MS = 2_000;

/**
 * Spent only by a run that opened the app. Before the runtime read too: a booting app's debugger
 * targets churn, and a read in that gap answers `No target found`.
 */
export const APP_SETTLE_MS = 4_000;

/**
 * @ref llp/0005-runtime-loop-tools.rfc.md §The run brings its own environment
 * Only for a dev server this run started: its cold compile must not eat `--timeout`.
 */
export const FIRST_BUNDLE_TIMEOUT_MS = 180_000;

/** Only when this run made the environment cold, by starting the dev server or booting the device. */
export const APP_ATTACH_TIMEOUT_MS = 120_000;

/**
 * @ref llp/0005-runtime-loop-tools.rfc.md §The run brings its own environment
 * Expo Go attaches, then loads the bundle, so its debugger target goes away and comes back.
 */
export const RUNTIME_READY_TIMEOUT_MS = 15_000;

/**
 * @ref llp/0005-runtime-loop-tools.rfc.md §The app under test is the code on disk
 * One broadcast and a bundle the `bundle` phase already compiled. Charged to `--timeout`.
 */
export const RELOAD_TIMEOUT_MS = 10_000;

export const RUNTIME_READY_POLL_MS = 500;

/** Bounds one evaluate, with its connection. The answer is optional. */
export const SCREEN_READ_TIMEOUT_MS = 2_000;

/**
 * @ref llp/0027-everything-on-eas.rfc.md §smoke
 * The EAS CLI's own readiness wait, and then some. Not charged to `--timeout`.
 */
export const START_SESSION_TIMEOUT_MS = 900_000;

/**
 * @ref llp/0041-web-smoke.rfc.md
 * Not charged to `--timeout`, which covers the page, but a longer `--timeout` extends it. The first
 * Chrome on a Windows CI runner took more than 20 s.
 */
export const BROWSER_START_MIN_MS = 60_000;
