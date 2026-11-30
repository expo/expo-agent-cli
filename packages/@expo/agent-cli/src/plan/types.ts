// @ref llp/0004-smart-start-and-project-state.rfc.md §Decision table
// Types local to the plan engine. The shared probe/plan contract lives in `src/project/types.ts`.

import type { AppPresence } from '../device/appPresence';
import type { BuildBackendChoice } from '../toolchain/selectBackend';
import type { LastBuildRecord } from './lastBuild';
import type { RunTargetChoice } from './runTarget';

/** A platform that needs a native app to run the project. */
export type NativePlatform = 'ios' | 'android';

/** A platform the plan engine can target. */
export type PlanPlatform = NativePlatform | 'web';

/**
 * The fingerprint hash of the last development build `@expo/agent-cli` ran, per platform.
 *
 * @deprecated The decision table takes the whole `LastBuildRecord` now: a hash answers "is the last
 * build stale" and nothing else, and the table also has to ask *what* went stale to know whether a
 * prebuild is part of the answer (llp/0004 §Decision table). Kept as a name for the hash-only view,
 * which `impact` still builds for a comparison that was never about planning.
 *
 * @see ./lastBuild.ts for the `.expo` file this is read from.
 */
export type LastBuildFingerprints = Partial<Record<NativePlatform, string>>;

/**
 * The row of the decision table that produced a plan.
 *
 * @see llp/0004-smart-start-and-project-state.rfc.md §Decision table
 */
export type StartPlanRule =
  /**
   * This directory declares no `expo` dependency, so there is no app to plan for.
   *
   * @see llp/0004-smart-start-and-project-state.rfc.md §Not an Expo app
   */
  | 'not-expo-app'
  /**
   * The project declares `expo`, and no `expo` is installed: the dependencies come first.
   *
   * @see llp/0004-smart-start-and-project-state.rfc.md §Dependencies not installed
   */
  | 'dependencies-not-installed'
  /** Web needs no native app, so the dev server is the whole plan. */
  | 'web'
  /** Expo Go can run the project as-is. */
  | 'expo-go'
  /** A development build exists for the current fingerprint. */
  | 'dev-client-fresh'
  /**
   * The build is current, and the device has not got it, so it is installed before the dev server.
   *
   * @see llp/0004-smart-start-and-project-state.rfc.md §A current build is not an installed app
   */
  | 'dev-client-install'
  /** The native project must be generated and built before the app can run. */
  | 'dev-client-stale'
  /**
   * The build is stale, but nothing `prebuild` writes has changed, so the native project is kept.
   *
   * @see llp/0004-smart-start-and-project-state.rfc.md §Decision table
   */
  | 'dev-client-rebuild'
  /** Native directories are checked in and match the last build. */
  | 'bare-fresh'
  /**
   * Native directories match the last build, and the device has not got the app.
   *
   * @see llp/0004-smart-start-and-project-state.rfc.md §A current build is not an installed app
   */
  | 'bare-install'
  /** Native directories are checked in and must be built. */
  | 'bare-stale'
  /** The project cannot run in Expo Go and has no `expo-dev-client` dependency yet. */
  | 'needs-dev-client';

