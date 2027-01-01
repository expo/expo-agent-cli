# 0012: inspect:build-log, deterministic triage of a native build log

**Type:** RFC
**Status:** Active
**Systems:** `@expo/agent-cli inspect:build-log` (`src/builds/index.ts`, `src/builds/explain/`); the follow-up ladder (`src/followups/explain.ts`); the fixture corpus (`src/builds/explain/__tests__/fixtures/`); `eas-cli`
**Author:** Kudo (drafted with Tuft agent)
**Date:** 2026-08-24
**Revised:** 2026-08-30
**Related:** [[0010-agent-conventions]], [[0006-agent-native-cli-surface]], [[0002-testing-and-evals]], [[0001-agentic-cli-on-expo-cli]], [[0016-v1-scope]]

## Summary

The command is `inspect:build-log`. Source paths stay `src/builds/`, which [[0016-v1-scope]] records as deliberate. A native build fails and prints four thousand lines. Somewhere in them is one line that says why. This command reads the log and reports that line, as a human table or as one JSON object. The report names which phase the build stopped in, a stable signature for the failure, the line number, the quoted context around it, and the command to run next.

Two properties are the whole design:

- Deterministic extraction, not summarization. The answer comes from a table of regular expressions that ships in this repository. No model and no API key ([[0001-agentic-cli-on-expo-cli]] Shape 1). The network is used only to download an EAS build's log, never to read it. The same log always produces the same answer, and a fixture pins it.
- Nothing is claimed that the log does not say. Every report carries the line it came from, verbatim, with its number. A rule that only matched a tool's own "I failed" line reports `confidence: "low"` and says so.
- The lines that matter travel whether or not a rule matched. `errorLines` is the lines a tool marked as an error, matched by the mark and not by the word: `error:` and a named error such as `TypeError:`, CocoaPods' `RuntimeError - `, Kotlin's `e: `, `FAILED`, Gradle's `FAILURE:`, `fatal`, the npm, yarn and pnpm error prefixes, a bundler's `✖` or `✗`, the `❌` of @expo/xcpretty (which `expo run:ios` and EAS use for Xcode output), and CocoaPods' `[!]` inside a phase that failed only, because CocoaPods marks warnings with it too. A `warning:` or `w:` line is left out, and so is EAS's `expo doctor` step, whose failure does not fail the build. Each line comes with its number: the first twenty in the failing phase, or the last twenty in the whole log when no phase failed. The last phase is not enough, because EAS runs its error hooks and uploads after the step that failed. Consecutive repeats are kept once. No rule is consulted and no line is rewritten. The human report prints them under the located failure, less the ones its quoted context already shows, and alongside the raw tail when nothing was located (unit test `extract-test` §collectErrorLines, e2e `inspect-build-log-test` §the error lines of the failing phase).

## What ships

Four input sources ship: `[--file] <path>`, `--stdin`, an EAS build id (`inspect:build-log <build-id>`), and `--ios --last` / `--android --last`. A report is about one log, so two sources at once are `BAD_ARGS`. An explicit source wins over the stdin that a pipe implies. A positional argument that names an existing file is read as `--file` (e2e `inspect-build-log-test` §reads a positional file).

`--last` reads the log of the last local native build step `@expo/agent-cli dev` ran for the platform, so an agent explains a failed build without capturing it. The rules:

| Rule                                                                                                                                                                                                        | Test                                            |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| dev writes `.expo/dev/logs/build-<platform>.log` during each local build, the `expo run:<platform>` that starts the dev server included, stdout and stderr in arrival order, and also when the build fails. | e2e `dev-test`, unit `subprocess-test` §logFile |
| A build on a terminal writes no log, because its output goes straight to the terminal, and deletes the older one, so `--last` never reads an older build.                                                   | unit `logFile-test`                             |
| An EAS build step deletes the platform's log, so `--last` never reads an older local build.                                                                                                                 | e2e `dev-eas-test`                              |
| A failed local build names `inspect:build-log --<platform> --last` as the command to run, when that attempt saved a usable log and the app it built did not reach the device.                               | e2e `dev-test`                                  |
| `--last` needs `--ios` or `--android`: dev keeps one log per platform. Only `--last` asks for a project.                                                                                                    | unit `resolveOptions-test`                      |
| With no log, `--last` exits 1 with `NO_LOCAL_BUILD_LOG`, says it reads local builds only, and names `eas build:list` and `inspect:build-log <build-id>` for an EAS build.                                   | e2e `inspect-build-log-test`                    |

An EAS build step gets no such hint: `eas build` without `--json` names its build only in prose (`See logs: <url>`).

eas-cli has no `build:logs` command ([[0010-agent-conventions]] §Upstream asks), so this CLI fetches an EAS build's log itself. `eas build:view <id> --json` names the build's log files as signed URLs (`logFileUrls` since eas-cli 28, `logFiles` before). Each file is downloaded, decoded when it arrived brotli-compressed, and the files are read in order as one log. With no `--ios` or `--android`, the build's own platform narrows the rule table. A flag that names the other platform is `EAS_BUILD_PLATFORM_MISMATCH`, because that log read under the wrong rules would miss the failure. An id `eas` does not describe is `EAS_BUILD_NOT_FOUND`, with what `eas` said, and with the fix when `eas` said the project is not linked or nobody is signed in. `eas` looks a build up through the project in the current directory, so a run in no project is `NO_PROJECT` before `eas` is asked. A build with no log files, or a file that does not download, is `EAS_BUILD_LOG_UNAVAILABLE`, and log files that hold no bytes are `EMPTY_LOG` (e2e `inspect-build-log-test` §inspect:build-log <build-id>).

