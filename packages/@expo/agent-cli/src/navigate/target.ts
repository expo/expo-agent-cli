// @ref llp/0005-runtime-loop-tools.rfc.md
// Deciding whether the app to navigate is Expo Go, which uses a different deep-link shape
// (`exp://<host>/--/<route>`) than a development build (`<scheme>://<route>`).
//
// Pure: every input is a fact the caller read from the command line, the dev server, or the
// project, so the whole precedence order is unit-testable.

import type { RunTarget } from '../settings/types';

/** Expo Go application ids, per platform. */
export const EXPO_GO_APP_IDS = ['host.exp.Exponent', 'host.exp.exponent'];

export function isExpoGoAppId(appId: string | null | undefined): appId is string {
  return appId != null && EXPO_GO_APP_IDS.includes(appId);
}

/** Expo Go is one app under two ids: a caller can name it on iOS with the Android id. */
export function isSameApp(a: string, b: string): boolean {
  return a === b || (isExpoGoAppId(a) && isExpoGoAppId(b));
}

export interface ExpoGoDecisionInput {
  /** Application id passed with `--app-id`, which the user knows better than we do. */
  appIdOverride?: string | null;
  /** The app that the caller opens, when it knows it: `dev` has it from its plan. */
  opensExpoGo?: boolean;
  /** Application ids the dev server reported for the connected apps. Empty when unknown. */
  targetAppIds: string[];
  /** The app on the EAS session of this run, when something says it (`readSessionTarget`). */
  sessionTarget?: RunTarget;
  /** The project has `ios/` or `android/` checked in, so it runs a build of its own. */
  hasNativeDirs: boolean;
  /** `expo-dev-client` is a dependency, so the project runs a development build. */
  usesDevClient: boolean;
  /** The dev server of the link started with `--go` (`lockServesExpoGo`). */
  servesExpoGo?: boolean;
  /**
   * Whether the project can run in Expo Go at all, or null when nothing read the project.
   *
   * @ref llp/0005-runtime-loop-tools.rfc.md §Expo Go is only a target for a project that fits in it
   * `ProjectState.expoGo.compatible`, from `checkExpoGoCompatibilityAsync` — the same fact `status`
   * prints and the plan engine branches on. Expo Go ships a fixed native runtime, so a project with
   * a native module that runtime does not contain cannot run there whatever the other facts
   * say, and a `false` here is the strongest statement about the *project* that exists.
   *
   * **Null is not `false`.** A caller that could not read the project answers null and gets the
   * behaviour that was here before this input existed; treating an unreadable project as
   * incompatible would refuse runs that work.
   */
  expoGoCompatible?: boolean | null;
}

export interface ExpoGoDecision {
  isExpoGo: boolean;
  /** Why the target was decided that way, printed with the resolved URL. */
  reason: string;
  /**
   * Whether the target was **established** rather than inferred from the project's shape.
   *
   * The difference decides whether a connect URL may be printed as one line. `exp://<host>` is the
   * Expo Go form and `<scheme>://?__expo_url=…` is the development build's, and
   * they are not interchangeable — so a caller that has to *guess* which application is meant
   * prints both, labelled, rather than one of them [decided, 2026-08-26].
   *
   * False in exactly one branch: nobody named the app, nothing is connected, the dev server did not
   * start with `--go`, the project does not depend on `expo-dev-client`, its Expo Go compatibility
   * is **unknown**, and a native directory is checked in. That project has a build of its own
   * **and** may still be opened in Expo Go, and nothing here can tell which happened. Every other
   * branch has something that settles it — the flag, the connected app, the dependency, a
   * compatibility check that came back `false`, or the absence of any dev-build machinery at all.
   */
  certain: boolean;
}

/**
 * Decide whether the deep link targets Expo Go.
 *
 * Precedence, strongest evidence first: the app that the flag or the caller names, then the app
 * actually connected to the dev server, then the app on the EAS session, then the dev
 * server's `--go`, then the shape of the project.
 */
