# 0028: Command telemetry

**Type:** RFC
**Status:** Draft
**Systems:** `src/telemetry/`; `src/versionNotice.ts`; `src/cli.ts`; package build scripts
**Date:** 2026-09-29
**Related:** [[0001-agentic-cli-on-expo-cli]], [[0006-agent-native-cli-surface]], [[0010-agent-conventions]]

## Destination and schema

[confirmed, user, 2026-09-29] Use the Expo CLI/EAS CLI observability pipeline with a distinct CLI
name and minimal command latency. Both repositories send RudderStack-compatible events to
`https://cdp.expo.dev/v1/batch`. The agent CLI uses the same production and staging/local
ingestion sources as Expo CLI's `expo unified` source. BigQuery routing belongs to that
service; this package does not connect to BigQuery directly. [observed in sibling repositories]

The agent CLI sends one `track` event named `action` for each registered command invocation:
`properties.action = "expo-agent-cli <canonical command>"`, `context.app.name = "expo/agent-cli"`,
and HTTP user agent `expo-agent-cli/<version>`. Aliases and space-form groups resolve before
recording. Help, version, bare group listings, and unrecognized command names are excluded.
Invocation measures usage, not completion or success.

Internal CLI relaunches do not count as another invocation. Detached dev servers and background
docs syncs carry `__EXPO_AGENT_CLI_INTERNAL_INVOCATION=1`; the launcher consumes it before
running the command.
This also covers the dev server started by `smoke --start`, while preserving upstream Expo's own
telemetry settings.

Context follows Expo's fields: app/system versions, architecture, CI, a new invocation session ID,
`context.parent_command`, `context.agent = { id, sessionId }`, and `context.sandbox_provider`.
Undetected agent/sandbox fields and absent parent commands are omitted. The launcher reads
`__EXPO_PARENT_COMMAND` (shared with Expo CLI and EAS CLI) as `context.parent_command`, then sets
`__EXPO_PARENT_COMMAND = "expo-agent-cli <canonical command>"` so child CLI processes report this
command as their parent; internal relaunches preserve the parent command inherited from the outer
command. The pinned detector versions use only environment checks by default, so the worker
inherits the invoking environment and performs detection there. The existing agent helper caches
detection and tolerates failure. [observed in agent-cli-detector 0.1.7 and sandbox-cli-detector 0.2.0]

## Process boundary and latency

The launcher hands only the canonical command, version, timestamp, and optional inherited parent
command to a separately bundled Node worker as one JSON argument. It uses ignored stdio,
`detached: true`, and `unref()`. No telemetry network request, detector call, settings read, or
flush happens in the command process. The small spawn cost is paid once. Passing a small record
directly avoids a temporary queue file.

Unlike Expo's short-command exit queue, the handoff occurs at invocation. This covers long-running
commands and explicit exits without signal hooks or changes to existing shutdown behavior. The
worker owns identity lookup and the HTTP request. Like Expo CLI's `FetchClient`, it makes up to
three attempts, retrying immediately only when fetch rejects. All attempts reuse the serialized
payload, including its message ID, and share one three-second deadline. HTTP error responses are
not retried, matching Expo CLI. Once the deadline expires, no further attempt starts.
Failures are silent and cannot change the command's output or exit status. Delivery is best effort;
a machine shutdown or unavailable service may lose the event.

Feedback defers its command event until after validating input and loading project config. It
checks its opt-outs again before recording, so a setting enabled by project config prevents both
the feedback submission and command telemetry. See [[0029-feedback]].

Both development and production builds emit `build/cli/index.js` and `build/telemetry/index.js`.
Both are included by the existing published `build` directory. The worker never imports the CLI
entry point, so it cannot recursively emit command events.

Expo CLI emits its worker through its TypeScript build. This package bundles the worker with a
second ncc invocation. ncc's automatic asset builds use a transpilation mode that removes
`rootDir`, which fails with TypeScript 6 error TS5011. Keep the explicit worker build until that
compatibility issue is resolved. [observed, 2026-09-30]

## Version notice

A package manager can run an old release and say nothing. npm resolves `@latest` to an older release
under `min-release-age`, and a project or global install stays at its version. So the CLI compares
its own version with the npm dist-tag `latest`, and one stderr line gives both versions.

| Step                   | Where                                 | When                                                      |
| ---------------------- | ------------------------------------- | --------------------------------------------------------- |
| Read `latest` from npm | The detached worker, beside the event | Each recorded command                                     |
| Save it                | One file in the agent CLI home        | Each valid answer. A failure keeps the last saved version |
| Compare and print      | The command process, from the file    | At the end of a command, and for `--version`              |