`source.kind` is `'file' | 'stdin' | 'eas' | 'last'`. `source.path` is set for `file` and `last`, and `source.writtenAt` (when dev wrote the log) for `last`. `source.buildId` and `source.logFiles` (how many files were read) are null for every source but `eas`.

Local logs are most of the value. `npx expo run:ios 2>&1 | npx @expo/agent-cli inspect:build-log --json` is the loop an agent driving a local build actually has.

### The failed step names its cause

The end of a failed build's output is often about something else: a tool can go on after the write that failed, and stop on a later step. So the `PLAN_STEP_FAILED` error of a failed local build reads the output with this command's rules.

| What the rules find                    | The error says                                                |
| -------------------------------------- | ------------------------------------------------------------- |
| a `cause`                              | `Cause:`, the sentence of the rule, and the line that matched |
| no `cause`, and lines marked as errors | the first three of those lines                                |
| the app reached the device, or no mark | nothing: a later error line is from the app or its dev server |

The error reads the output from memory and not from `build-<platform>.log`, because a full disk stops the write of that log too. A `dev --detach` ends with the error of its run, so it names the same cause. Test: e2e `dev-test` §a run with no terminal.

## Two layers of phase detection

A log is cut into phases before any rule is asked about a line, because where a failure happened decides which rules can explain it. The phases are `install-dependencies`, `prebuild`, `pod-install`, `bundle-js`, `gradle`, `xcodebuild`, `fastlane`, `archive`, `upload`, and `unknown`.

**Layer 1 is the EAS phase header.** An EAS log is JSONL, one bunyan record per line. `readLog` unwraps a record to its `msg`. One line in stays one line out, so line numbers keep their meaning. Only an object with a string `msg` is unwrapped, because the same log prints the app config as JSON, and that is content rather than transport.

The step names are `Start phase: INSTALL_PODS`: a marker in SCREAMING_SNAKE, not a prose title. Those markers are matched now. Guessed prose titles stay, because a local log may still be titled that way. A step with no `PhaseName` opens no phase. Leaving an unmapped step unclaimed keeps the previous phase's span honest.

**Layer 2 is what the tools print**, and it is the layer that carries the feature. `Analyzing dependencies` is CocoaPods. `> Task :app:` is Gradle. `Command line invocation:` is xcodebuild. `iOS Bundling failed` is Metro. Every one of these was read off a log captured on a real machine, which is why a raw `pod install` or `expo run:ios` log segments exactly like a cloud one would.

Three decisions:

- Layer 1 is asked first, and may be wrong without costing anything. A header is a statement about the log's structure. A tool banner is only evidence of one. Layer 2 is complete on its own: if the header format changes tomorrow, every fixture here still segments, because none of them has a header in it.
- A phase anchor that fires while its phase is already running opens no new segment. A Gradle run prints hundreds of `> Task :` lines.
- A package manager's error prefix is a phase anchor. `npm error code E404` is the first line of a captured `npm install` failure, with no command echo above it. The same reasoning gives `PluginError` and a `@expo/config-plugins` stack frame to `prebuild`, and `[!]` to `pod-install`. `[!]` says where and never what. CocoaPods prefixes warnings with it too. There is no failure rule that matches a bare `[!]`.

A specifier in `Cannot find module` is reduced to its package: two segments when scoped, one otherwise. A deep import is not a package name.

## The rule table

The table is capped and in-repo. That cap used to live in [[0010-agent-conventions]]. This document implements it. `MAX_SIGNATURES` is a constant with a test on it. Forty is the cap. A cap nothing enforces is a preference.

Each rule is `{ signature, phase, kind, pattern, message, suggestedCommand?, docsUrl?, provenance }`. `phase` is null for a fault of the machine.

- `signature` is a stable kebab id, such as `ios.pods.sandbox-out-of-sync`. An eval asserts the signature, never the wording.
- `suggestedCommand` is a function of the match, not a template. An unresolved `expo-camera` is `npx expo install expo-camera`. An unresolved `../utils/format` is a file to create, so that rule answers `null`.
- `provenance` is `'captured'` or `'format'`, in the shipped table rather than only in a comment, so a test can count it. `fixtures/README.md` repeats the same distinction per fixture.

### Which match wins

Two classes per phase. A `cause` is the thing that broke. A `summary` is the tool's own after-the-fact report that it stopped (`** BUILD FAILED **`, `FAILURE: Build failed with an exception.`).

The failing phase is the one the last failure marker is in, and inside it the earliest `cause` wins.

A fault of the machine wins over both: a full disk stops each tool, so its rule has no phase, and its first line is the answer in each phase. A tool can go on after it and fail later on something else (`extract-test`).

