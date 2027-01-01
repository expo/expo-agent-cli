# 0005: Runtime loop tools

**Type:** RFC
**Status:** Active
**Systems:** `@expo/agent-cli` runtime commands (`src/runtime/`, `src/runtime/preflight.ts`, `src/navigate/`, `src/runtime/reload/`, `src/project/routes.ts`); `@expo/agent-cli smoke` (`src/smoke/`, `src/device/screenshot.ts`, `src/device/bootDevice.ts`, `src/device/installedApps.ts`, `src/device/installExpoGo.ts`, `src/device/expoGoVersion.ts`, `src/device/approveScheme.ts`); the cloud device layer (`src/device/cloudSimulator.ts`, `src/device/cloudAlert.ts`); the Android device layer (`src/device/adb.ts`, `src/device/androidApps.ts`, `src/navigate/adbReverse.ts`, `src/runtime/targetPlatform.ts`, `src/runtime/targetLiveness.ts`, `src/dev/logErrors.ts`); installed-app readers (`src/installedApp/`); `@expo/cli` CDP debugging layer and dev-server message socket; `expo-router` link handling; LogBox
**Author:** Kudo (drafted with Tuft agent)
**Date:** 2026-08-20 · finalized 2026-08-28
**Revised:** 2026-08-30 · 2026-09-08 · 2026-11-16 · 2026-11-18 · 2026-11-30
**Related:** [[0001-agentic-cli-on-expo-cli]], [[0002-testing-and-evals]], [[0004-smart-start-and-project-state]], [[0006-agent-native-cli-surface]], [[0008-guardrails]], [[0010-agent-conventions]], [[0015-backend-selection-and-config]], [[0016-v1-scope]], [[0018-interaction-commands]], [[0021-honest-reports]], [[0022-live-tier]], [[0026-dev-owns-the-open]], [[0027-everything-on-eas]], [[0035-one-device-per-worktree]]

## Summary

An agent that changes an app must see the running app and drive it. Two loops need this. Log triage: a red screen, `runtime:errors`, a symbolicated source location, a fix, then a check. A verified UI change: an edit, `runtime:reload`, a screenshot, a compare. Every report in these loops claims only what the CLI observed.

Decisions:

1. The tools are self-serve `@expo/agent-cli` commands. `expo-mcp` is not a dependency.
2. One preflight and one scope rule serve every command that reads the app (§One preflight for the runtime family, §Which app a run reads). A run never reads another worktree's app (§Target owner).
3. A report claims only what an observation shows ([[0021-honest-reports]] §The rules). A reload is reported only when the CLI saw the app come back (§What proves a reload).
4. `smoke` asks the other commands' questions in one process, and brings its own environment: it starts, boots and installs what is missing, and stops only what it started (§The smoke gate, §The run brings its own environment).
5. An EAS Simulator session (below: an EAS session) is a third device backend, reached through `eas` subprocesses (§Cloud simulator).

| Command          | Question                                      | Rules              |
| ---------------- | --------------------------------------------- | ------------------ |
| `runtime:eval`   | What does this expression give in the app?    | §runtime:eval      |
| `runtime:errors` | What errors did the app report in the window? | §runtime:errors    |
| `runtime:reload` | Does the app run the code on disk?            | §Reloading the app |
| `runtime:stop`   | Is the app stopped?                           | §Stopping the app  |
| `navigate`       | Is the app on this route?                     | §navigate          |
| `smoke`          | Does the app on disk build, load and render?  | §The smoke gate    |

App output is fenced as untrusted ([[0008-guardrails]] §Untrusted-content marking). Driving the app by testID is [[0018-interaction-commands]].

## What ships

The space forms (`runtime eval`) are the same commands as the Summary's colon forms. `runtime:network` is deferred.

Every CDP connection sends a same-origin `Origin` header. Metro's inspector proxy refuses the handshake without it (HTTP 401).

## runtime:eval

`runtime:eval` sends `Runtime.evaluate` with `returnByValue`. An exception in the app exits 20 with the report: the tool worked, and the exception is the answer (e2e `runtime-test.ts`). Rejected: exit 1 with the error envelope, which tells an agent that the CLI broke when the app did.

The app settles promises. The CLI wraps the expression, the app parks a thenable's outcome on a global under a per-run nonce, and the CLI polls it until it settles or `--timeout` ends:

- A value that is not a thenable comes back unchanged in one round trip.
- A settled value carries the `type` the app read.
- A rejection is `promise.state: rejected`, not `threw`. It exits 20.
- A promise pending at the deadline, or lost to a reload, is `RUNTIME_PROMISE_PENDING` (exit 1).
- `--no-await-promise` parks nothing and reports the pending promise at exit 0.

An expression that does not compile inside the wrapper (a statement such as `var x = 1`, a trailing `;`, a trailing `//` comment) runs as written, and its promise is not settled. Hermes reports that as `Compiling JS failed`, not `SyntaxError`, so the CLI matches both.

Rejected: the CDP `awaitPromise` flag. React Native's `Promise` polyfill looks like an ordinary object to CDP, so CDP does not wait.

An expression reaches the globals of the app and, in a development bundle, its modules: `__r.getModules()` is a Map whose entries have `verboseName` (the path from the project root) and `publicModule.exports`. The help shows how to list the modules and how to read an export of one; `e2e/__tests__/runtime-test.ts` "documents expressions that list and read the modules of the app" runs both examples.

Rejected: a `--module <path>` option, because it is a second way to write one expression. Rejected: `__r(id)` in the help, because it runs a module that the app did not run yet, and a read must not change the app. `__r("<path>")` throws: Expo's require has no lookup by name.

An app that answers only `-32601` for 5 s is `RUNTIME_EVALUATE_UNSUPPORTED` (§Android).

## runtime:errors

`runtime:errors` collects `Runtime.exceptionThrown` and `console.error` over a window. Both are required: React Native reports a thrown error through the console path, as one string with the error's own frames. The CLI takes the project's frames from that string and symbolicates them through the dev server's `POST /symbolicate`. Symbolication is not a precondition: a frame it cannot map keeps its bundle location, printed without the query string.

| Case                                                                           | Exit |
| ------------------------------------------------------------------------------ | ---- |
| No `--fail-on-error`                                                           | 0    |
| `--fail-on-error`, one error or more                                           | 20   |
| `--fail-on-error`, an empty window that ended early                            | 22   |
| `--fail-on-error`, a runtime that cannot answer, no error in the log           | 22   |
| `--fail-on-error`, an app that did not say that its bundle ran (§A loaded app) | 22   |

An empty window means that nothing happened while the CLI watched, not that the app is healthy. Only `runtime:errors` has `--fail-on-error`; a report on the app does not gate on itself ([[0010-agent-conventions]] §Exit codes).

When the debugger reported no error and the window is no proof of a healthy app, `runtime:errors` reads the detached dev server's log, from a line mark taken before the window. The log can show an error, but not that the app runs: an app that still loads its bundle, and an app whose load failed before the window, leave it empty too. Records carry `source: 'dev-server-log'`, and a caveat sits above the count. `devServerLog` holds `read`, `logFile`, `count`, `older` (errors from before the window, counted and not reported), `reason` and `otherPlatformsConnected`. An error of an app names no platform in the log, so `otherPlatformsConnected` names the other platforms whose app writes to it. Expo CLI writes a tag before a failed bundle, so a failed bundle of a website, of a server or of the other platform does not count. `smoke`'s `errors` phase has no log fallback.

| Rule                                                                                                            | Test                                                                                                                                                                                          |
| --------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A bundle that fails inside the window is an error of its platform only, also when the app answered before it.   | `e2e/__tests__/runtime-test.ts` "--fail-on-error exits 20 when the bundle of a reload fails inside the window"; `src/dev/__tests__/logErrors-test.ts` "counts a failed bundle with the tag …" |
| A failed bundle is read from the log of the real Expo CLI, also when Expo CLI prints its error with no level.   | `src/dev/__tests__/logErrors-test.ts` "reads the failed bundles of …"                                                                                                                         |
| The next step for an app that answers only `-32601` is the log, and a repeated command keeps `--fail-on-error`. | `src/followups/__tests__/commands-test.ts` "names a next step of the gate that can end, …"                                                                                                    |

Gap in Expo CLI: it prints a failed import as plain text, with no level and no code. A documented machine-readable result for each bundle would replace the parser.

Native crashes from the bound local device appear as `source: 'native-crash'`. See [[0038-native-crash-evidence]] for the scan scope and report contract.

Beside the preflight's wait, the command waits up to 3 s more when target selection meets a dying target.

### A window that ends early

An empty window proves something only when the app was there until its end. An open debugger socket does not prove that: before `@react-native/dev-middleware` 0.89, the dev server keeps the socket when the app registers a new page, and sends nothing on it. So the window asks the runtime whether a bundle ran (§A loaded app) until the app says so, and again when its time is over:

- An app that said only that it has no bundle, or only `-32601`, is not asked again after the end: a bundle that runs then proves nothing about the window.
- An app that said that its bundle ran, and is gone at the end, is asked again for up to 2 s, because its reload can end just after the window.
- An app that said nothing in the window gets 2 s to answer, because its JavaScript thread can be busy.

`endedBy` holds the result, and `durationMs` holds the time that the app was observed.

| `endedBy`    | What happened                                                                                   | `durationMs`                  |
| ------------ | ----------------------------------------------------------------------------------------------- | ----------------------------- |
| `duration`   | the app was there until the end of the window                                                   | the requested time            |
| `no-answer`  | the app went, hangs or reloads: 2 s after the end it gave no reply, or a weaker one than before | until the runtime's last sign |
| `disconnect` | the debugger connection closed                                                                  | until the connection closed   |
| `null`       | no window opened; the report holds a native crash                                               | 0                             |

`endEvidence` says why the window ended early, with the close code and reason that the dev server sent. The caller decides to watch again, so the first follow-up repeats the requested window.

| Rule                                                                                                              | Test                                                                                                      |
| ----------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| An error in a window that ended early is still an error: `20`.                                                    | `e2e/__tests__/runtime-test.ts` "reports the observed time when the debugger disconnects after …"         |
| An empty window that ended early is `22` with `--fail-on-error`, and the follow-up command watches again.         | same test                                                                                                 |
| `smoke` does not pass on a window that ended early.                                                               | `e2e/__tests__/smoke-test.ts` "does not pass when the … app disconnects during the error window"          |
| `dev --wait-ready` says that it could not read the errors.                                                        | `e2e/__tests__/dev-device-test.ts` "--wait-ready on iOS exits 0 with a warning for an app that then goes" |
| The replies in the window and at its end decide between "ended early", "no debugger", "no bundle" and "observed". | `src/runtime/__tests__/runtimeErrorCollector-test.ts` "reads a runtime that …"                            |

Rejected:

- Connect again and continue. Errors between the two connections are lost, and the app can be another process.
- Only the closed socket as the signal. It passes an app with a new page id on a dev server before 0.89.

Limit: when an app connects again before the dev server closes its old connection, the dev server keeps the debugger socket, and the new session does not report errors. Such a window is empty and ends with `duration`.

## navigate

`navigate <route>` opens a deep link on a device. The URL is the first that applies:

1. A full URL, only percent-encoded.
2. `--scheme`: `<scheme>://<route>`.
3. Expo Go: `exp://<host>/--/<route>`.
4. The app config's `scheme`.
5. `exp+<slug>`, which a development build registers.

The app config is read as `expo config` reads it: a dynamic config is evaluated after the project's env files load. When the evaluation fails, the static read stands and `resolution` says why. `--scheme` wins over the config's `scheme`, and the config is still evaluated. No usable URL is `DEEP_LINK_UNRESOLVED`.

The route is percent-encoded once. Delimiters, escapes the caller wrote, and IPv6 brackets (`exp://[::1]:8081`) stay.

`navigate /` on Expo Go opens `exp://<host>/--/?`: expo-router's Expo Go handler drops an empty path, and a bare `?` survives it as the index route. Rejected: a reload to reach `/`, because Expo Go loads its launch URL again.

`--print-url` resolves the URL and opens nothing, at exit 0. Its `--json` has `url`, `hostType`, `connect` and `printUrl: true`; `deviceBackend`, `platform`, `deviceId`, `command` and `launch` are `null`. With `--eas` it is `BAD_ARGS`: one flag asks for a device and the other for none. `navigate` with no device names the URL and `--print-url` in its failure.

Exit codes: 0 when the route link opened and an app attached, or when the device took it under `--no-wait-attach` (`attached: null`); 1 for usage, `ROUTE_NOT_FOUND`, `DEEP_LINK_UNRESOLVED`, `CLOUD_SIMULATOR_UNREACHABLE_DEV_SERVER`, or a refused link (`DEEP_LINK_REFUSED`, with `url`, `command` and `exitCode` in `error.data`); 20 when there is no device; 22 when no app attached or the route was not opened (§Loading the app is not navigating it), when the attached app ran no bundle inside the attach wait (§A loaded app), or when the app shows another screen than a named route (§The screen that the app shows).

### The route table

The route table comes from the project's files, by expo-router's conventions:

- The router root is `extra.router.root`, else the `expo-router` plugin's `root`, else `src/app`, else `app`.
- Group segments are stripped, and accepted in a URL. `index` collapses onto its parent.
- `_layout` and files with `+` in the last segment are left out. `+not-found` would make every route match.
- `/_sitemap` is added; the router generates it.
- `[id]` matches one segment. `[...rest]` matches the rest. A literal route wins over a dynamic one.

The check fails open. `--no-route-check`, a full URL, no router directory, and a config that cannot be evaluated give `routeCheck` `checked: false, ok: null` with a `reason`, and the link opens. The CLI scans route files when the app declares the Expo Router dependency and either an Expo Router package entry or the Expo Router config plugin. Apps that do not meet this rule get an unchecked result and can handle the link themselves. This includes apps whose Expo Router dependency is declared only at the workspace root. The check says whether the project has the route, not whether the navigator can show it.

Rejected: asking the dev server. No endpoint serves native routes, and the routes manifest needs internals that [[0001-agentic-cli-on-expo-cli]] §Constraints forbids.

### Verifying the route

A route that the project has not got is `ROUTE_NOT_FOUND`, exit 1, and nothing opens; the router would show its unmatched screen, which no runtime check catches. The message lists up to 24 routes and counts the rest. `Try:` is the caller's command with the nearest route, else `/`: `navigate`, `runtime:reload --route`, or `smoke --<platform> --route`.

`smoke` without `--route` checks no route, because the caller named none, and a project can have no `/` (`e2e/__tests__/smoke-expo-go-recovery-test.ts`). Such a project starts on the unmatched screen of the router, also after `dev`, and `screen` is then the path that has no route.

### Pointing an app at this dev server

`exp://<host>` is the Expo Go form only. A development build takes:

```
<scheme>://?__expo_url=<url-encoded dev server origin>
```

The origin is `https` for a tunnel host, else `http`. The scheme is `--scheme`, then the config's `scheme`, then `exp+<slug>`; with none, there is no development-build URL. `status` and `start` print the same form. Rejected: a version lookup or a legacy protocol fallback.

A connect URL loads an app; a route link navigates a loaded one (§Loading the app is not navigating it). `navigate --print-url` prints a `Connect` line beside `URL`. `connect` is always in `--json`. When the app kind cannot be told (no app attached, no `--app-id`, no `--go` on the dev server, no `expo-dev-client`, a native directory checked in), both forms print, Expo Go first.

Connect URLs generated for `navigate`, `smoke`, and EAS Simulator launches carry `__expo_disable_onboarding=1`, `__expo_disable_fab=1` and `__expo_disable_auto_launch=1`, for Expo Go and development builds alike. An EAS Simulator session opens its first app from that URL, and no device-side write can mark the onboarding as seen there. `EXPO_NO_DEV_MENU=0` disables these additions. Generated route links and caller-supplied full URLs carry their original parameters.

One device scope decides the app kind, the URL, the launcher choice and the attachment. An open counts only the apps attached on the device it opens (§Which app a run reads).

- The project and route are checked before the device is chosen. The URL is finalized after.
- Each wait asks the device tools again, so an app that attaches after an accepted dialog or a recovery counts.
- `--print-url` and `dev --eas` read the worktree's binding and count the same apps. An unreadable binding refuses them once the dev server lists an app.
- An attached app gets the route link, and no load link unless it does not load.
- `smoke` and `dev` pass their device to the open, which then extends no lease.

### Where a device reaches the dev server

A device-facing URL uses the current tunnel host before the listen address. A dev server that the caller named (`--dev-server-url`, `--port`) skips the tunnel lookup: the URL uses the named address. The lock's `http://127.0.0.1:<port>` serves the CLI's own HTTP calls only.

The host comes from the `Waiting on <url>` line of `.expo/dev/logs/dev-detached.log`. A log older than the lock's `startedAt` belongs to an earlier run. When the log names no tunnel, the dev server's manifest (`launchAsset.url`) may, and its tunnel wins. A tunnel host is used only while its dev server runs; its transport health is not checked.

`--wait-ready` returns before the tunnel is up. `dev --detach --tunnel` waits up to 20 s for the host and reports `tunnelUrl` (`null` when none came) in `--json` and on `cli:dev_detach`.

`hostType` classifies the printed URL: `localhost` (a loopback name or address, or `0.0.0.0`), `lan` (any other IP literal), or `tunnel` (any other host name).

An EAS run refuses a link that names a `localhost` or `lan` server before anything opens or stops, with `CLOUD_SIMULATOR_UNREACHABLE_DEV_SERVER`, naming `dev --<platform> --detach --tunnel`. That covers the load link of a development build. `<scheme>://<route>` names no server and passes (`e2e/__tests__/app-load-link-test.ts` "refuses a session that cannot reach the dev server").