export interface DecideStartPlanOptions {
  /**
   * The platform to plan for. The caller resolves it from the command line (`--ios`, `--android`,
   * `--web`) or from the host platform; the decision table itself reads no ambient state.
   */
  platform?: PlanPlatform;
  /**
   * The platform flag the caller actually typed, when they typed one.
   *
   * Distinct from {@link platform}: `status` still resolves a default platform to describe a plan
   * with, and only a flag the caller typed makes the plan's reasons promise an open. The open is
   * `dev`'s own act now (`src/dev/openApp.ts`) — the flag never reaches `expo start`, whose
   * `--ios` form opens through an osascript a Mac without the Automation grant refuses (llp/0026).
   */
  requestedPlatform?: PlanPlatform;
  /**
   * Whether the plan's dev-server step may open the app on a device (`false` for `--no-open`).
   *
   * `expo start --ios` opens the app, and on a Mac with no Automation grant that open kills the
   * dev server (llp/0010 §Needs-human protocol). A caller that opens the app itself — `smoke`, or
   * an agent that follows with `navigate` — plans for the platform and opens nothing.
   *
   * @ref llp/0026-dev-owns-the-open.rfc.md
   */
  open?: boolean;
  /**
   * What the last builds `@expo/agent-cli` ran were made from, per platform. Passed in by the
   * caller so the decision table stays a pure function of probed state.
   *
   * The **whole record**, hash and `sources` together, and not only the hashes it used to be. The
   * hash decides whether the build is stale; the sources decide whether `prebuild` is part of what
   * makes it fresh again, which is a different question and one a hash cannot answer
   * (llp/0004 §Decision table). A record written by an older CLI carries `sources: null`, and the
   * table falls back to planning a prebuild — the answer it always gave.
   */
  lastBuild?: LastBuildRecord;
  /**
   * Whether the device this run would open has the development build already.
   *
   * @ref llp/0004-smart-start-and-project-state.rfc.md §A current build is not an installed app
   *
   * Passed in, like {@link lastBuild} and {@link buildBackend}, because asking a device is I/O and
   * this table is a pure function of probed state. `'unknown'` and `undefined` mean the same thing
   * and are the default: the plan that was made before anything could ask.
   */
  appPresence?: AppPresence;
  /**
   * Where this plan's native build runs, when the caller has resolved it.
   *
   * The **selection happens here, at planning time**, and never mid-run: a plan whose steps say
   * `eas build` is the plan an agent approves and the plan that runs (llp/0004 §Plan contract,
   * [[0008-guardrails]]). Passed in rather than computed, because the choice depends on the host
   * and on a config file, and this table is a pure function of probed *project* state.
   *
   * `undefined` keeps the pre-selection behaviour — a local build, labelled as one — which is what
   * every caller that plans no build gets.
   *
   * @see llp/0015-backend-selection-and-config.rfc.md §The selection
   */
  buildBackend?: BuildBackendChoice | null;
  /**
   * Which app to aim for, when somebody asked for one.
   *
   * `null`/absent is the normal case: the table decides from the project's own facts. A
   * `dev-build` choice is the one that changes a plan that would otherwise have worked — a project
   * Expo Go can run is planned as a development build instead.
   *
   * @see ./runTarget.ts
   */
  runTarget?: RunTargetChoice | null;
  /**
   * Whether the project has an `eas.json`.
   *
   * Only read by the EAS route, which cannot start `eas build --profile development` without a
   * file defining that profile. Absent means "nobody looked", and the plan then assumes there is
   * one rather than adding a configure step that may be pointless.
   */
  easJson?: boolean;
  /**
   * Where the device this run opens the app on is: this machine, or an EAS Simulator session.
   *
   * @ref llp/0027-everything-on-eas.rfc.md
   * `eas` is what `--eas` means on `dev` now — not only where the build runs, but where the app
   * runs. The plan changes in three places: the build profile is the simulator one
   * ({@link EAS_SIMULATOR_PROFILE}), the dev server is tunnelled so a datacenter can reach it, and
   * the open is a session start rather than a `simctl` call. Absent means `local`.
   */
  deviceBackend?: DeviceBackend;
  /**
   * A finished EAS build of this fingerprint, when the resolver found one, so the plan builds nothing.
   *
   * Only read when {@link deviceBackend} is `eas`: the session installs a build by id, so a build EAS
   * already has is a build this run does not have to make. Null or absent means none was found —
   * or nobody looked — and the plan builds.
   */
  easBuild?: PlanEasBuild | null;
  /**
   * Whether `eas.json` has the {@link EAS_SIMULATOR_PROFILE} profile.
   *
   * Only read when {@link deviceBackend} is `eas` and the plan builds. `false` makes the plan say
   * that the profile is added before the build. Absent means nobody looked.
   */
  easSimulatorProfile?: boolean;
}

/** Where the app runs: a device on this machine, or an EAS Simulator session. */
export type DeviceBackend = 'local' | 'eas';

/** An EAS build the plan rests on rather than makes. */
export interface PlanEasBuild {
  /** The build id, which `eas simulator --build-id` installs. */
  id: string;
  /** The profile it was built with. */
  profile: string;
}

/**
 * Whether the app on the device must be built again before a command can verify the project on it.
 *
 * - `none`: the plan builds nothing, or the installed app carries the project's fingerprint.
 * - `proven`: the plan builds, and the installed app carries another fingerprint.
 * - `likely`: the plan builds, and the device could not say what it has.
 *
 * @ref llp/0004-smart-start-and-project-state.rfc.md §A native change beside a running dev server
 */
export type RebuildNeed = 'none' | 'likely' | 'proven';