Last marker decides the phase, because a build stops where it fails, and every marker before that belongs to a step it went on past. Earliest cause decides the line, because a tool reports its own failure afterwards. Gradle's `* What went wrong:` is near the end of the log and says nothing. The compiler error twenty lines below it is the answer.

### Confidence

- `high`: a `cause` matched inside a phase the log named.
- `medium`: a `cause` matched, but no phase anchor claimed the region around it.
- `low`: only a `summary` matched. The signature names the tool that stopped and nothing about why, and `logTail` is where the answer is.

`--ios` or `--android` narrows the table by ruling out the other platform's phases. With no hint every rule runs, because a wrong guess is worse than a wide one. Both at once is `BAD_ARGS`. The flags are the spelling `dev` and `smoke` take. The older `--platform` (and `-p`) is still parsed, only to answer `BAD_ARGS` with the flag that replaced it (unit test `resolveOptions-test`, e2e `inspect-build-log-test`).

## Exit codes

`0`: a report was produced, and that includes `failure: null`.
`1`: no report could be produced.
`22`: what arrived is not a log at all.

"The log was read and no rule matched" is a report rather than a failure. It exits 0 carrying `failure: null`, `errorLines` and `logTail`. The code answers did the tool work. A command that read four thousand lines and found nothing it has a rule for has done its job. This command does not join the `20`–`29` band. Its subject is a log, and a log has no outcome. The failure it reports already happened.

The exit `1` cases: a path with no file at it, a path that is a directory, a file this process may not read, and an empty source. An empty stdin exits `1` with `EMPTY_LOG` rather than reporting `failure: null`, because `failure: null` means "the log was read and nothing matched" and an empty stream means the log never arrived.

## Reading a log this process did not write

EAS downloads and Brotli decoding stream into the same reader and stop with an error after 128 MiB of decoded log data across all files.

The reader streams. Bytes arrive in chunks, lines are cut out of a carry buffer, and a bounded window is kept. `fs.readFileSync` on the log is the one thing this module must never do.

Four bounds:

- The last 100,000 lines are kept, not the first. A build fails at its end.
- Lines are dropped in blocks of 10,000. Dropping one per line read is quadratic.
- A line is cut at 4,000 characters, with a visible marker.
- ANSI is stripped once, on the way in, so no rule ever has to know about colour.

Everything downstream of the reader is pure. `phases.ts`, `anchors.ts`, and `extract.ts` do no I/O.

## Is this a log at all

The input is judged as text or not. The control-character share of the first 8,192 characters decides it, counted after the ANSI codes are stripped, excluding tab, newline, and carriage return, and counting `U+FFFD`. The threshold is 2%. An undecoded brotli body is well above it. A decoded log is at 0%. The refusal quotes none of what it read. It says the share it measured, names brotli as the usual cause, and gives the decode command.

Exit 22, not 20 and not 1. Nothing about the build was measured, which is [[0010-agent-conventions]]'s "nothing was shown to be wrong and nothing was proved right". `20` would say the build failed. `0` with `failure: null` would say the build passed.

There is no magic-number check. The brotli stream format has none. The only sound test is the shape of the bytes.

## The fixtures are the feature

Each log ships with an expectation next to it. `fixtures/README.md` says per file how it was produced. About half were captured on a real machine, most by breaking a real SDK 57 app in one specific way and running the real tool. The others were not (Gradle, signing, fastlane, a full disk), because this machine had no JDK, a signing failure needs credentials a fixture must not carry, and no disk was filled for a fixture. Those are written from documented output formats and marked `written`. The rules they cover carry `provenance: 'format'`. A test asserts the captured count does not fall as the table grows.

One edit was applied to every captured file, and only one: the home directory became `/Users/expo`. Nothing was reordered, normalized, or de-coloured.

Adversarial cases pin: an error word in a phase that succeeded; a log cut off mid-write; a log longer than the window; a log with no failure; ANSI; a chunk boundary in the middle of a line.

## Limits

- The rule table is small and always will be. A log outside it gets `failure: null` and `logTail`. The cap exists so that a maintainer has to argue past it.
- Patterns rot. Mitigations: versioned fixtures, `confidence: "low"` when only a summary matched, and `logTail` on every report.
- Android coverage is weaker than iOS coverage, and the fixtures README says which rules that applies to.

## Upstream asks

`eas build:logs <BUILD_ID> [--json] [--non-interactive]` is recorded in [[0010-agent-conventions]] §Upstream asks. When it lands, it replaces the download in `src/builds/explain/easLog.ts`.

## Testing

Unit, all against committed logs with no build running: the fixture table, the two phase layers, the table's own invariants (the cap, unique kebab ids, provenance), the streaming reader, the argument resolver, and the `--json` shape. Two tests are about the corpus: every `.log` has a `.json`, and `fixtures/README.md` names every file.

E2E, through the published bin with no TTY: `--file`, `--stdin` over a real pipe, `--json` fed to `JSON.parse`, exit 0 on a log with nothing in it, exit 1 for a file that is not there, and a build id read through the stub `eas` and a local HTTP server that serves the log files.
