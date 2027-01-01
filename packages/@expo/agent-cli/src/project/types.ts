// @ref llp/0004-smart-start-and-project-state.rfc.md
// Shared contract for the project-state probe, the Expo Go compatibility check, the
// post-install impact classifier, and the smart start plan engine. Pure data — no I/O here.
import type { DevServerLockPhase } from '../devLock/types';
import type { RebuildNeed } from '../plan/types';
import type { RunsOn } from '../toolchain/runsOn';
import type { PlanBuildLocation } from '../toolchain/types';
import type { FingerprintResult, FingerprintSource } from './fingerprint';

/** How the app is expected to run during development. */
export type ProjectTarget = 'expo-go' | 'dev-client' | 'bare' | 'web';

/** One reason a project cannot run in Expo Go. */
export interface ExpoGoIncompatibility {
  kind:
    | 'unbundled-native-module'
    | 'config-plugin'
    | 'custom-native-code'
    | 'unknown-sdk'
    | 'unknown-app-config';
  /** The offending package or plugin, when one exists. */
  packageName?: string;
  /** Human/agent readable explanation. */
  detail: string;
}

export interface ExpoGoCompatibility {
  compatible: boolean;
  reasons: ExpoGoIncompatibility[];
}

/** Whether there is an app to act on; see {@link ProjectProbe}. */
export type AppState = 'ready' | NoAppRule;

/** The states with no app to act on. */
export type NoAppRule = 'package-json-unreadable' | 'not-expo-app' | 'dependencies-not-installed';

/** The facts that need no `node_modules`, except the SDK version, which is null without it. */
interface ProjectFacts {
  projectRoot: string;
  /** From the installed `expo` package, e.g. "54.0.0". Null when unresolvable. */
  sdkVersion: string | null;
  /**
   * Bare native project directories **checked into the repo** (vs CNG).
   *
   * Presence on disk is not enough: `expo prebuild` writes `ios/` and `android/` that
   * `.gitignore` ignores. Those do not count. See `readProjectNativeDirsAsync`.
   */
  nativeDirs: { ios: boolean; android: boolean };
}

/** A package whose installed version is not the one that package.json asks for. */
export interface VersionMismatch {
  name: string;
  /** The range in package.json. */
  range: string;
  installed: string;
}

/** Everything the decision table needs, gathered by the probe. All fields are observable
 * without a device: device/simulator install state is intentionally out of scope for v1. */
export interface ProjectState extends ProjectFacts {
  /** An Expo app with its dependencies installed. */
  app: 'ready';
  /** `expo-dev-client` is a dependency. */
  usesDevClient: boolean;
  /** `react-native-web` is a dependency. */
  hasWeb: boolean;
  /** Empty when `node_modules` matches package.json. A mismatch stops nothing. */
  versionMismatches: VersionMismatch[];
  expoGo: ExpoGoCompatibility;
  /**
   * `@expo/fingerprint` hash of the native surface, via subprocess. Null + error when the
   * fingerprint CLI is unavailable or fails.
   *
   * `sources` is what the hash was computed from — the half a diff needs, and the half `status`
   * strips before it prints the probe, because it is tens of thousands of bytes and a report
   * about freshness has nothing to say about any of them.
   *
   * The provenance fields ride along whole (llp/0023): a `--json` reader gets the same `source`,
   * `revalidatedAgainst` and `computedAt` the printed report says, so nothing has to infer whether
   * the hash was measured or revalidated.
   */
  fingerprint: Omit<FingerprintResult, 'sources'> & { sources?: FingerprintSource[] | null };
}

/** A directory with no app to act on. Null is "not known": only an install gives the answer. */
export interface NoAppProbe extends ProjectFacts {
  /**
   * - `package-json-unreadable`: the `package.json` does not parse, for example in a merge conflict,
   *   so nothing says what the project is.
   * - `not-expo-app`: the `package.json` declares no `expo`, which is what makes a package an Expo
   *   app. **Declared, not installed**, and deliberately so: reading the installed package instead
   *   would call every fresh clone "not an Expo app" (§Not an Expo app).
   * - `dependencies-not-installed`: it declares `expo`, and a declared package does not resolve from
   *   the project root or a directory above it. A fresh clone or a new git worktree, whose every
   *   installed fact below is then absent, or a merge that added a package (§Dependencies not
   *   installed).
   *
   * @see llp/0004-smart-start-and-project-state.rfc.md
   */
  app: NoAppRule;
  /**
   * This and `hasWeb` are null for a package that is declared and not installed, and for a
   * `package.json` that does not parse.
   */
  usesDevClient: boolean | null;
  hasWeb: boolean | null;
  versionMismatches: null;
  expoGo: null;
  fingerprint: null;
}

export type ProjectProbe = ProjectState | NoAppProbe;

/** Classification of one installed package's impact on the native surface. */
export type InstallImpact = 'js-only' | 'native-module' | 'config-plugin';

