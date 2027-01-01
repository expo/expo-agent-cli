# 0010: Agent conventions

**Type:** RFC
**Status:** Active
**Systems:** `@expo/agent-cli` launcher (`src/cli.ts`, `src/commandRegistry.ts`, `src/exitCodes.ts`, `src/utils/errors.ts`, `src/utils/jsonMode.ts`); `@expo/agent-cli typecheck` (`src/typecheck/`); the needs-human protocol (`src/needsHuman/`, `src/utils/subprocess.ts`, `src/utils/expoCli.ts`); `packages/@expo/cli`; `eas-cli`
**Author:** Kudo (drafted with Tuft agent)
**Date:** 2026-08-23
**Related:** [[0001-agentic-cli-on-expo-cli]], [[0002-testing-and-evals]], [[0006-agent-native-cli-surface]], [[0008-guardrails]], [[0016-v1-scope]]

## Summary

The rules every `@expo/agent-cli` command shares: what the exit code means, how a failure says what to do next, and how one argv resolves to one command. [[0006-agent-native-cli-surface]] owns the shape of the surface. §Upstream asks lists the gaps in the Expo CLI family that the tool layer works around.

## Exit codes

A driving agent reads the exit code first. The code says whether the tool worked, and whether the thing it was asked about worked.

| Code    | Meaning                                                                     | The agent's next move                            |
| ------- | --------------------------------------------------------------------------- | ------------------------------------------------ |
| `0`     | The tool worked, the outcome was success                                    | Continue                                         |
| `1`     | The tool did not work: usage error, missing dependency, bug                 | Read the error and the `Try:` line. Fix the call |
| `7`     | The tool worked. A person must finish the step                              | Hand the printed URL or instruction to the human |
| `20`    | The tool worked. The operation failed                                       | Read the payload. Act on the subject's failure   |
| `21`    | Reserved for "canceled". No v1 command emits it                             | Nothing                                          |
| `22`    | The tool worked. It could not conclude: timed out, or nothing could measure | Look again, or read why it could not measure     |
| `23-29` | Reserved for further outcome classes                                        |                                                  |

Why the codes sit where they do:

- `20-29` is one band. A caller that tests the range keeps working when a command adds a new outcome class.
- `7` is apart from both. Running the command again cannot finish a step that only a person can do, such as signing in through a browser.
- `22` is apart from `20`. After `22`, looking again can help. After `20`, it wastes minutes.
- No assigned code is above `125`, which shells and `npx` use for their own conditions.

A unit test fails when loadable source starts to use `21`. `dev --plan` runs nothing on purpose, which is a success: exit `0`.

The exceptions to the `125` ceiling follow the shell's convention for signals, `128` plus the signal number: `dev`, `install` (§Forwarded codes), `typecheck`, and the scaffold of `new` ([[0007-deploy-and-headless]] §new). In `dev`, this is for a signal at any time but during its dev-server step. During a step, the error is `DEV_INTERRUPTED`. A `SIGINT` or `SIGTERM` that ends the dev-server step is the stop the caller asked for: exit `0`. `typecheck` stops with `TYPECHECK_INTERRUPTED`, because a child that got a signal can exit `0`, and that is not a pass.

A command ends in one of three ways:

- A **tool error** is a throw. It is printed and exits with the code it carries, or `1` when it carries none.
- An **outcome** is not an error. The command prints its report and returns `0`, `20` or `22`.
- A **forwarded code** is the exit code of the CLI the command handed the run to (§Forwarded codes), returned unchanged.

A command returns its code and never exits by itself. The dispatcher is the one place a finished command exits, and it flushes the event stream first. The command type accepts only an outcome or a code marked as forwarded, and every path must return one, so a returned `1` or a body that falls off the end does not compile (type test in `__tests__/exitCodes-test.ts`). The same file has a sweep that keeps the exits the type cannot see in the files that need them. One drop still compiles: a command that awaits another command and returns its own `0`. The e2e `help-test.ts` case for `help <forwarded command>` guards the one place that does this.

### An empty target list is inconclusive

After a reload, the debugger target list is empty for about half a second. So a command that needs a debugger target waits first ([[0005-runtime-loop-tools]] §One preflight for the runtime family). A list that is still empty after the wait is `22`. An attached app that ran no JavaScript bundle is the same question: the same wait, then `22`, with `APP_NOT_LOADED` ([[0005-runtime-loop-tools]] §A loaded app).