- The command process makes no request for the notice, and never waits for one.
- The worker sends one GET to `registry.npmjs.org`, and not to a registry that the user configured.
  The request has no identifier and no data about the command or the project. It has no retry, and
  the deadline of the worker ends it.
- A session gets the line once for each pair of versions. The scope is the one of
  [[0029-feedback]] §Feedback offers, and it applies without a detected agent too. When the home
  is not writable, the line repeats. Commands that end at the same time can repeat it too.
- `--version` always prints the line, on stderr. It starts no worker, so it knows only what an
  earlier command saved.
- The line never hides a recovery. It comes before an error report. A command that returns a failed
  outcome, or forwards a failure, has printed its own last line, and a crash can end the process
  before the notice. Then the next command gives it.
- stderr is not part of a `--json` result. A caller that merges the streams can lose the line in a
  pipe, or read it as a part of the JSON. `--version` is the command that answers each time.
- Internal relaunches print nothing.
- An opt-out of telemetry, or `EXPO_OFFLINE`, also stops the npm request, because it stops the
  worker. Such a machine gets no notice, unless a version was saved before the opt-out.
- The line does not name the cause. npm does not export `min-release-age` to the programs that it
  runs, so the CLI cannot know it. The line gives `@latest` and not an exact version, because an
  exact version fails with `ETARGET` under that setting.

`e2e/__tests__/version-notice-test.ts` covers when and where the line shows. `telemetry-test.ts`
covers the opt-outs.

Rejected: a request in the command, which makes it slower and fails offline. One line a day for
each machine: the second agent session of the day does not know. A line on every command: agents
learn to skip it. Advice to change `min-release-age`: it is a security setting of the user.

## Identity and opt-out

Reuse a UUID and hashed cached user ID from Expo's `state.json` when available. Honor Expo's
staging/local home and shell-only `__UNSAFE_EXPO_HOME_DIRECTORY` override through
`src/utils/expoHome.ts`, shared with auth session notices. Do not query authentication
services for telemetry. When `EXPO_TOKEN` is set, do not attribute a cached interactive user's ID.
Invalid `EXPO_STAGING` or `EXPO_LOCAL` values produce a `BAD_ENV` command error when a command
needs them, naming the variable and the accepted values: `0`, `1`, `false`, or `true`.
The worker never modifies the shared authentication file. Without an existing Expo UUID it persists
an agent CLI anonymous UUID separately, with atomic exclusive publication and owner-only
permissions. A read-only home or filesystem without hard-link support falls back to a per-run
anonymous ID.

A readable but corrupt agent CLI identity file is repaired under an exclusive directory lock.
Workers reread the file after taking the lock and preserve any valid ID another worker published.
Contenders wait at most 250 ms for the repair. Unreadable files are left alone, and a lock left
by an interrupted repair is never stolen; these cases keep the per-run fallback.

`EXPO_NO_TELEMETRY`, `DO_NOT_TRACK`, and `EXPO_OFFLINE` disable telemetry before the spawn and are
rechecked by the worker. The shared privacy check in `src/utils/env.ts` treats an unset opt-out
variable or an explicit `0` or `false` as allowing telemetry, case-insensitively. Any other present
value, including an empty string, disables it without throwing. This policy applies to
`EXPO_NO_TELEMETRY` and `DO_NOT_TRACK`; `EXPO_OFFLINE` keeps its boolean parsing.

The payload is an explicit command schema, not a subscriber to `2g` events: local events can
contain raw arguments, paths, typed values, and command output. None belongs in remote telemetry.

## Validation

Unit tests exercise opt-outs, spawn failures, ingestion shape, detector failures, identities,
retries, and a shared deadline. Subprocess tests use the built CLI and worker with a fetch
interception shim, checking command naming, unchanged output/exit behavior, no raw arguments, and
parent exit while delivery is still pending. Tests disable production telemetry by default. No live ingestion is necessary to
validate the client contract; downstream warehouse delivery requires service-side verification.
[confirmed, user, 2026-09-30] Three command events from the PR build reached BigQuery.

Local production-bundle measurement on 2026-09-29: 16 alternating enabled/disabled pairs after three
warmups, using `runtime:eval --json` with intercepted, pending telemetry requests. Median parent
duration was 84.97 ms enabled and 84.48 ms disabled; median paired overhead was 1.51 ms. Every parent
exited before delivery settled, with identical output and exit status. These are indicative local
measurements under concurrent test activity, not a cross-platform latency guarantee. The package
dry run included the independently bundled worker. No event was sent to production for validation.