/** Who applies the config plugin of a package. */
export type ConfigPluginState =
  /** The app config lists it, so each build applies it. */
  | 'declared'
  /** The app config does not list it, and each build applies it with the default options. */
  | 'automatic'
  /** The app config does not list it, and no build applies it. */
  | 'not-applied'
  /** `ios/` and `android/` are in the repository, so no build applies a config plugin. */
  | 'bare-project'
  /** The app config could not be evaluated. */
  | 'unknown';

/**
 * What an installed package needs from the app. It does not say how to make a build: `dev` decides
 * that from the fingerprint and the builds that exist.
 */
export interface InstallImpactReport {
  packageName: string;
  impact: InstallImpact;
  /** Expo Go of the project's SDK has the package, or runs without it. */
  expoGoBundled: boolean;
  /**
   * `native-build`: the app needs a build with the package, which `dev` finds or makes.
   * `restart`: `dev` starts the app again. For `expo`, because each SDK has its own Expo Go.
   */
  action: 'reload' | 'restart' | 'native-build';
  /** The platforms that need the build. Empty for the other actions. */
  platforms: ('ios' | 'android')[];
  /** The native modules of the package: itself, or those that a JavaScript package brings. */
  nativeModules: string[];
  /** Null: the package has no config plugin. */
  configPlugin: ConfigPluginState | null;
  /** package.json lists the package as a development dependency. */
  isDev: boolean;
  /** Peer dependencies that package.json needs for the package, as specs for `install`. */
  missingPeers: string[];
  /** The web page that the package names as its home. */
  homepage: string | null;
}

/** Rough duration class, for plan-with-cost display. Never a precise estimate. */
export type TimeClass = 'seconds' | 'a-minute' | 'minutes' | 'many-minutes';

/** One executable step of a smart start plan. `argv` is always an Expo-family CLI
 * invocation run as a subprocess (process boundary, llp/0001 constraint 5). */
export interface PlanStep {
  id: string;
  /** e.g. ["expo", "prebuild", "--platform", "ios"] — argv[0] names the CLI. */
  argv: string[];
  reason: string;
  timeClass: TimeClass;
  /**
   * Where this step runs: `local` on this machine, `eas` in the cloud, `null` when it builds
   * nothing and the question does not apply to it.
   *
   * @see llp/0004-smart-start-and-project-state.rfc.md §Where a build runs
   */
  runsOn: RunsOn | null;
}

export interface StartPlan {
  target: ProjectTarget;
  steps: PlanStep[];
  /** Decision-table row that produced this plan, for tests and debugging. */
  rule: string;
  reasons: string[];
  /**
   * Where the build in this plan runs and what that place needs, or `null` when the plan builds
   * nothing. Filled in by `decideStartPlan`; the machine's own answer is folded in afterwards by
   * `applyToolchainProbe`, so the decision table stays a pure function of probed project state.
   *
   * @see llp/0004-smart-start-and-project-state.rfc.md §Where a build runs
   */
  buildLocation: PlanBuildLocation | null;
  /**
   * The EAS build this plan rests on instead of making one, when the device is an EAS Simulator.
   *
   * Set only by a plan for `deviceBackend: 'eas'` that found a finished build of this fingerprint
   * (llp/0027 §Reuse). The run hands its id to `eas simulator --build-id`. Absent or null otherwise.
   */
  easBuild?: { id: string; profile: string } | null;
  /** Why EAS could not be asked for that build. The plan then builds, with no proof it must. */
  easLookupFailure?: string;
  /**
   * The port of the plan's dev server, and what the plan does about it. Absent from a plan `dev`
   * did not resolve a port for.
   *
   * @see llp/0004-smart-start-and-project-state.rfc.md §A busy port
   */
  devServerPort?: DevServerPort;
  /**
   * What `dev --device` does to devices when this plan runs, or the refusal it will meet, with the
   * refusal's How command. Read without writes or boots. Absent without `--device`.
   */
  explicitDevice?:
    | { refuses: false; summary: string }
    | { refuses: true; summary: string; how: string | null };
}

/**
 * Where the plan's dev server listens.
 *
 * - `picked`: `dev` picked the port; `movedFrom` is the port it wanted and could not have, or null.
 *   `keptFor` names the other worktree that has that port, when one does.
 * - `named`: the caller named the port; `taken` is true when it could not be bound, or when
 *   the run of another worktree has it.
 * - `running`: this project's dev server already holds its lock on `port`, so the run stops before
 *   any step; `phase` is `building` or `finishing` when the lock says so, else `serving` when its `/status`
 *   answers for this project, else `starting`. `rebuild` says whether the plan must build beside a
 *   server that serves.
 */
export type DevServerPort = {
  port: number;
  movedFrom: number | null;
} & (
  | { state: 'picked'; keptFor?: string }
  | { state: 'named'; taken: boolean }
  | { state: 'running'; phase: RunningDevServerPhase; rebuild: RebuildNeed }
);

/** The lock's phase, with `serving` split by whether Metro answers `/status` (`starting`). */
export type RunningDevServerPhase = DevServerLockPhase | 'starting';