On Android a loopback host needs `adb reverse tcp:<port> tcp:<port>`; `am start` exits 0 either way. The reverse runs before the route link, and only for a loopback host: a LAN or tunnel host is reachable, and reversing it would point the device at itself. Before the load link of a development build, the dev server's listen port is reversed, also when that link carries a tunnel host. A refused reverse is not fatal: the `Port` line gives the reason, `reversedPort` is `null`, and the link shows the failure.

## One preflight for the runtime family

Every runtime command asks one question before it does any work: is a dev server running, and is a loaded app attached to it? One preflight asks it for every command, and every command prints the same refusals.

| Command                                                         | Needs             | No dev server answers   | The dev server lists no app                             | The app is attached and ran no bundle                                 |
| --------------------------------------------------------------- | ----------------- | ----------------------- | ------------------------------------------------------- | --------------------------------------------------------------------- |
| `runtime:errors`, `runtime:tree`, `runtime:tap`, `runtime:type` | a debugger target | `NO_DEV_SERVER`, exit 1 | `NO_APP_CONNECTED`, exit 22, after a 3 s wait           | `APP_NOT_LOADED`, exit 22, after the same 3 s                         |
| `runtime:eval`                                                  | a debugger target | `NO_DEV_SERVER`, exit 1 | `NO_APP_CONNECTED`, exit 22, after a 3 s wait           | no refusal: it evaluates after the same 3 s, with a warning on stderr |
| `runtime:reload`                                                | a dev server      | `NO_DEV_SERVER`, exit 1 | no refusal: the reload starts the app (§How it reloads) | no refusal                                                            |
| `runtime:stop`                                                  | a device          | no refusal              | no refusal                                              | no refusal                                                            |

`runtime:stop` acts on a device, and the dev server is only its evidence for which app runs. An app that is already stopped is success ([[0010-agent-conventions]] §Other gates, in brief). With no device, `runtime:stop` refuses `NO_BOUND_DEVICE` ([[0035-one-device-per-worktree]] §Output and errors).

The refusals:

- `NO_DEV_SERVER`, exit 1: nothing answered `GET /json/list` on the dev server the command was going to use. The dev server is probed first, so "no dev server" and "no app on a running dev server" stay two facts.
- `NO_APP_CONNECTED`, exit 22: the target list was still empty after the reconnect wait. A reloading app is absent from the list for a short time, so a command that needs a debugger target polls an empty list for 3 s ([[0010-agent-conventions]] §An empty target list is inconclusive).
- `NO_APP_CONNECTED`, exit 1: the dev server lists apps, and none is in the run's scope (§Which app a run reads). Asking again gives the same answer until the app is opened.
- `APP_NOT_LOADED`, exit 22: an app is attached, and its runtime still answered that no JavaScript bundle ran when the reconnect wait ended (§A loaded app). The two waits share one 3 s budget. The suggested command is `navigate / --<platform>`, which waits for the bundle and restarts nothing. `runtime:eval` does not refuse: it reports a value and makes no claim about the app, and it is the command that can read a runtime with no bundle. It says on stderr that no bundle ran.

The codes hold under a gate flag: `runtime:errors --fail-on-error` is 1 with no dev server, 22 with an empty list, and 22 for an app that ran no bundle, never 0.

The How line takes its steps from one ladder in one order: `npx @expo/agent-cli dev --detach --<platform>`, then `navigate / --<platform>`, then `smoke --<platform>`. `NO_DEV_SERVER` names `dev --detach` and `navigate /`. The exit-22 `NO_APP_CONNECTED` names `navigate /`, `navigate / --print-url` for a device this machine cannot drive, and `smoke`. An exit-1 `NO_APP_CONNECTED` names the step for its scope: `navigate / --<platform>` on this worktree's device, closing the apps that are not the session's, or the `adb` step for model twins. With no platform flag, the exit-22 preflight refusal uses the bound EAS session's platform when there is one and includes `--eas` on its `navigate` and `smoke` recovery commands. The URL-only recovery uses the same platform. The `runtime-ended-session-test` live-session cases enforce this on both platforms. Otherwise the ladder falls back to the host's platform: iOS on macOS, Android elsewhere. When the caller passed `--eas`, `navigate` and `smoke` keep `--eas`, and `dev --detach` gets `--tunnel`, because an EAS session cannot reach this machine's loopback. Of the family, only `runtime:reload` and `runtime:stop` take `--eas`. When the caller named the dev server, `NO_DEV_SERVER` names that URL and says that nothing else was tried; otherwise it names `--dev-server-url` and `--port`.

`error.data` in the `--json` envelope holds what the refusal observed: `devServerUrl`, `devServerReachable`, `debuggerTargets`, `commandSocketClients`, `platform` ([[0010-agent-conventions]] §The `--json` error envelope). Every key is present. `devServerReachable` is a boolean, and `debuggerTargets` is `0` when nothing was counted. `platform` is `null` when the run does not have the fact. `commandSocketClients` is always `null` in `error.data`, because every refusal comes before a command opens `/message`; only the `runtime:reload` result carries the count. Rejected: a caller that parses the English message for these counts.

The connection is asked before the bundle gate. With nothing attached, or with an attached app that ran no bundle, `runtime:tree`, `runtime:tap` and `runtime:type` exit 22 whatever the code on disk compiles to, and do not spend the gate's 20 s budget.

Every command of the family takes `--port <n>` as shorthand for `--dev-server-url http://127.0.0.1:<n>`; both together is `BAD_ARGS`. Every command takes `--platform ios|android` beside `--ios` and `--android`. `--ios --platform ios` is accepted; `--ios --platform android` is `BAD_ARGS`.

## Which app a run reads

A run reads only its own apps. An own app is an app that the run's scope reads, and an own target is its debugger target. An app is attached when it has a debugger target on the dev server and it is an own app. The scope comes from the caller's flags, from the device the run opens, and from the device bound to this worktree ([[0035-one-device-per-worktree]] §Readers). When the worktree has a live local binding and a live EAS session of one platform, the bound device is the one that the last `dev` opened its app on. Every reader of the dev server's apps applies it: the preflight, the attach wait, and the debugger client's choice of target. The runtime reads and `smoke` resolve the scope by the same rules. An open (`navigate`, and the `app` phase of `smoke`) scopes to the device it opens and reads no other worktree's binding (§Target owner).

The dev server does not name a target's platform. The run places each target by evidence, strongest first:

| #   | Evidence                                                                                                              | Platform        |
| --- | --------------------------------------------------------------------------------------------------------------------- | --------------- |
| 1   | The device name is a booted simulator in `xcrun simctl list devices booted`, or an attached model in `adb devices -l` | iOS, or Android |
| 2   | The device name has React Native Android's shape, `<model> - <release> - API <sdk>`                                   | Android         |
| 3   | The app id is Expo Go's: `host.exp.Exponent` on iOS, `host.exp.exponent` on Android                                   | iOS, or Android |
| 4   | `adb devices -l` answered, and the target has a device name that no row above places                                  | iOS             |

Row 4 is a proof by exclusion. A React Native Android app sends the shape of row 2. Only a Genymotion device sends the model alone, and `adb` lists that model. A development build on a physical iPhone is the usual case. Test: `targetPlatform-test` "places a development build named".

A target that no evidence places is unplaced: `adb` gave no answer, or the app sent no device name. A target's model and an `adb` model are compared in one spelling: every character that is not a letter or a digit is `_`, as `adb devices -l` writes it.

An app that is recorded as an EAS session's (§The app of an EAS session) is placed by the record. A scope of that session reads it, and reads no other app. Each other device scope skips it as other-device.

The rows below are for the other apps, in precedence order. The first row that matches a target decides.

| #   | Scope                               | Target                                                                                         | Result                 | Test                                                                                                |
| --- | ----------------------------------- | ---------------------------------------------------------------------------------------------- | ---------------------- | --------------------------------------------------------------------------------------------------- |
| 1   | any                                 | the name of a booted simulator whose every udid only other worktrees bind                      | skip as other-worktree | `runtime-preflight-test` "%s exits 1 with NO_APP_CONNECTED"                                         |
| 2   | any                                 | simulator list unknown, and a name that only other worktrees' bindings hold                    | skip as other-worktree | `targetSelection-test` "skips a target with a foreign binding's name"                               |
| 3   | a platform                          | placed on the other platform                                                                   | skip as other-platform | `runtime-preflight-test` "reads the app it places"                                                  |
| 4   | bound simulator                     | its name                                                                                       | read                   | `runtime-bound-selection-test` "eval with"                                                          |
| 5   | bound simulator                     | another name                                                                                   | skip as other-device   | `runtime-bound-selection-test` "eval with"                                                          |
| 6   | bound Android device                | any, when `adb` gave no answer, or the bound device is attached and `adb` gave no model for it | undetermined           | `targetSelection-test` "on the Android device bound"                                                |
| 7   | bound Android device                | any, when the bound device is not attached; or another model                                   | skip as other-device   | `runtime-bound-selection-test` "eval refusal"                                                       |
| 8   | bound Android device                | its model, which no other attached device has                                                  | read                   | `targetSelection-test` "on a bound phone"                                                           |
| 9   | bound Android device                | its model, shared with another attached device, and the app is on the bound device             | read                   | `runtime-bound-selection-test` "eval beside a twin"                                                 |
| 10  | bound Android device                | its model, shared, and the app is on another device                                            | skip as other-device   | `runtime-bound-selection-test` "eval beside a twin", "eval refusal"                                 |
| 11  | bound Android device                | its model, shared, and nothing says which device has the app                                   | undetermined           | `runtime-bound-selection-test` "eval refusal"                                                       |
| 12  | EAS session                         | the name of a booted local simulator, or the model of an attached Android device               | skip as other-device   | `runtime-bound-selection-test` "eval with"                                                          |
| 13  | EAS session, iOS or no platform     | any target, when `simctl` gave no answer on macOS                                              | undetermined           | `targetSelection-test` "reads no Expo Go target"                                                    |
| 14  | EAS session, Android or no platform | an Android-shaped target, when `adb` gave no answer                                            | undetermined           | `targetSelection-test` "an Android session holds"; `targetInventory-test` "holds an Android-shaped" |
| 15  | EAS session                         | placed by evidence 2 or 3                                                                      | read                   | `cloud-simulator-test` "counts the app"; `targetInventory-test` "reads an Android session"          |
| 16  | EAS session                         | placed by evidence 4 only, or unplaced                                                         | undetermined           | `cloud-simulator-test` "reads neither unclaimed app"                                                |
| 17  | a platform flag only                | placed                                                                                         | read                   | `runtime-preflight-test` "reads the app it places"                                                  |
| 18  | a platform flag only                | unplaced                                                                                       | undetermined           | `runtime-preflight-test` "does not read an app nothing places"                                      |
| 19  | none                                | any                                                                                            | read                   | `runtime-reload-test` "checks the bundle on both platforms"                                         |

An undetermined target is not read. When no target is read and some are undetermined, a command that needs a debugger target refuses `NO_APP_CONNECTED`, exit 1, and says so.

An attach wait reads the device tools again only for a changed list, or, at most once a second, for a tool that the scope needs and that gave no answer. A read that loses a tool's answer keeps the earlier answer of that tool. Tests: `src/smoke/__tests__/targetSelection-test.ts` "asks a failing simctl again at most once a second"; `src/runtime/__tests__/waitReady-test.ts` "keeps the facts that placed the last list".

After the table, one pass reads an EAS session on iOS or with no platform. Its one undetermined target is read as the session's app when rows 13 and 14 did not decide it. With no platform flag, that target is read only when no other target is read. Two undetermined targets stay undetermined.

An EAS session's app registers the model of the session's device as its device name. When no device of this machine has that name, no local tool reports it. So an EAS session scope reads no target that a local tool places, and the one target that nothing places is the session's app. A device tool that gave no answer cannot show that a target is off this machine. Only the tool of the scope's platform counts. An Android session's own target has React Native Android's name shape, so only an iOS or platform-less session reads an unplaced target.

`--eas` with no platform flag is an EAS session scope: the session names one device, so the rule places its app on either platform. When such a scope reads no app and some apps are unplaced, the refusal is `NO_APP_CONNECTED`, exit 1. It counts the unplaced and the skipped apps, and names the open that learns which one is the session's (§The app of an EAS session). A platform flag only chooses which device tool has to answer. It does not choose between two unplaced apps. Rejected: refusing `--eas` with no platform; the user would name a platform that the session already has. `smoke` reads its route at each placement, so the EAS session rule also applies when a config's EAS device turns on `--eas` during the run.

The bundle check builds for the scope's platform when the scope has one: a flag, the device the run opened, or the bound device. Else it builds for the platforms of the own apps: one platform, or both. When no own app is placed, it builds for `ios`, and the report says `bundlePlatformSource: "default"` (Risk 5). A broken bundle decides the run, whichever platform it was found on.

Which Expo Go app id a command acts on belongs to §Stopping the app.

### Target owner

The dev server on a port takes a debugger connection from every app that loads its JavaScript from that port. A simulator that another worktree bound, and that is still booted, loads from the same port. A run must not read that app as this worktree's app.

A debugger target names its device by name only. A booted simulator has a name and a udid, and a binding records both ([[0035-one-device-per-worktree]] §Records). So a target is matched to the booted simulators by name, and each simulator to the bindings by udid.

Rules:

- A target is another worktree's app only when every booted simulator with its device name has a udid that only other worktrees bind. A simulator that this worktree also binds, a simulator that nobody binds, and a name that no booted simulator has keep the target.
- A live binding of another worktree makes the run read the booted simulators, whatever names the target list holds, because a simulator can be renamed after it was bound. Tests: `src/runtime/__tests__/ownershipSelection-test.ts`; `e2e/__tests__/runtime-target-selection-test.ts` "runtime:eval skips a renamed foreign simulator".
- When the simulator list could not be read, a binding's stored name stands in: a target whose name only other worktrees' bindings hold is skipped. A stored name can be stale, so this rule only skips more.
- Only a live binding is an owner: its lease has not expired, and its project root exists. A released binding keeps its file with an expired lease, so it is not an owner.
- Another worktree's app is out of every scope, with a platform flag or without one. It does not take the one unplaced slot of an EAS session.
- A read that skips an app says so on stderr in one sentence, `Skipped <n> app(s): …`, that names each device and the worktree that bound it.
- When only other worktrees' apps are listed, a command that needs a debugger target refuses `NO_APP_CONNECTED`, exit 1, and names each device and worktree. Its How line opens the app on this worktree's device. The debugger client refuses the same way when the list changes after the preflight: an empty list is exit 22, and a list with no app in scope is exit 1.
- `runtime:reload` lists the skipped apps in `skippedApps`, and its bundle check does not build for their platform. `runtime:reload` and `smoke` do not reload a skipped app (§How it reloads).
- An observation of a skipped app never proves this worktree's reload (§What proves a reload).
- Only a run in a project reads the bindings. `dev:wait` reads no bindings. `smoke` skips the app as the runtime reads do and lists it in `skippedApps` in its JSON. When `smoke` reads its own app beside a skipped app, it names the skipped app on stderr. When no app is left, it appends the same sentence to the `app` phase's reason.

A local device's app can stand beside this worktree's own EAS session on the same port, with the session app's app id ([[0035-one-device-per-worktree]] §Readers). Every EAS session scope skips it (§Which app a run reads, row 12). With only such apps listed, a command that needs a debugger target refuses `NO_APP_CONNECTED`, exit 1, names each app and the session, and prints no scope line.

A lease lasts 60 minutes ([[0035-one-device-per-worktree]] §Lease). A dev server that the CLI started renews it every 5 minutes, and `navigate` renews it. A runtime read does not renew it: a renewal takes the registry lock, and reads are the most frequent calls (Risk 2).

### The app of an EAS session

The dev server does not say on which device an app runs. A device of this machine can have the name of the session's device, a local device tool can give no answer, and two apps can be unplaced. Then no rule above finds the session's app.

A target also has a debugger id. It names one app on one device, and it stays the same when the app starts again. So one open can find the session's app, and each later command knows the app by its id.

**Learn step.** The open closes an app on the session and watches the target list. The one app that leaves the list, and stays away for 2 s, is the session's. The CLI records its debugger id for the session and opens the app again. The record is necessary: only a close shows which app is the session's, and a read must not close an app.

| Rule                                                                                                                                                                                                                               | Test                                                                                                                                                                                                          |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| An open does a learn step only when its scope reads no app and a listed app can be the session's. In each other case no app is closed, and no command needs the record.                                                            | `eas-session-app-test` "is read and opened without a close"                                                                                                                                                   |
| A read never closes an app. It refuses `NO_APP_CONNECTED` and names `navigate / --eas`, with the platform flag of the run. After that command the read works, and a later open closes nothing.                                     | `eas-session-app-test` "is read after the command that the refusal names"                                                                                                                                     |
| `navigate --eas`, `smoke --eas` and `dev --eas --wait-ready` do the learn step. `dev` first gives the app 30 s to connect, and a learn step does not make its wait longer. A wait that `--timeout` made shorter has no learn step. | `eas-session-app-test` "is learned by smoke"; `dev-eas-test` "finds the app of the session beside another app", "closes the app in time", "closes no app that can still load"                                 |
| A device scope reads a recorded app only when the scope is its session. `status` counts the app on that session.                                                                                                                   | `eas-session-app-test` "does not read the session's app for a bound emulator"; `targetSelection-test` "reads one app and skips the other"; `status-unbound-simulators-test` "when the session's recorded app" |
| A reload reaches only the recorded app.                                                                                                                                                                                            | `eas-session-app-test` "is the only app that a reload reaches"                                                                                                                                                |
| With `--app-id`, the learn step closes only that app.                                                                                                                                                                              | `eas-session-app-test` "is the second app that --app-id names"                                                                                                                                                |
| When two apps leave, or no app leaves, the CLI records nothing and the open exits 22.                                                                                                                                              | `eas-session-app-test` "records no app when"                                                                                                                                                                  |
| A new install of the app has a new debugger id, and the next open learns it.                                                                                                                                                       | `eas-session-app-test` "learns the app again"                                                                                                                                                                 |
| No app is closed when the session cannot reach the dev server.                                                                                                                                                                     | `eas-session-app-test` "when the session cannot reach the dev server"                                                                                                                                         |
| On a real session, a closed app leaves the list and comes back with the same debugger id.                                                                                                                                          | `live-cloud-test` "reads the app of the session when a local device has the same name"                                                                                                                        |