export function decideExpoGoTarget({
  appIdOverride,
  opensExpoGo,
  targetAppIds,
  sessionTarget,
  hasNativeDirs,
  usesDevClient,
  servesExpoGo = false,
  expoGoCompatible = null,
}: ExpoGoDecisionInput): ExpoGoDecision {
  if (appIdOverride) {
    const isExpoGo = EXPO_GO_APP_IDS.includes(appIdOverride);
    return {
      isExpoGo,
      reason: isExpoGo
        ? `--app-id names Expo Go (${appIdOverride})`
        : `--app-id names a development build (${appIdOverride})`,
      certain: true,
    };
  }

  if (opensExpoGo != null) {
    return {
      isExpoGo: opensExpoGo,
      reason: `this run opens ${opensExpoGo ? 'Expo Go' : 'a development build'}`,
      certain: true,
    };
  }

  const expoGoTarget = targetAppIds.find((appId) => EXPO_GO_APP_IDS.includes(appId));
  if (expoGoTarget) {
    return {
      isExpoGo: true,
      reason: `the app connected to the dev server is Expo Go (${expoGoTarget})`,
      certain: true,
    };
  }
  if (targetAppIds.length > 0) {
    return {
      isExpoGo: false,
      reason: `the app connected to the dev server is a development build (${targetAppIds[0]})`,
      certain: true,
    };
  }

  if (sessionTarget) {
    return {
      isExpoGo: sessionTarget === 'expo-go',
      reason: `no app is connected to the dev server, and the EAS Simulator session has ${sessionTarget === 'expo-go' ? 'Expo Go' : 'a development build'}`,
      certain: true,
    };
  }

  // @ref llp/0005-runtime-loop-tools.rfc.md §Expo Go is only a target for a project that fits in it
  //
  // Above the native-directory guess below, because it is a stronger read of the same conclusion:
  // the compatibility check counts a checked-in native directory among its own reasons, and it also
  // catches the two this function could never see — an unbundled native module, and a config plugin
  // that changes the native projects. Below the two observations above it, because those are facts
  // about what *will open the link* rather than about the project.
  //
  // Without this the last branch of this function answered `isExpoGo: true`, `certain: true` for a
  // project `status` and the plan engine already called `needs-dev-client`. `smoke` opened `exp://`,
  // Expo Go answered the debugger, and the gate reported `passed` at exit 0 [observed — iOS 26.5
  // simulator, a CNG project with a podspec-shipping dependency, 2026-09-03].
  if (expoGoCompatible === false) {
    return {
      isExpoGo: false,
      reason:
        'no app is connected to the dev server, and this project cannot run in Expo Go — its native code is not in that runtime',
      certain: true,
    };
  }

  // The flag says which app the dev server is for, so it outranks the project's shape.
  if (servesExpoGo) {
    return {
      isExpoGo: true,
      reason: 'no app is connected to the dev server, and the dev server started with --go',
      certain: true,
    };
  }
  // The dependency is the project's own statement that it runs a development build, and it is the
  // fallback the deep-link contract names, so it settles the question.
  if (usesDevClient) {
    return {
      isExpoGo: false,
      reason: 'no app is connected to the dev server, and the project depends on expo-dev-client',
      certain: true,
    };
  }
  // A checked-in native directory says a build of this project exists. It does not say that build
  // is what is about to open the link — a bare project with no unbundled native module still runs
  // in Expo Go — so this is the one branch that guesses, and it says so.
  if (hasNativeDirs) {
    return {
      isExpoGo: false,
      reason:
        'no app is connected to the dev server, and the project has native directories checked in — which does not rule Expo Go out',
      certain: false,
    };
  }
  return {
    isExpoGo: true,
    reason:
      'no app is connected to the dev server, and the project has no native directories and no expo-dev-client dependency, so Expo Go is the default target',
    certain: true,
  };
}