Two other states stay `1`, because neither changes within a second and the fix is a different call: no dev server (start one), and no app in the run's scope, such as an app on another platform, worktree or session (open the app in scope, or change the flag).

### Forwarded codes, and the exception

`install`, `start` and the `expo` passthrough return the subprocess's exit code unchanged. For a child that a signal ended, the CLI picks the code:

- A dev server, or an `expo` child that has the terminal, ended by `SIGINT` or `SIGTERM` gives `0`.
- Any other child whose output the CLI captures gives `128` plus the signal number, when a signal ended it or the CLI got a signal while it ran. The Expo CLI catches a signal and exits `0`, and it did not finish its work, so a stopped export, upload, `typecheck` or build step is a failure.
- The package manager of the bare install gives `128` plus the signal number too. One that still exits `0` finished its install.
- Any child that no rule above names gives `1`.

`install` gives `1` where its child gave `0` and the project does not have the packages (§The project says what is installed).

`dev` does not forward a signal code. It follows the signal rule of §Exit codes: `DEV_INTERRUPTED` and `128` plus the signal number, except a `SIGINT` or `SIGTERM` that ends the dev-server step, which is exit `0`. A failed step is §Needs-human protocol's `PLAN_STEP_FAILED`.

A wrapper's own failures use the table above. A forwarded `7` is the child's own code: only a non-null `needsHuman`, or the `Needs a human` block, means a person must act.