The records are one file for each session in `<expo home>/agent-cli/session-apps/`. The CLI removes a file after 7 days. Test: `eas-session-app-test` "is learned by smoke".

Limits:

- Expo Go on an iOS session never enters the target list [observed — 2026-12-31, two workflow runs of the live suite]. When an app of another device is listed beside it, each open closes Expo Go, opens it again and exits 22.
- An app of another device can be listed with a name that is not the session's, while the session's app is not listed yet. The CLI does not know the name of the session's device. So `navigate` closes the app that it then opens, and `dev` closes and opens an app that is not listed after 30 s.
- The session's app can be absent from the list while the open closes it. If an app of another device leaves the list in the same seconds, the CLI records that app.

Rejected:

- A learn step in each first open. It restarts an app that the rules above can place.
- A question to each app over its debugger connection. The connection disconnects React Native DevTools from the app.
- A record in the binding of the session. A binding belongs to a worktree and has a lease, but the app of a session has neither.

This section is interim. Delete it when the dev server's target list names the device of an app, or when `eas simulator` prints the debugger id of the app on a session. Today neither command answers this, so the CLI must close the app to know.

## A loaded app

On an iOS development build, the dev server lists the app's debugger target, and the runtime answers `Runtime.evaluate`, before the app downloads its JavaScript bundle. So an attached app is not proof that the project's code runs. A read of that runtime finds no errors and no React DevTools hook, which are also the answers of a healthy app and of a production bundle.

Two terms:

- **Attached** keeps its definition (§Which app a run reads): the app is an own app with a debugger target.
- **Loaded**: the runtime of the target that a read command reads answers that a JavaScript bundle ran. Loaded does not mean rendered, and it does not mean healthy. `smoke` is the gate for health.

The question is one expression: is the Metro `require` global (`__r`) a function? Each Metro bundle defines it, for development and for production. The command asks the target that the debugger client chooses for the scope, so the fact and the read are about one target.

The runtime gives one of three answers. Only the second answer changes a verdict.

| Answer        | Meaning                   | Effect                           |
| ------------- | ------------------------- | -------------------------------- |
| a bundle ran  | loaded                    | none                             |
| no bundle ran | attached, not loaded      | the command waits, then exits 22 |
| cannot ask    | the command does not know | none                             |

"Cannot ask" is each of these: no own target that reloads natively; a debugger socket that refuses the connection or sends no answer; a runtime that answers `-32601`; an answer that is not one of the two expected values. Such a runtime gets the verdicts that it gets without the question, and no command waits for it, with three exceptions. A command that sends an expression waits out `-32601` for 5 s (§A reloading runtime answers like one with no debugger). An open that loaded or reloaded the app waits before the route link (§Loading the app is not navigating it). And `runtime:errors --fail-on-error` passes an empty window only when the app said that a bundle ran.

No answer is not "a bundle ran". A later question with no answer does not take back an earlier "no bundle ran", so the wait goes on, and at its end the command exits 22. When the dev server says before that end that the app left the target list, a `runtime:*` command says that no app is connected. An app that gave no answer before the error window gets the same question inside it. `--json` has `appLoaded`: `true`, `false`, or `null` when the app did not say.

States of a development build on an iOS simulator [observed, 2026-11-18]:

| State                                  | `__r`     | Loaded    |
| -------------------------------------- | --------- | --------- |
| No app, or the dev launcher's home     | no target | not asked |
| The bundle download is in progress     | undefined | no        |
| The bundle load failed (red screen)    | undefined | no        |
| The bundle crashed at module top level | function  | yes       |
| The bundle crashed in a render         | function  | yes       |
| The app shows its first screen         | function  | yes       |

The debugger cannot separate a bundle that still loads from a load that failed. The screen can: a loading banner, or a red error screen. So both states get one answer, and its text names both.

Where the fact is read:

- The preflight of each command that needs a debugger target (§One preflight for the runtime family).
- The wait of an open (§Loading the app is not navigating it), before the route link. `--json` has `appLoaded`: `true`, `false`, or `null` for "cannot ask" and for a run that did not wait.
- The `runtime` phase of `smoke` (§The device that can open the app).
- The proof of a reload by a new JavaScript context (§What proves a reload).

- The app wait of `dev --detach --wait-ready` ([[0004-smart-start-and-project-state]] §Daemonization). It uses the poll loop of the `navigate` attach wait, and `--json` has `app.loaded`.

`status` does not read the fact: it makes no claim about the bundle.

Contracts:

| Rule                                                                                                                                                                                                                                                                                                                                                | Test                                                                                                                                                                                                                              |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `runtime:errors`, `runtime:tree`, `runtime:tap` and `runtime:type` refuse an attached app that ran no bundle: `APP_NOT_LOADED`, exit 22, after the reconnect wait.                                                                                                                                                                                  | `e2e/__tests__/runtime-preflight-test.ts` "%s refuses an app that ran no bundle"                                                                                                                                                  |
| `runtime:eval` evaluates in an attached app that ran no bundle, exits as the expression decides, and says on stderr that no bundle ran.                                                                                                                                                                                                             | same file, "runtime:eval evaluates in an app that ran no bundle, and says so"                                                                                                                                                     |
| `navigate` does not stop and reopen an Android app that ran no bundle, also when the app leaves the target list before the wait ends: a stop discards the load in progress.                                                                                                                                                                         | `e2e/__tests__/navigate-target-selection-test.ts` "does not stop an Android app that ran no bundle"                                                                                                                               |
| `runtime:stop` stops an attached app that ran no bundle.                                                                                                                                                                                                                                                                                            | `e2e/__tests__/runtime-preflight-test.ts` "runtime:stop stops an app that ran no bundle"                                                                                                                                          |
| `runtime:errors --fail-on-error` exits 0 only for an app that said inside the window that its bundle ran. A runtime with no debugger cannot say it.                                                                                                                                                                                                 | same file, "--fail-on-error exits … for an app that …"                                                                                                                                                                            |
| A question with no answer does not take back an earlier "no bundle ran".                                                                                                                                                                                                                                                                            | same file, "--fail-on-error exits 22 for an app that says that no bundle ran, and then nothing"; `e2e/__tests__/navigate-test.ts` "exits 22 when no bundle ran inside the attach wait (ios, then no answer)"                      |
| A `runtime:*` command says that no app is connected when an app that ran no bundle quits inside the wait, and not when the dev server gives no list.                                                                                                                                                                                                | `runtime-preflight-test.ts` "says that no app is connected when the empty app quits", "does not say that the empty app quit when the dev server does not answer"                                                                  |
| A reader command continues when the bundle runs inside the reconnect wait.                                                                                                                                                                                                                                                                          | `runtime-preflight-test.ts` "waits for a bundle that runs inside the wait"                                                                                                                                                        |
| `navigate` exits 22 with `attached: true`, `appLoaded: false` and no follow-ups when no bundle ran inside the attach wait, with and without a launcher open. The text result has the line `App attached, not loaded`.                                                                                                                               | `e2e/__tests__/navigate-test.ts` "exits 22 when no bundle ran inside the attach wait", "prints the App line as attached, not loaded"                                                                                              |
| `navigate` waits inside `--attach-timeout` and exits 0 when the bundle runs.                                                                                                                                                                                                                                                                        | same file, "waits inside --attach-timeout and exits 0 when the bundle runs"                                                                                                                                                       |
| `smoke` is never `passed` for an app that ran no bundle: the `runtime` phase is `inconclusive`, exit 22.                                                                                                                                                                                                                                            | `e2e/__tests__/smoke-app-loaded-test.ts` "smoke is inconclusive"                                                                                                                                                                  |
| A command does not refuse because a runtime cannot answer the question. It waits only for `-32601`, or before the route link of an app that it loaded.                                                                                                                                                                                              | `runtime-preflight-test.ts` "%s gets past the preflight"; `navigate-test.ts` "an app whose runtime cannot be asked is attached"; `runtime-test.ts` "exits 0 for the same window without the gate flag"                            |
| `dev --detach --wait-ready` exits 0 only after an app of the run's scope is attached, and reports `app`. With none attached in the app wait it exits 22 `DEV_DETACH_APP_NOT_ATTACHED`, the dev server runs on, and the How names `navigate`. After an open that failed, the wait goes on for 10 s only ([[0026-dev-owns-the-open]] §A failed open). | `e2e/__tests__/dev-eas-test.ts` "--wait-ready waits for the app of the session", "--wait-ready exits 22 when no app of the session attaches"                                                                                      |
| With an app attached that ran no bundle in the app wait, `dev --detach --wait-ready` exits 22 `APP_NOT_LOADED`, says that the dev server runs on, and names `navigate`. On iOS as on Android.                                                                                                                                                       | `e2e/__tests__/dev-device-test.ts` "--wait-ready on iOS exits 22 APP_NOT_LOADED for an app that ran no bundle", "--wait-ready on iOS exits 0 for an app that ran its bundle"                                                      |
| An EAS re-run on a running dev server waits for the app the same way, and only with `--wait-ready`.                                                                                                                                                                                                                                                 | `e2e/__tests__/dev-eas-test.ts` "an EAS re-run on a running server waits for the app only with --wait-ready"                                                                                                                      |
| The app wait of an EAS re-run of a development build counts a new debugger target at once, and the target from before the reload only after a settle window of 10 s. An Expo Go re-run keeps its target, which counts at once.                                                                                                                      | same file, "an EAS re-run with --wait-ready keeps the Expo Go target, which counts", "… passes on the target a development build reload adds", "… passes on the target from before the reopen once the settle window has elapsed" |
| `dev --detach --wait-ready` with no app to open waits for no app: `app` is `null`.                                                                                                                                                                                                                                                                  | `e2e/__tests__/dev-device-test.ts` "--wait-ready waits for no app when the run opens none"                                                                                                                                        |
| `dev` opens a development build that is not attached with the launcher URL.                                                                                                                                                                                                                                                                         | same file, "opens a development build with the launcher URL, and --wait-ready exits 22 when it does not attach"                                                                                                                   |
| A bundle that ran and crashed at module top level is loaded.                                                                                                                                                                                                                                                                                        | `runtime-preflight-test.ts` "reads an app whose bundle crashed at the top level"                                                                                                                                                  |
| A new JavaScript context in which no bundle ran does not prove a reload.                                                                                                                                                                                                                                                                            | `e2e/__tests__/runtime-reload-test.ts` "does not prove a reload by a context with no bundle"                                                                                                                                      |

Rejected:

- Attached includes the bundle. `smoke` boots a device and opens an app when nothing is attached, and both `navigate` recoveries fire on the same count. An app that loads would look like no app.
- `RN$isRuntimeReady()` as the question. It answers `false` after a crash at module top level, so `runtime:errors` would refuse an app whose crash it can report.
- A longer question near the deadline. A runtime can always be slower than the limit.
- "Cannot ask" counts as not loaded. A runtime with no debugger always answers `-32601`. That runtime, or a stale target, would cost each command its full wait.
- A reader refuses at once. Each reload has an empty runtime for about 165 ms [observed].
- One answer from all own targets. A read command reads one target, so the fact must be about that target.

## Reloading the app

`runtime:reload` puts the running app back on the code on disk, and reports a reload only when it observed one.

The debugger replays old errors to every new connection, so an error window outlives the fix until a reload. So the follow-ups of a non-empty `runtime:errors` window start with `runtime:reload`.

`runtime:reload` needs a dev server (§One preflight for the runtime family). `--timeout` (default 30 s) bounds the reload and its proof. The questions about the screen have their own short times, so an app that does not answer never shortens the proof. A `--route` the project has not got is exit 1 before anything reloads (§Verifying the route). Each relaunch opens the load link (§Loading the app is not navigating it). The route opens after the app is seen back, because Expo Go reloads the URL it was launched with. It opens as `navigate` opens it, inside the rest of `--timeout`, but this open waits for the app that the reload started: it never stops or loads the app again (`e2e/__tests__/app-load-link-test.ts` "does not stop an app again that is slow to attach"). When no app attached, the served bundle is the proof, and the wait for the app is at most 30 s (`reloadAsync-test.ts` "opens the route in an app that never attaches, long before --timeout ends"). A route that the device did not take, or that the app does not show, is exit 22 beside `reloaded: true`. So is an app that came back with no view (§The screen that the app shows). `url` is the last link that the run opened.

### How it reloads

The broadcast is the `r` keypress, sent from outside the CLI process: a `reload` frame on the dev server's `/message` socket with no `id` or `target`, which the dev server relays to every other client. The dev server relays only from a trusted client: a loopback connection with no `Origin` header, which is what the CLI sends. Every frame carries `version: 2`; the dev server drops any other frame with no answer.

The broadcast needs no platform tool, app id or device, and keeps state that is not JavaScript.

`getpeers` is the handshake: an answer lists the clients and proves the protocol version. Silence means "does not speak this version", never "no peers".

`--method` takes `auto` (default), `dev-server`, `runtime` or `device`. `auto` is a ladder: rung 1 is the broadcast, or `Page.reload` while the scope skips an app or, off an EAS Simulator scope, another platform's app is listed; rung 2 is the relaunch.

| Mechanism                        | Chosen when                                                                                                                    | `method` / attempt `method`  | Own `verifiedBy`            | Page id kept | Unproved when pinned                  |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ---------------------------- | --------------------------- | ------------ | ------------------------------------- |
| Broadcast on `/message`          | `auto` or `dev-server`; neither `Page.reload` condition holds                                                                  | `dev-server` / `dev-server`  | `message-socket-peers`      | sometimes    | exit 22 if delivered, else 20         |
| `Page.reload` to each own target | `auto` or `dev-server`; the scope skips an app (§Target owner), or off an EAS Simulator scope another platform's app is listed | `dev-server` / `page-reload` | `debugger-context-replaced` | yes          | exit 22 if a target answered, else 20 |
| Local relaunch                   | `device`, or `auto` when rung 1 climbs, without `--eas`                                                                        | `device` / `device`          | `app-relaunch`              | yes          | —                                     |
| EAS relaunch                     | the same, with `--eas` (§Cloud simulator)                                                                                      | `device` / `device`          | none                        | yes          | —                                     |
| `expo.reloadAppAsync(reason)`    | `runtime` only                                                                                                                 | `runtime` / `runtime`        | `debugger-context-replaced` | yes          | exit 22 if called, else 20            |

Rung 1 is decided on one observation after the bundle gate: a fresh target list and the device facts that place it. That observation serves dispatch, evidence, counts and the relaunch. When the read fails, or a device tool stops answering, the run keeps the preflight observation (in `smoke`, the last list its own reads placed).

Rung 1 ends in one of five outcomes. Under `auto`, the outcome decides whether the run climbs to the relaunch. A pinned method never climbs.

