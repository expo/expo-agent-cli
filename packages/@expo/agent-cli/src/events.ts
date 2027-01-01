import { events } from '2g';
import type { SerializedError } from '2g';

import type { FollowUp } from './followups/types';

declare module '2g' {
  interface EventRegistry {
    'cli:expo_resolved': { command: string; args: string[] };
    'cli:expo_exit': { code: number; signal?: string };
    'cli:expo_spawn_failed': { command: string; error: SerializedError };
    /**
     * A command `@expo/agent-cli` does not implement was forwarded to the project's `expo` CLI verbatim.
     *
     * @see llp/0006-agent-native-cli-surface.rfc.md §The `@expo/agent-cli` launcher
     */
    'cli:expo_passthrough': { command: string; args: string[] };
    /**
     * An auth command was answered, and by which CLI.
     *
     * `login`, `logout`, `register` and `whoami` act on the machine's `~/.expo` session rather than
     * on the project, so they fall back to the EAS CLI where there is no `expo` to forward to.
     * `source` is which of the four candidates ran, so a caller reading only the stream can tell a
     * forward from a fallback.
     *
     * @see src/passthrough/auth.ts
     */
    'cli:auth_passthrough': {
      command: string;
      args: string[];
      tool: 'expo' | 'eas';
      source: string;
      /** The invocation, as it would be written. */
      cli: string;
    };
    'cli:skills_sync_failed': { error: SerializedError };
    /**
     * A command failed with a known error. `suggestedCommand` is the machine-readable next
     * action — errors are prompts (llp/0006 §Errors are prompts). `needsHuman` says whether the
     * next action belongs to a person, so a consumer reading only this event still sees the class.
     */
    'cli:error': {
      code: string;
      message: string;
      suggestedCommand: string | null;
      needsHuman: boolean;
    };
    /**
     * A command stopped because only a person can complete the next step. Emitted right after the
     * `cli:error` of the same failure, which is also the run that exits `7`.
     *
     * @see llp/0010-agent-conventions.rfc.md §Needs-human protocol
     */
    'cli:needs_human': {
      code: string;
      scenario: string;
      need: string;
      command: string | null;
      url: string | null;
      unattendedEnv: string[];
      resumable: boolean;
      detectedBy: string;
    };
    'cli:runtime_eval': {
      devServerUrl: string;
      threw: boolean;
      type: string;
      /** How a promise the expression returned settled, or null when it returned no thenable. */
      promise: 'fulfilled' | 'rejected' | 'pending' | null;
    };
    'cli:runtime_errors': {
      devServerUrl: string;
      /** How long the app was observed. */
      durationMs: number;
      /** How the window ended, or null when no window opened. */
      endedBy: 'duration' | 'no-answer' | 'disconnect' | null;
      count: number;
      /** How many of the collected errors got a stack mapped onto project files. */
      symbolicated: number;
    };
    /**
     * One `@expo/agent-cli runtime:tree` run: what the walk was scoped to, and how much it kept.
     *
     * `focusedScreen` is null when focus could not be established, which is not a failure — it is
     * the honest answer for an app whose navigator does not expose it, and the run reports the
     * whole tree instead (llp/0018-interaction-commands.rfc.md §Must not lose).
     *
     * @see llp/0018-interaction-commands.rfc.md, llp/0018-interaction-commands.rfc.md
     */
    'cli:runtime_tree': {
      devServerUrl: string;
      /** The `--testID` the caller named, or null for the whole screen. */
      testID: string | null;
      focusedScreen: string | null;
      /** What is in front of the app: `error-overlay`, `native-dialog`, `app-not-active` or `unknown`. */
      coveredBy: string;
      /** Whether React has a tree of the app. */
      appMounted: boolean | null;
      /** How many React Navigation screens the walk met, focused or not. */
      screensSeen: number;
      /** `interactive` (the default) or `full`. */
      projection: string;
      allScreens: boolean;
      /** How many nodes the projection kept, before any truncation. */
      nodeCount: number;
      truncated: boolean;
      /** How many **elements** carry the named testID. Zero without a `--testID`. */
      matched: number;
    };
    /**
     * One `@expo/agent-cli runtime:tap` run: which element, whose handler, and whether it was called.
     *
     * `handlerOutsideMatch` is the field to watch: true means the handler came from an ancestor of
     * the element that was named, which is what a real touch would reach and not what was asked
     * for. `called` with a `threw` is a tap that landed on a handler that raised.
     *
     * @see llp/0018-interaction-commands.rfc.md §Must not lose
     */
    'cli:runtime_tap': {
      devServerUrl: string;
      testID: string;
      /** How many elements carry the testID inside the scope that was searched. */
      matched: number;
      index: number | null;
      /** `onPress`, or `onValueChange` when the tap toggled a switch. */
      handler: string | null;
      handlerOn: string | null;
      handlerOutsideMatch: boolean | null;
      disabled: boolean | null;
      /** Whether `--force` overrode a disabled element. */
      forced: boolean;
      called: boolean;
      threw: boolean;
      /** Why nothing was called, or null when something was. */
      reason: string | null;
      /** What is in front of the app: `error-overlay`, `native-dialog`, `app-not-active` or `unknown`. */
      coveredBy: string;
      appMounted: boolean | null;
      /** Whether `--verify` walked the tree again afterwards. */
      verified: boolean;
      /** What that second walk saw, or null when there was none. */
      changed: boolean | null;
    };
    /**
     * One `@expo/agent-cli runtime:type` run: which input, and whether the submit was made.
     *
     * The text itself is not on the event: it is the caller's own, and a value typed into an app is
     * as likely to be a credential as it is to be a note.
     *
     * @see llp/0018-interaction-commands.rfc.md §Must not lose
     */
    'cli:runtime_type': {
      devServerUrl: string;
      testID: string;
      matched: number;
      index: number | null;
      handlerOn: string | null;
      called: boolean;
      submitted: boolean;
      threw: boolean;
      reason: string | null;
      /** What is in front of the app: `error-overlay`, `native-dialog`, `app-not-active` or `unknown`. */
      coveredBy: string;
      appMounted: boolean | null;
    };
    /**
     * The whole `@expo/agent-cli status` report, as the summary an agent can branch on. The command
     * always exits 0, so this event is where the answer lives.
     *
     * @see llp/0004-smart-start-and-project-state.rfc.md §Status
     */
    'cli:status': {
      /** Decision-table row that would fire, or null when the project could not be probed. */
      rule: string | null;
      sdkVersion: string | null;
      expoGoCompatible: boolean | null;
      devServerRunning: boolean;
      /**
       * Apps connected whose debugger socket still opens, which is what a runtime command can read.
       *
       * Not the length of `/json/list` [friction run 6, F56]: a page an app left behind stays in
       * that list, and this used to count it while every runtime command refused it.
       */
      appsConnected: number;
      /** Targets the dev server listed, live or not. */
      appsListed: number;
      /** Of those, the ones nothing answered on. */
      appsStale: number;
      /** How a device off this machine reaches it: `tunnel`, `lan`, `localhost`, or null. */
      devServerHostType: string | null;
      /** The tunnel origin while it is current, null otherwise. */
      tunnelUrl: string | null;
      /**
       * The URL that opens this project's app on a device, best first, or null.
       *
       * The **encoded** launcher URL of a development build rather than the address the dev server
       * prints for itself, which is not one a client can open (llp/0021 §The rules
       * is not the dev server's). The whole list is in `--json`.
       */
      openUrl: string | null;
      /** Whether this machine has a device to open the app on: `present`, `absent`, `unknown`. */
      localDevice: string;
      /**
       * What the app installed on a device says: `up-to-date`, `rebuild-required`, `unknown`.
       * Null when the check is off (`AGENT_CLI_NO_DEVICE`) or produced no outcome (llp/0004
       * §Reported by status).
       */
      installed: string | null;
      /**
       * The freshest answer per platform, across both backends.
       *
       * A platform whose fingerprint matches a finished EAS build needs no native build, whatever
       * this machine has built (llp/0021 §The rules). The per-backend split is in
       * `--json`.
       */
      freshness: { ios: string | null; android: string | null };
      /**
       * Whether EAS has a finished build for this fingerprint: `found`, `none` or `unknown`.
       *
       * `unknown` when EAS could not be asked (signed out, not linked, no fingerprint); never
       * rounded down to `none`.
       */
      easBuilds: { ios: string | null; android: string | null };
      /** Whether this run called EAS for at least one platform. */
      easBuildsAsked: boolean;
      /**
       * Where the project fingerprint came from: `computed` or `cache`.
       *
       * @ref llp/0023-fingerprint-caching.rfc.md §The report says where the answer came from
       * A cached hash is not a measurement of the project now, so the stream says which it was
       * rather than leaving a consumer to assume (llp/0021).
       */
      fingerprintSource: string | null;
      /** How many pinned files a cached hash was revalidated against. Null when it was computed. */
      fingerprintRevalidatedAgainst: number | null;
      /**
       * What the change since the last recorded build costs, per platform.
       *
       * `js-only`, `dev-client-compatible`, `needs-native-build`, or `null` when nothing could be
       * established — which is never rounded up to a class, however conservative that class would
       * be. See llp/0011 §The classifier reads reasons.
       */
      impact: { ios: string | null; android: string | null };
      /**
       * The `--assert` verdict, or null when nothing was asserted.
       *
       * The only thing in this report that decides an exit code, which is why it is on the event:
       * an agent that read the code and wants the sentence behind it finds it here.
       */
      assertion: {
        asserted: string;
        actual: string | null;
        ok: boolean;
        exitCode: number;
        reason: string;
      } | null;
      skillsDiscovered: number;
      skillsLinked: number;
      /** Sections that could not be read, e.g. `["project"]`. */
      sectionErrors: string[];
    };
    /**
     * One `inspect:build-log` run: what was read, and what the rule table made of it.
     *
     * The located line and its signature only — not the quoted context, which belongs in the
     * command's own output rather than on a stream that may be collected somewhere else. Every
     * field is null when no rule matched, which is a report and not a failure.
     *
     * @see llp/0012-build-explain.rfc.md
     */
    'cli:build_explain': {
      source: 'file' | 'stdin' | 'eas' | 'last';
      lines: number;
      bytes: number;
      /** True when the log was longer than the line budget and the oldest lines were dropped. */
      truncated: boolean;
      phase: string | null;
      signature: string | null;
      line: number | null;
      confidence: string | null;
      /** How many other matches `--all` reported. Zero without the flag. */
      otherFailures: number;
    };
    /**
     * One `@expo/agent-cli inspect:config-plugins` run, as counts.
     *
     * Counts only, deliberately: an effective config carries bundle identifiers, URL schemes and
     * permission strings, which belong in the answer the caller asked for and not on a stream that
     * may be collected somewhere else.
     *
     * @see llp/0006-agent-native-cli-surface.rfc.md §Output contract
     */
    'cli:config_effective': {
      /**
       * The SDK the evaluated app config resolves to, e.g. `57.0.0`.
       *
       * Not `sdkVersion`: `cli:status` carries a field of that name and it is the version of the
       * installed `expo` package. See `EffectiveConfigReport.configuredSdkVersion`.
       */
      configuredSdkVersion: string | null;
      /** Platforms the report covers, e.g. `["ios", "android"]`. */
      platforms: string[];
      /** Mods introspected per platform, e.g. `{ ios: 5, android: 6 }`. */
      modCounts: { [platform: string]: number };
      pluginCount: number;
      /** How many of them the app config declared; the rest are auto-applied. */
      declaredPluginCount: number;
      expoAutolinkedModuleCount: number;
      /** How long the `expo config` subprocess took. */
      durationMs: number;
    };
    /**
     * One `@expo/agent-cli doctor:check` run. `parse` says how much of expo-doctor's prose was understood,
     * because the counts are only as good as the parse that produced them.
     */
    'cli:doctor_check': {
      passed: number;
      failed: number;
      parse: 'full' | 'best-effort' | 'failed';
      /** The code expo-doctor exited with, which the command mirrors. */
      exitCode: number | null;
    };
    /**
     * One `@expo/agent-cli typecheck` run. Counts only: a diagnostic quotes the project's own identifiers
     * and types, which is not something to put on a telemetry stream.
     */
    /**
     * What installing one or more **packages** costs, from `@expo/agent-cli install`.
     *
     * The *other* thing called impact (llp/0011 §Two things called impact): this classifies a
     * package, and the change classifier — what a working-tree diff costs — is on `cli:status`
     * under `impact` and `assertion`. `@expo/agent-cli impact` used to emit this name with a different
     * payload; the command was folded into `status` on 2026-08-26 and `install` is the only
     * producer left, so the schema is now what it actually sends.
     *
     * @see llp/0011-impact-and-freshness.rfc.md
     */
    'cli:impact': {
      /** The packages that were classified. */
      packages: string[];
      /** One entry per package: what it is, and what must rerun after installing it. */
      reports: {
        packageName: string;
        impact: string;
        expoGoBundled: boolean;
        action: string;
        reasons: string[];
      }[];
    };
    'cli:typecheck': {
      /** Whether a compiler ran at all. False for a project with no `tsconfig.json`. */
      checked: boolean;
      errorCount: number;
      /** How long the compiler took. `0` when it never ran. */
      durationMs: number;
    };
    /**
     * One `@expo/agent-cli runtime:reload` run: whether the app was reloaded, by which method, and how
     * many apps were attached afterwards. The exit code is the same answer; this is where the
     * detail is.
     *
     * @see llp/0005-runtime-loop-tools.rfc.md §Reloading the app
     */
    'cli:runtime_reload': {
      /** The app was reloaded, and the reload was observed rather than assumed. */
      reloaded: boolean;
      /** `dev-server`, `device`, or null when neither worked. */
      method: string | null;
      /** Debugger targets attached when the wait ended, i.e. apps running the new bundle. */
      appsConnected: number;
      /**
       * How many of those the dev server had not listed before the reload.
       *
       * The number the outcome is decided on: a reloading app's previous target stays listed for
       * about half a second, so a non-zero `appsConnected` alone is not the app being back.
       */
      appsReconnected: number;
    };
    /**
     * One `@expo/agent-cli dev:stop` run: whether a dev server was stopped, whose it was, and why not.
     *
     * @see llp/0004-smart-start-and-project-state.rfc.md §Daemonization
     */
    // @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization
    'cli:dev_detach': {
      url: string;
      port: number;
      /** PID of the detached process, which is what `dev:stop` signals. */
      pid: number;
      /** Whether the bundler answered, or null when `--wait-ready` was not asked for. */
      ready: boolean | null;
      /** The project already had a dev server, so nothing was started. */
      alreadyRunning: boolean;
      /**
       * What the run's lock says: `building` while it compiles, `serving` after. While it builds,
       * `url` is where the dev server will listen, not one that answers (llp/0004 §Dev-server lock).
       */
      phase: 'building' | 'serving';
      /**
       * The busy port this run was moved off, or null when it did not move — and also null when
       * it moved off a port the Expo CLI declined to name. `port` above is where it landed.
       */
      portMovedFrom: number | null;
      /**
       * The tunnel origin this run is reachable at, or null.
       *
       * The address a device off this machine uses, which `url` — where the dev server listens
       * here — never is for a tunnelled run.
       */
      tunnelUrl: string | null;
    };
    // @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization
    'cli:dev_logs': {
      /** The file that was read, or null when the project has none. */
      logFile: string | null;
      /** How many lines were printed. */
      lines: number;
      /** How many lines the file has. */
      totalLines: number;
    };
    'cli:dev_stop': {
      /** A dev server was running and is not running now. */
      stopped: boolean;
      /** PID that was signalled, or the listener's PID when one was found but not signalled. */
      pid: number | null;
      port: number | null;
      /** Whether a dev-server lock answered: this CLI's dev server, or a stranger's. */
      lockHeld: boolean;
      /** `not-running`, `foreign-dev-server`, `still-running`, or null when it stopped. */
      reason: string | null;
    };
    /**
     * One `@expo/agent-cli runtime:stop` run: whether the app is stopped, and which app it was.
     *
     * @see llp/0005-runtime-loop-tools.rfc.md §Stopping the app
     */
    'cli:runtime_stop': {
      /** The app is not running on the device now. */
      stopped: boolean;
      /**
       * It was running when the command started, so this is what stopped it.
       *
       * Null on a cloud session, where the controller's answer is not about the application id
       * (llp/0005 §Cloud simulator).
       */
      wasRunning: boolean | null;
      platform: string;
      /** Which device layer acted: `local-ios`, `local-android`, or `cloud`. */
      deviceBackend: string;
      deviceId: string;
      bundleId: string;
      /**
       * `--app-id` named an app that was not running, while the dev server reports another one
       * that is. The run stopped nothing, and exits 20 (llp/0005 §Stopping the app).
       */
      appIdMismatch: boolean;
    };
    /**
     * One `@expo/agent-cli smoke` run: the verdict, and every phase that produced it.
     *
     * The phases are on the stream as well as in the report because the report may be the human
     * one, and an agent watching a run it did not ask for `--json` from still needs to know which
     * step of the gate decided the answer.
     *
     * @see llp/0005-runtime-loop-tools.rfc.md §The smoke gate
     */
    /**
     * The start phase is about to run a plan that **compiles**, before it waits on it.
     *
     * @ref llp/0005-runtime-loop-tools.rfc.md §It builds what the app needs, and says so first
     * Emitted before the build rather than after, because its whole purpose is to tell a reader
     * that a long wait is starting and is not a hang. The human sentence goes to stderr; this is
     * the same fact for a reader of the stream.
     */
    'cli:smoke_building': {
      platform: 'ios' | 'android';
      /** Where the plan builds: `local` for this machine, `eas` for a cloud build. */
      where: string;
    };
    /**
     * One phase of the gate is starting, said before it starts.
     *
     * @ref llp/0005-runtime-loop-tools.rfc.md §The gate says what it is doing while it does it
     * The stream half of the progress line. `smoke` can spend three minutes between its first
     * output and its report, and a reader that only has the report cannot tell a long run from a
     * hung one — so the walk is narrated, here for a consumer of events and on stderr for a person.
     *
     * Not the same as the `phases` array in `cli:smoke`: that says what every phase *came to*, once
     * the run is over. This says which one is being spent, while it is being spent.
     */
    'cli:smoke_phase': {
      /** The phase id, the same spelling the report's `phases` array uses. */
      phase: string;
      platform: 'ios' | 'android';
      /**
       * How long it may spend, or null when the bound is not the walk's to state
       * (@ref src/smoke/progress §SmokeProgress).
       */
      budgetMs: number | null;
    };
    'cli:smoke': {
      /** `passed`, `failed` or `inconclusive`. */
      outcome: string;
      devServerUrl: string;
      /** Which discovery step produced it, or null when nothing answered. */
      source: string | null;
      /** A dev server was started by this run. The same fact as `devServer: "started"`. */
      started: boolean;
      /**
       * What this run did about the dev server: `reused`, `started`, `failed` or `absent`.
       *
       * @see llp/0005-runtime-loop-tools.rfc.md §The run brings its own environment
       */
      devServer: string;
      /** The same about the device: `reused`, `booted`, `failed` or `absent`. */
      device: string;
      /**
       * What this run started and could **not** put back, as `dev-server` and `device`.
       *
       * Empty on almost every run, and the one thing on this event that is about the machine
       * rather than about the app: a caller reading only the outcome would never learn that a
       * passing run left a dev server behind.
       */
      leftBehind: string[];
      /** Debugger targets attached when the run read them, or null when it never got that far. */
      appsConnected: number | null;
      /** `ok`, `broken`, `timeout`, `unknown`, or null when the check did not run. */
      bundle: string | null;
      /** Whether the runtime answered an evaluation; null when it was never asked. */
      runtimeSupported: boolean | null;
      /** What is in front of the app: `error-overlay`, `native-dialog`, `app-not-active` or `unknown`. */
      coveredBy: string;
      /** How many records the window caught, or null when it never opened. */
      errorCount: number | null;
      /** Whether a picture of the screen was taken. */
      screenshot: boolean;
      durationMs: number;
      /** Each phase, with what it answered and how long it took. Never a reason: that is prose. */
      phases: { id: string; status: string; ms: number }[];
    };
    'cli:navigate': {
      /** The route that the caller named, or null. */
      route: string | null;
      /** Whether the app showed the route afterwards, or null when the run could not ask. */
      routeShown: boolean | null;
      url: string;
      /** Dev server the URL was built from. */
      devServerUrl: string;
      /** Which discovery step produced it: `flag`, `lock`, `log`, `default` or `scan`. */
      devServerSource: string;
      /**
       * Which device layer acted: `local-ios`, `local-android`, or `cloud`.
       *
       * Next to `platform` rather than folded into it: an EAS Simulator session runs iOS too, and
       * "the link opened on iOS" no longer says whether the device is on this desk.
       */
      deviceBackend: string;
      platform: string;
      deviceId: string;
      exitCode: number | null;
      /** The device port forwarded to this machine before the link, or null when none was. */
      reversedPort: number | null;
      /**
       * Whether an app on this platform was seen to attach afterwards, or null when no wait ran.
       *
       * The field that separates "the intent was delivered" from "the app is running the project"
       * (llp/0005-runtime-loop-tools.rfc.md §Android, F50). `exitCode` only ever answered the first.
       */
      attached: boolean | null;
      /** Whether the attached app's runtime answered that a bundle ran (llp/0005 §A loaded app). */
      appLoaded: boolean | null;
      /**
       * The link that loads the app, when `url` needs a loaded app and the app was not loaded. Null
       * when this run did not send one (llp/0005 §Loading the app is not navigating it).
       */
      launchUrl: string | null;
    };
    /**
     * A route resolved to a URL with nothing opened (`navigate --print-url`).
     *
     * Its own name rather than a flag on `cli:navigate`, because the two are different outcomes: a
     * `cli:navigate` says a device took the link, and this says only that a URL exists for one to
     * take. An agent watching for "the app moved" must not read this as that.
     */
    'cli:navigate_url': {
      route: string;
      url: string;
      devServerUrl: string;
      devServerSource: string;
      /** `tunnel`, `lan`, `localhost`, or null when nothing captured what was advertised. */
      hostType: string | null;
    };
    /**
     * The state-aware next actions of the command that just ran. Emitted whenever follow-ups are
     * computed, in text and `--json` mode alike, so an agent reading only the event stream gets
     * the same answer as one reading the terminal.
     *
     * @see llp/0009-smart-followups.rfc.md §The follow-up block
     */
    'cli:followups': {
      /** The CLI command the follow-ups belong to, e.g. `start` or `runtime:errors`. */
      command: string;
      followups: FollowUp[];
    };
  }
}

export const event = events('cli');
export const debugEvent = events.debug('cli');