The exception to forwarding is `doctor`, which adds a verdict of its own ([[0016-v1-scope]] §Doctor's exit code).

A bare `install` in an Expo app with a declared package that does not resolve runs the package manager's plain install, with the flags after `--`. A flag that has a value uses the form `--flag=value`, because another argument can be a package, and the workspace root would get it. The install runs in the workspace root or the project, as `@expo/package-manager` resolves it, never in an unrelated parent folder. A person at the terminal can answer a question of the package manager, such as the passphrase of an SSH key. It is not frozen, because `npm ci` deletes the workspace root's `node_modules`, which every member shares. The other states:

| State                                               | Stop                                                  |
| --------------------------------------------------- | ----------------------------------------------------- |
| manager not installed                               | `PACKAGE_MANAGER_NOT_FOUND`                           |
| install exits `0`, a package still unresolved       | `DEPENDENCIES_NOT_INSTALLED`, names the command run   |
| any other `install` form while a package is missing | `DEPENDENCIES_NOT_INSTALLED`, `Try:` the bare install |

### A failed install leaves package.json as it was

With npm, `expo install` writes the new ranges to `package.json` and then runs npm. When npm fails, no package is installed, and the declared range stops each later command. An agent then follows `Try:` to a bare `install`, which asks npm for the same range again.

So `install` undoes each change to `package.json` that npm did not install. npm writes `node_modules/.package-lock.json` at the end of each install that it completes. When that file did not change, npm installed nothing, and the old `package.json` is right. When it did change, the lockfile is right: it has a copy of the `package.json` that npm installed. The exit code cannot show this, because a signal can also give `0`.

npm selects the folder of these files: the project, or a workspace above it. So the files that npm wrote show the folder, and no second rule selects it here. If another npm run in a folder above completes at the same time, a failed install looks complete, and its range stays.

| The run                                                        | `package.json` after it                                               |
| -------------------------------------------------------------- | --------------------------------------------------------------------- |
| npm fails                                                      | as before the command                                                 |
| npm installs `expo`, then fails in its next run                | keeps the new `expo`, and no other change                             |
| npm installs, then a later step fails, such as a `postinstall` | keeps the new entries: the packages are there                         |
| a signal stops the first npm run (exit code: §Forwarded codes) | as before the command                                                 |
| npm installs a part with `package-lock=false`, then fails      | keeps each change: npm wrote no copy of the file to go back to        |
| another `install` changes the file at the same time            | keeps the changes of that `install`, except with `--fix` or `--check` |
| `--check` with no prompt, and no `expo@<version>`              | no change                                                             |
| bun, pnpm or yarn does the install                             | what that manager left. It writes last                                |

The right place for the fix is `@expo/package-manager`, which can give the versions to npm in place of the edit. A project runs the version of its own SDK, so this rule stays until the oldest supported SDK has that change.

### The project says what is installed

`installed` in the report of `install` comes from the project after the run. The exit code of `expo install` cannot give it: that code can be `0` after a signal, it is `0` after a `--fix` that installs nothing, and it is `1` when only the step after the install fails.

A package is installed when it resolves from the project. This is the same rule as the one that stops the other commands (§Forwarded codes), so the report and the next command agree. After `--fix`, `package.json` must list the package too, because `--fix` skips a package that is not listed. Without `--fix` it is not necessary, so an install with `-- --no-save` is not a failure. Neither the list nor the version is checked for `expo` with `--fix`, because that command installs the named version and then the one that the SDK wants.

| `expo install`                                                                           | `installed` | Exit code of `install`                              |
| ---------------------------------------------------------------------------------------- | ----------- | --------------------------------------------------- |
| exits `0`, and each named package is installed                                           | `true`      | `0`                                                 |
| exits `0`, and a named package is not installed                                          | `false`     | `1`                                                 |
| exits `0` after `--fix`, and the installed version is not the named one (not for `expo`) | `false`     | `1`                                                 |
| a signal stops it before each of its installs completes                                  | `false`     | `1`, and with `--json` `128` plus the signal number |
| a signal stops it after the install completes                                            | `true`      | `0`, and with `--json` `128` plus the signal number |
| fails after the install, for example because of a dynamic config                         | `true`      | the code of the child                               |
| fails with `--fix`, because a part of the upgrade can be missing                         | `false`     | the code of the child                               |
| fails for `expo` with other packages, which are a second install                         | `false`     | the code of the child                               |
| fails before the package manager completes                                               | `false`     | the code of the child                               |

After a failure or a signal, the files of the package manager show if it completed: each one writes a file at the end of an install, and not in an install that fails. A second install writes the file again, so it gives the same answer as the first. Yarn 2 and later write it only when something changed, so there a second install that fails after the install says `false`.

With `true` and a code other than `0`, `install` prints the impact and the next steps, because the app has the packages. After a failure, the output of the Expo CLI says which step failed.

### The fourth: `typecheck`

`typecheck` runs the project's own compiler and uses the outcome band.

| Code | The project                                                                                                                                                              |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `0`  | type-checks; or has no `tsconfig.json` (`checked: false`)                                                                                                                |
| `20` | does not type-check. The diagnostics are the payload                                                                                                                     |
| `1`  | has a `tsconfig.json` and no compiler; or the compiler cannot start, or fails and says nothing; or the route types cannot be written, or the compiler does not read them |

`reason` is non-null exactly when `checked` is false. A follow-up also says that nothing was checked, so the `0` cannot read as a pass.

What counts:

- **A project with no `tsconfig.json`** has nothing to check, whatever source files and compiler it has: the compiler has no set of files. In an Expo app the reason names `npx @expo/agent-cli customize tsconfig.json`, which creates the file and installs an absent compiler. When dependencies are missing, the reason names the bare `install` before it, because the Expo CLI creates no file without `expo`.
- **The compiler** is a `node_modules/.bin/tsc` in the project or in a folder above it. Nothing is fetched, because the result depends on the project's own compiler, `tsconfig.json` and `@types`.

Rejected: a scan for TypeScript source files. It needs a list of folders to skip and a limit, and with no `tsconfig.json` its answer leads to no check.

A `tsconfig.json` with no compiler stops with `TYPECHECK_CLI_MISSING` and `Try: npx @expo/agent-cli install typescript --dev`. When the app's dependencies are not installed, that is the cause, so the stop is `DEPENDENCIES_NOT_INSTALLED` with the bare `install` as its `Try:` line.

**The generated types are current before the compiler runs.** With typed routes on, the Expo CLI generates `expo-env.d.ts` and `.expo/types/` from the app's route files, and git ignores both. With no types, a link to a route that does not exist passes. With old types, a correct link to a new route fails. So `typecheck` first runs the project's own `expo customize tsconfig.json`, which Expo documents for this use. It needs no dev server.

| State of the app                                                   | `typecheck`                                                         |
| ------------------------------------------------------------------ | ------------------------------------------------------------------- |
| typed routes on                                                    | writes the types, then checks                                       |
| typed routes on, but the compiler does not read the types          | `TYPECHECK_TYPES_NOT_INCLUDED`, exit `1`                            |
| typed routes off                                                   | deletes old route types, then checks                                |
| the app config cannot be read, or the types cannot be written      | `TYPECHECK_TYPES_NOT_GENERATED` with the reason, exit `1`, no check |
| the same, and a declared package is not installed                  | `DEPENDENCIES_NOT_INSTALLED`, exit `1`, no check                    |
| the app config cannot be read, no `.expo/types` in `tsconfig.json` | checks only: the compiler does not read the types                   |

- **No answer without the types.** The compiler then passes a wrong link, and it rejects correct route parameters. Its own list (`--listFiles`) says what it read. An entry in `tsconfig.json` does not: the file can inherit it, or cancel it with `exclude`. The stop names `npx @expo/agent-cli customize tsconfig.json`, which adds the entry. A check does not edit the file itself. An error about `tsconfig.json` itself is still the answer, because it can be the cause.
- **An entry names the apps of a workspace root.** `apps/mobile/.expo/types/**/*.ts` is the app in `apps/mobile`. A folder that is not an Expo app gets no types, because it has no Expo CLI to run.
- **The Expo CLI says if typed routes are on** (`expo config --json`), with the caller's environment and no added `CI`. A second reader gives a second answer for a comment in `app.json`, an enum in `app.config.ts`, or a config that reads `CI`.
- **A check writes only the generated types.** The Expo CLI also edits `tsconfig.json` and the app's `.gitignore`, which is a source of the native fingerprint, and it writes over an `expo-env.d.ts` that git tracks. So it runs in a scratch project in `.expo`, which has the evaluated app config and links to the project's folders. `typecheck` then moves the types into the project.

Rejected: run the Expo CLI in the project and undo its edits. A `status` in that time reports another fingerprint, a second check can keep the edit, and an edit that the user makes in that time is lost.

Rejected: a temporary `tsconfig.json` that extends the project's and adds the entry. `${configDir}` and the default `include` then start from another folder, and the project's own `tsc` and the editor still miss the wrong link.

Rejected: a report that names the missing file and asks for a dev server. With a development build that is a native build of some minutes, and it does not find old types.

Enforced by `e2e/__tests__/typecheck-test.ts`, and with the real Expo CLI by `live-project` and `live-cloud`.

A compiler that failed and printed nothing readable is `1`, not `20`: there is no type error to look for. Both output forms are parsed, because a project's `pretty` setting overrides `--pretty false`.

### Other gates, in brief

A command that reports on the app does not fail because of what it reports: without a flag, `runtime:errors` exits `0` whatever it collects. A preflight refusal comes before the collection and keeps its own code. A flag makes a report a gate. Every `--assert` or `--fail-on-*` flag answers a measured failure with `20` and a state it cannot measure with `22`.

| Command                    | Codes                                                                                                                                                               |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `runtime:errors`           | `0`; with `--fail-on-error`, `20` on a non-empty window, `22` when an empty window did not observe the app to its end ([[0005-runtime-loop-tools]] §runtime:errors) |
| `runtime:reload`           | `0` observed, `20` did not happen, `22` ran and saw nothing, `1` not attempted ([[0005-runtime-loop-tools]] §Reloading the app)                                     |
| `status --assert <class>`  | `20` when the real class is stronger, `22` when nothing classifies; `0` without the flag                                                                            |
| `runtime:stop`, `dev:stop` | `0` when already stopped; other `20`s in [[0005-runtime-loop-tools]] §Stopping the app                                                                              |
| `runtime:stop`             | `1`, `DEVICE_STOP_REFUSED`, when the device tool refused                                                                                                            |
| `dev:stop`                 | `20` when the dev server or EAS session did not stop or a device tool failed; `22` with `--eas` while the EAS session is starting                                   |

The entry-bundle check runs inside `smoke`, `runtime:reload`, `runtime:tree`, `runtime:tap` and `runtime:type`. A broken bundle is `20` in all five. A check that does not finish depends on the command:

| Command                                       | Wait                                                                                | A check that does not finish |
| --------------------------------------------- | ----------------------------------------------------------------------------------- | ---------------------------- |
| `runtime:reload`                              | the remaining `--timeout`                                                           | `22`                         |
| `smoke`                                       | `--timeout`; on a dev server this run started, its own first-bundle budget of 180 s | `22`                         |
| `runtime:tree`, `runtime:tap`, `runtime:type` | a fixed 20 s, not `--timeout`                                                       | `20`                         |

An unknown result is not a broken bundle: `bundle.checked` is exactly `bundle.ok != null`.

A native manifest that answers HTTP 500 with a recognized Expo config or plugin diagnostic and a nonempty message is a failed bundle check. The code takes precedence over the class name in `bundle.error.type`. An unrecognized response stays unknown. A deadline reached while reading the diagnostic is a timeout. Smoke reports the manifest diagnostic and asks the user to retry after fixing it. For unresolved plugins, check that the package is installed or that the referenced local file exists.

The check sends its HEAD request to the dev server it was given ([[0005-runtime-loop-tools]] §Where a device reaches the dev server), with the path and query that the manifest or web page names, never their host. `bundle.url` is that URL. The reason: a HEAD, or a GET cancelled after its headers, through the Expo tunnel closes every websocket on that tunnel, the app's debugger socket too.

## Needs-human protocol

A needs-human `7` comes from one error class, one event, one registry and four layers.

The needs-human error is a tool error with exit `7` and a record: `scenario`, `need`, `command`, `url`, `unattendedEnv`, `resumable`, `detectedBy`.

- A failure that the protocol reclassifies keeps the error code its site already had. The exception is a `dev` plan step, which takes the registry row's code.
- A `dev --detach` parent ends with the needs-human error of its run unchanged, so the record is the same as in the foreground ([[0004-smart-start-and-project-state]] §Daemonization).

The CLI emits `cli:error` with `needsHuman: true`, then `cli:needs_human` with the whole record. Then it prints this block in place of the `Try:` line, since its second line is the command:

```
Needs a human   eas-login
Ask the user    npx @expo/agent-cli login
Or set          EXPO_TOKEN  (https://expo.dev/settings/access-tokens)
```

The registry is a data table of scenarios. Callers never match output strings themselves.

- A row can have a signature: a pattern that layer 3 matches against a child's output.
- The generic rows `expo-prompt` and `eas-prompt` sort last, so a specific row that matches always wins.
- A row with no signature is never matched against output. Only a caller that names the row raises it, and no v1 caller does.

Two words in the layers below:

- A **captured** child is a subprocess whose output this CLI reads through a pipe.
- A **rung** is one source of an answer in an ordered list. If it cannot answer, the next rung is asked.

Four layers, in priority order:

1. **Preflight.** Before a command that needs an account starts, ask who is signed in, with a short deadline. The answer is cached for the process.
   - The rungs, in order: `eas whoami --json`, then the project's own `expo whoami`, then `EXPO_TOKEN`.
   - A rung that cannot answer passes to the next: no binary, an `eas` that needs a download, an eas-cli below 28.0.0, which has no JSON answer, a run past the deadline, or a binary that is not the CLI.
   - "Not the CLI" needs both: output with nothing that looks like that CLI's, _and_ a wrapper's exit (`101`, `126`, `127`, `134`, `139`, or a panic signature).
   - When no rung answers, `loggedIn` is `null`, never `false`. A CLI that ran and could not verify the account (a network failure, a stop, a timeout) also makes `EXPO_TOKEN` alone no answer, because the CLI most likely failed on that token.
   - On `false`, the command stops with `eas-login`, exit `7`, before it spends anything. A rejected `EXPO_TOKEN` stops with `expo-token-rejected` instead, which names no command. On `null`, it runs, and layer 3 asks again when it fails.
2. **Nobody can answer.** A captured child gets no stdin, and its stdout is a pipe, never a terminal.
   - An `eas` command that can prompt also gets `--non-interactive`, or `--json`, which implies it.
   - An `expo` command gets `CI=1` in its environment, because the Expo CLI rejects `--non-interactive`.
   - The exception is the captured run that starts a dev server (`expo start`, `expo run:*`), because `CI` also turns off Metro's file watcher. That child inherits the caller's environment unchanged, not even `CI=0`. The pipe still tells it that nobody can answer.
3. **After a failure.** A failed child does not say what a person must do in a form that a program can read.
   - For an `eas` or `create-launch` child, ask for the state again: `eas whoami --json` for the login, and the app config for the project link ([[0027-everything-on-eas]] §What EAS said). Its sentences are quoted and never matched. The record has `detectedBy: "state-check"`.
   - For an `expo` child, and for a question that nobody can answer, match the captured output against the registry. The patterns that matter most: `@expo/cli`'s `is in non-interactive mode`, and the `in non-interactive mode` fragment that eas-cli's prompts share.
4. **Generic prompt fallback.** Only for a captured child, and only when the caller opts in. If the child writes nothing for `AGENT_CLI_PROMPT_TIMEOUT_MS` (default 20 s), _and_ its last non-empty line looks like a prompt, the CLI kills the child. The line is quoted as untrusted text.

A busy port, and this project's own running dev server, are recognised before the classifier runs. Neither is needs-human: no account, permission or click is involved, so the caller or this CLI can recover ([[0004-smart-start-and-project-state]] §A busy port). Neither is a negative signature, so `expo-prompt` still catches every other prompt.

A failed `dev` plan step raises an error. The plan object prints only when every step worked.

- A stop that layer 3 finds raises that row's needs-human error, with the row's own code (such as `EXPO_NEEDS_INPUT`).
- Any other failure is `PLAN_STEP_FAILED`, with the step's own exit code and `needsHuman: null`. This holds even at exit `7`, which Node also uses for an unhandled rejection.
- Under `--json`, the error also holds the tail of the step's output. Without `--json`, the run already showed it.

`dev` captures its steps under `--json` or without a TTY, and inherits the terminal otherwise. Forwarded passthrough commands inherit the terminal and are not classified.

## The `--json` error envelope

A command with its own `--json` prints one JSON object on stdout under `--json`, success or failure. `--help` prints help. `start` and forwarded `expo` commands have no `--json`. The failure object:

```json
{
  "error": {
    "code": "EAS_DEPLOY_FAILED",
    "message": "…",
    "suggestedCommand": "npx @expo/agent-cli login",
    "needsHuman": { "scenario": "eas-login", "need": "…", "command": "npx @expo/agent-cli login" },
    "data": null
  }
}
```

- The key set never varies; `suggestedCommand`, `needsHuman` and `data` are `null`, not absent.
- `needsHuman` is the whole record (the example shows three fields); `suggestedCommand` is then its `command`.
- `data` is a flat object of facts already in the message, with keys fixed per error code, or `null`.
- Success output is the command's own payload, not wrapped.
- stderr still carries the what / Why: / How: / `Try:` block.
- Argument parsing is covered. An unknown option or a stray positional is a tool error, caught where every command is invoked. A bad option gets `Try: <command> --help`, or names the command that has it, such as `--port` on `dev`. A unit test checks that each named command resolves.
- `--json` is read from the raw arguments, because the error path can run before the command parses its own. Only the arguments after the command name and before any `--` count: in `install -- --json`, the flag is npm's.
- An `Error` that is not a `CommandError` is a defect: `UNCAUGHT_EXCEPTION`, exit `1`, the same envelope as a crash.
- A command returns only an outcome (`0`, `20`, `22`). A tool error or a step for a person is a throw, so it always gets the envelope and the flush. The type checker refuses a returned `1`. `exitCodes-test.ts` keeps every other way out (`process.exitCode`, `process.exit`, a forwarded child code) in a named list of files.
- `dev --json` prints exactly one object at the end: the plan with step results, or the envelope. `dev --plan --json` prints the plan. The `cli:start_plan` event carries the plan before the first step.

The exit code is still the first thing to read. The envelope explains a failure; it does not signal one.

## Registry rules

Four rules decide how an argv resolves, and what a wrong argv gets.

### (a) Options without an action are an error, not help

In a group with no default action, a group name followed by options and no action is an error. The CLI prints the group listing first and the error last, because an agent acts on the last line: `UNKNOWN_ACTION` with `Try: npx @expo/agent-cli <group> --help`, exit `1`. An exit `0` would read as success.

The same group with nothing after its name prints its listing and exits `0`: asking a group what it does is not wrong. `<group> --help` and `-h` always print the listing.

A group with a default action gives that action every option, so `doctor --json` runs the check. Its `--help` prints the listing and then the action's own help.

### (b) A group cannot capture the bare form of a forwarded `expo` command

A command that shares a name with an `expo` command behaves like that command ([[0006-agent-native-cli-surface]]). No v1 group has such a name. A unit test checks the rule with a synthetic `config` group:

| Argv                   | Result                                |
| ---------------------- | ------------------------------------- |
| `config --type public` | forwards: `expo config --type public` |
| `config:doctor`        | the group's own action                |
| `config:nope`          | `UNKNOWN_ACTION`, never a forward     |
| `config doctor`        | forwards: `expo config doctor`        |

So a group under a forwarded name has one spelling for its actions, not two, and its `--help` must show the colon form.

### (c) A group named after another CLI's verb recovers into that CLI

A group may declare the other CLI's command for its bare name. Then the error of rule (a) names that command, and the `Try:` line is that command with the caller's own flags (`Try: npx eas build --platform ios`). No v1 group declares one; the mechanism is tested.

Rule (b) covers a name that `@expo/agent-cli` forwards to `expo`. Rule (c) covers a name it does not forward, such as an `eas` verb.

### (d) An argument a command has no place for is an error, not a shrug

A command that drops an argument and reports success is a silent no-op: the one answer a driving agent cannot recover from ([[0006-agent-native-cli-surface]]).

Every command that parses arguments declares `positionalArgs: 'none' | 'own'`, with no default, so the type checker asks each command.

- `'none'`: a positional is an error, `BAD_ARGS`, which names what was dropped. A command can add one sentence for what the caller probably meant.
- `'own'`: the command reads its positionals itself. The parser also puts unrecognized options in that list, so a blanket rejection would reject flags that the command reads or forwards.

## Three names for the recovery

`help workflow` says all three ([[0024-cli-ui]] §The on-ramp):

| Band                                         | Where the recovery is                                | Under `--json`           |
| -------------------------------------------- | ---------------------------------------------------- | ------------------------ |
| `1`, and any failure a command raises itself | `Try: <command>`                                     | `error.suggestedCommand` |
| `7`                                          | `Ask the user <…>`, under `Needs a human <scenario>` | `error.needsHuman`       |
| `20`, `22` outcomes                          | the report's `Suggested next:` list                  | the report's `followups` |

## Suggestions are pasted, so they have to be runnable

Every suggestion (a `Try:` line, an `Ask the user` line, a `Suggested next:` entry) and every error message is written as `npx @expo/agent-cli …`. As it is printed, only that prefix is rewritten, into the spelling of the runner the caller used. `--json` payloads and events keep the written form.

The caller's runner is Bun when the CLI runs on Bun, or when `npm_config_user_agent` or `npm_execpath` names Bun. `BUN_INSTALL` is not a signal: it says Bun is installed, not that Bun ran this.

The runner this CLI spawns other tools with is `bunx` when the caller's runner is Bun, or, for `eas-cli` only, when the project's lockfile is Bun's. Either way, `bunx` must be on `PATH`; otherwise it is `npx`. `eas simulator:exec npx <agent-device>` is exempt, because that `npx` runs in a datacenter.

## EAS JSON

No `eas --json` payload contains a `null`: eas-cli deletes every key whose value is null before it prints. So no parser here tries to tell "the service said null" from "the service said nothing".

## `inspect:build-log`

The failure-signature table is capped and in-repo ([[0012-build-explain]]).

## Upstream asks

Gaps found while building the tool layer, recorded and not yet filed ([[0001-agentic-cli-on-expo-cli]] constraint 5).

| Tool                | Ask                                                                                                                          | Workaround here                                                            |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `eas-cli`           | `build:logs` (`build:view --json` gives only signed log file URLs, `logFileUrls` since 28, `logFiles` before)                | `inspect:build-log <build-id>` downloads and decodes them                  |
| `eas-cli`           | `credentials:list --json --non-interactive`                                                                                  |                                                                            |
| `eas-cli`           | `--non-interactive` on `build:view` and `submit:view`                                                                        |                                                                            |
| `eas-cli`           | `env:list --json`                                                                                                            |                                                                            |
| `eas-cli`           | A typed code when a command needs a prompt                                                                                   | the signature table                                                        |
| `eas-cli`           | A JSON error with a code from every `--json` command (expo/eas-cli#4966, #4967)                                              | layer 3 asks for the state                                                 |
| `eas-cli`           | The id and the status of the session in the JSON of a failed `simulator` start                                               | a name for each start ([[0035-one-device-per-worktree]] §Session start)    |
| `create-launch`     | A JSON error with a code under `--json`                                                                                      | layer 3 asks for the state                                                 |
| `@expo/cli`         | `expo whoami --json`                                                                                                         | read the text                                                              |
| `@expo/cli`         | `expo start --ios` must not take the dev server down                                                                         |                                                                            |
| `@expo/cli`         | Split "nobody can answer" from "do not watch files"; `CI` means both                                                         | layer 2 exception                                                          |
| `@expo/cli`         | `cli:error` JSONL for every command error, with `needsInput`                                                                 | layer 3 classify                                                           |
| `@expo/cli`         | Metro error class and project-relative file on the web error page                                                            |                                                                            |
| `@expo/cli`         | A type generation command that edits no tracked file, and exits non-zero when it cannot write the types                      |                                                                            |
| `@expo/cli`         | `expo cache:clear`                                                                                                           |                                                                            |
| `@expo/cli`         | Do not print the deep-link scheme as the dev server URL                                                                      | keep the host; a non-HTTP scheme becomes `https` for a tunnel, else `http` |
| `@expo/cli`         | `devserver:url` in a released SDK                                                                                            | parse `Waiting on <url>`                                                   |
| `@expo/cli`         | Manifest error body `{error, name, code}` with a JSON content type                                                           | read the class name before `:`                                             |
| `@expo/fingerprint` | `fingerprint:diff` from stdin or two revisions                                                                               | temporary files                                                            |
| `create-expo`       | `--no-git`                                                                                                                   | remove only the repository it made                                         |
| `create-expo`       | `--json` with the outcome of each step, because a failed install exits 0; no next steps in that mode                         | `new` installs by itself ([[0007-deploy-and-headless]] §new)               |
| `expo-doctor`       | `--json`                                                                                                                     | parse the prose report                                                     |
| Expo Go (iOS)       | Cold launch with a URL crashes on `UNIQUE constraint failed: updates.scope_key, updates.commit_time`                         | launch with no URL, then send the link ([[0005-runtime-loop-tools]])       |
| `agent-device`      | `close` reports the app it acted on; `open <app> <url>` is not the shape for an Expo Go URL while the launch above is broken | [[0005-runtime-loop-tools]]                                                |

## Testing

Unit tests cover the constants and resolution rules; the built bin against stub tools covers the envelope, the needs-human protocol and exit codes ([[0002-testing-and-evals]]). Paths are under `src/` or `e2e/__tests__/`.

| Section                                              | Tests                                                                                                                                                                                                                                                                                                                             |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| §Exit codes                                          | `__tests__/exitCodes-test.ts`, `utils/__tests__/errors-test.ts`                                                                                                                                                                                                                                                                   |
| §An empty target list is inconclusive                | `runtime/__tests__/preflight-test.ts`; e2e `runtime-preflight-test.ts`                                                                                                                                                                                                                                                            |
| §Forwarded codes, and the exception                  | e2e `wrapper-test.ts`, `install-bootstrap-test.ts`, `doctor-test.ts`                                                                                                                                                                                                                                                              |
| §A failed install leaves package.json as it was      | `install/__tests__/npmManifest-test.ts`; e2e `install-npm-test.ts`                                                                                                                                                                                                                                                                |
| §The fourth: `typecheck`                             | `typecheck/__tests__/checkAsync-test.ts`, `parseTscOutput-test.ts`, `typecheckAsync-test.ts`; e2e `typecheck-test.ts`                                                                                                                                                                                                             |
| §Other gates, in brief                               | `status/__tests__/assert-test.ts`; `runtime/__tests__/bundleCheck-test.ts`, `stopAsync-test.ts`; `dev/__tests__/stopAsync-test.ts`; e2e `runtime-test.ts`, `status-test.ts`, `stop-test.ts`, `runtime-reload-test.ts`, `smoke-test.ts`                                                                                            |
| §Needs-human protocol                                | `needsHuman/__tests__/registry-test.ts`, `detect-test.ts`, `preflight-test.ts`, `promptShape-test.ts`; `utils/__tests__/subprocess-test.ts`, `expoCli-test.ts`, `wrapperCrash-test.ts`, `errors-test.ts`; `dev/__tests__/portCollision-test.ts`, `detachAsync-test.ts`; e2e `dev-test.ts`, `dev-detach-test.ts`, `deploy-test.ts` |
| §The `--json` error envelope                         | `utils/__tests__/errors-test.ts`, `jsonMode-test.ts`, `unknownOption-test.ts`, `args-test.ts`; e2e `dev-test.ts`, `typecheck-test.ts`, `error-envelope-test.ts`, `doctor-test.ts`                                                                                                                                                 |
| §Registry rules                                      | `__tests__/commandRegistry-test.ts`, `utils/__tests__/args-test.ts`; e2e `help-test.ts`, `wrapper-test.ts`                                                                                                                                                                                                                        |
| §Three names for the recovery                        | e2e `help-test.ts`                                                                                                                                                                                                                                                                                                                |
| §Suggestions are pasted, so they have to be runnable | `utils/__tests__/invoker-test.ts`, `packageRunner-test.ts`, `easCli-test.ts`                                                                                                                                                                                                                                                      |
| §EAS JSON                                            | none: a rule for parsers, not a behavior a test can observe                                                                                                                                                                                                                                                                       |