| Outcome       | When                                                                                                                                                                                 | A mechanism ran | `auto` climbs |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------- | ------------- |
| proved        | the peers churned and the broadcast reached no app outside the scope, or a context was replaced                                                                                      | yes             | no            |
| acted         | the peers churned, and the broadcast also reached an app outside the scope that is not skipped (another platform's, or an unplaced one); the attempt is `ok: false, delivered: true` | yes             | no            |
| delivered     | the action reached an app, and its own proof did not arrive                                                                                                                          | yes             | yes           |
| not delivered | nothing took the action, or the target read failed beside no skipped app, so no broadcast was sent: the run cannot see which apps a broadcast reaches                                | no              | yes           |
| unprovable    | no own target can keep the `Page.reload` marker, so no `Page.reload` was sent                                                                                                        | no              | yes           |

When a mechanism ran, the shared observations of §What proves a reload decide the exit. An `acted` attempt says how many apps outside the scope it reached. Its failure text names no `--eas` and no tunnel on a local run. An `unprovable` run under a pinned `--method dev-server` says so and names `--method device`.

Beside another platform's app, rung 1 tries a targeted reload. If the fresh read succeeded and the scope skips no app, use a single broadcast when an own target lacks support for `Page.reload`, cannot keep its proof marker (as in Expo Go for Android), or an unplaced app may belong to this worktree. When multiple targets need markers, check all of them before dispatch so a fallback cannot reload an app a second time. When the fresh read fails or the scope skips an app, a broadcast is unsafe. The report names a failed fresh read or unplaced apps when it cannot identify any own app. On an EAS Simulator scope the existing broadcast behavior applies. Tests include `runtime-target-selection-test.ts` “broadcasts once without Page.reload” and `rungOne-test.ts` “reports uncertain ownership without broadcasting”.

When `smoke` cannot prove a delivered broadcast, `reload.reachedOtherPlatforms` names the other platforms with apps listed at dispatch, even if no peer reconnected. The How line names `runtime:stop --<other platform>`, with the run's explicit port when it has one. If the app has no debugger, the runtime phase cannot pass and the How line explains that instead. A targeted reload leaves the list empty. Tests include `smoke-target-selection-test.ts` “names runtime:stop for the other platform after broadcasting (no-churn)” and “names no runtime:stop when its own app answered Page.reload and kept its context”.

`Page.reload` targets share one deadline: the remaining budget, at most 8 s. The broadcast watches its peers for at most 8 s. So a rung 1 that climbs leaves the rest of `--timeout` to the relaunch.

`smoke` runs rung 1 only (§The app under test is the code on disk).

Rung 2 costs the app's JavaScript state. When an app was attached, the attempt's reason says so and says why rung 1 did not suffice. Off `--eas`, rung 2 is `simctl terminate` or `am force-stop`, then the deep link. A stop that finds the app not running is success. The app id comes from the own targets only, by the ladder in §Stopping the app. A link refused after the stop leaves the app named in `leftAppStopped`.

`--method runtime` calls `expo.reloadAppAsync(reason)` over the debugger, on the own target that `runtime:eval` reads. The reason is required: SDK 58 rejects a call with no argument and reloads nothing. The call keeps the page id, so it is proved as `Page.reload` is, by a new JavaScript context on the same target that does not answer that no bundle ran (§A loaded app), within at most 5 s of `--timeout`. The rest of `--timeout` watches the shared observations.

- An app with no `expo` global, or no `reloadAppAsync`, answers at once and is not asked: the attempt is not delivered, exit 20.
- A lost answer after the call is delivered and unproved, because the call tears down the context that would answer. The run then watches for a bundle, and exits 22 without one.
- A new context that answers that no bundle ran, until the proof window ends, is delivered and unproved. The run then watches for a bundle, and exits 22 without one.
- The run never climbs to a relaunch.

Tests: `e2e/__tests__/runtime-reload-test.ts` "passes the reason SDK 58 requires and proves the reload on the same page id (%s)", "fails at once for an app with no expo global", "reports a lost answer as delivered, waits for a bundle, and never relaunches", "does not prove a reload by a context with no bundle", "proves a reload when the new context runs a bundle after it answered that none ran".

The entry-bundle check runs before any rung (rows 2 and 3 of the exit table in §What proves a reload). `unknown` passes, and `--no-bundle-check` skips it. The `bundle` object is the one `smoke` and `dev:wait` print. `appsConnected` on a refused run is the count of own apps that the preflight read, not `0`.

`delivered: true` beside `ok` marks an attempt whose action reached the app, whether or not it worked. An attempt that reached nothing has no `delivered` key.

An app with no CDP debugger still holds a `/message` client, so it takes rung 1. It cannot keep the `Page.reload` marker (§Android).

Rejected: `--method runtime` in `auto`. On Expo Go the call closes the app, and no target field tells the two runtimes apart.

Rejected: a broadcast beside a skipped app. The dev server relays it to every app on the port.

The top-level `method` names the rung, so a `Page.reload` rung 1 reports `method: dev-server` (Risk 1).

### What proves a reload

A broadcast has no reply. `verifiedBy` names a signal only when its own evidence is in the payload and non-empty ([[0021-honest-reports]] §The rules). `reloaded` is `true` exactly when `verifiedBy` names a signal: the app acted. Exit 0 needs more: an observation that the app came back.

Four observations. The first three share one budget, and the first to answer ends the watches.

1. **Message-socket peers.** The dev server never reuses a socket id. The wait counts client ids it had not listed before (`commandSocketChurn.reconnected`), not a changed list, because a client that left changes the list too. This proves that the app acted, not that it came back.
2. **A debugger target running a new bundle.** A new page id counts in `appsReconnected`. SDK 58 development builds can keep their page id after a broadcast on both platforms. In that case `runtime:reload` can confirm the return after peer churn when the same in-scope target reports a later Metro bundle start and Metro's require function is installed. The fresh-id count stays zero and `appsReconnectedReason` names the new bundle.
3. **A new `Bundled` line** in the dev server's captured output (`bundlesAfterReload`). It says the dev server served a bundle after this command acted, not which client asked. A relaunched app keeps its page id, so this is how a relaunch can exit 0.
4. **A new JavaScript context on an own target after `Page.reload`,** which does not answer that no bundle ran (§A loaded app). One own target is enough, and nothing is watched after it.

The broadcast check reads each own target before dispatch and compares only that target's readings. It runs only when every listed app is in scope and the target supports simultaneous debuggers, because attaching to an older target can disconnect the developer's debugger. Missing or unchanged start times leave the fresh-id and captured-log checks available. If no check confirms the return, exit 22 reports uncertainty about the running bundle. Test: `runtime-reload-test.ts` “runtime:reload with a persistent debugger page”.

`Page.reload` keeps the page id, so its proof is a context replacement. The CLI sets a per-check global on the target, sends `Page.reload`, and reads the global on the same target id until it is gone. Then it asks the new context whether a bundle ran. An answer of "no bundle ran" is not yet a proof, and the read continues. Each other answer is a proof. A question with no answer is a proof too, unless the context answered "no bundle ran" before. The whole proof, cleanup of the marker included, ends at the caller's deadline.

Each target keeps its outcome in the attempt's `outcomes`:

| Outcome              | Trigger                                                                                                                                | Test                                                                                                                                                                       |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `unsupported`        | the target cannot take `Page.reload`; nothing is sent                                                                                  | none (Risk 12)                                                                                                                                                             |
| `unmarkable`         | the context did not keep the marker, or answered a CDP error (with no debugger: `-32601`); nothing is sent                             | e2e runtime-target-selection-test "sends no Page.reload…"; contextReplacedTransport-test                                                                                   |
| `not-delivered`      | the mark got no answer, the `Page.reload` answer was lost and no read proved it, or the action failed                                  | rungOneTargets-test "reports a mark…", "reports a Page.reload whose answer was lost…"                                                                                      |
| `delivered-unproved` | `Page.reload` answered and the marker stayed, or the marker is gone and the new context answered that no bundle ran until the deadline | rungOneTargets-test "watches an own target…"; e2e runtime-reload-test "does not prove a reload by a context with no bundle"                                                |
| `context-replaced`   | the marker is gone on the same target id, and the new context did not answer that no bundle ran                                        | rungOneTargets-test "sends Page.reload to every own target…"; e2e runtime-reload-test "proves a reload when the new context runs a bundle after it answered that none ran" |
| `stopped`            | another own target proved first; the check still removes its marker                                                                    | rungOneTargets-test "sends Page.reload to every own target…"                                                                                                               |

`stopped` is not `smoke`'s `reload.disposition: 'not-needed'`, which says the run opened the app itself.

The known ids are read after the bundle gate, just before the action, so a save picked up earlier does not count.

`appsConnected` and `appsReconnected` are both reported. `appsReconnectedReason` says why a zero is zero: nothing reloaded, the bundle proof ended the watch first, or the watch ran out. An empty peer list beside a populated `/json/list` is reported as exactly that.

A reload that showed the app back (row 5 below) and whose last target read was zero reads again within the 3 s reconnect window. A zero that survives keeps its meaning: an EAS session can list nothing while the app runs.

`verifiedBy` is the first label with evidence, in this order: the mechanism's own, `fresh-debugger-target`, `dev-server-bundle`. The EAS relaunch has no label of its own.

Which observations may count:

- An observation of an app that is not an own app never proves this worktree's reload: not a fresh target, not `appsConnected`, not the relaunch id.
- When the dev server lists an app that is not an own app, peer churn proves nothing, because the churn can be that app's. The failure then says why the churn did not count.
- After a broadcast or a `Page.reload`, a served bundle counts only for a platform that no app outside the scope is on: a skipped app, or another platform's app. An unplaced app could fetch either bundle, so beside one, no bundle counts. Test: `src/runtime/reload/__tests__/rungOne-test.ts` "no bundle proves a Page.reload beside an app nothing places, as well as a skipped one".
- The settled attempt is the last one that reloaded or reached the app. Nothing can prove the reload when all three hold: the settled attempt always keeps the page id, the own app was listed before the run, and no bundle may count. Then the run watches nothing and ends at once. A relaunch that nothing confirmed does not call the listed runtime the old one.

A project with no captured dev server log has no bundle observation. The run still watches the other observations, and `bundlesAfterReload.reason` says that the project has no detached dev server log. Off `--eas`, the How line names `dev --detach --<platform>`, which captures the log, in place of `dev:logs`, and says to stop a dev server that runs in a terminal first. The platform is the device's or the flag's. When the run knows neither, the line names two commands, `dev --detach --ios` and `dev --detach --android`: `dev` requires a platform, and a restart on the host's guess starts the wrong plan. On `--eas` the How line names no restart: an EAS session ends with the foreground `dev --eas` that started it, so the line keeps the screen check and the `--timeout` advice only. Test: `e2e/__tests__/runtime-reload-test.ts` "relaunches the app when the command socket has no client to broadcast to", `src/runtime/reload/__tests__/reloadAsync-test.ts` "names the restart platform only when the reload knows it", and `e2e/__tests__/cloud-simulator-test.ts` "gives no restart advice when the project has no captured dev server log".

The exit code comes from the observations, not from the label. The first row that matches decides:

| #   | Run                                                                                                                                                                    | `reloaded` | `verifiedBy`                             | Exit               |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- | ---------------------------------------- | ------------------ |
| 1   | not attempted: no dev server, a `--route` the project has not got, or a bad argument                                                                                   | —          | —                                        | 1                  |
| 2   | the entry bundle does not compile                                                                                                                                      | `false`    | `null`                                   | 20, `attempts: []` |
| 3   | the entry bundle was still building when its check ran out of budget                                                                                                   | `false`    | `null`                                   | 22                 |
| 4   | no mechanism reached the app                                                                                                                                           | `false`    | `null`                                   | 20                 |
| 5   | a mechanism ran, and a new context, a new page id, a later bundle on the same own target, or an attributable bundle log showed the app back                            | `true`     | the first label with evidence            | 0                  |
| 6   | rung 1 `proved` by peer churn, or a local relaunch, and nothing showed the app back                                                                                    | `true`     | `message-socket-peers` or `app-relaunch` | 22                 |
| 7   | any other mechanism ran (an `acted` broadcast, an EAS relaunch, a `Page.reload` or `--method runtime` that did not replace a context), and nothing showed the app back | `false`    | `null`                                   | 22                 |

Rows 6 and 7 end when `--timeout` ends, or at once when nothing can be watched. With nothing attached, `--method auto` starts the app and can exit 0. A pinned `--method dev-server` is then row 4.

## Loading the app is not navigating it

An app takes two kinds of link:

- The **load link** names the dev server, so it loads an app that is not loaded from it.
- The **route link** moves a loaded app. An app that is not loaded shows the dev launcher or its first screen for it, and the route is lost.

| App                                          | Load link                         | Route link                |
| -------------------------------------------- | --------------------------------- | ------------------------- |
| Development build                            | `<scheme>://?__expo_url=<origin>` | `<scheme>://<route>`      |
| Expo Go on iOS                               | `exp://<host>`                    | `exp://<host>/--/<route>` |
| Expo Go on Android, a full URL with a server | the route link itself             | the same link             |

Expo Go on iOS can stay on its first screen when a cold load names a route, so it gets the two links. One link for the server and the route is not possible for a development build: the dev launcher for iOS drops the route.

One function opens each link of `navigate`, `smoke`, `dev` and `runtime:reload`. It asks one question first: is the app of this device attached to this dev server? With `--app-id`, only that app counts: an Expo Go on the same device is not the build that the caller named. The two Expo Go ids are one app.

| #   | Step                                      | Runs when                                                                                           | Wait, counted from the start of the open |
| --- | ----------------------------------------- | --------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| 1   | open the load link                        | no app is attached                                                                                  | —                                        |
| 2   | wait for a loaded app (§A loaded app)     | always                                                                                              | `--attach-timeout`                       |
| 3   | answer the open dialog (§Cloud simulator) | an EAS session, and nothing attached after 20 s or half of `--attach-timeout`, whichever is shorter | step 2 goes on                           |
| 4   | stop the app and open the load link       | Android, local or EAS, and nothing attached after step 2                                            | the same again, and at most 30 s         |
| 5   | open the load link                        | the app is not loaded after step 2, and it got no load link                                         | the same again, and at most 30 s         |
| 6   | open the route link                       | the app can take it (below)                                                                         | —                                        |

`--attach-timeout` (default 75 s) is the wait for one load. Step 4 comes only after all of it: the run cannot tell an app that is stuck from an app that is slow, and a stop ends the load of the slow one. The second load finds the bundle in the cache of the dev server, so its wait is shorter. A cold load of a development build on an Android emulator took 45.4 s [observed — live suite, 2026-09-05]. A slower machine needs a longer `--attach-timeout`: iOS took 121 s on a busy one. With the defaults, the two waits take 105 s together. On an EAS session, the open after a learn step starts its waits again (§The app of an EAS session). Many agent shells stop a command at 120 s, so a run with a second load and a slow router can pass that limit. Rejected: one limit over both loads. Then the flag does not say how long a load can take.

An app can take the route link when it is loaded, or when its runtime cannot be asked. An app can also run the project and never attach. Expo Go 58.0.9 for iOS does that on an EAS session. The manifest gives an `http` bundle URL with no port, and React Native for iOS then opens the debugger socket to port 8081 of the tunnel host. That connection times out [observed — device log of an EAS session, 2026-12-31]. So an app that did not attach gets the route link when that link names the dev server, as each link of Expo Go does. A loaded app goes to the route, and another app loads the project. The report stays honest: `attached: false`, exit 22. The route link of a development build names no server, so it is not sent: the dev launcher would lose the route.

When this run loads or reloads the app and a route link follows, a runtime that gives no answer gets 15 s before step 6, because a runtime that loads a bundle answers late. An app that answers `-32601` gets 5 s (§A reloading runtime answers like one with no debugger). When the caller names no route (`smoke` without `--route`), step 6 does not follow a load link. It runs for `/`, because an app can come back on its last screen.

With no wait (`--no-wait-attach`, and the open of `dev`), the run sends one link. An app that is not attached gets the load link when it is a development build with `expo-dev-client`. The first screen is then what opens, so a route other than `/` is **not opened**: `routeSent: false`, exit 22, and the How line is the same command with the wait. Rejected: the route link alone, which shows the dev launcher and exits 0.

Contracts:

| Rule                                                                                                                                                           | Test                                                                                      |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| An app that is not loaded gets the load link before the route link: on local iOS, on local Android and on an EAS session, for each command that starts an app. | `e2e/__tests__/app-load-link-test.ts`                                                     |
| An attached app that is not loaded gets no route link after a load link. `routeSent` says whether the device took it.                                          | `e2e/__tests__/navigate-test.ts` "exits 22 when no bundle ran inside the attach wait"     |
| An app that never attaches gets the route link only when that link names the dev server.                                                                       | `app-load-link-test.ts` "an app that never attaches"                                      |
| `runtime:reload` finds its load link before it stops the app. A run that has none leaves the app alone.                                                        | `app-load-link-test.ts` "refuses a session that cannot reach the dev server"              |
| A load link of step 5 goes only to a device that can reach the dev server.                                                                                     | `app-load-link-test.ts` "an attached app that ran no bundle"                              |
| An app that this run moved, and that cannot answer yet, gets the route link only after it answers.                                                             | `e2e/__tests__/shown-screen-test.ts` "%s waits for %s, and then confirms the route"       |
| The recovery does not stop an app that loads inside `--attach-timeout`.                                                                                        | `app-load-link-test.ts` "does not stop an Android app that loads inside --attach-timeout" |
| The recovery sends the load link. An app that another device runs on the same dev server is never stopped.                                                     | `e2e/__tests__/navigate-target-selection-test.ts`                                         |

`launch` in `--json` holds the load link (`url`, `command`, `exitCode`), when the route needs a second link. A load link that the device refuses is `DEEP_LINK_REFUSED`: the route link has the same scheme. `attached` is `true` when an app attached (`App attached`), and `false` when none did, at exit 22. It is `null` under `--no-wait-attach`.

Step 4 exists because Expo Go's error screen does not fetch again, so a second link alone changes nothing. iOS never runs it. The stopped app is `--app-id`, else the app config's id, else Expo Go. This ladder has no dev-server rung, unlike §Stopping the app: the device's own read is empty. A link that targets Expo Go stops Expo Go. After a failed stop the link does not open again. `attachRecovered` is `true` only when `pidof` saw the app running, the stop worked, and the second open exited 0. When `pidof` saw no process, the link opens again, and the reason says the app was not running. When the stop worked and its effect cannot be checked (a `pidof` that could not run or complained, or any EAS session), the link opens again, and the reason says only that: it never says the app was stopped. When the second open fails, the Why line follows the same three cases.

On local Android the launcher URL goes to `<app id>/.MainActivity` by component (`am start -f 0x20000000 -n <app id>/.MainActivity -d <url>`), as `expo start --dev-client --android` does. A BROWSABLE `ACTION_VIEW` intent into a stopped development build leaves an error activity while `am start` exits 0. The app id is `--app-id`, else the app config's, with no dev-server rung. Without one, on an EAS session, and when the device refuses that component, the URL goes as an ordinary link: the installed id can have a suffix that the app config does not name.

`smoke` labels its picture from the open's own report, in the `screenshot` phase's reason. The label is the project's screen when an app is attached. It is the dev launcher's screen when a development build took the load link and nothing attached. Else it is the device's screen.

## The screen that the app shows

A device that takes a link says only that an app opened. The app can still show another screen:

- Expo Router drops a link that comes before its first render.
- A reload that follows the link starts the app on its first screen.
- A layout redirects, for example to a login screen.
- An error leaves the app with no view.

So `navigate`, `smoke` and `runtime:reload` ask the app after the link. One question gives one of five answers:

| Answer     | Meaning                                                           | A route was asked for                                | No route was asked for |
| ---------- | ----------------------------------------------------------------- | ---------------------------------------------------- | ---------------------- |
| route      | Expo Router shows this path                                       | the same path: exit 0; another path: exit 22         | exit 0                 |
| layout     | Expo Router has this path, and only a layout has a view           | exit 0, and the report says that it is not confirmed | exit 0                 |
| nothing    | the app has no view, or its router has no screen                  | exit 22                                              | exit 22                |
| other      | the app has views, and no Expo Router route that the CLI can read | exit 0, and the report says that it is not confirmed | exit 0                 |
| cannot ask | no debugger, a production bundle, or no answer                    | exit 0, and the report says that it is not confirmed | exit 0                 |

An agent must see the difference between "another screen" and "I cannot read the screen". So `--json` has two facts, and `null` is never a finding:

- `routeShown`: `true`, `false`, or `null` for "not confirmed". `routeShownReason` says why it is not `true`. In `smoke`, the `route` row or the `app` row says it.
- `screen`: the path that the app shows, with its query. The path is app text ([[0008-guardrails]]).

`/` asks for the first screen of the app. An app with a login shows another route there, so `/` with another screen is exit 0, and the report names the screen. A named route is a stricter request: a redirect of `/settings` to `/login` is exit 22, because the caller does not have the screen that the next command needs.

The path is the match. In the query, only a parameter with another value is another screen: an app can remove a parameter that it read, and a lost link leaves the old value. Routes compare as the route check compares them, without groups (§The route table). The unmatched screen of the router, also of a nested layout, keeps the path of the link, so it is never the route.

The run waits for the answer. It sends the route link when the router can take it. It sends the link again only to a runtime that started after the link. Another screen counts after it stays for some seconds, because a redirect and a transition take time. An app that ran its bundle has 20 s to take the link, and 20 s after each link to show the route, but not more than 40 s in all. Without a route, it has 20 s for its first screen. When LogBox shows an error and React has no tree of the app, the wait ends after 5 s, and the report names the error. In the first 5 s of a bundle, an app with views and no router is still starting, so that is not an answer. A router that takes no link in that time is "not confirmed".

`navigate` and `runtime:reload` read the route two times in half a second. A guard that redirects later than that is not in their answer. `smoke` is the command for that question: it reads the screen again after its error window.

The CLI reads the React tree of the app for the answer: the route context that Expo Router provides, the route node that it gives to each layout and each screen, and whether a host view is below a screen. An app can have more than one React renderer, so the question reads the trees of all of them. The views of the React Native error screen do not count. The reads work for SDK 53 and later. SDK 52 is "other", and so is a router with no route node that the CLI knows: a change in Expo Router must not fail a good app. On SDK 53 to 57, a layout that shows its own view above an earlier screen still counts as a screen. The React tree is not a documented interface. A documented interface of Expo Router for the current path, in the form of `globalThis.expo.router`, can replace it.

Contracts, each on iOS and on Android:

| Rule                                                                                                                                      | Test                                                                                 |
| ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `navigate`, `smoke --route` and `runtime:reload --route` pass on the route that the app shows.                                            | `e2e/__tests__/shown-screen-test.ts` "passes when the app shows it"                  |
| Another screen is exit 22. The report names the screen and a command that reads it.                                                       | same file, "names the screen that the app shows instead"                             |
| `smoke` reads the screen again after the error window, so a late redirect is exit 22.                                                     | same file, "smoke names a redirect that comes after the route showed"                |
| An app that the CLI cannot read is "not confirmed", and never a failure.                                                                  | same file, "does not fail an app that it cannot read"                                |
| `smoke` and `runtime:reload` do not pass an app that has no view, with and without a route.                                               | same file, "%s does not pass an app with no view"                                    |
| `navigate /` passes on the screen that the app starts with.                                                                               | same file                                                                            |
| A reload without `--route` names the screen from before (`screenBefore`) and after (`screen`). Its first follow-up opens the lost screen. | same file, "runtime:reload names a lost screen, and the command that opens it again" |
| The link goes again to a runtime that started after it, and only to that runtime.                                                         | `src/navigate/__tests__/showRoute-test.ts`                                           |
| An error that removed the tree of the app ends the wait, and the report names it.                                                         | same file, "throws when it renders the route"; `routeShownText-test.ts`              |
| The question reads the routers of SDK 53 to 59.                                                                                           | `src/runtime/__tests__/shownScreen-test.ts`                                          |

Rejected:

- The exit code of the link as the answer. It is 0 for each case at the start of this section.
- The name of the focused screen (`runtime:tree`). Two screens can have one name, and a name is not a route.
- A failure for each app that the CLI cannot read. An app can have no debugger (Expo Go 57.0.9 for Android), an app can run and never attach (§Loading the app is not navigating it), and an app can have no router.
- `runtime:reload` opens the lost screen itself. The route can depend on state that the reload removed, so the report names the screen and the caller decides.

## The smoke gate

`@expo/agent-cli smoke` answers "does this app still boot". It asks the questions of the other runtime commands in one process, and it adds a picture of the screen ([[0016-v1-scope]]). Rejected: a `smoke` built from subprocesses of this CLI. Each subprocess would discover the dev server again, and on a machine with two projects the answers can disagree.

The run has 13 phases, in this order. A conditional phase is in the report only when the run performed it (§The run brings its own environment). Any other phase that did not run is `skipped`, with a reason.

| #   | phase              | question                                                   | conditional       | budget                                                                                                                                                               | effect on the verdict                                                                                                                                                                                            |
| --- | ------------------ | ---------------------------------------------------------- | ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `start-dev-server` | Did this run start a dev server?                           | yes               | 30 min when the plan builds; else 2 min (`AGENT_CLI_DETACH_TIMEOUT_MS`), and 30 min while the dev run builds ([[0004-smart-start-and-project-state]] §Daemonization) | failed start: `failed`                                                                                                                                                                                           |
| 2   | `dev-server`       | Is a dev server answering?                                 | no                | an 800 ms look, again after a start                                                                                                                                  | none: `failed`                                                                                                                                                                                                   |
| 3   | `bundler-ready`    | Is the bundler ready, and does it serve this project?      | no                | 3 min on a dev server this run started, else `--timeout`                                                                                                             | another project, or an answer that is not ready (non-2xx, a body that is not `packager-status:running`, a TLS failure, `ENOTFOUND`): `failed`; expired: `inconclusive`                                           |
| 4   | `bundle`           | Does this project's entry bundle compile for the platform? | no                | as `bundler-ready`                                                                                                                                                   | broken, or a manifest error ([[0010-agent-conventions]] §Other gates, in brief): `failed`; expired: `inconclusive`; no answer: `inconclusive`, and the run goes on                                               |
| 5   | `start-session`    | Is an EAS session up for this run?                         | yes, `--eas` only | 15 min                                                                                                                                                               | no session: `failed`                                                                                                                                                                                             |
| 6   | `boot-device`      | Did this run boot a simulator or an emulator?              | yes               | 2 min on iOS, 4 min on Android                                                                                                                                       | no device: `failed`                                                                                                                                                                                              |
| 7   | `install-app`      | Did this run put the app on the device?                    | yes               | 30 min                                                                                                                                                               | failed: `failed`                                                                                                                                                                                                 |
| 8   | `app`              | Is an app attached, or does one attach when opened?        | no                | a 2 s look; then the wait for the load: 2 min on a cold environment this run made, else `--timeout`                                                                  | link refused: `failed`; nothing attached, no device to open an app on, app mismatch, or an app with no view after the window: `inconclusive` (§Two mismatches, two next actions, §The screen that the app shows) |
| 9   | `reload`           | Is the app running the code on disk?                       | no                | 10 s, out of `--timeout`                                                                                                                                             | `unproved`: `inconclusive`                                                                                                                                                                                       |
| 10  | `route`            | Does the app show the named route?                         | no                | as the `app` open                                                                                                                                                    | link refused: `failed`; another screen, also after the window: `inconclusive`; not confirmed: none                                                                                                               |
| 11  | `runtime`          | Does the runtime evaluate `1`?                             | no                | one read; up to 15 s for an app this run opened or reloaded                                                                                                          | no answer: `inconclusive`                                                                                                                                                                                        |
| 12  | `errors`           | Did the app report an error in the window?                 | no                | `--window`, default 3 s                                                                                                                                              | an error: `failed`, over every other row                                                                                                                                                                         |
| 13  | `screenshot`       | Is there a picture of the screen?                          | no                | 20 s local, 2 min on EAS                                                                                                                                             | none                                                                                                                                                                                                             |

`--timeout` defaults to 3 min, or 1 min with `--no-start`, and bounds the reads. The conditional phases and the cold waits that this run caused have their own budgets. `AGENT_CLI_COLD_ATTACH_MS` replaces the 2 min cold attach budget.

The `dev-server` phase's URL goes to every later phase. The run also chooses one device: a device that a boot or a session start supplies serves every later phase with no second lookup, and a failed lookup is asked again later.

When no dev server answers, `smoke` runs `dev --<platform> --detach --wait-ready --no-open`, plus `--eas` on an EAS run and `--port <n>` for a loopback port the caller named. `--no-open` keeps the open in the `app` phase, which owns its budget and verdict ([[0026-dev-owns-the-open]]). `--no-start` reads only what is already running.

| Code | Outcome        | Meaning                                                                                                                                                                                                                                |
| ---- | -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`  | `passed`       | every deciding phase answered yes, the runtime answered, the app has a view and shows `--route` when it can tell, the reload is not `unproved`, the app fits the project, and nothing was seen in front of the app                     |
| `20` | `failed`       | an error in the window, a broken bundle, another project's dev server, a bundler that answered not ready, no dev server, a refused link, or a failed start, boot, session or install                                                   |
| `22` | `inconclusive` | a wait expired, no app attached, no device to open one on, an unreadable runtime, an `unproved` reload, an app with no view or on another screen than `--route`, something in front of the app, or an app that cannot run this project |
| `1`  |                | a bad flag, or a route the project has not got (§Verifying the route)                                                                                                                                                                  |

Each row's `status` in `--json` is `ok`, `failed`, `inconclusive` or `skipped`; the human report prints `unknown` for `inconclusive`. A phase before `runtime` that gets `failed` or `inconclusive` in the last column ends the run with that outcome. An app mismatch, an `unproved` reload and a `bundle` with no answer do not end the run: the reads still run, and the `bundle` row does not block `passed` (`phasesChecks-test.ts` "is inconclusive for a bundle the dev server said nothing about"). A run that reaches the reads is `failed` on an error in the window. Else it is `passed` when the runtime evaluated `1`, the error window was read, the `app` and `route` rows are not `inconclusive`, the reload is not `unproved` and the app fits the project. Else it is `inconclusive` (§Android).

`smoke --web` is a different check: it reads a browser, not the inspector's list of React Native runtimes. [[0041-web-smoke]] has its contracts.

The `errors` phase fails on a record with `isError: true` or `source: "exception"`. React Native reports an uncaught error through the console path as one string with its stack frames, and the collector sets `isError` when it finds frames. So `console.error(new Error(…))` fails the gate too, and plain `console.error` text does not.

The screenshot is a PNG. On iOS `simctl` writes the file. On Android `adb exec-out screencap -p` writes it to stdout. Rejected: `adb shell`, which rewrites `\n` as `\r\n` and corrupts the image. Success is the first eight bytes matching the PNG signature, because `adb exec-out` can exit 0 with a sentence on stdout. A missing screenshot never decides the run. With no app attached, the `screenshot` row says what the picture shows (§Loading the app is not navigating it).

After the window, a run with a readable runtime asks the app once more what it shows (§The screen that the app shows). The answer corrects the `app` row and the `route` row: an app with no view is `inconclusive`, and so is another screen than `--route`, or an app behind an error screen, a native dialog or another app. `coveredBy` names what is in front ([[0018-interaction-commands]] §What covers the app). `screen` holds the path. `focusedScreen` holds the name of the focused screen, by the rule of `runtime:tree` ([[0018-interaction-commands]]), for an app that has no path to read.

### Which platform is the caller's to say

`smoke` requires `--ios`, `--android`, `--web` or `--platform <platform>`, with no default. Each question of the native gate is about a device: which bundle is built, which debugger targets count, which tool takes the picture. Rejected: a default from the host. A Mac with only an Android emulator would get an iOS run, and the report would hide the guess.

A missing platform is `BAD_ARGS`, exit 1, with `suggestedCommand` set to `smoke --ios` and one line: `Missing platform. Usage: … smoke --ios|--android|--web, for example: … smoke --ios`. Rejected: the What/Why/How form ([[0006-agent-native-cli-surface]] §Errors are prompts) for a flag that is visibly missing. Two platform flags that disagree are `BAD_ARGS` too.

Every command this CLI prints that runs `smoke` names a platform:

- `smoke` follow-ups keep the run's platform, and its `--route`, `--eas` and `--port` where the row repeats the run. One row changes the platform on purpose: after a runtime with no debugger, off `--eas`, `smoke --<other platform>` names the platform whose Expo Go answers the debugger.
- `status.next` names the platform of a booted local device, else of a recorded EAS session (with `--eas`), else of the project's only checked-in native directory, else of the host (iOS on macOS). The last two steps are the rule of the `dev` plan in `status`.
- An error that is not about a device does not suggest `smoke`. The dev-server not-ready error suggests `dev:logs`.
- The `AGENTS.md` block this CLI writes names a platform.

A lint rule fails on any printed `smoke` with no platform flag ([[0002-testing-and-evals]] §A flag is not shipped until it has run against the published binary).

### The gate says what it is doing while it does it

A caller who sees no output cannot tell a working run from a hung one. So `smoke` names each phase before it runs:

- one line on stderr, because stdout holds one JSON object ([[0006-agent-native-cli-surface]] §Output contract);
- one `cli:smoke_phase` event, with `phase`, `platform` and `budgetMs`.

The line names the current wait; the final report gives each result. The wording follows three rules:

- **The question, not the code.** `bundle` says "Checking that this project's own code compiles for ios".
- **A budget only where the walk knows one**, and only when it is 5 s or more: `(up to 2m)`. `start-dev-server` gives none, because the plan and the dev run's lock pick the start or the build budget ([[0021-honest-reports]] §The rules).
- **Two lines for `app`**: the short look, then, only when the run opens the app, the attach wait with its budget.
- **The EAS session beside a local device.** When the run waits for its local device or for the app on it, and this worktree also has a live session of that platform, one line names the session id and the caller's own command with `--eas`. The line says that the command can start a new session, because the run does not ask EAS whether the session still runs. The device choice does not change ([[0035-one-device-per-worktree]] §Readers). Test: `smoke-target-selection-test` "names the EAS session before it waits", which also runs the named command.

A row written without running a phase prints no line: a `route` the `app` phase already opened, or a skipped or declined `reload`.

### The app under test is the code on disk

`runtime`, `errors` and `screenshot` read the running app. An app that was attached before the run runs the bundle it last loaded, which after an edit is the old code, and its error window outlives the fix (§Reloading the app). So the `reload` phase puts an attached app back on the bundle the dev server serves.

The phase is the first rung of `runtime:reload` only, in the same process (§How it reloads). Rejected: the higher rungs, which stop and start the app. A gate does not take the caller's app away to answer a question about it.

`reload.disposition` in `--json`:

| `disposition` | when                                                                              | `reload` row   | effect on the verdict |
| ------------- | --------------------------------------------------------------------------------- | -------------- | --------------------- |
| `not-needed`  | this run opened the app, so it has no older bundle to replace                     | `skipped`      | none                  |
| `reloaded`    | the app was attached, and `verifiedBy` names a signal                             | `ok`           | none                  |
| `unproved`    | the reload was not proved: nothing took it, or nothing showed that it took effect | `inconclusive` | `inconclusive`        |
| `declined`    | `--no-reload`                                                                     | `skipped`      | none; the row says so |

`unproved` is not `failed`: nothing shows a fault in the app, only that the session read is unknown ([[0021-honest-reports]] §The rules).

`reload.verifiedBy` follows §What proves a reload, and it is never `app-relaunch`. `reload` also carries `knownTargetIds`, `freshTargets`, `commandSocketReconnected`, `targetOutcomes`, `bundleServed` and `reachedOtherPlatforms`.

`reload` runs before `route`, because a reload sends the app back to its initial route. A `reloaded` disposition means the app acted (`reloaded: true` in §What proves a reload), not that it came back. Such a reload owes the settle and the runtime poll of a fresh launch (§The device that can open the app). An `unproved` reload owes neither.

`--no-reload` reads the app where it is, for the question "is the app throwing now, on this screen". The verdict is not changed, and the `reload` row says which question the run answered. The phase claims only that the app fetched the served bundle after the run started. The dev server's own freshness is the `bundle` phase's question.

### The app under test is the build of the project on disk

The `reload` phase puts the JavaScript back on the code on disk. It cannot do that for the native side: a development build from before a native change still answers, and every reading is then about the old build. So when the plan must build and the installed app carries another fingerprint (`proven` in [[0004-smart-start-and-project-state]] §A native change beside a running dev server), the `app` row is `inconclusive` and the run cannot pass: exit 22, `appMismatchKind: "stale-build"`. On an EAS session, the app that the session recorded gives the same verdict, and the one follow-up is `dev:stop --eas && dev --<platform> --eas` ([[0035-one-device-per-worktree]] §Preserved sessions). An error that the app reported still makes the run `failed`.

The first follow-up is `dev:stop && dev --<platform> --detach --wait-ready`, or the `dev` alone when this run stopped the server that it started. The `dev` keeps the backend and target flags of the last `dev` request for the platform, so a server that `--local` started is not replaced by a run on the config's EAS route. It is never `smoke` again: the same build would answer.

Only a proven need blocks the pass. A build record that is behind a current app decides nothing, and a device that cannot say what it has decides nothing. The app is asked only when the plan builds and the run reads the device bound to this worktree. An EAS session is not asked: its binding answers.

### Expo Go is only a target for a project that fits in it

The open picks Expo Go or a development build. The first row that matches decides. `navigate`, `runtime:reload`, `status` and `smoke` use the same decision. `dev` opens the app of its own plan, so it names the app, and only `--app-id` ranks higher.

| #   | input                                              | target                                                    | `certain` |
| --- | -------------------------------------------------- | --------------------------------------------------------- | --------- |
| 1   | `--app-id`                                         | Expo Go if it names an Expo Go id, else development build | true      |
| 2   | an Expo Go app id among the apps on the dev server | Expo Go                                                   | true      |
| 3   | another app id on the dev server                   | development build                                         | true      |
| 4   | the app on the EAS session of the run is known     | that app                                                  | true      |
| 5   | the Expo Go compatibility check rules Expo Go out  | development build                                         | true      |
| 6   | the dev server started with `--go`                 | Expo Go                                                   | true      |
| 7   | the project depends on `expo-dev-client`           | development build                                         | true      |
| 8   | a checked-in native directory                      | development build                                         | false     |
| 9   | none of the above                                  | Expo Go                                                   | true      |

Rows 1 to 4 say what will open the link, so they rank above facts about the project. A session keeps its app ([[0035-one-device-per-worktree]] §Preserved sessions), and a dev server can be for the other app, so row 4 ranks above row 6. Row 4 reads the binding of the session that `.env.eas-simulator` names: the app that it records, else the app that the last `dev --eas` opened. A session that nothing describes, such as one from `eas simulator:start`, uses row 6 (unit `sessionTarget-test.ts`). `smoke` uses the same facts for the app that it expects on a session (unit `launchTargetOfServer-test.ts`). With no dev server, `smoke --eas` starts `dev --eas` with the target that the last `dev --eas` asked for, and a session that is over decides nothing (unit `startRefusal-test.ts`). Row 6 comes from the dev-server lock ([[0004-smart-start-and-project-state]] §Dev-server lock), and only when the lock names the dev server of the link. Only `unbundled-native-module` and `config-plugin` rule Expo Go out. `unknown-sdk` (a fresh clone with no `node_modules`), `unknown-app-config` and `custom-native-code` do not decide. Rejected: the two-valued `compatible` field, which is `false` for all five reasons.

An Expo Go can already be attached, for example after `expo start --ios`. So the `app` phase also asks whether an attached Expo Go can run this project. An app mismatch alone never makes the row `failed`, because nothing is wrong with the code. The later phases still read the app and take the picture. The rows, the kinds and their follow-ups are in §Two mismatches, two next actions.

### Putting Expo Go on a simulator that has not got it

A run that may bring its own environment installs Expo Go on a device that has not got it. Rejected: a refusal that names `npx expo start --ios`, which an agent cannot take without leaving its loop.

Expo Go is installed only on the plan's `expo-go` rule ([[0004-smart-start-and-project-state]] §Decision table). When the phase installs is the decision table of §The gate installs the app, whichever app it is. The row says `installed <version> on <device>`, with `, replacing <version>` and `, and left it there` where they apply.

The phase reads the device the run settled on, whether or not this run booted it. Rejected: an install tied to the boot, which misses a running simulator without Expo Go.

Two subprocesses do the work, with no `@expo/cli` code. `npx --yes expo-go download <platform> <sdk> --json` (`latest` when the SDK is unknown) runs in a temporary directory, because it writes into its working directory. It answers `{"path": …}` or `{"error": …}` and gets 5 min. The installer gets 2 min:

| platform | installer                             | why                                                                                            |
| -------- | ------------------------------------- | ---------------------------------------------------------------------------------------------- |
| ios      | `xcrun simctl install <udid> <path>`  | needs a booted simulator; `current state: Shutdown` gives a reason that names the boot         |
| android  | `adb -s <serial> install -r -d <apk>` | `-r` replaces and keeps data; `-d` allows a downgrade, else `INSTALL_FAILED_VERSION_DOWNGRADE` |

A downgrade is ordinary: a project on an older SDK needs the older release.

`adb install` can print `Failure [INSTALL_FAILED_…]` and exit 0. So on Android a `Failure` or `[INSTALL_FAILED` line fails the install whatever the exit code.

An install replaces the running app, so the `app` phase drops its earlier look and opens the app again. On iOS the install also approves the `exp` and `exps` schemes; a failed approval does not fail the install (§A link nobody can approve is a link that never opens).

### The Expo Go on the device is not the Expo Go the SDK wants

Expo Go's native runtime is versioned with the SDK. A copy from another SDK takes the deep link but cannot load this project's bundle. So `smoke` compares the Expo Go on a **local** device with the release this project's SDK ships. The `app` phase never compares a development build or an EAS session's device. An EAS session that the CLI starts needs no check: the CLI passes `--expo-go` to `eas simulator`, and the service installs the Expo Go of the project's SDK.

Two questions, two sources. Neither is `@expo/cli`'s ([[0001-agentic-cli-on-expo-cli]] §Constraints, constraint 5).

- **What the SDK wants:** `npx --yes expo-go url <platform> <sdk> --json`, a subprocess with a 15 s bound. It answers `{"url":…}` at exit 0 and `{"error":…}` at exit 1. The version is read from the release URL, and one parser serves both platforms. `EXPO_OFFLINE` (set, and not `0`) skips the lookup.
- **What is installed:** each platform's own reader.

| platform  | is it installed                                                               | which version                                                                |
| --------- | ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `ios`     | an app bundle on the simulator's disk whose `CFBundleIdentifier` is Expo Go's | `plutil -extract CFBundleShortVersionString` from that bundle's `Info.plist` |
| `android` | `adb shell pm path <id>`: exit 1 means not installed                          | `adb shell dumpsys package <id>` → the `versionName=` line                   |

The iOS reads are file reads, because the `simctl` tools refuse on a simulator that is not booted. On Android, `dumpsys package` exits 0 for a missing package too, so only the `versionName=` line decides.

Rejected: `pm list packages <id>`. It exits 0 either way, and its argument is a substring filter (`host.exp.exponent` also matches `host.exp.exponent.debug`).

The local read gates the network read. When the device has no Expo Go version to read, no release is looked up.

The comparison is **exact equality** of `major.minor.patch`; older, newer and another release line are all `mismatch`. Rejected: grading the difference (fail on another release line, only mention an older patch). The answer to any wrong version is the right version, as in `@expo/cli`.

| verdict    | what it means                                                         | an Expo Go is attached (`app` phase)                                                    | nothing attached (`app` phase)                                                                                  |
| ---------- | --------------------------------------------------------------------- | --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `match`    | exactly the release this SDK ships                                    | nothing                                                                                 | nothing                                                                                                         |
| `mismatch` | any other version                                                     | the phase is `inconclusive`, so the run cannot pass; `appMismatchKind: expo-go-version` | for an Expo Go target, the version finding is appended to the wait's reason; `appMismatchKind: expo-go-version` |
| `unknown`  | offline, no `expo-go`, no SDK version, or a version nothing can parse | says nothing                                                                            | says nothing                                                                                                    |

Which verdict installs is row 10 of the install table in §The gate installs the app, whichever app it is.

`unknown` changes nothing and says nothing: a check that could not run must not become an install, a refusal, or a sentence.

A stale Expo Go registers no debugger target, so the attach wait expires with only a symptom. On that path the run asks the **device**, not the dev server, and only after the wait failed, so the healthy path pays nothing. The `app` row keeps both facts: nothing attached, and why. The device first answers whether it has the app at all (§A refused link is a device without the app). Which app is the target is §Expo Go is only a target for a project that fits in it.

#### Two mismatches, two next actions

A mismatch is a value, not only a sentence: `appMismatch` (the sentence) and `appMismatchKind` (the kind), in the report and in `--json`. The follow-ups pick the next action from the kind, never from the English ([[0021-honest-reports]] §The rules).

On an EAS session, the recorded app is judged first: when it does not match the project, the kind is `stale-build` (§The app under test is the build of the project on disk). Else the `app` phase sets the row and the kind. The first row that matches decides:

| #   | `app` phase observed                                                 | `app` row      | `appMismatchKind`         |
| --- | -------------------------------------------------------------------- | -------------- | ------------------------- |
| 1   | an attached Expo Go, and the project cannot run in Expo Go           | `inconclusive` | `expo-go-incompatible`    |
| 2   | an attached Expo Go on a local device, and its version is `mismatch` | `inconclusive` | `expo-go-version`         |
| 3   | an app attached, any other case                                      | `ok`           | none                      |
| 4   | nothing attached, and no device to open an app on                    | `inconclusive` | none                      |
| 5   | the device refused the link                                          | `failed`       | the device's answer below |
| 6   | the link opened, and nothing attached                                | `inconclusive` | the device's answer below |

On rows 5 and 6 the run asks a local device, first match:

1. The app id is known, and the device has not got that app: `app-not-installed`.
2. The target is Expo Go, and the Expo Go on the device is `mismatch`: `expo-go-version`.
3. Any other answer, an EAS session's device, or a device that could not be asked: none.

| `appMismatchKind`      | what it means                                                          | first follow-up                            |
| ---------------------- | ---------------------------------------------------------------------- | ------------------------------------------ |
| `expo-go-incompatible` | this project's native code is not in Expo Go's runtime, in any version | by the device that holds Expo Go, below    |
| `expo-go-version`      | the project fits in Expo Go; the copy on the device is another SDK's   | `smoke --<platform>`, without `--no-start` |
| `app-not-installed`    | the device has not got the app this project runs, of either kind       | `smoke --<platform>`, without `--no-start` |

The second follow-up of each is `status`.

The device that was read decides the `expo-go-incompatible` follow-up, not the `--eas` flag: a run without `--eas` can read the session of the last `dev`.

| device that holds Expo Go                | first follow-up                                                                                                             |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| a bound local device                     | `runtime:stop --<platform> --app-id <Expo Go id> && runtime:stop --<platform> && smoke <the same arguments>`, with `--port` |
| no bound device, or one the run released | `dev:stop && dev --<platform> --detach --wait-ready`; no `dev:stop &&` after the run stopped its own server                 |
| an EAS session, app not proven old       | `dev --<platform> --eas --detach --wait-ready`, with `--port`                                                               |

**Bound device.** While Expo Go is attached, each `smoke` reads it. The second stop ends a build that runs behind Expo Go: iOS suspends it, it stays attached, and `smoke` cannot read it there. It exits 0 when no build runs. With nothing attached, `smoke` opens the development build, and installs it unless the caller passed `--no-start`. Rejected: `dev --<platform>`. Beside the dev server that Expo Go is attached to, `dev` starts nothing and sends the caller back to `smoke` (`e2e/__tests__/smoke-expo-go-recovery-test.ts`).

**No bound device.** `smoke` reads each attached app of the platform, for example an Expo Go that `npx expo start --ios` opened, or one on a device whose lease ended. `runtime:stop` drives only a bound device, so it exits 20 there. `dev` binds a device and opens the build, but not beside a running dev server ([[0035-one-device-per-worktree]] §Lifecycle output). It has `--local` when the run released its device or the last `dev` used `--local`, so a config that names EAS does not start a billed build. It has no `--port`: `dev:stop` leaves a server of `expo start` running, and that server keeps its port (`smoke-expo-go-recovery-test.ts` "binds a device first").

**EAS session, app not proven old.** No app is recorded, or the recorded build is current. On a session `smoke` installs nothing, so the stops cannot help. The detached `dev --eas` opens the build when the session has it, and fails when it does not. The command is not `dev:stop --eas`, because nothing proves what the session holds. The text names it for the case that the open fails. A session that this CLI started with Expo Go has that proof, so it is a `stale-build` and its follow-up names the restart ([[0035-one-device-per-worktree]] §Preserved sessions). Rejected: `dev --<platform> --eas` with no `--detach`, which names `smoke` again (`e2e/__tests__/cloud-simulator-test.ts`, the `leaves Expo Go on the session` rows).

The other two `smoke` follow-ups drop `--no-start` whether or not the caller passed it, because `--no-start` is the flag that forbids the install. The `expo-go-version` row also changes the inconclusive How line: looking again reads the same wrong runtime, and a run without `--no-start` installs the right one.

### The gate installs the app, whichever app it is

`smoke` installs the app under test when the device has not got it, whichever kind of app it is: an agent cannot leave the loop to run another command first. The plan's `expo-go` rule installs Expo Go. Every other rule installs a development build.

| kind           | what runs                                                                             |
| -------------- | ------------------------------------------------------------------------------------- |
| `expo-go`      | the download and the installer of §Putting Expo Go on a simulator that has not got it |
| `native-build` | `npx expo run:<platform> --no-bundler --device <id>`                                  |

- `--no-bundler`: the run already has a dev server, and a second dev server would be a second answer to "which bundle is the app under test running".
- `--device`: the app lands on the device the rest of the run reads. iOS gets the bound simulator's udid; Android gets the bound `adb` serial (SDK 58, the floor, matches a serial).
- Rejected: `@expo/agent-cli dev` as the installer. It plans and starts a dev server, which this run has already done.

The `install-app` budget (§The smoke gate) is the same for both kinds, because a development build compiles. The Expo Go download and installer bounds fall inside it. The phase is not charged to `--timeout` (§The run brings its own environment). It runs after the start, session and boot phases. The first row that matches decides whether it installs:

| #   | Condition                                                                               | Install |
| --- | --------------------------------------------------------------------------------------- | ------- |
| 1   | `--no-start`                                                                            | no      |
| 2   | the run has no device                                                                   | no      |
| 3   | the plan could not be read, so the run has no kind; a warning on stderr names the error | no      |
| 4   | this run's boot created the device                                                      | yes     |
| 5   | the device is an EAS session's device                                                   | no      |
| 6   | no app id, and the kind is `native-build`                                               | yes     |
| 7   | no app id, and the kind is `expo-go`                                                    | no      |
| 8   | the device could not be asked                                                           | no      |
| 9   | the device has not got the app                                                          | yes     |
| 10  | the kind is `expo-go`, and the Expo Go on the device is `mismatch`                      | yes     |
| 11  | any other case                                                                          | no      |

Rows 1 and 2 are the walk's: a `--no-start` run never reaches the install decision, and a run with no device does not ask it, so it reads no plan. The decision's table starts at row 3. Tests: `src/smoke/__tests__/phasesInstall-test.ts` "asks nothing about an install when there is no device" (row 2); `src/smoke/__tests__/decideInstall-test.ts`, one case per row from 3; `e2e/__tests__/cloud-simulator-test.ts` "installs nothing onto the session for a project with no app id" (row 5); `e2e/__tests__/smoke-expo-go-test.ts` "a stale Expo Go beside an installed development build" (row 11).

A failed install stops the run as `failed`, and nothing is opened.

**The device judges a development build, not the exit code.** `expo run:ios` activates the Simulator window through AppleScript after it installs, and that throws on a Mac with no Automation grant. `smoke` does not need the window. After a non-zero exit, the run asks the device whether the app is there: yes is `ok`. When the device cannot be asked, the exit code decides.

#### The native project can supply the app id

Smoke prefers the app config's `ios.bundleIdentifier` or `android.package`. If it has no ID on Android, smoke reads the `applicationId` from `android/app/build.gradle`. For local iOS smoke reads `project.pbxproj` with `plutil`. The iOS fallback needs one Xcode project, one application target, and the same literal bundle ID in every configuration of that target. An SDK-specific override or a variable leaves the bundle ID unknown. Extensions have their own targets and IDs.

#### An app that cannot be named still has to be installed

Row 6 installs the development build when smoke cannot resolve its ID. Smoke needs that ID to check for an existing installation. `expo run:<platform>` can resolve the native target during its build. A later smoke run can check for the installed app once the config or native project gives it a usable ID.

Expo Go is excluded (row 7): an Expo Go download with no app to look for would be a guess. An Expo Go target always has its constant id, so row 7 is a guard. A plan that cannot be read has no kind and installs nothing (row 3): it can be an Expo Go project, so a development build would be a guess too.

#### A build changes the project it was read from

A start phase that compiles rewrites the app config: `expo prebuild` writes undeclared `android.package` and `ios.bundleIdentifier`. The run's target (which app, which install kind) is read once and kept (§It builds what the app needs, and says so first). When the start phase's plan builds, the run forgets the target before the build, and the next reader reads the project the build left behind.

#### A refused link is a device without the app

When the device refuses the deep link that would open the app (the open exits non-zero), the `app` phase is `failed`. The run then asks the local device whether it has the app this project runs, Expo Go or a development build. When the device answers no, the finding goes into the `app` phase's reason beside the refusal, and into the report as `appMismatchKind: app-not-installed`. The rows of §Two mismatches, two next actions give every other answer. The follow-ups branch on the value. On `app-not-installed` they do not lead with `navigate`, which the device refuses in the same way every time. With no finding (`appMismatchKind: null`), the follow-ups name `navigate <route> --<platform>`: first, or after the `dev` restart when the run stopped its dev server or released its device (Risk 10).

### A link nobody can approve is a link that never opens

Two obstacles stand between an unattended `simctl openurl` and a readable app. The CLI removes both before **every local iOS open**, for whichever app the link belongs to.

- **The dialog.** An unapproved scheme raises `Open in "<app>"?`, and `simctl openurl` exits 0 while the alert is up, so the attach wait expires. The CLI writes the approval into the simulator's `com.apple.launchservices.schemeapproval` defaults, through `simctl spawn <udid> defaults write`.
- **The sheet.** The first launch of an app that ships `expo-dev-menu` shows its onboarding sheet, and the screenshot is a picture of the sheet. The CLI writes `EXDevMenuIsOnboardingFinished` true into the app's defaults.

The app id for the writes comes from a ladder that differs from §Stopping the app: `--app-id`, then Expo Go's id for Expo Go's own `exp` and `exps` schemes, then `ios.bundleIdentifier` from the app config. With no id, nothing is written, because the approval's value is the app id. Each write is made once per process for each simulator, scheme and app id, so a `navigate` that opens the load link and then the route link writes once. An Expo Go install writes both of Expo Go's schemes at install time. Neither write can fail an open or an install; the worst case is the dialog or the sheet.

The writes are iOS only. Android has no scheme dialog, and its onboarding flag cannot be written without root.

- Rejected: writes only for an app this run installed. `@expo/cli` approves the scheme before every `simctl openurl` for any app id, and a development build the caller built also stops at the sheet.
- Rejected: writing `com.apple.launchservices.schemeapproval.plist` from outside the simulator, as `@expo/cli` does. A booted simulator ignores the file, because its preferences daemon has already read it.

### The run brings its own environment

`smoke` starts what is missing, stops only what it started, and leaves what it found. `--start` is the default. `--no-start` makes the run attach-only: it starts nothing, boots nothing and binds nothing. Passing both flags is exit 1 (`BAD_ARGS`). A dev server or a device that was already up is still up afterwards. The run records what it starts when it starts it, never at cleanup time.

Four phases are acts, not questions: `start-dev-server`, `start-session`, `boot-device` and `install-app`. Each one is in the phase list only when the run did it. A failed act fails the run (exit 20), and the cleanup still runs.

The dev-server cleanup is registered before the start, so a start that got halfway is still stopped. A start can instead follow a `dev` run that holds this project's lock and is still building: that run stays the command's that started it. The run then drops the dev-server cleanup and reports `environment.devServer: "reused"`, and a stop checks first that the lock still names the child this run spawned (`smoke-test.ts`, "leaves a dev run it found still building, and stops nothing"). A session or a booted device is registered once it is up. A device that the started dev server bound is released when that dev server stops ([[0035-one-device-per-worktree]] §Lifecycle smoke). `install-app` registers no cleanup: an installed app is given, not held, and the next run needs it.

Cleanup runs newest-first, on every exit path. The dev server starts before the device boots, and an app left talking to a stopped dev server is a worse state than the reverse. A failed cleanup never changes the outcome. It is reported in `environment.cleanup`, as a `left behind` line in the human output, and in `leftBehind` on `cli:smoke`.

### It builds what the app needs, and says so first

When the start plan compiles a development build, `smoke` runs the plan.

Rejected: refusing with "run `dev` first". An agent cannot leave its loop to take that step.

Before the build starts, the run says so. A human line goes to stderr: `Building the <platform> development build first, on this machine` (or `on EAS`). The `cli:smoke_building` event carries the same fact (`platform`, `where`). Stdout keeps its one JSON object ([[0006-agent-native-cli-surface]] §Output contract). A build that would land on EAS because this machine cannot build, and that nobody asked for, stops before anything is spawned; `--eas` takes it ([[0015-backend-selection-and-config]] §The selection).

A start that builds gets the build budget of §The smoke gate. It is bootstrap time, not `--timeout` time. A bound that is too short reports a timeout for a build that was going fine.

When no dev server answered after a start that built, the first follow-up is `npx @expo/agent-cli dev:logs`: the build wrote why it stopped, and a second build costs the whole build again.

#### A refused connection is not an answer

The readiness wait asks the dev server's `/status` until the budget ends, as long as nothing is listening. A development build's start publishes the dev-server lock at the start of its step, and the port opens only when the compile ends ([[0004-smart-start-and-project-state]] §Daemonization). One request would end the wait in milliseconds.

- **Only a connection failure retries.** A refused, reset or unreachable connection is asked again, with a growing gap of at most 1 s.
- **An answer ends the wait.** A non-2xx status, a body that is not `packager-status:running`, a TLS failure: each is returned at once. `ENOTFOUND` is not retried, so a mistyped host does not become a 30-minute hang.
- **The timeout names what happened.** A budget with one refused connection anywhere in it reports `nothing was listening on <url> for <N>ms …, so no dev server had finished starting`, also when the server listened later (Risk 11). A server that accepts the connection and never answers ends as "the bundler was still working" ([[0021-honest-reports]] §The rules).
- **The caller's abort ends the loop at the next retry**, up to 1 s later (Risk 11), and is not called a timeout.

### The device that can open the app

When no app is attached and no device is up, the run boots the device that this worktree binds, on both platforms. That is a simulator the registry reuses or creates, or an emulator instance it spawns ([[0035-one-device-per-worktree]] §Choice; [[0035-one-device-per-worktree]] §Android boot). A created or spawned device has no app, so `install-app` puts the app there. The boot budgets are outside `--timeout` (§The smoke gate). The run boots nothing when an app is already attached, when a device is already up, or with `--eas`, which starts or reuses a session instead ([[0027-everything-on-eas]] §smoke).

An attached app is not yet a readable app: its target goes away and comes back when the JS runtime starts, and a read in that gap answers `No target found`. So for an app this run opened or reloaded, the run first waits, at most 4 s, for two reads of the target list that name the same ids. Then the `runtime` phase asks whether a JavaScript bundle ran, every 500 ms, until the runtime answers that one ran (§A loaded app), inside the runtime-ready budget (§The smoke gate). After the first `-32601`, the run asks again (§A reloading runtime answers like one with no debugger). A wait that ends with no answer reports the runtime's own reason.

A cold `smoke --route` loads the app first, and sends the requested route once, with its query and fragment (§Loading the app is not navigating it). When the app attached and is not loaded at the deadline, the `app` phase is `inconclusive`, and the route is skipped. A route that the device refuses fails the `route` phase. The smoke process tests check the links, and the live-local cold Expo Go test independently checks the focused Lab screen. A refused open after installation invalidates any pre-install connection count on every platform.

A development-build open that still shows the launcher lists no debugger target on this dev server. The `app` phase is `inconclusive`, and the reading phases are `skipped`. The picture's label comes from the open's own report (§Loading the app is not navigating it).

## Android

The rules below are about a runtime with no CDP debugger. The CLI asks each runtime, and no text says that a product or a platform has no debugger: Expo Go 57 for Android had none, and Expo Go 58 for Android has one. A development build on Android answers the debugger, and the runtime commands and `smoke --android` read it as on iOS ([[0022-live-tier]] §live-devclient).

Such a runtime acknowledges `Runtime.enable`, `Log.enable`, `Network.enable` and `Debugger.enable`, then sends nothing; `Runtime.evaluate` answers `-32601`. An empty window there is silence, not health. The error window asks the runtime when it opens and when it ends, and an app that answers only `-32601` cannot report over the debugger. The verdict comes from asking, never from the platform. The engine also announces on `Log.entryAdded` that it "does not support debugging", but only as text, and only for a runtime that answers `-32601` too, so the CLI does not read it.

On such a runtime:

- `runtime:eval`, `runtime:tree`, `runtime:tap` and `runtime:type` exit 1 with `RUNTIME_EVALUATE_UNSUPPORTED`. An app that did not load its bundle answers the same (§A reloading runtime answers like one with no debugger), so the Why line names both causes. The How line names `runtime:errors` for the platform of the app.
- `runtime:errors` falls back to the dev server's log, and `--fail-on-error` never exits 0 (§runtime:errors).
- A reload is still proved without the debugger (§How it reloads).
- `smoke --android` ends 22 on a working app, because `passed` needs the runtime to evaluate `1` (Risk 7).

A target is dropped only when its transport fails. A target that answers `-32601` is kept, ranked behind every target that answered.

`/json/list` names no platform. Which evidence places a target, and which targets a run reads, is §Which app a run reads. An app id that names the other platform's Expo Go is dropped from the id ladder (§Stopping the app).

`adb` is resolved from `ANDROID_HOME`, then `ANDROID_SDK_ROOT`, then `PATH`, then the platform's default SDK location. A spawn that fails is `ADB_NOT_RUNNABLE`; the message names the `ANDROID_HOME` or `ANDROID_SDK_ROOT` path and the default SDK path, not the `PATH` directories. "No device" is reported only after `adb` ran and answered.

Whether a device has an app has three answers: installed, not installed, and could not look. A caller that acts on "not installed" downloads a few hundred megabytes, so "could not look" never reads as "not installed". The Expo Go version read gives no version for both of the last two, and the version check reads that as `unknown` (§The Expo Go on the device is not the Expo Go the SDK wants).

`am force-stop` exits 0 whether or not the app was running, so a stop on Android asks `pidof` first (§Stopping the app). `stopped: true` means the stop ran; ActivityManager may still be ending the process.

### A reloading runtime answers like one with no debugger

A development build on Android also answers `Runtime.evaluate` with `-32601` while it has no JavaScript runtime, on the same target id. React Native for Android makes the new runtime only after the whole bundle is downloaded. So three states give the same answer: an engine with no debugger, a load in progress, and a load that failed. The target list does not change, so the settle wait does not cover the gap. A route link that comes in the gap is lost. So `navigate`, `runtime:reload --route` and `smoke` ask an app that this run opened or reloaded again for 5 s before the route link.

After the last `-32601` the new runtime exists for a moment before its bundle runs. An expression sent then reads an empty runtime. So the wait ends on the answer to "did a bundle run" (§A loaded app), and the command sends its expression after that. An app whose bundle did not run 3 s after its last `-32601` gets the verdict of §A loaded app: `runtime:eval` reads it and warns, and each other command exits 22.

| Rule                                                                                                                                                                                                                                                                 | Test                                                                                        |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `runtime:eval`, `runtime:tree`, `runtime:tap`, `runtime:type` and `smoke` ask an app that answers `-32601` again for 5 s, also when this run did not reload the app. They read the new runtime after its bundle ran, also when a question before that got no answer. | `e2e/__tests__/runtime-preflight-test.ts` "--%s %j waits for the new runtime and reads it"  |
| `runtime:errors` opens its window at once, because an error of the load is an error of the window.                                                                                                                                                                   | `e2e/__tests__/runtime-test.ts` "--fail-on-error exits 22 for an app with no debugger, …"   |
| An app that gave one value and then `-32601` is an app that reloads. Its expression does not run again.                                                                                                                                                              | `src/runtime/__tests__/cdpClient-test.ts` "should count a "method not found" as a reload …" |
| A text about an app that answers only `-32601` names each of the three states.                                                                                                                                                                                       | `src/runtime/__tests__/runtimeAsync-test.ts` "should report an unsupported evaluate …"      |

Rejected:

- The wait in the debugger client, around the expression. It ends when the new runtime answers, which is before the bundle runs.
- Ending the wait on the `Log.entryAdded` announcement that the engine "does not support debugging". No command reads that text (§Android).
- Exit 22 after the 5 s. An engine with no debugger gives the same answer each time, so an agent that runs the command again makes a loop.

## Cloud simulator

Device resolution has a third backend: an EAS session. `smoke`, `navigate`, `runtime:reload` and `runtime:stop` take `--eas`. `navigate` and `smoke` fall back to this worktree's session when no local device answers. `runtime:stop` and `runtime:reload` reach a session only with `--eas`, or when the last `dev` opened its app on it, so a session never bills a run that a local device could serve. The act follows the resolved device: a cloud device gets the cloud reload, never a local `close`. The order is [[0035-one-device-per-worktree]] §Readers. The developer config does not move `navigate` or the `runtime:*` commands; `smoke` reads `deviceBackend` only when it starts its own dev server ([[0015-backend-selection-and-config]] §The device backend).

`--json` reports `deviceBackend`: `local-ios`, `local-android` or `cloud`. A session runs iOS too, so `platform` does not say where the device is. The session id is on the `Device` line, in `deviceId`, and on the `cli:navigate` event. `--eas --ios` names the platform the session must be; a session on the other platform is `CLOUD_SIMULATOR_PLATFORM_MISMATCH`.

Device verbs run as `eas simulator:exec npx agent-device@<version> …` ([[0001-agentic-cli-on-expo-cli]] §Constraints, constraint 4; the guard is [[0035-one-device-per-worktree]] §Session guard). The session's device is live when `eas simulator:list` shows the session as live, not a file on disk ([[0035-one-device-per-worktree]] §Session discovery, §Session binding). `navigate` and `smoke` ask the service. `status` and the `start` and `dev` banners read this worktree's EAS session bindings with no network call. Rejected: direct GraphQL to `api.expo.dev`, which reads another CLI's credential store.

A `localhost` or `lan` URL is refused before anything opens; no `adb reverse` reaches an EAS session (§Where a device reaches the dev server).

**What `close` proves.** The controller's `close <app-id>` exits 0 for any id; the answer is about the session, not the app. So `runtime:stop --eas` reports `wasRunning: null`, and the `--app-id` mismatch check never fires on a session. A caller that uses `close` as a step checks the outcome itself. The CLI never passes `close --shutdown`, which stops the billed machine. A `close` that fails with the reason `android-app-close-timeout` runs once more. No other failure is retried.

**What the controller says.** Each verb asks the controller for JSON, and the CLI decides only on its fields, never on its sentences. The command that the CLI shows to a person has no `--json`.

| The CLI asks                                    | Field of the controller's answer            |
| ----------------------------------------------- | ------------------------------------------- |
| which failure it is                             | `error.code`, `error.details.reason`        |
| did the device get the command                  | `error.details.dispatched`; `no` means no   |
| which session holds the device                  | `error.details.session`, on `DEVICE_IN_USE` |
| is an alert on the screen                       | `data.status`; `none` means no              |
| is the alert the system's prompt to open a link | `data.launchConfirmationPrompt`             |

**Which controller runs.** The CLI names one version of `agent-device`, for the session (`--package-version` of the start) and for each verb. So a new release of `agent-device` changes nothing until this CLI names it. Rejected: `latest` on both sides. The two sides then agree only when no release comes between the start and the verb, and npm can answer for a release that it cannot deliver yet. A session that another tool started can run another version. Versions with the same RPC protocol work together. When the protocols differ, the controller sends no command and names the version of the session, and the CLI runs the verb one more time with that version. When npm cannot supply that version, the failure quotes the first answer. The live suite starts its session with this version, so a change of the version is proven on EAS. The tests are `cloudSimulator-test.ts` and `e2e-live/__tests__/live-cloud-test.ts`.

**When a verb fails.** The error is `CLOUD_SIMULATOR_COMMAND_FAILED`; for `runtime:stop` it is `DEVICE_STOP_REFUSED`. When the controller answered, `error.data.controller` has its `code`, `reason`, `message`, `hint`, `dispatched`, `session` and `sessionVersion`. The message quotes the `message` and the `hint`. The message says that the device got no command only when `dispatched` is `no`. For each other failure the message names no layer, because the answer does not say which one failed. On `DEVICE_IN_USE` the How line names the holding session and says not to start a second one; `runtime:reload --eas` retries its relaunch once, bound to that session. When no controller answered, the message quotes what the run printed. An `eas` that cannot spawn is `CLOUD_SIMULATOR_TOOL_MISSING`, and a binary that does not act like `eas` is named as such. The listing before the verb proved the login, so a failed verb asks nothing about the account. The tests are `controllerAnswer-test.ts` and `e2e/__tests__/cloud-simulator-test.ts`.

**When there is no session.** `unknown` is a tool that did not answer, and it says nothing about the world.

| Probe state                           | Error                                                                                                                   |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `inactive` (a bound id is not live)   | `NO_CLOUD_SIMULATOR_SESSION`, naming the id                                                                             |
| `none`, live sessions of another type | `NO_CLOUD_SIMULATOR_SESSION`, naming the types                                                                          |
| `none`, feature available             | `NO_CLOUD_SIMULATOR_SESSION`; How: `dev --<platform> --eas` (`--ios` when the caller named none), then `dev:stop --eas` |
| `unavailable`                         | `CLOUD_SIMULATOR_UNAVAILABLE`, with the upgrade URL, a local device and `--print-url`                                   |
| `unknown`                             | `CLOUD_SIMULATOR_SESSION_UNKNOWN`; How: `simulator:list`, never a start                                                 |

`eas simulator:availability` runs only when the listing has no usable session. "Start one" for a session the CLI could not rule out starts a second billed session.

**Reload.** On `--eas`, or when the last `dev` opened its app on the session, rung 1 runs first, as on a local run. The broadcast does not reach a session: the tunnel carries the bundle, not the command socket. So when rung 1 climbs, the EAS relaunch restarts the app and then opens the load link (§How it reloads). The tunnel check runs before the first verb.

**The iOS open dialog.** An `exp://` URL on an iOS session raises "Open in 'Expo Go'?", and nobody is at the screen. `navigate` answers it under four gates: the device is an EAS session; this run's own open exited 0; nothing attached 20 s after it, or after half of a shorter wait; and the controller marks the alert as the system's prompt to open a link. The controller marks the prompt in each language of the device, and marks no other alert. Any other alert is reported and left, also when its text names the app. The gate holds also when the run reached the session by the fallback, without `--eas`: the fallback takes only this worktree's own session, so the answer finishes the caller's own open. A read of the alert changes nothing on the device. A visible dialog has one JSON shape on Android and another on iOS, and one reader takes both (`cloudAlert-test.ts`). `--json` reports `attachAlert` (`checked`, `found`, `accepted`).

**smoke.** The screenshot on an EAS session gets a longer budget (§The smoke gate), for `npx`, the network and the download. Which commands stop a session is [[0035-one-device-per-worktree]] §Session cleanup.

## Stopping the app

`runtime:stop` ends the app on the device. The app id comes from the first rung that answers:

1. `--app-id`;
2. a debugger target's `appId` on the dev server, after the other platform's Expo Go id is dropped;
3. `ios.bundleIdentifier` / `android.package` from the app config (evaluated as §Pointing an app at this dev server says); on Android, else `applicationId` in `android/app/build.gradle`;
4. Expo Go: `host.exp.Exponent` on iOS, `host.exp.exponent` on Android.

The report names the rung (`bundleIdSource`: `flag`, `dev-server`, `app-config`, `expo-go-default`) and why (`bundleIdReason`). The dev server outranks the config: the config names a build, the dev server names what runs.

An app that was not running is success. `wasRunning` says whether this command stopped it: on iOS from the `simctl terminate` refusal, on Android from `adb shell pidof <appId>` before the stop. A pid gives `true`, and exit 1 with no output gives `false`. A `pidof` that could not run or complained, a failed stop, and any session give `null`.

A device tool that refused the stop is `DEVICE_STOP_REFUSED`, exit 1, with `bundleId`, `command` and the tool's `reason` in `error.data` (e2e `error-envelope-test.ts`).

`--app-id` naming an app that was not running, while the dev server reports at least one debugger target and none with that id, exits 20. An agent reads the exit code before the output. A second run after a good stop exits 0. `--json` has `connectedAppIds` and `appIdMismatch`; the follow-up is the same command with the connected id.

`dev:stop` signals the PID the dev-server lock names and waits for the PID and the lock. PID liveness decides (`EPERM` reads as alive); the port only corroborates, because `127.0.0.1:8081` and `[::1]:8081` are different sockets. `--json` has `processStillRunning` and `portStillAnswering`. A port with no lock is left running, exit 20. `--force` stops it only with two proofs: the port answers `packager-status:running`, and the listener's command line names `node`, `expo`, `metro`, `bun` or `deno`. Nothing running is exit 0. Rejected: defaulting to port 8081, which reports on another project's server; with no lock and no `--port`, the report names `--port`. Windows uses `taskkill /PID <pid> /T /F`, best effort.

`dev:logs` reads the detached log (`.expo/dev/logs/`), strips escape codes, and says whether its dev server runs now. A running dev server with no log was started in a terminal. `--tail` bounds a read (default 100 lines). Lines are fenced as untrusted ([[0008-guardrails]] §Untrusted-content marking). Rejected: `--follow`; an agent polls.

## Installed-app fingerprint check

A debug build carries its fingerprint in a file that `expo-constants` writes at build time (expo/expo#49905): `assets/app.fingerprint` in an APK, `EXConstants.bundle/app.fingerprint` in an app bundle. The readers report what a device holds. What it means is [[0004-smart-start-and-project-state]] §Installed-app fingerprint check.

### How the file is read

**Android.** `adb shell pm path <app id>` names the APK. The reader reads the one entry, not the whole APK. When a ranged read fails, it pulls the APK. A zip it cannot parse is an error, not a reason to pull.

**iOS simulator.** `xcrun simctl get_app_container <udid> <appId>` names the bundle. The reader tries `EXConstants.bundle/app.fingerprint` (static linking), then `Frameworks/EXConstants.framework/EXConstants.bundle/app.fingerprint` (`use_frameworks!`). Only a booted simulator can be read. Exit code 2 is "not installed"; any other failure is a failed check, never "not installed".

**iOS device.** `devicectl` exposes no app container, so the app answers. The reader starts a one-shot HTTP server on the LAN and runs `devicectl device process launch --payload-url` with a nonce and the callback address; the dev-launcher responder posts the fingerprint back (expo/expo#49494). The URL has no host and only `__expo_fingerprint_*` parameters, so it claims no app route. A launch that fails other than "not installed" or "locked" falls back to `openURL` with `expo.scheme`; with no scheme there is no fallback. The nonce is compared in constant time, the body is capped at 4 KB, and the server closes at the first answer. The clock starts after the launch; the default is 15 s (`status --device-timeout`). A timeout is `no-response`, never `up-to-date`. A locked phone is `no-response` with an unlock hint.

**Which iOS device.** With no `--device`, the simulator bound to this worktree ([[0035-one-device-per-worktree]] §Readers). `--device` filters the booted simulators and binds nothing. A phone is probed only when `--device` names it: the probe launches the app, so naming is consent. An unnamed phone is named in a hint. An unreachable phone, or one with Developer Mode off, is named with the fix and not probed.

**Several devices.** The most informative answer wins: a matching app, any app with a hash, an app without one, "not installed", silence. One unreadable device does not hide the others.

The file is `{hash, fingerprintVersion, sources}`. Anything else (absent, empty, an older bare hash) is "no embedded fingerprint", never an error.

### Proof

| Rule                                                                  | Tests                                                                                                                                                          |
| --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Parser and ranking                                                    | `src/installedApp/__tests__/installedFingerprint-test.ts`                                                                                                      |
| Android reader: ranged read, pull fallback, no pull for a bad zip     | `src/installedApp/__tests__/android-test.ts`, `src/utils/__tests__/zipEntry-test.ts`                                                                           |
| Simulator reader: both bundle paths, failed `simctl`                  | `src/installedApp/__tests__/iosSimulator-test.ts`                                                                                                              |
| Device choice and hints                                               | `src/installedApp/__tests__/ios-test.ts`, `src/device/__tests__/devicectl-test.ts`                                                                             |
| Phone probe and callback server                                       | `src/installedApp/__tests__/iosDevice-test.ts`, `src/installedApp/__tests__/fingerprintCallbackServer-test.ts`, `src/runtime/__tests__/appId-test.ts` (scheme) |
| All readers across a process boundary, stub `adb`/`xcrun`/`devicectl` | `e2e/__tests__/installed-readers-test.ts` (stubs: `e2e/__tests__/installedAppStubs.ts`)                                                                        |
| `status --device`, `--device-timeout` (macOS)                         | `e2e/__tests__/status-installed-test.ts`                                                                                                                       |

## Risks

1. A `Page.reload` rung 1 reports the top-level `method: dev-server`, also under a pinned `--method dev-server`; only the attempt says `page-reload` (§How it reloads).
2. A runtime read does not renew the binding lease. When the app uses a dev server that the CLI did not start, and the worktree runs only `runtime:*` reads for 60 minutes, the binding expires, and another worktree then reads that app (§Target owner).
3. A local Android binding records a serial only, and React Native Android names the device by its model. So a local Android app is never skipped as another worktree's app. An EAS session's target carries the model of the session's device, so an EAS binding has no name to match either (§Target owner).
4. An EAS Android session's app is skipped beside an attached local emulator of the same model (§Which app a run reads).
5. With no platform in scope and no placed app, the bundle check builds for `ios` only, so an Android-only break is not found; the report says `bundlePlatformSource: "default"` (§Which app a run reads).
6. `hostType` is `tunnel` for any host name that is not loopback and not an IP literal, for example `mymac.local`. Such a URL passes the EAS refusal. A tunnel whose transport has died is still advertised (§Where a device reaches the dev server).
7. A runtime with no debugger cannot pass `smoke`: the run ends 22 on a working app. Each command that sends an expression to such a runtime also pays the 5 s `-32601` wait (§Android, §A reloading runtime answers like one with no debugger).
8. The Expo Go version check runs only on a local device, and `unknown` says nothing. An EAS session that the CLI did not start, or one kept across an SDK change, can hold another SDK's Expo Go, and the run does not name it. Offline, a stale Expo Go is not named, and on Android "no Expo Go" and "`adb` could not run" both read as `unknown` (§The Expo Go on the device is not the Expo Go the SDK wants).
9. Under `--no-wait-attach`, `navigate /` counts the load link as the route. An app that comes back on its last screen then does not show `/` (§Loading the app is not navigating it).
10. A refused link with no `appMismatchKind` puts `navigate` in the follow-ups, first or after the `dev` restart. The device refuses `navigate` in the same way (§A refused link is a device without the app).
11. One refused connection early in the readiness wait makes its timeout say that nothing was listening, also when a server listened later. The caller's abort ends the wait up to 1 s late (§A refused connection is not an answer).
12. The `unsupported` outcome of `Page.reload` has no test (§What proves a reload).
13. On Android, a development build that reloads answers `-32601` on its kept target, which is "cannot ask". So on Android a command can report an app that ran no bundle as attached, at exit 0 (§A loaded app, §A reloading runtime answers like one with no debugger).
14. Expo Go on iOS is not observed while its bundle download is in progress (§A loaded app).
15. The default reload of an app that then stalls on its bundle prints `Reloaded yes` beside exit 22, and its reason does not name the bundle (§What proves a reload).
16. A reader command waits 3 s, and one observed first load took 4.8 s. So a reader that runs less than about 2 s after an open can refuse `APP_NOT_LOADED` while the first load is in progress. The refusal says to run the command again (§A loaded app).

## Testing

The route table, the scope rules and the reload evidence are pure decisions, so they have unit tests. The commands have e2e tests against a stub dev server that speaks the `/message` protocol with `version: 2`, `getpeers` and peer churn, and re-registers debugger targets on a reload; stub `xcrun`, `adb` and `eas` stand in for the device tools ([[0002-testing-and-evals]]). Live runs on Expo Go and development builds, iOS and Android, local and EAS, are [[0022-live-tier]].

| Section                                                                                                                    | Tests                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| -------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| §What ships                                                                                                                | `src/__tests__/commandRegistry-test.ts`; `src/runtime/__tests__/cdpClient-test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| §runtime:eval                                                                                                              | `src/runtime/__tests__/promiseSettling-test.ts`, `runtimeAsync-test.ts`; `e2e/__tests__/runtime-test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| §runtime:errors                                                                                                            | `src/runtime/__tests__/runtimeErrorCollector-test.ts`, `symbolicate-test.ts`, `format-test.ts`; `src/dev/__tests__/logErrors-test.ts`; `e2e/__tests__/runtime-test.ts`, `runtime-preflight-test.ts`                                                                                                                                                                                                                                                                                                                                                                  |
| §navigate, §The route table, §Verifying the route                                                                          | `src/navigate/__tests__/deepLink-test.ts`, `navigateAsync-test.ts`, `resolveOptions-test.ts`, `routeCheck-test.ts`; `src/project/__tests__/routes-test.ts`, `evaluatedConfig-test.ts`; `e2e/__tests__/navigate-test.ts`                                                                                                                                                                                                                                                                                                                                              |
| §Pointing an app at this dev server                                                                                        | `src/navigate/__tests__/connectUrl-test.ts`, `routeResolution-test.ts`, `navigateAsync-test.ts`; `e2e/__tests__/navigate-target-selection-test.ts`, `cloud-simulator-test.ts`                                                                                                                                                                                                                                                                                                                                                                                        |
| §Where a device reaches the dev server                                                                                     | `src/dev/__tests__/advertisedUrl-test.ts`, `detachAsync-test.ts`; `src/navigate/__tests__/adbReverse-test.ts`; `src/device/__tests__/cloudSimulator-test.ts`; `e2e/__tests__/dev-detach-test.ts`, `navigate-test.ts`, `cloud-simulator-test.ts`                                                                                                                                                                                                                                                                                                                      |
| §One preflight for the runtime family                                                                                      | `src/runtime/__tests__/preflight-test.ts`, `devicePlatform-test.ts`; `e2e/__tests__/runtime-preflight-test.ts`, `runtime-test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| §Which app a run reads                                                                                                     | the Test column of its table; the EAS session pass: `src/runtime/__tests__/targetSelection-test.ts` "reads no unclaimed target", `targetInventory-test.ts` "allows cloud attribution", `e2e/__tests__/runtime-bound-selection-test.ts` "eval with", `cloud-simulator-test.ts` "reads neither unclaimed app"; `src/runtime/__tests__/targetPlatform-test.ts`, `bundleCheck-test.ts`, `waitReady-test.ts`; `src/smoke/__tests__/targetSelection-test.ts`; `e2e/__tests__/smoke-binding-test.ts`, `smoke-target-selection-test.ts`, `navigate-target-selection-test.ts` |
| §Target owner                                                                                                              | `src/runtime/__tests__/targetSelection-test.ts`, `ownershipSelection-test.ts`, `cdpClient-test.ts`; `src/runtime/reload/__tests__/rungOne-test.ts`, `evidence-test.ts`; `src/smoke/__tests__/smokeDeps-test.ts`; `e2e/__tests__/runtime-target-selection-test.ts`, `runtime-preflight-test.ts`, `smoke-simulator-binding-test.ts`                                                                                                                                                                                                                                    |
| §A loaded app                                                                                                              | the Test column of its contracts table                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| §Reloading the app, §How it reloads                                                                                        | `src/runtime/__tests__/messageSocket-test.ts`, `appProcess-test.ts`; `src/runtime/reload/__tests__/rungOne-test.ts`, `reloadAsync-test.ts`, `resolveOptions-test.ts`; `src/followups/__tests__/commands-test.ts`; `e2e/__tests__/runtime-reload-test.ts`, `runtime-target-selection-test.ts`, `smoke-target-selection-test.ts`                                                                                                                                                                                                                                       |
| §What proves a reload                                                                                                      | the Test column of the outcome table; `src/runtime/__tests__/contextReplaced-test.ts`, `contextReplacedTransport-test.ts`; `src/runtime/reload/__tests__/rungOneTargets-test.ts`, `evidence-test.ts`, `bundleSignal-test.ts`; `e2e/__tests__/runtime-reload-test.ts`, `cloud-simulator-test.ts`                                                                                                                                                                                                                                                                      |
| §Loading the app is not navigating it                                                                                      | `src/navigate/__tests__/navigateAsync-test.ts`, `openUrl-test.ts`; `src/smoke/__tests__/phasesLaunch-test.ts`; `e2e/__tests__/navigate-target-selection-test.ts`, `smoke-test.ts`                                                                                                                                                                                                                                                                                                                                                                                    |
| §The smoke gate                                                                                                            | `src/smoke/__tests__/phases*-test.ts`, `decideInstall-test.ts`, `resolveOptions-test.ts`, `targetSelection-test.ts`, `smokeDeps-test.ts`, `format-test.ts`; `src/device/__tests__/screenshot-test.ts`; `e2e/__tests__/smoke-test.ts`                                                                                                                                                                                                                                                                                                                                 |
| §Which platform is the caller's to say                                                                                     | `src/smoke/__tests__/resolveOptions-test.ts`; `src/lint/__tests__/checkCommandMentions-test.ts`; `src/status/__tests__/sections-test.ts`; `src/followups/__tests__/smoke-test.ts`                                                                                                                                                                                                                                                                                                                                                                                    |
| §The gate says what it is doing while it does it                                                                           | `src/smoke/__tests__/progress-test.ts`; `e2e/__tests__/smoke-test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| §The app under test is the code on disk                                                                                    | `src/smoke/__tests__/phasesAppUnderTest-test.ts` (the `reload` cases); `e2e/__tests__/smoke-test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| §The app under test is the build of the project on disk                                                                    | `e2e/__tests__/smoke-binding-test.ts` (the verdict and exit 22); `src/followups/__tests__/smoke-test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| §Expo Go is only a target for a project that fits in it                                                                    | `src/navigate/__tests__/target-test.ts`; `src/project/__tests__/expoGo-test.ts`; `src/smoke/__tests__/phases*-test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| §Putting Expo Go on a simulator that has not got it, §The gate installs the app, whichever app it is (and its subsections) | `src/device/__tests__/installExpoGo-test.ts`, `installDevBuild-test.ts`, `installedApps-test.ts`; `src/runtime/__tests__/appId-test.ts`; `src/smoke/__tests__/phasesInstall-test.ts`; `e2e/__tests__/smoke-test.ts`, `smoke-expo-go-test.ts`                                                                                                                                                                                                                                                                                                                         |
| §The Expo Go on the device is not the Expo Go the SDK wants, §Two mismatches, two next actions                             | `src/device/__tests__/expoGoVersion-test.ts`, `androidApps-test.ts`; `src/smoke/__tests__/phases*-test.ts`; `src/followups/__tests__/smoke-test.ts`; `e2e/__tests__/smoke-test.ts`                                                                                                                                                                                                                                                                                                                                                                                   |
| §A link nobody can approve is a link that never opens                                                                      | `src/navigate/__tests__/openUrl-test.ts`; `src/device/__tests__/installExpoGo-test.ts`; `e2e-live/__tests__/live-ios-devclient-test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                              |
| §The run brings its own environment, §It builds what the app needs, and says so first                                      | `src/smoke/__tests__/phases*-test.ts`, `format-test.ts`, `resolveOptions-test.ts`; `src/followups/__tests__/smoke-test.ts`; `e2e/__tests__/smoke-test.ts`                                                                                                                                                                                                                                                                                                                                                                                                            |
| §A refused connection is not an answer                                                                                     | `src/runtime/__tests__/waitReady-test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| §The device that can open the app, §A reloading runtime answers like one with no debugger                                  | `src/smoke/__tests__/phases*-test.ts`; `src/device/__tests__/bootDevice-test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| §Android                                                                                                                   | `src/runtime/__tests__/runtimeErrorCollector-test.ts`, `runtimeAsync-test.ts`, `cdpClient-test.ts`, `appProcess-test.ts`; `src/runtime/interact/__tests__/interactAsync-test.ts`; `src/device/__tests__/adb-test.ts`, `androidApps-test.ts`; `e2e/__tests__/runtime-test.ts`, `smoke-test.ts`, `smoke-expo-go-test.ts`                                                                                                                                                                                                                                               |
| §Cloud simulator                                                                                                           | `src/navigate/__tests__/device-test.ts`, `navigateAsync-test.ts`; `src/device/__tests__/cloudSimulator-test.ts`, `controllerAnswer-test.ts`, `cloudErrors-test.ts`; `src/runtime/__tests__/appProcess-test.ts`, `resolveStopOptions-test.ts`; `src/runtime/reload/__tests__/reloadAsync-test.ts`; `e2e/__tests__/cloud-simulator-test.ts`                                                                                                                                                                                                                            |
| §Stopping the app                                                                                                          | `src/runtime/__tests__/stopAsync-test.ts`, `appId-test.ts`, `appProcess-test.ts`; `src/dev/__tests__/stopAsync-test.ts`, `stopLifecycle-test.ts`; `e2e/__tests__/stop-test.ts`, `dev-logs-test.ts`                                                                                                                                                                                                                                                                                                                                                                   |
| §Installed-app fingerprint check                                                                                           | §Proof                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
