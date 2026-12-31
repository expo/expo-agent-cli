# 0029: Feedback submission

**Type:** RFC
**Status:** Draft
**Systems:** `src/feedback/`; `src/utils/oncePerSession.ts`; command registry
**Date:** 2026-09-29
**Related:** [[0001-agentic-cli-on-expo-cli]], [[0006-agent-native-cli-surface]], [[0024-cli-ui]]

## Compatibility

[confirmed, user, 2026-09-29] `npx --yes @expo/agent-cli feedback` replaces the invocation of
`submit-expo-feedback` while preserving its logic, request format, and endpoint. The implementation
ports that package's message validation, category/subject normalization, feedback session IDs,
interactive prompts, authentication, and metadata collection. It runs inside this CLI and requires
no separate download of `submit-expo-feedback`.

[observed] The request is `POST /v2/feedback/cli-send` at `https://api.expo.dev`, with JSON
`{ feedback, metadata }`, a 15-second timeout, and no retry. Staging/local selection and the
local-only `EXPO_FEEDBACK_API_BASE_URL` override retain the original precedence. `EXPO_TOKEN`
takes precedence over a cached `expo-session` secret; neither credential enters the body.
Environment flags use Expo's boolean parsing, so `0` and `false` disable staging/local mode.
Session lookup uses `src/utils/expoHome.ts`, shared with telemetry and auth session notices. It
honors `__UNSAFE_EXPO_HOME_DIRECTORY` before selecting the staging, local, or production Expo home.
Environment flags use the shared `src/utils/env.ts` accessors. The API URL helper stays local to
feedback, the only command that calls this endpoint directly.

[confirmed, user, 2026-09-30] `metadata.cli.name` is `agent-cli`, and the User-Agent is
`agent-cli/<version>`. The version comes from the installed agent CLI. The receiving service's
`CliFeedbackSchemas.ts` must accept the new name alongside `submit-expo-feedback`, which remains
valid for the standalone package. Both the new CLI name and the `agent-cli` category require
[Universe #31713](https://github.com/expo/universe/pull/31713) to be deployed before this client
ships. Displayed help and continuation commands use `PROGRAM_PREFIX` and the `feedback` command.

Project metadata uses the same public `@expo/config` and `@expo/package-manager` APIs as the
original, including skipping config plugins, installed-package version lookup, and graceful
fallback when project configuration fails. No `@expo/cli` internals are imported.
This collection runs only for feedback submissions. It reads current project data without a
persistent cache: lockfile timestamps cannot capture dynamic config or environment changes, and
config evaluation can itself enable a telemetry opt-out.
Package lookup and tolerant JSON reads use `src/project/nodeModules.ts`, including hoisted
dependencies. JSON output shares `src/utils/stdout.ts` with agent setup to redirect console and
direct stdout writes during config evaluation. Final results use the CLI logger so the crash
handler can preserve an already printed JSON result.

## Command behavior

The command retains `--message`/`-m`, `--category`/`-c`, `--subject`/`-s`, and `--resume`. Positional
feedback remains accepted with the original deprecation warning. Unknown options are rejected
instead of becoming part of the positional message. Messages are trimmed and must
contain 40–5,000 characters. A terminal can prompt for missing input; non-interactive runs fail.
Interactive input uses the existing `@clack/prompts` dependency and shares `src/utils/prompts.ts`
with agent setup. Prompts write to stderr and cancel on Escape, Ctrl-C, Ctrl-D, or stdin EOF.
The command also follows the agent CLI help and error conventions and offers `--json` with exactly
`sent` and `feedbackId` on success or opt-out. Failures use the shared error envelope and exit 1.

The `agent-cli` category identifies feedback about this CLI, with the full command as its subject.
Help retains the original category-specific subject guidance.

Feedback shares `isTelemetryDisabled()` in `src/utils/env.ts` with command telemetry. Either
`DO_NOT_TRACK` or `EXPO_NO_TELEMETRY` opts out unless it is unset, `0`, or `false`, case-insensitively.
Other present values, including empty strings, exit successfully before collecting metadata or
sending feedback. Opt-out prints the existing
instruction to respect the user's choice, and JSON mode returns `{ "sent": false, "feedbackId": null }`.
The launcher defers feedback's command event to the feedback handler, which checks opt-out after
project config loads. A config-driven opt-out therefore prevents both network requests and
suppresses the submission notice and any warning about a replaced resume ID. The send
boundary also rechecks opt-out and reports whether feedback was sent, so an opt-out returns
`sent: false` and does not print a success message. Network failures and
timeouts use `FEEDBACK_ERROR`, including the shared JSON error envelope, without retrying.

## How an agent learns to send feedback

The [Expo app template](https://github.com/expo/llm-configs/blob/main/expo-app/AGENTS.md) supplies the feedback guidance in the managed block. `feedback --help` lists categories, message limits and examples.

[confirmed, user, 2026-12-03] The agent asks the user for consent before each submission: it shows
the message, says that it describes what happened in the task and includes telemetry data, and sends
only after the user agrees. After a refusal it does not ask again in that
session.

## Feedback offers

Commands can offer feedback even in projects without a managed block. The offer is one `Feedback` line on stderr that names the prefilled
`feedback -c agent-cli -s "<command>"` command and tells the agent to ask the user first. The
model is Claude Code's session survey: sampled, capped, and with its own opt-out.

| Outcome                                             | When the line shows                                                    |
| --------------------------------------------------- | ---------------------------------------------------------------------- |
| Failure: any error code, crash, or needs-human stop | Once per scope for each error code, before the final recovery guidance |
| Success (exit 0)                                    | With a 20% chance per success, until it has shown once in the scope    |
| Outcome exits 20–22, forwarded non-zero exits       | Never: the command answered                                            |

- Offers require a detected agent. The scope is the agent session, from the session ID
  `agent-cli-detector` reads. When a detected agent has no session ID, the scope is the working
  directory for one calendar day.
- No line for `help`, `feedback`, `--help`, `--version`, internal re-invocations, or the detached
  `dev` child.
- `DO_NOT_TRACK`, `EXPO_NO_TELEMETRY`, and `EXPO_NO_FEEDBACK_PROMPT` turn the line off. The last
  one keeps telemetry and the `feedback` command on.
- The line is never on stdout, so `--json` output stays one object.
- A run that sends stderr to `/dev/null` does not use up the line.
- Missing or unreadable offer history can cause an extra offer.

`e2e/__tests__/feedback-offer-test.ts` covers agent detection, caps, placement, and opt-outs.
`version-notice-test.ts` covers the `/dev/null` rule, which both lines share.

Rejected: an entry in `Suggested next:`. Follow-ups are state-aware next steps (`llp/0009`), and
under `--json` they are part of the result object. An offer on every run: agents learn to skip a
line that is always there. A remote sampling rate: this CLI has no remote config.

## Validation

Unit tests pin metadata, validation, prompting, session IDs, authentication priority, request
shape, endpoint selection, opt-out, timeout, and server errors. Subprocess tests run the published
bundle against a local HTTP capture server, covering submission, continuation, JSON output,
validation, opt-out loaded by project config, connection failures, and timeouts. No production
feedback is needed for these checks.
