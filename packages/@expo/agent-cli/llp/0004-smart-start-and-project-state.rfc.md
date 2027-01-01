# 0004: Smart start and the project-state engine

**Type:** RFC
**Status:** Active
**Systems:** project-state probe (`src/project/`); plan engine (`src/plan/`); smart `dev` (`src/dev/`); app presence on a device (`src/device/appPresence.ts`); `@expo/agent-cli status` (`src/status/`); dev-server lock (`src/devLock/`); `@expo/fingerprint`
**Author:** Kudo (drafted with Tuft agent)
**Date:** 2026-08-20 · finalized 2026-08-28
**Revised:** 2026-12-02
**Related:** [[0001-agentic-cli-on-expo-cli]], [[0002-testing-and-evals]], [[0005-runtime-loop-tools]], [[0008-guardrails]], [[0010-agent-conventions]], [[0011-impact-and-freshness]], [[0015-backend-selection-and-config]], [[0021-honest-reports]], [[0023-fingerprint-caching]], [[0026-dev-owns-the-open]], [[0027-everything-on-eas]], [[0035-one-device-per-worktree]]

## Summary

An agent that wants the app on a device must not decide when to prebuild, rebuild, install, or only start Metro. One engine answers "what must run to get this app on a device?". The smart `dev` runs the answer, `status` reports it, and `install` reports what a new package costs. `@expo/agent-cli start` is plain `expo start`.

The probe reads the project: is it an Expo app, are its dependencies installed, checked-in native directories versus CNG, `expo-dev-client`, Expo Go compatibility, and the `@expo/fingerprint` hash. The plan compares the hash with the build this CLI recorded (`.expo/agent-cli-last-build.json`). Per [[0001-agentic-cli-on-expo-cli]] §Constraints, the engine spawns `expo prebuild`, `expo run:*` and `expo start`; it never imports `@expo/cli`.

Decisions:

1. **One pure table.** The plan is a pure function of probed state. I/O (the toolchain, the device, EAS) happens before it, and its answers arrive as inputs.
2. **The plan is printed, then run unchanged.** `--plan` stops after the print; a plan with build steps still runs without a prompt ([[0008-guardrails]] §The plan is announced, not negotiated). The one exception is an EAS route that nothing asked for, which stops with `EAS_ROUTE_NOT_CHOSEN` ([[0015-backend-selection-and-config]] §The selection).
3. **One dev server per project, held by a lock.** The lock is a listening socket, so it cannot outlive its owner.
4. **A probe that cannot answer changes nothing.** An `unknown` device answer keeps the serve-only plan; an undecided fingerprint diff keeps the prebuild.

## Decision table

The first row that matches decides. `rule` is the plan's `rule` in `--json`.

| #   | `rule`                       | State                                                                                      | Steps                                                                                                                |
| --- | ---------------------------- | ------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| 1   | `not-expo-app`               | `package.json` declares no `expo` (§Not an Expo app)                                       | none; `target: none`                                                                                                 |
| 2   | `dependencies-not-installed` | `expo` is declared, and a declared package does not resolve (§Dependencies not installed)  | none; `target: none`                                                                                                 |
| 3   | `web`                        | `--web`                                                                                    | `expo start --web`                                                                                                   |
| 4   | `bare-fresh`                 | a checked-in `ios/` or `android/`; the fingerprint matches the recorded build              | `expo start --dev-client`                                                                                            |
| 5   | `bare-install`               | as 4, and the device answered `missing`                                                    | `expo run:<platform> --no-bundler`, then `expo start --dev-client`                                                   |
| 6   | `bare-stale`                 | a checked-in native directory; the fingerprint does not match                              | build, then `expo start --dev-client`; one serving `expo run:<platform>` without `expo-dev-client`; or the EAS route |
| 7   | `dev-client-fresh`           | CNG with `expo-dev-client`; the fingerprint matches                                        | `expo start --dev-client`                                                                                            |
| 8   | `dev-client-install`         | as 7, and the device answered `missing`                                                    | `expo run:<platform> --no-bundler`, then `expo start --dev-client`                                                   |
| 9   | `dev-client-stale`           | as 7, the fingerprint moved, and a source `prebuild` writes from moved, or nobody can tell | prebuild, build, then `expo start --dev-client`                                                                      |
| 10  | `dev-client-rebuild`         | as 7, the fingerprint moved, and nothing `prebuild` writes from moved                      | build, then `expo start --dev-client`; no prebuild                                                                   |
| 11  | `expo-go`                    | no `expo-dev-client`; Expo Go compatible; the run target is not `dev-build`                | `expo start --go`                                                                                                    |
| 12  | `needs-dev-client`           | everything else                                                                            | `expo install expo-dev-client`, prebuild, build, `expo start --dev-client`                                           |

On an EAS device, a stale row whose fingerprint EAS already has a finished simulator build for plans `*-fresh` instead, and the session installs that build ([[0027-everything-on-eas]] §Reuse). "Build" on the local route is `expo run:<platform> --no-bundler`: it builds, installs and launches a development build and exits, and `expo start --dev-client` serves it. An app without `expo-dev-client` cannot be moved to another server after launch, so it keeps one `expo run:<platform>` step that builds and serves on the port `dev` gives it (Risk 9); the EAS route is `eas build` then `expo start --dev-client`, with no prebuild, and with `eas build:configure` first when the project has no `eas.json` and the device is not on EAS ([[0015-backend-selection-and-config]]).

"Checked-in" means present and not gitignored: `expo prebuild` writes `ios/` and `android/` that the template `.gitignore` covers, and those are still CNG. Freshness is the probe's fingerprint against `.expo/agent-cli-last-build.json`, per platform. A build is recorded when the app reaches the device: when a `--no-bundler` build step ends, before the dev server starts (e2e `dev-detach-record-test.ts`), and on the `› Installing` line of `@expo/cli` when a step fails after it. A `--no-bundler` step whose launch fails after the install does not stop the run, because the dev server's open replaces the launch. The one serving step of an app without `expo-dev-client` is recorded when it ends (Risk 9). The recorded hash is the probe's hash from before the build. An unrecorded project is stale, so the table over-plans a build at worst.

### A current build is not an installed app

A fingerprint that matches the recorded build proves the build is current. It does not say the device has it: the simulator may have been wiped, or EAS made the build. So rows 5 and 8 ask the device. The install step is `expo run:<platform> --no-bundler`, the command `smoke` installs a development build with; the Expo CLI owns "compile what is missing, install, launch" ([[0001-agentic-cli-on-expo-cli]] constraint 4). `--no-bundler` because the dev server is the next step.

The answer is `present`, `missing` or `unknown`. **Only `missing` moves a plan.** `unknown` is what a machine with no bound device answers, and a config with no app id, a platform tool that would not run, and an 8 s deadline that expired; all of them plan what the table planned without the question. A device this run just created or spawned is `missing` without asking. `AGENT_CLI_NO_DEVICE` answers `unknown` without spawning. A false `missing` costs an install; a false `present` leaves a dev server with no app.

The question is asked only where the answer is acted on:

- Only a serving draft: a plan that builds ends in `expo run:*`, which installs what it built. `expo-go`, `web` and the two empty rows have no development build to look for.
- Only a run that opens the app: a typed `--ios` or `--android`, and not `--no-open`. `smoke` spawns `dev --no-open` and installs in its own phase. `status` passes no typed platform, so it never asks.
- Only a local device and a local build backend: a caller who routed builds to EAS did not ask for a local compile. On `missing`, a machine without the platform toolchain keeps the serve-only plan.

The install step is pinned to the bound device with `--device` before the plan is printed. A non-zero exit after output that shows the app reached the device is a warning, not a stopped plan: the launch can fail on the macOS Automation grant that the install does not need. The plan runner treats the `--no-bundler` step as a build step, not a dev-server step.

### A stale build is two questions

"Something moved" and "what moved" are two questions; the hash answers only the first. Row 10 exists for a fingerprint that moved without changing anything `prebuild` writes from, such as an `eas.json` edit or a `package.json` `scripts` entry: a prebuild there writes the same `ios/` again.

The split reuses the change classifier of [[0011-impact-and-freshness]]; it is not a second one. Each change kind says whether it needs a prebuild (`src/impact/classify.ts`): a config plugin, the app config, a native-module change, and an unknown kind do; the native project, build config and build scripts do not. The comparison diffs the `sources` on the recorded build against the probe's, in process, with no second fingerprint run.

- **A module that enters or leaves `node_modules` needs no prebuild.** `prebuild` writes from the template, the app config and the config plugins it applies, and a new dependency is none of them. A package that needs generated code ships a config plugin and is named in the app config, and both move their own sources. `expo run:ios` runs `pod install` when the dependency list moved, and Gradle autolinks at configure time.
- **`expo` itself is the exception.** The installed `expo` selects the prebuild template, so an added or removed `expo` plans a prebuild. A `changed` native module (an SDK upgrade moves every module's contents) also plans one.
- **Undecided means prebuild.** A record with no `sources`, a fingerprint run that returned none, and a hash that moved over an empty diff all keep row 9. Being wrong toward prebuild costs a minute; being wrong the other way builds without the change.

Bare rows never prebuild: their native directories are checked in, and a prebuild would overwrite the change.

## Not an Expo app

A directory whose `package.json` declares no `expo` dependency is not an Expo app. No command may plan work that would change it without saying so first. The guard reads the declaration, not `node_modules`, so a fresh clone is still an Expo app (§Dependencies not installed). `react-native` without `expo` gets the same answer.

| Command                                                 | In a directory that is not an Expo app                                         |
| ------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `dev`, `start`, `smoke`, `navigate`, `deploy`, `doctor` | stop with `NOT_EXPO_APP`, exit 1, before planning or spawning                  |
| `skills:sync` / `:list` / `:show`                       | stop the same way; they read what the installed Expo packages ship             |
| `agents:setup`                                          | offers the confirmed user-home plugin and skills install; skips project phases |
| `status`                                                | reports `project.isExpoApp: false` and a `next` that says so; never refuses    |
| `typecheck`                                             | unchanged: `checked: false`, "no TypeScript", exit 0                           |
| `install`, `new`                                        | unchanged: they are the two ways out of this state                             |
| `dev:stop`, `dev:logs`, `skills:clean`                  | unchanged: they clean up what is here                                          |
| `runtime:*`                                             | unchanged: they need a live dev server, which the rows above deny              |
| `login` / `logout` / `whoami` / `register`              | unchanged: they act on `~/.expo`                                               |

`status` is how a caller finds out it is in the wrong place, so it reports instead of refusing. `doctor` stops, because `passed: 0, failed: 0` reads as a clean bill of health for a repository nothing checked. The stop's `Try:` line is `npx @expo/agent-cli new my-app`, the recovery that changes nothing here; `install expo` stays in the `How:` prose, because it writes into a repository the caller may only have walked past.

## Dependencies not installed

An Expo app with a package in `dependencies` or `devDependencies` that does not resolve from the project root or any directory above it has dependencies that are not installed. With nothing installed, it is a fresh clone or a new worktree: every other row reads `expo-dev-client` and the fingerprint from `node_modules`, and would plan `expo install expo-dev-client` and a native build the project may not need, on `--eas` at EAS cost. With only some missing, it is a merge or a checkout that added a package: the build then fails in the config plugin of that package, and a retry of the same command fails the same way. Both states get the same answer, the bare install (e2e `project-shapes-test.ts`, both app shapes). Only presence is compared: a version that moved is not this state. A `link:` dependency that the package manager installs as a symlink to a folder counts as present, also when that folder has no `package.json` (unit `expoApp-test.ts`).

| Command                                                                              | When the dependencies are not installed                                            |
| ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| `dev` (also `--plan`), `start`, `smoke`, `deploy`, `doctor`, `skills` except `clean` | stop with `DEPENDENCIES_NOT_INSTALLED`, exit 1, after a bad flag, before any spawn |
| `status`                                                                             | reports; `next` and the one follow-up are the bare install                         |
| `install` with no arguments                                                          | installs the lockfile ([[0010-agent-conventions]] §Forwarded codes)                |
| every other `install`                                                                | stops with `DEPENDENCIES_NOT_INSTALLED`                                            |

A bad flag is named first, because it is wrong on any machine. `navigate` needs a running dev server, and its own stop says there is none. `skills:clean` and `dev:stop` run in this state. The `Try:` line of each stop, and the `next` of `status`, is `npx @expo/agent-cli install`. The `status` project line says `dependencies not installed`, and `next.rule` is `dependencies-not-installed` with no steps and no build location. A directory that is not an Expo app reports `dependenciesInstalled: null`.

## Plan contract

`dev` emits the plan first as a structured event (steps, reasons, time classes), then runs it and streams JSONL progress. `--plan` stops after the plan, so a driving agent can present it ([[0008-guardrails]]). Every other run proceeds, build steps included; the steps never change between the print and the run.

A step's `reason` describes the step, not the goal: it is what a driving agent reads before it acts. The plan takes `requestedPlatform` (the flag the caller typed) apart from `platform` (always resolved). Native platform flags never appear in a step's argv and never reach `expo start`: `dev` opens the app itself ([[0026-dev-owns-the-open]]). With a typed flag the reason says the app is opened on that device; without one it says nothing opens and names `@expo/agent-cli navigate /`. The plan's `reasons` are written per rule, because the honest sentence depends on what the plan does with the platform. A follow-up that opens the app names `navigate /` first.

## Sub-features

**Expo Go compatibility.** "Can this run in Expo Go?", with reasons. Native modules are compared with a vendored autolink dump of `apps/expo-go` per SDK major (`src/project/expoGoNativeModules.json`). An SDK with no dump falls back to the project's `expo/bundledNativeModules.json`, so a new Expo release does not wait on this CLI; on SDK 57 and newer the fallback also accepts `@expo/log-box` and `expo-modules-jsi`, two internal runtime modules the catalog omits. A captured dump always decides membership. Config plugins use the catalog, optimistically for `expo-build-properties`. `custom-native-code` is a checked-in native directory; packages under `./modules` are `unbundled-native-module`. Recapture with `scripts/capture-expo-go-modules.mjs --expo <expo/expo>`.

**Post-install impact.** After `npx expo install <pkg>`, a JS-only package keeps the dev server; a config plugin or native module under CNG needs a prebuild and a new development build; checked-in native directories need a pod install or Gradle sync (`src/project/impact.ts`). The working-tree change classifier is [[0011-impact-and-freshness]].

## Status

`@expo/agent-cli status` is a `git status` for the project: one fast, read-only command that answers "where is this project now, and what happens next". Text sections by default; `--json` for the machine shape, with the raw probe under `probe`. It exits 0, because it reports and does not judge; argument errors exit 1, and `--assert` turns it into a gate ([[0011-impact-and-freshness]]). It starts nothing. Its device reads share one deadline (§Reported by status), and its dev-server probes and EAS calls have their own. The probe's fingerprint run and the `expo config` of the OTA verdict have none (§Risks).

| Section    | Says                                                                                                                                                                               |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Project    | name or slug, SDK version, CNG or bare, dev-client and web dependencies, `isExpoApp`, `dependenciesInstalled`                                                                      |
| Expo Go    | compatible or not, with a reason count; the reasons are in `probe`                                                                                                                 |
| Freshness  | the fingerprint against the recorded build per platform (`fresh`, `stale`, `unknown`), the impact class of what changed since, and the OTA verdict ([[0011-impact-and-freshness]]) |
| EAS build  | whether EAS has a finished build of this fingerprint per platform (`found`, `none`, `unknown`); a project not linked to EAS is never asked ([[0011-impact-and-freshness]])         |
| Installed  | §Reported by status                                                                                                                                                                |
| Auth       | the EAS login, per `eas whoami`                                                                                                                                                    |
| Dev server | running or not, the connected apps, and `hostType` and `tunnelUrl` in `--json`; the text names a tunnel only                                                                       |
| Skills     | whether the agent selection is cached, and linked against discovered skills; hidden from the text when there is nothing to say, always in `--json`                                 |
| Device     | the bound simulator or an attached device: `present`, `absent` or `unknown`; `unknown` is never rounded down to "none"                                                             |
| Next       | one line: what to run now                                                                                                                                                          |

**Next.** The first row that matches decides. `next` never repeats a follow-up.

| #   | State                                                                                  | `next`                                                                                                            |
| --- | -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| 1   | not an Expo app, or the dependencies are not installed                                 | `new my-app`, or the bare `install`                                                                               |
| 2   | this project's lock names a run, and no dev server of it answers                       | the Next command of that phase (§Dev-server lock)                                                                 |
| 3   | the dev server's owner ended (below), and this worktree has a `started` cloud binding  | `dev:stop --eas`                                                                                                  |
| 4a  | a usable dev server answers; an EAS session is on record; no local device is `present` | `smoke --<platform> --eas` with an app connected, else `navigate / --<platform> --eas`                            |
| 4b  | a usable dev server answers; an app is connected                                       | `smoke`                                                                                                           |
| 4c  | a usable dev server answers; no app is connected; the local device is `absent`         | the one URL that opens the app on a device elsewhere, or `navigate / --print-url` when no single URL can be named |
| 4d  | a usable dev server answers; no app is connected                                       | `navigate /`                                                                                                      |
| 5   | no usable dev server                                                                   | `dev`, with the smart-start rule that would fire                                                                  |

A usable dev server is one that runs and does not answer for another project. A device probe that could not run (`unknown`) never turns `navigate /` into a URL. Two device states then replace rows ([[0035-one-device-per-worktree]] §Lifecycle output). An expired lease on this worktree's EAS session replaces rows 4 and 5 with `dev --<platform> --eas --detach --wait-ready`. A worktree with no live binding and no cloud binding replaces rows 4c, 4d and 5 with the `dev` that binds a device, after `dev:stop` when a running server must restart; this needs a host that can bind the platform. Beside this project's own EAS dev server for the platform it also replaces row 4b, on any host, and the command adds no `--port`. A plan that must build beside this project's own serving dev server replaces rows 4b to 4d with `dev:stop && dev --<platform>` (§A native change beside a running dev server).

**A run with no server yet.** While this project's lock names a run and no dev server of it answers, the dev-server row says what the run does (`planning`, `building`, `starting`, `finishing`) and its pid, and `--json` has the same facts in `devServer.run`. `starting` is a `serving` lock whose server gives no answer for this project: it is not up yet, or it is busy. A second `dev` uses the same rule. The next command is `status`, and it is `dev:logs` only for a run that plans or builds and writes that log: a run in a terminal writes none. Tests: `dev-detach-outcome-test.ts` ("status names the run until its dev server answers").

**A server with no owner.** When `status` finds the untracked dev server a killed run left (§Daemonization; `status` only reads), the dev-server line says its CLI process ended (`ownerEnded: true`). With no lock, `status` takes the tunnel from the server's manifest, not from the captured log. When the log names a tunnel the manifest does not, the line says `tunnel unknown`, `tunnelUrl` is null, and no open link is built.

## Discovery ladder

Every command that needs the dev server finds it by one ladder. Every step probes; none trusts. The result names its step as `source`.

| #   | Step                                           | `source`  | Proves                                                       |
| --- | ---------------------------------------------- | --------- | ------------------------------------------------------------ |
| 0   | An explicit `--dev-server-url` or `--port`     | `flag`    | the caller named it; nothing else is tried                   |
| 1   | The project's dev-server lock                  | `lock`    | an `@expo/agent-cli` wrapper is alive, and its URL answered  |
| 2   | The port `.expo/dev/logs/start.log` last named | `log`     | this project started a server there once, and it answers now |
| 3   | 8081                                           | `default` | Metro's default answered                                     |
| 4   | 8082-8085, in parallel                         | `scan`    | a Metro answered; not that it is this project's              |

- Steps 1 to 4 read the project root that `/status` names, by the rule in §A busy port. A server of another project is skipped; a lock whose port another project answers is a miss, and the ladder goes on.
- A `/status` that does not answer within 3 s proves nothing and is not accepted; a socket error gets one retry.
- The lock proves a live server of this project, so the probe of its URL gets the same 3 s. The port steps probe with 800 ms by default.
- The scan prefers a server with listed debugger targets, then port order. A server with no targets is still a running server.
- No step is skipped for speed: an `expo start` run by hand holds no lock, and a cleaned `.expo` names no port. `default` is also the source when nothing answered, because the error still needs a URL.
- An explicit URL gets no timeout of its own, because a tunnel may be slow; the caller's signal stops it.
- Every probe timer is cleared, so a finished command exits at once.

`status` is a report with a deadline: 1.5 s per request and 3 s for the ladder. At the deadline it keeps the best server accepted so far, cancels the rest, and accepts nothing later. When the last `dev` request recorded a port, `status` asks the lock or that port directly and reports `lock` or `last-request`. `dev:stop` reads the lock and never enters the ladder.

## Dev-server lock

`@expo/agent-cli start` holds the project's lock while its dev server runs. A `dev` run holds one lock from its start until the run ends. A run with an EAS open lets go earlier: at Metro's exit when the open has returned, or when the open returns after Metro exited. A run whose plan serves nothing lets go of the lock after it planned. Before its first step a run plans, and the lock says so (§Dev-server lock, a run that plans).

The lock is a listening socket, not a file. A file outlives its process; a socket answers only while its owner lives.

**Address.** A pure function of the project root: `<projectRoot>/.expo/agent-cli-dev-server.sock` on posix, `\\.\pipe\agent-cli-dev-server-<sha1(lowercase(realpath(projectRoot)))[0:16]>` on Windows. Symlinks are resolved and the path is lowercased before the hash, so one directory has one address. A posix path longer than 100 characters (the kernels cap `sun_path` at 104 or 108) moves to the same digest name under the temporary directory.

**Protocol.** On each connection the server writes one JSON line and ends it. The line answers from the first moment of a `dev` run to its end, so a command that waits for the run reads what the run does and guesses nothing.

| Field                                      | Says                                                                                                                                                      |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `phase`, `pid`, `startedAt`, `projectRoot` | what the run does now (below), and which run it is                                                                                                        |
| `url`, `port`, `portReported`              | where the dev server listens, and whether Metro reported that port. `url` and `port` are null while the run plans                                         |
| `namedPort`, `planningStep`                | while the run plans: the port that the caller named, and whether the run reads the `project` or gets its `device` ready                                   |
| `plan`, `step`                             | the plan, and while the run builds, its current step: `name`, one-based `index`, `total`. The runner knows when a step starts; a log tail does not        |
| `easPlatform`, `localOpenPlatform`         | the platform of the EAS session, or of the local device, that the run opens its app on, or null. Only a run with the second can be followed locally       |
| `easOpenFinished`                          | the EAS open returned, bound or failed. Never true with `finishing`                                                                                       |
| `app`                                      | null, or the platform, how the run got its device (`created`, `reused`, `spawned`, `explicit`), and how its open of the app ended (opened, or the reason) |

A reader waits up to 2 s and reads the first line. A refused connection, a timeout, or a connection that ends with no line is "no dev server".

Two versions of this CLI can meet on one lock. An older reader needs a port, so it reads a run that plans as "no dev server", as it did when that run answered nothing. A line from an older writer reads `easPlatform` and `localOpenPlatform` as null, `easOpenFinished` and `portReported` as false, `app` as null, and `phase` as `serving`. Test: `lock-test.ts`.

**Phase.** The lock says what its run does now, so a reader does not infer it. A reader adds one name, `starting`, which is never on the wire.

| `phase`     | The run                                                                                                                                            | `url` and `port`                      | Next command                                                                         |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- | ------------------------------------------------------------------------------------ |
| `planning`  | reads the project, makes its plan and gets its device ready                                                                                        | null                                  | `dev:logs`                                                                           |
| `building`  | runs a step before its dev-server step (`eas build`, an install, a prebuild), or an `expo run:*` step whose `/status` has not answered             | the planned port; nothing listens yet | `dev:logs`                                                                           |
| `serving`   | runs its dev-server step: `expo start` from its spawn, `expo run:*` once `/status` answers for this project                                        | the dev server                        | `smoke --<platform>`, or the restart of §A native change beside a running dev server |
| `starting`  | the lock says `serving`, and `/status` does not answer for this project yet: Metro is not up or is busy, or another project's Metro holds the port | the dev server's port                 | `status`                                                                             |
| `finishing` | its dev-server step exited, and its EAS open has not returned                                                                                      | the last port; nothing listens        | `dev:stop --eas`                                                                     |

`start` always answers `serving`. `startedAt` is the start of the run, or the spawn of the step that holds the lock, renewed at a port retry. The `DEV_SERVER_RUNNING` refusal (§A busy port) carries this phase as `error.data.phase`, never `planning`, and names the Next command in its How; `devServerPort.phase` under `--plan` carries it too. `status` names the Next command for each phase but `serving` (§Status). A run in a terminal has no log, so beside it `planning` and `building` name `status` in place of `dev:logs`.

**Transitions.** One writer changes the lock, and one pure table decides each change. The run's state is its phase, `unlocked` (no lock: before the take, when the take failed, or when the plan serves nothing), or `released`. Each state but `released` comes with the run's EAS open (`none`, `running`, `returned`). A cell names the state after the event. The run holds the address in `planning`, `building`, `serving` and `finishing`.

| state \ event      | plan started   | plan serves nothing | published(p) | foreign port       | Metro reports a port | `/status` answers | EAS open starts   | EAS open returns   | Metro exits        | run ends  |
| ------------------ | -------------- | ------------------- | ------------ | ------------------ | -------------------- | ----------------- | ----------------- | ------------------ | ------------------ | --------- |
| unlocked, none     | planning, none | unchanged           | p, none      | unchanged          | unchanged            | unchanged         | unlocked, running | illegal            | unchanged          | released  |
| unlocked, running  | illegal        | unchanged           | p, running   | unchanged          | unchanged            | unchanged         | illegal           | unlocked, returned | unchanged          | released  |
| unlocked, returned | illegal        | unchanged           | p, returned  | unchanged          | unchanged            | unchanged         | illegal           | illegal            | unchanged          | released  |
| planning, none     | illegal        | unlocked, none      | p, none      | unchanged          | unchanged            | unchanged         | planning, running | illegal            | unchanged          | released  |
| planning, running  | illegal        | unlocked, running   | p, running   | unchanged          | unchanged            | unchanged         | illegal           | planning, returned | unchanged          | released  |
| planning, returned | illegal        | unlocked, returned  | p, returned  | unchanged          | unchanged            | unchanged         | illegal           | illegal            | unchanged          | released  |
| building, none     | illegal        | illegal             | p, none      | planning, none     | new port             | serving, none     | building, running | illegal            | unchanged          | released  |
| building, running  | illegal        | illegal             | p, running   | planning, running  | new port             | serving, running  | illegal           | building, returned | finishing, running | released  |
| building, returned | illegal        | illegal             | p, returned  | planning, returned | new port             | serving, returned | illegal           | illegal            | released           | released  |
| serving, none      | illegal        | illegal             | p, none      | planning, none     | new port             | unchanged         | serving, running  | illegal            | unchanged          | released  |
| serving, running   | illegal        | illegal             | p, running   | planning, running  | new port             | unchanged         | illegal           | serving, returned  | finishing, running | released  |
| serving, returned  | illegal        | illegal             | p, returned  | planning, returned | new port             | unchanged         | illegal           | illegal            | released           | released  |
| finishing, running | illegal        | illegal             | illegal      | illegal            | new port             | unchanged         | illegal           | released           | illegal            | released  |
| released           | illegal        | unchanged           | illegal      | unchanged          | unchanged            | unchanged         | unchanged         | unchanged          | unchanged          | unchanged |

`plan started` is the take at the start of a `dev` run, with no port to name. `published` is the take before a build step, a dev-server spawn, or a busy-port retry; a run that plans already holds the address, so it takes nothing twice. When Metro exits with no EAS open, the lock keeps its phase, because a busy-port retry may follow on the same lock. A run makes no busy-port retry after any open starts, local or on EAS. A run whose only port is another project's dev server goes back to `planning`: it still runs, and `dev:stop` still finds it. An illegal pair changes nothing and emits `cli:dev_lock_illegal_transition`, and never fails a run. Test: `runState-test.ts`, one case for each cell.

**Readers.**

| Reader                                              | `planning`                                                                                                                | `building`                                                                                                                                                                                                                               | `serving`                                                            | `finishing`                                                                                    |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `dev:stop`                                          | signals the pid, and reports `port: null`. With `--port`, only when the run has that `namedPort`                          | signals the pid; the run stops before its next step                                                                                                                                                                                      | signals the pid, waits for it and the lock to go, or for `finishing` | no signal; reports the dev server stopped and the pid alive; its follow-up is `dev:stop --eas` |
| `dev --detach` parent, and an EAS or `smoke` re-run | its own child: waits. Another run: waits until that run names its dev server or ends, then decides as in the next columns | reports the run at once, `phase: "building"`; with `--wait-ready` waits, and at the deadline exits 22 `DEV_DETACH_STILL_BUILDING`. A local `--wait-ready` re-run for the same platform follows it; others stop with `DEV_SERVER_RUNNING` | §Daemonization                                                       | refuses: the run still binds a session                                                         |
| foreground `dev`                                    | waits, as the row above                                                                                                   | stops with `DEV_SERVER_RUNNING`, worded for the phase                                                                                                                                                                                    | same                                                                 | same                                                                                           |
| `status`, `dev:logs`                                | name the run, its pid and its step. `status` shows the phase and the pid in its dev-server row, and names `dev:logs`      | name the run, its pid and its step                                                                                                                                                                                                       | name the dev server                                                  | name the run                                                                                   |

**Acquisition and release.** On posix, `EADDRINUSE` is a live owner or an orphaned socket file; only a connection tells them apart, and an orphan is unlinked before the next listen. One take at a time replaces an orphan, under a guard directory beside the socket; without it, two takes at the same moment each unlink "the orphan" and both hold a lock. A bind that loses a simultaneous bind can get `EEXIST` (macOS); that is a live owner too. On Windows a pipe dies with its process, so `EADDRINUSE` is a live owner. The run releases the lock when it ends and on process exit.

**A take that fails.** A `dev` run takes the lock at its start. The two failures have two answers.

| The take ends with                                          | `dev`                                                                                          | `start`                             |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------- | ----------------------------------- |
| `in-use`: another live process holds the address            | stops before that step with `DEV_SERVER_RUNNING`, worded for the holder's phase (§A busy port) | goes on; a second server is allowed |
| `error`: the address cannot be bound (a path, a permission) | warns once and goes on with no lock                                                            | the same                            |

Each emits `cli:dev_lock_skipped` with its reason. An address that cannot be bound has no other holder, so no second run hides behind it; stopping there was rejected, because `dev` would not work on a host that cannot bind the socket.

A `--detach` child is the exception to both rows. It never runs without the lock, because nothing would show it or stop it: on `error` it ends with `DEV_LOCK_FAILED`, and on `in-use` it ends at once and its parent reads the lock again and decides. `src/dev/__tests__/takeRunLock-test.ts` holds these rules.

**A run that plans.** A `dev` run takes the lock at its start, before it probes the project or gets its device. So one run at a time does these things, and `dev:stop`, `status` and a `--detach` parent see the run from its first moment.

A second `dev` run waits beside it: the first run has no port yet, so there is nothing to follow or to refuse. The run that waits says so on stderr, with the pid and `dev:stop`. It asks again every 250 ms.

| The run that plans      | The run that waits                                                                                                                          |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| names its dev server    | stops on it with `DEV_SERVER_RUNNING`; a `--detach` parent and `smoke` follow it where §Daemonization says so                               |
| ends with no dev server | takes the lock and goes on                                                                                                                  |
| still plans             | waits with no clock in the foreground. A `--detach` parent ends at its build budget or `--timeout` with exit 22 `DEV_DETACH_STILL_PLANNING` |
| answers nothing at all  | ends with `DEV_LOCK_HELD`, exit 20, after `AGENT_CLI_DETACH_TIMEOUT_MS` (2 minutes) of silence: the holder is an older version, or it hangs |

The run lets go of the address when its plan serves nothing, and when it ends. `dev --plan` takes nothing. `start` goes on beside a run that plans, because a second server is allowed.

Rejected: a take at the start that answers `building` with a guessed port. A `--detach` parent reports a `building` run at once, so a plan that only serves would be reported before its port is known. Rejected: a file with the state of the run. A file outlives its process, and the lock does not. Rejected: a stop at once with `DEV_LOCK_HELD`, because a holder that is then refused would have stopped a run that could start. Tests: `dev-lock-race-test.ts`, `dev-detach-outcome-test.ts` ("dev:stop finds and stops").

**Which port the lock names.** With `--port` in the arguments, the lock names that port at the spawn: `dev` passes `--port` on every serving step, and the Expo CLI binds it or exits. With none, it names the port the dev server reports, else 8081. The report is Metro's `metro:instantiate` event in this process's `2g` event log (its session, or its `LOG_EVENTS` file); a later report updates the lock and sets `portReported`. A log this process cannot read back (a file descriptor, or a `2g` parent over IPC) gives no report, and the lock keeps its port after the watch's 20 s. A port whose `/status` names another project root is never published (`cli:dev_lock_skipped`, reason `foreign-port`), and the lock of a `dev` run goes back to `planning` in that case.

The lock proves the wrapper is alive; only an HTTP probe of its URL proves the dev server is. A dev server started with `expo start` directly holds no lock, so discovery still needs the log and the scan (§Discovery ladder).

## Daemonization

`@expo/agent-cli dev --detach [--wait-ready]` starts the run in a process of its own and gives the terminal back. `dev:logs` reads what it printed.

**The child is this CLI, not `expo start`.** The wrapper takes the lock; a detached server with no lock is a process nothing can find, wait on, or stop. `--detach`, `--wait-ready` and `--json` are stripped from the child's command line. The child gets no `2g` IPC variables, because it outlives the parent; it writes to the parent's `LOG_EVENTS` file when there is one, and opens its own `2g` session otherwise.

**The parent reads the lock, and guesses nothing.** The lock of the child says what the run does, so the parent has a short clock only for a dev server that serves and does not answer.

| The child's lock says | The parent waits                                                                                                                                                |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| nothing yet           | until the child takes the lock or ends. `dev:stop` cannot find the child before that, so the parent does not leave it                                           |
| `planning`            | 30 min from the first such answer                                                                                                                               |
| `building`            | 30 min from the first such answer, the size of a cold native build (`AGENT_CLI_DETACH_BUILD_TIMEOUT_MS` overrides it)                                           |
| `serving`             | with `--wait-ready`, 120 s from the last `planning` or `building` answer, until `/status` answers for this project (`AGENT_CLI_DETACH_TIMEOUT_MS` overrides it) |

A port change moves the wait to the new URL within the same budget, and another project's answer never ends it. Without `--wait-ready`, `ready` is `null`. Tests: `detachAsync-test.ts` ("the wait for the dev server").

**An explicit wait budget.** `dev --detach --wait-ready --timeout 20m` gives all the waits of the command one deadline. The time starts when the command, with its options and the project config read, looks for a running dev server. A build, the bundler, the tunnel, the EAS session binding and the app share it, so a long build leaves less time for the app. The tunnel wait keeps its own 20 s limit. Without the flag, each wait keeps its own budget. With the flag, the child that it starts waits at least that long for another worktree's build. A wait that ends stops nothing: the detached run goes on, and `dev:logs` and `dev:stop` reach it once its lock names it. A re-run follows it while it plans or builds, and with `--eas` also while it serves. Tests: `dev-detach-test.ts` ("still building at its deadline"), `detachAsync-test.ts` ("ends at --timeout on a run that is still …").

The budget ends waits, not a start. The command never returns while it has started something that `dev:stop` cannot find. So it can return after its deadline in one case, and it says so on stderr: a re-run beside a serving Metro starts an EAS session itself. It finishes that open, binds the session, and then reads the app for at most 2 s, because a busy Metro does not answer at once.

The rejected option is a background process that finishes the session start after the command returns at its deadline. That gives the session a second owner, and `dev:stop --eas` and the next start would then need to find a session that has no binding yet. Test: `dev-eas-test.ts` ("a timed EAS start ends at its deadline while its run plans", "a timed EAS re-run waits out its session start").

**The wait shows what the run does.** A wait can last a whole native build. So a printing run names the absolute path of the log on stderr before it waits, with `dev:logs` as the way to read it. Then it prints the plan when the lock has it, one line for each new phase or step, and one line each 60 s. The lines come from the lock, so a command that follows a run prints the same lines. A new run names its own log. A follower names the log of the run it follows, when line 1 of that log names the run's pid; a foreground run writes no log, so the follower names none. A `smoke` start that builds names the log by the same rules, and prints no report. Stdout and `--json` do not change. Tests: `dev-detach-test.ts` ("names its log and its plan while it waits", "names the log of a detached build it follows", "names no log beside a foreground build"), `smoke-test.ts` ("says it is building").

**Ready includes the app.** With `--wait-ready`, a run that opens an app waits once more, after the bundler and, with `--eas`, after the session binding. The wait ends when the app of the run's scope is attached and its runtime does not answer that no bundle ran ([[0005-runtime-loop-tools]] §A loaded app). The scope is the scope that a runtime command with the run's flags reads: with `--eas`, this worktree's EAS session of the platform; else its local binding of the platform. The wait and the `navigate` attach wait are one poll loop. An EAS re-run of a development build opens the launcher URL again, which reloads an app that is already attached. The reloaded app can keep the debugger target id of the old one, so that wait counts a target that the dev server listed before the open only after a settle window of 10 s; a new target counts at once. An Expo Go re-run sends its route link, which keeps the loaded app, so its target counts. Its budget is 120 s from the end of the earlier waits (`AGENT_CLI_DEV_APP_WAIT_MS` overrides it), so a first bundle compile fits in it.

A run opens an app when its platform is iOS or Android, it has no `--no-open`, and it has an EAS session or a local device bound to this worktree. Every other run has no app wait: `--no-open`, `--web`, devices off (`AGENT_CLI_NO_DEVICE=1`), a host with no device, and the reuse of `smoke`. For such a run `ready` means the bundler (and the session), and `app` is `null`. An EAS re-run that opens the app on a running server waits the same way. A failed wait keeps the dev server running. The lock says how the run's open of the app ended. After a failed open the wait goes on for 10 s only, because a device that refuses an open can still start the app ([[0026-dev-owns-the-open]] §A failed open).

**A bundle that does not compile.** A `--wait-ready` run that opens an app, or the web page, asks the dev server for the bundle before that wait. When the bundle does not compile, the command asks again after 5 s, because a tool that runs beside the start can write a file late. Then it ends with `DEV_BUNDLE_FAILED` and the error of the bundler: nothing can load that bundle. A false failure of a good run costs more than these 5 s. An app has a wait of its own after this check. A web page has none, so a web bundle that is not ready in time ends the command with `DEV_DETACH_NOT_READY`, exit 22. `--no-open` has no such check: `smoke --web` starts its server with that flag, and its browser checks the route that was asked. Tests: `dev-detach-outcome-test.ts`, `waitForDevApp-test.ts`, `smoke-web-test.ts`.

**An app wait that fails.** The How of `DEV_DETACH_APP_NOT_ATTACHED` and `APP_NOT_LOADED` names `navigate / --<platform>` (with `--eas` on an EAS run), which opens the app and waits for it and does not stop the running server. The message also names `dev:logs`. `--json` has `app`: `{ attached, loaded, waitedMs }`, or `null` for a run with no app wait. The text report has the line `App attached · loaded`, or `App attached · load unknown` when the runtime could not be asked.

**Errors after attach.** A wait that accepts an app reads a short runtime error window on that same debugger target, including errors the runtime replays from startup. If the app reported errors, `dev --detach --wait-ready` exits 20 with `DEV_APP_REPORTED_ERRORS` and includes an excerpt of the first observed error. The suggested `runtime:errors` command starts a new observation for the run's platform. The runtime command uses the recorded session for an EAS run. The dev server stays running. If the runtime cannot be observed, stderr names the same command so the caller can investigate. An empty window says only that the observer received no error. See `e2e/__tests__/dev-device-test.ts` (“exits 20 for an attached app with a render error”).

**One dev server per project.** A local `dev --detach` beside a live lock stops as a foreground `dev` does (§A busy port). A detached run whose device is on EAS goes on to the running server and opens its session there ([[0035-one-device-per-worktree]] §Preserved sessions), and `smoke`'s bootstrap reuses the running server. Without `--wait-ready`, reuse adds no wait for the app to open. A lock that another run takes after the parent's read is not the child's: the child stops at its take, and the parent reads the lock again and decides as if it started now.

**A run that builds says so.** A detached run never says "the dev server started" while the plan compiles; the lock's `phase` is the one source ([[0021-honest-reports]]). Without `--wait-ready`, the parent reports its child as soon as the lock says `building`: exit 0, `phase: "building"`, the pid and the URL the dev server will take. With `--wait-ready` it waits, and at the deadline, with the child alive and still `building`, it exits 22 `DEV_DETACH_STILL_BUILDING` with the pid, the log file, and the same command as the next step. An EAS or `smoke` re-run beside a `building` lock spawns nothing: it reports that run, or follows it with the same wait and the same 22. A local re-run with `--wait-ready` follows it the same way when the lock says that the run opens its app on a local device of the re-run's platform, and then waits for that app. A follower takes the owner's device. A re-run that names another `--port` stops, before the wait or when a busy-port retry moves the run off that port. So the next step of a 22 follows the run while it builds; once the run serves, a local re-run stops with `DEV_SERVER_RUNNING`. When the re-run would not follow, as for a run with `--no-open`, the 22 names `dev:logs` instead. A local re-run without `--wait-ready`, or for another platform or port, or beside a run with `--no-open`, stops with `DEV_SERVER_RUNNING`, exit 20, and names `dev:logs`.

| `dev --detach` ends with                                                                                                                   | Code                                                     | Exit                        |
| ------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------- | --------------------------- |
| a first start; an EAS or `smoke` reuse; a build without `--wait-ready`                                                                     | none                                                     | 0                           |
| a live lock on a local run, or a `finishing` lock on any run                                                                               | `DEV_SERVER_RUNNING`                                     | 20                          |
| the run ended with an error                                                                                                                | the code of that error                                   | the exit code of that error |
| the run was killed or crashed before its bundler answered this command; the dev server exited while the run finishes its EAS session start | `DEV_DETACH_FAILED`                                      | 1                           |
| the bundler answered this command, and then the run was killed, crashed or stopped answering; a followed dev server was killed             | `DEV_DETACH_DIED`, `DEV_DETACH_NOT_ANSWERING`            | 20                          |
| the wait ended while the run plans or builds                                                                                               | `DEV_DETACH_STILL_PLANNING`, `DEV_DETACH_STILL_BUILDING` | 22                          |
| `--wait-ready` gave up on a serving dev server, which still runs                                                                           | `DEV_DETACH_NOT_READY`                                   | 1; 22 with `--timeout`      |
| `--wait-ready` gave up on a web bundle that still compiles; the dev server still runs                                                      | `DEV_DETACH_NOT_READY`                                   | 22                          |
| the bundle of the app or the web page does not compile; the dev server still runs                                                          | `DEV_BUNDLE_FAILED`                                      | 20                          |
| the run's open of the app, or the open of an EAS re-run, failed; the dev server still runs                                                 | `DEV_APP_NOT_OPENED`                                     | 20                          |
| the directory of the log cannot be written, so nothing started                                                                             | `DEV_LOGS_UNWRITABLE`                                    | 7                           |
| `--wait-ready --eas` ended before the session is bound                                                                                     | `DEV_DETACH_SESSION_PENDING`                             | 22                          |
| `--wait-ready` ended with no app of the run's scope attached; the dev server still runs                                                    | `DEV_DETACH_APP_NOT_ATTACHED`                            | 22                          |
| `--wait-ready` ended with the app attached and no bundle run in it; the dev server still runs                                              | `APP_NOT_LOADED`                                         | 22                          |

**The error of the run is the answer.** A process that ended answers nothing on its lock. So a run that ends with an error leaves that error beside its log, as the object that `--json` prints, and each command that waited for the run ends with it: the same code, exit code, message, `needsHuman`, `data` and next step. The order of the exit and the read does not matter, and the parent and a follower say the same. The parent adds the path of the log, and for a run with an EAS session the command that ends the session.

- A run that was killed or crashed leaves no error. Then the last answer of the lock says what the run did: a build ended, a start ended, or a dev server that was up is gone. An `expo start` step says `serving` at its spawn, so `serving` alone proves no bundler.
- A run that a signal stopped during a step gives its `DEV_INTERRUPTED`, and the command that waited exits `1`. Only the process that got the signal exits `128` plus the signal number (`dev-eas-test.ts`, "a plain dev:stop stops it").
- The next step of a start that failed is the caller's own command in the foreground, with its flags: a flag that is dropped can hide the failure.
- The file names the pid and the time of its run, so an error of an older process with that pid is never read. The next `--detach` start removes a file that is a day old.

Rejected: a parent that reads the words of the child's log. Build output can hold the same words. Rejected: one code for "it never came up" and "it came up and went away", because they have different next steps. Tests: `detachAsync-test.ts` ("a run that ends"), `dev-detach-outcome-test.ts`, `dev-detach-test.ts` ("ends with the error of the run"), `dev-eas-test.ts` ("gives a command that follows a build the error of the run"), `smoke-web-test.ts` ("exits … ms after its start").

The How of `DEV_DETACH_STILL_BUILDING` and `DEV_DETACH_SESSION_PENDING` names the same command again, with no `--port` the caller did not type: an EAS re-run finds the run through its log and the lock.

**Stopping.** A run and its dev server end together, with each child that the run waits for. The device stays ([[0035-one-device-per-worktree]]). A run stops on SIGINT, SIGTERM, SIGHUP (its terminal closed) and SIGQUIT, and it stops itself with SIGTERM when its project directory no longer exists: it looks each 5 s, and no late write of the run brings the directory back. The running step gets the signal, no later step starts, and the run exits with 128 plus the number of the signal, or 0 when its dev server served. So a plain `dev:stop` stops a `building` run and no dev server starts after it. `nohup` does not keep a run, because Node resets a signal that its parent ignored; `--detach` does. A SIGKILL ends only the CLI process, and `dev:stop` finds the server that it leaves. Tests: `dev-run-end-test.ts`, `dev-test.ts`. An `eas build` already submitted keeps running on EAS; `eas build:cancel` ends it.

**The log.** One file per project, `.expo/dev/logs/dev-detached.log`: the log of the last run that took the project's lock. A run in a terminal has no log, so the project's log goes when a foreground `dev` ends its plan and goes on, or when a `start` takes the lock. A foreground `dev` that is refused, and a `start` beside a live server, leave the log. No reader compares times to find out whose log it is. A `--detach` child writes a log of its own beside it, `dev-detached.<pid of its parent>.log`, at one path for its whole life. Once its run holds the lock's address (§Dev-server lock, a run that plans), the run makes the project's log a second name of that file, a hard link; the file does not move. So two starts in one instant never write one file, and a run that waits for another run, or stops on it, leaves that run's log as it is.

A run that waited can make the project's log its own the moment that a failed child ends. So the report of a child that ended names the own log, and that log stays for the reader. While the child lives, a report names the project's log, and the second name goes when the parent ends. A child that stopped on another run leaves no log.

The next `--detach` start removes an own log that is a day old: it is from a parent that was killed, or from a report that named it. Where the file system makes no hard link, the project has no log, and the parent still reads the own log. `dev-logs-test.ts`, `dev-lock-race-test.ts`, `detach-test.ts` and `detachAsync-test.ts` hold these rules.

Line 1 is `Detached dev run, pid <n>.`; only line 1 is read for the pid, so later output cannot fake it. `dev:logs` has no `--follow`, because a tail that never returns is what `--detach` avoids. It prints the last 100 lines by default, ANSI stripped, fenced as untrusted ([[0008-guardrails]]). It exits 1 `NO_DEV_LOG` when the project has no log, and names the terminal of the run as the place to read.

`dev:logs` reports a live run in `devRun` while it prepares, builds or finishes an EAS session start. The step comes from the live lock even with `--tail 1`. Only a serving run supplies `devServer`. A local build that opens its app offers a same-platform `dev --local --detach --wait-ready` to follow it. A stopped run can supply a platform preference for the next start, never proof of liveness. Tests: `dev-lock-race-test.ts` (two detached starts), `dev-logs-test.ts` (current detached build step), and `dev-detach-test.ts` (following a building run).

**A killed run leaves an untracked dev server.** `SIGKILL` on the run leaves its Metro with no lock. Beside the lock, the holder keeps a run record, `.expo/agent-cli-dev-run.json` (its pid, the port, and the pid listening there). It is written once the dev server reported its port and removed with the lock, or by the `dev:stop` that stops the run through its lock (a Windows stop ends the holder without its cleanup). So it outlives its run only when the run died without cleanup. A dev server is untracked when four things hold: no lock answers, the record's run pid is gone (a zombie counts as gone), the only process listening on the record's port is the one the record names, and its `/status` names this project's root. A pid names one process; a port can be taken again. So a server a person started is never untracked, even on a dead run's port. A run killed before its dev server reported left no record. Reading the record changes nothing; `dev:stop` and a `dev` run (not `--plan`, not `status`) remove a record whose port answers for another process, another project, or not at all. A record whose listener pid still listens is kept, and so is one whose `/status` timed out.

| Server on the port                        | `dev:stop`                                                                          | `dev`                                                   |
| ----------------------------------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------- |
| a lock answers for it                     | stops it                                                                            | stops on the lock                                       |
| left by a killed run (record + `/status`) | with no `--port` or the record's port: stops it; `untracked: true`, `forced: false` | stops it and takes its port (§A busy port)              |
| any other, this project's root or not     | reports it; `--force` stops it                                                      | moves to the next port; `--port` on it is `PORT_IN_USE` |

There is one record per project. A later run that serves elsewhere without stopping the orphan writes over its record, and that orphan then needs `--force`. One record per port, and refusing to start beside an orphan, were rejected: the case is rare, and losing the proof can only spare a server, never stop the wrong one.

When no lock answers and no untracked server is found, `dev:stop --json` reports `stopped: false`, `reason: 'not-running'`. The text says `Dev server not running` for a `--port` where nothing listens; with no `--port` it says what was checked and to pass `--port`.

## A busy port

**One dev server per project.** A live lock of this project stops a foreground `dev` and a local `dev --detach` with `DEV_SERVER_RUNNING`, exit 20. A second server could not hold the lock, so `status` and `dev:stop` could not see it. The stop runs after the command's own refusals (`BAD_ARGS`, `NOT_EXPO_APP`) and before the port probe and the device: a stopped run binds no device and records no last request ([[0035-one-device-per-worktree]] §Lifecycle output). Beside a `serving` server, a local run reads its plan first, because the Next command depends on it (§A native change beside a running dev server); every other stop reads the lock only. A refused run also records no last request: the record is written after the last refusal, because `status` and `smoke` suggest it as the command to run again (`dev-detach-test.ts`). The error carries `{ port, pid, phase, rebuild }` as `error.data`. Its wording and its How follow the phase, by the Phase table of §Dev-server lock.

The How never names the `dev` that just stopped; `dev:stop`, then the same command, is the other way out. The smoke platform is the platform of the run.

Under `--plan` the probe and the resolver still run. The plan lists the steps of a restart when it must build (§A native change beside a running dev server), and no steps otherwise. A reason says why the run stops. `devServerPort` is `{ port, movedFrom: null, state: 'running', phase, rebuild }`, the plan says nothing about a device, and its follow-up names the next command. A `--web` plan beside a `serving` server names the URL first. The plain `start` wrapper allows a second server and reports `cli:dev_lock_skipped`.

**The port is resolved before the plan runs.** It is the named `--port`, or the first port from 8081 (`RCT_METRO_PORT` when set) that binds on the unspecified address and on `127.0.0.1`. The probe is a copy of Expo's own, so this CLI and the dev server agree on which port is free. The port goes as `--port` to `expo start` and to every `expo run:*` that serves, because `expo run:*` left to ask skips its dev server on a busy port, deep-links the app to whatever holds the port, and exits 0. The plan reports it as `devServerPort`, whose `state` is `picked` (with `movedFrom`), `named` (with `taken` when it cannot be bound), or `running`.

**A named `--port` is a requirement.** A busy named port is `PORT_IN_USE`, exit 20; moving would break every URL the caller already wrote. The message names the pid on the port and recovers into `dev:stop --port <n> --force`, or a free port. A busy port with no live lock of this project behind it is busy whoever holds it, an `npx expo start` of this project included: an unnamed port moves to the next free one. This is not a needs-human: no account, permission or click is involved. A run takes the lock once, at its start (§Dev-server lock, a run that plans). A run that starts meanwhile waits there for the holder: it records no last request and binds no device, and it stops with `DEV_SERVER_RUNNING` once the holder names its run.

**One retry.** The pre-resolved port is a hint, and the retry is the guarantee: two worktrees can pick the same free port at once. When the serving step's output shows a collision on the step's own port (the Expo CLI's `Use port … instead?` and `Port <n> is …` lines, Metro's `listen EADDRINUSE`, or the `became busy … while the app was compiling` stop), `dev` picks a free port and runs the step once more. The check runs whatever the exit code, because `expo run:*` exits 0 after it skipped its dev server. A bare `Skipping dev server` is the Expo CLI reusing this project's own server, and the step succeeded. A dev server that reported or logged its port bound it, so its output is not scanned. No plan has two dev-server steps, so this is one retry per plan. A collision still present after the retry, or a collision with no free port left to retry on, stops the run with `PORT_TAKEN_AFTER_RETRY`, exit 20. The message names the port the step asked for, the port the retry lost, the pid on it, and the Expo CLI's exit code. Its How is the caller's own command with a free `--port`; with no free port it is `dev:stop --port <n> --force` when the holder answers as an Expo dev server, else the holder to stop.

**The untracked dev server is the one exception** (§Daemonization). A `dev` run whose plan serves stops it by its pid and takes its port, with a warning that names the port and the pid. When its port still answers after the stop, the run does not take that port: it picks again, and a named `--port` on it is `PORT_IN_USE`. Reusing it was rejected: no lock names its pid, so nothing can follow or stop it, and its tunnel is not known. Leaving it was rejected: that is two servers for one project. A run that refuses or serves nothing leaves it serving, and `--plan` stops nothing; a reason names the server. When the stop fails and the run would take that port, the run stops with `UNTRACKED_DEV_SERVER`, exit 20, and recovers into `dev:stop --port <n> --signal SIGKILL`; a run on another `--port` warns and goes on.

**Whose server is on a port.** A server is this project's unless `/status` names another project root in the `X-React-Native-Project-Root` header. No header, or a root that contains this project (a monorepo Metro), is this project's; a sibling is not. A containing root counts only in the same checkout: no directory from the project up to that root, the root excluded, holds a `.git` entry. So the main checkout's Metro never answers for a worktree inside it. Every consumer of `/status` reads this one rule, discovery's lock step included. An open aimed at a named port waits until `/status` answers there for this project; another project's answer does not end the wait.

**A `--detach` run moves in the child.** The lock is published at the spawn, before Metro binds. So the parent reports the port once the lock answers `portReported: true`, or 20 s after the lock's `startedAt`. A lock on a port other than the plan's is `portMoved`. The move message the child prints is for a person and carries no protocol.

## A native change beside a running dev server

**Problem.** An agent adds a native package, a config plugin or an `app.json` iOS key while this worktree's dev server runs. The app on the device is then older than the project. `dev` cannot build, because one project has one dev server. `smoke` reads the running server's app, which is the old build, and passes. So no next step may name `smoke`, and none may name a `dev` that the lock refuses.

**Decision.** In this state every next step is one command line: `dev:stop && dev --<platform> …`. `dev` does not stop the server itself.

**When the app must be built again.** Two answers decide it, and each fails in its own way. The plan reads the build record, which is behind the app while the run that built the app still serves (§Decision table). The installed check reads the fingerprint in the app, and cannot answer for every device (§What this cannot see). So the plan says whether `dev` would build, and the installed check can only veto it:

| The plan | The installed app                   | `rebuild` |
| -------- | ----------------------------------- | --------- |
| builds   | carries another fingerprint         | `proven`  |
| builds   | not asked, or the device cannot say | `likely`  |
| builds   | carries the project's fingerprint   | `none`    |
| serves   | any                                 | `none`    |

A stale app under a plan that only serves is `none`: `dev` would not build it, so the restart would change nothing. A plan whose EAS build route was detected and not chosen is `none` too: a bare `dev` refuses that route, and no Next command spends EAS credits unasked ([[0015-backend-selection-and-config]] §The selection). The `installed` section of `status` names the command for that case.

**Who reads it.** `proven` and `likely` change the Next command. Only `proven` changes a verdict.

| Reader                                      | `likely` or `proven`                                                                                                        |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `status`                                    | `next` is `dev:stop && dev --<platform> …`, with the saved request's flags and port                                         |
| `dev --plan`                                | the steps of the restart, `devServerPort.rebuild`, a reason, and the follow-up `dev-server-restart`                         |
| `dev`, foreground or `--detach`             | `DEV_SERVER_RUNNING` names `dev:stop && <the caller's own dev command>` in How and Try                                      |
| `dev --eas --detach`, or with no dev server | the refusal names `dev:stop --eas && <the caller's own dev command>` ([[0035-one-device-per-worktree]] §Preserved sessions) |
| `smoke` (`proven` only)                     | `inconclusive`, exit 22, `appMismatchKind: "stale-build"` ([[0005-runtime-loop-tools]])                                     |

The rule holds only beside this project's own `serving` dev server. An old app on an EAS session (below) is the exception. A run for a local device suggests no stop of a server with an EAS session, because that stop ends a billed session. Only a run that opens its app on that session can suggest it, and only when the session's own app does not match the project.

**A plan for EAS.** `dev --plan --eas` beside such a server follows the same rule, with three differences:

- The next step is `dev:stop --eas && dev --<platform> --eas …`. An earlier run can have left a session open, and a session keeps its app, so the restart ends that session.
- The local device is not asked, because the app does not run there. The plan looks for a finished EAS build of the fingerprint, so `rebuild` is `likely` or `none`, unless an EAS session answers (below).
- When EAS cannot be asked for that build and no session answers, `rebuild` is `none` and `easLookupFailure` says why. The plan would build, but nothing proves that it must.

Only the plan reads this rule for EAS. The refusal of a foreground `dev --eas` names `smoke --eas`. The first and the last difference are enforced by `e2e/__tests__/dev-eas-test.ts`, and the second by `src/plan/__tests__/rebuildNeed-test.ts`.

**An EAS session answers before the build list.** "Would `dev` build?" and "is the app of the session old?" are different questions. EAS hashes the project with the environment of the build profile, and this CLI does not. So a current app can have no match in the build list, and that list would then end a good session and pay for a build. `dev --plan --eas` therefore makes the session checks that `dev --eas --detach` makes:

| State of the session                                    | `rebuild` in the plan              | `dev --eas --detach`                |
| ------------------------------------------------------- | ---------------------------------- | ----------------------------------- |
| Any, and the run has `--no-open`                        | `none`, and no session is read     | reuses the server only              |
| The binding file or the list of sessions cannot be read | `none`, and a reason says why      | refuses, and names the cause        |
| Not up yet                                              | `none`                             | refuses, and names the cause        |
| On the other platform                                   | no steps, and the run's refusal    | refuses, and names `dev:stop --eas` |
| Up, with a recorded app that does not match the project | `proven`                           | refuses, exit 20                    |
| Up, with a current app or no recorded app               | `none`, also when no build matches | reuses the session                  |
| None is up, and the server's own run still starts one   | `none`                             | follows a detached run's start      |
| None is up                                              | from the plan (below)              | starts one, if a build matches      |

`e2e/__tests__/cloud-binding-test.ts` ("whose app is older than the project", "session start in progress") holds each row but "not up yet" and "no recorded app". The row for the other platform is in [[0035-one-device-per-worktree]] §One session per worktree at the open.

When it opens the session itself, the detached run judges the recorded app first. So with an old app it names the restart, also when the session is not up yet or the list cannot be read. When it follows the start of another run, it can judge the app only after `--wait-ready` saw the session, and then it names the restart too. A plan with no dev server does not read the session, but the run does, and it refuses an old app before it builds.

With no session up, the plan decides as for a local device: a current local build record says `none`, and else the EAS build list decides. The table is for a server with a tunnel. The detached run refuses a server with no tunnel before it reads the session, and names `dev:stop`. The plan reads the tunnel only when this worktree records a session on another platform.

The device is asked only when the plan builds, so a current project pays nothing. In `status`, an expired session lease and a binding file that does not parse keep their own `next`. The installed check reads the device bound to this worktree, because the restart builds for that device. So `status --device <other>` gives `likely`, not that device's verdict, and `smoke` judges only when it reads the bound device. The `status` rule needs the dev server on the lock's own port. The read has one deadline of 20 s; past it the refusal names `smoke`, and the plan also says that the check did not finish.

**An old app on an EAS session is a wrong result.** `dev --eas` opens the app on the session, and `smoke` reads the app there. Both compare the app that the session recorded with the project. The plan decides Expo Go or a build, and the fingerprint decides if a build is current. The flags of an earlier run decide nothing. Both name `dev:stop --eas`, and the refusal of `dev` says that this ends the session and how to keep it.

**Rejected.**

- **`dev` stops its own server and builds.** One command would do. But `dev:stop` stops the server for every platform, and an agent that typed `dev` twice would lose a healthy server for the minutes a build takes. A stop stays a command the caller sees.
- **Read the plan only.** The record is behind the app for as long as the building run serves, so every build would end with a wrong restart.
- **Read the installed app only.** A stale app under a plan that serves is not fixed by `dev`, and a device that cannot answer would hide the state.
- **`smoke` rebuilds the app.** `smoke` installs with `expo run:<platform> --no-bundler`, which does not prebuild. A changed config plugin or app config needs a prebuild.

## Where a build runs

Every build this CLI plans, suggests, or waits on says where it runs: `local` on this machine, or `eas`. The probe, the vocabulary and the selection live in [[0015-backend-selection-and-config]]. Selection happens while the plan is decided, so a machine that cannot build gets `eas build` in the plan's steps, and the steps never change between the print and the run.

## Implemented in v1

How the engine differs from an ideal table:

1. **The device is asked one question.** The plan asks whether the development build is installed, only as §A current build is not an installed app says. It never asks whether Expo Go is installed; `dev`'s open installs it.
2. **Local and EAS builds have separate stores.** When the worktree record calls for a local development build, `dev` first looks for a verified local artifact with the same platform and fingerprint ([[0040-shared-local-development-builds]]). For an EAS device, a finished EAS build is reused ([[0027-everything-on-eas]] §Reuse). `status` consults the cache too ([[0011-impact-and-freshness]]).
3. **`web` fires only on an explicit `--web`.** The probe cannot prove "web-only".
4. **One reader for the app config.** Every value the probe, the plan, `dev` and `status` read from the app config (scheme, slug, app id, plugins, router root, EAS project id) comes from one in-process reader: a static file as written, and a dynamic `app.config.js/ts` evaluated with `@expo/config` in `development` mode after the env files are loaded ([[0005-runtime-loop-tools]] §Pointing an app at this dev server). No config plugin runs, so a plugin that is not installed does not fail the read. One command evaluates a dynamic config once per project, and again when the static file changes. A dynamic config that fails to evaluate keeps the static values and reports why; its plugins and router root are unknown, so Expo Go gets an `unknown-app-config` reason and the route check is skipped. Three readers spawn `expo config` instead, because config plugins can change what they read: `runtimeVersion` ([[0011-impact-and-freshness]]), `inspect:config-plugins` (introspect), and the EAS project preflight. The fingerprint's asset sources read the static file only ([[0023-fingerprint-caching]]). `sdkVersion: null` never forces a rule.

<!-- installed-app-check -->

## Installed-app fingerprint check

The freshness record says what the last build this CLI ran was made from. It does not say what is on the device: a build from EAS or Xcode, a wiped simulator, and a phone with last week's build are all invisible to it. The check asks the device. A debug build on SDK 58 or later carries the fingerprint it was built from (`expo-constants` embeds it). The check reads that file from the installed app ([[0005-runtime-loop-tools]] §Installed-app fingerprint check), computes the project fingerprint for the same platform with the wrapper `status` and `dev` use, and compares the hashes. The check lives in this CLI; the embed and the dev-launcher responder live in expo/expo, and `@expo/cli` is not touched.

### What the answer is

One verdict per platform:

| Reason                                                                                                                                                       | Status             | `commands`                                                                                 |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------ | ------------------------------------------------------------------------------------------ |
| `hash-match`                                                                                                                                                 | `up-to-date`       | none                                                                                       |
| `hash-mismatch`                                                                                                                                              | `rebuild-required` | `npx expo run:<platform>`                                                                  |
| `fingerprint-version-mismatch`                                                                                                                               | `unknown`          | none                                                                                       |
| `embed-unsupported`, `no-device`, `app-not-installed`, `no-embedded-fingerprint`, `no-response`, `app-id-unknown`, `fingerprint-unavailable`, `check-failed` | `unknown`          | as the recommendation says                                                                 |
| `cloud-session`                                                                                                                                              | `unknown`          | none for a live binding; `dev --<platform> --eas --detach --wait-ready` for an expired one |

- **Versions.** Equal hashes match, whatever made them. Different hashes compare only when one `@expo/fingerprint` version made both, because hashing changes between versions. Two known, different versions with different hashes are `fingerprint-version-mismatch` with no command: an agent runs what `commands` says, and a native rebuild after every `expo` upgrade is the cost of a wrong answer. A build that embedded no version still compares.
- **Sources.** A `hash-mismatch` names the project sources that moved, when the installed file carries them. Dependency sources are left out.
- **Outcome.** The report's `outcome` is the strongest verdict: `rebuild-required`, then `unknown`, then `up-to-date`. A platform with `no-device` or `app-id-unknown` does not count while another platform produced a verdict.
- **Several devices** are ranked so a stale one cannot hide a match: a matching app, an app with a hash, an app without one, "not installed", then silence.
- **Which app.** The app id comes from the app config (`ios.bundleIdentifier`, `android.package`), and on Android also from the `applicationId` a prebuild wrote. Nothing is read from an Xcode project. Expo Go is never the target. No id for a platform is `app-id-unknown`.
- **No simulator bound here.** Without `--device`, the iOS check reads only the simulator bound to this worktree ([[0035-one-device-per-worktree]]). So iOS `no-device` means "none is bound here". The recommendation never says "boot one"; it names the booted simulators no worktree bound (`unboundSimulators`), and the command that binds one. A simulator another worktree bound is never named or read.

### Reported by status

The verdict is the `installed` section of `status`: one row per platform, the strongest verdict as `outcome`, and the commands that fix a stale one. `freshness` is about the build this machine recorded; `installed` is about the build on the device.

- **On every run.** `AGENT_CLI_NO_DEVICE` turns the section off ([[0002-testing-and-evals]] §Tier 0).
- **Naming the phone is the consent.** `status` starts nothing, and the physical-iPhone probe launches the app. So a phone is asked only when `--device <name>` names it, and the launch is announced on stderr. `--device-timeout <secs>` (15 by default) bounds the phone's answer.
- **One deadline over the whole read.** The fingerprint and every device read share 15 s. A per-call timeout would let an expired read start its fallback and wait again. At the deadline every subprocess under it is killed, none starts, and the section reports the timeout in `errors.installed` while the rest of the report stands. A probe that launches a phone restarts the deadline with its launch and answer budget.
- **A report, not a gate.** `--assert` is about the impact class, not about this. A caller that branches reads `installed.outcome`.
- **Who the connected apps belong to.** An app on a booted local simulator can connect to this dev server by itself, so the dev-server line splits the count, for example "2 apps connected: 1 on this worktree's EAS session, 1 on a local simulator not bound here (iPhone 17 Pro)". The split uses the placement rules of `runtime:eval` ([[0005-runtime-loop-tools]] §Target owner). An app is on this worktree's simulator when it runs on the simulator this worktree bound; when this worktree bound a simulator of that name, the app stays this worktree's. An app is on a local simulator not bound here when a booted simulator has its device name, this worktree bound none of that name, and at least one of them is bound by no worktree. It is on another worktree's simulator when only other worktrees bound every booted simulator of that name. When this worktree has an EAS session and binds no simulator, one app that no other rule placed is the EAS session's; two or more are "N other", because a physical device and another session look the same. `--json` adds `devServer.owners` (`simulatorApps`, `localApps`, `otherWorktreeApps`, `sessionApps`, `otherApps`) only when the split applies: an app is on a local simulator not bound here or on another worktree's simulator. The split costs one `simctl` and one `adb` call, and none under `AGENT_CLI_NO_DEVICE` or on a host that cannot bind iOS.

### What this cannot see

- **`expo-constants` before 58.0.5** embeds nothing, and no rebuild adds it. The check answers `embed-unsupported` before it hashes the project or reads a device, with no command.
- **A release build**, a build with `EXPO_SKIP_FINGERPRINT_EMBED`, and a build that `expo run:ios --unstable-rebundle` changed are `no-embedded-fingerprint`.
- **A phone** answers only when its build has the dev-launcher responder and reaches this machine over the LAN; anything else is `no-response`. The responder sends no sources, so a mismatch on a phone names no input.
- **An asset outside the fingerprint's allowlist** moves no hash.
- **A stale generated `ios/` or `android/`.** On a CNG project the fingerprint hashes the inputs, and `expo run:<platform>` prebuilds only when the directory is missing. A build made outside this CLI after a config change then compiles stale native code and still matches. So a `hash-match` on a generated directory with no last-build record says so and names `prebuild`.
- **The cache of [[0023-fingerprint-caching]]** applies: it answers for up to ten minutes and does not look at `ios/` or `android/`. `--no-fingerprint-cache` turns it off for one run.

## Risks

1. A build made outside this CLI leaves no record, so the local plan builds again (§Implemented in v1, "The build cache is consulted only on EAS").
2. A stale generated native directory can match the installed fingerprint (§What this cannot see).
3. A later run can write over an orphan's run record; that server then needs `dev:stop --force` (§Daemonization).
4. A port can be taken between the bind test and Metro's bind twice in a row; the run then stops with `PORT_TAKEN_AFTER_RETRY`.
5. An event log this process cannot read back gives no port report, so the lock confirms its port only after 20 s.
6. Beside a lock that is `starting`, `status` reads the lock's `serving` and can name a `dev --port <n>`. That `dev` stops and names `status`.
7. In `status`, the probe's fingerprint run and the `expo config` of the OTA verdict have no deadline, so a hung one hangs `status`.
8. `expo run:<platform> --no-bundler` launches the app with the dev-client URL of port 8081, the Expo CLI default, and refuses `--port`. When another project serves on 8081, the app starts to load from it; on Android a foreign bundle kept the app from attaching to this run's dev server. So `dev` stops the app on the bound device right after a `--no-bundler` build or install step, and its open starts the app cold (e2e `dev-device-test.ts` "stops the app the … build step launched, before it opens it"). With `--no-open` the app stays stopped until something opens it, which beats an app running another project's code; `smoke` opens it in its own phase. The stop uses the app id from the app config, which a bare project can set apart from its native project. A released `@expo/cli` that takes `--port` with `--no-bundler` removes the 8081 launch.
9. A bare app without `expo-dev-client` is built by one serving `expo run:<platform>`, because `--no-bundler` compiles port 8081 into it. Its build is recorded when that step ends, at `dev:stop`, so `status` compares against the previous record while it serves. This lasts until a released `@expo/cli` takes `--port` with `--no-bundler`.

## Open questions

None. The installed-app verdict stays a report (§Reported by status), and the local plan checks the worktree record and the shared local store ([[0040-shared-local-development-builds]]).

## Testing

The decision table is pure, so it is unit-tested with no model and no device (tier 0 in [[0002-testing-and-evals]]). The probe and the run paths have e2e tests against fixtures and stub tools.

| Section                                      | Tests                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| §Decision table                              | `src/plan/__tests__/decide-test.ts` (every row, no project or device); `e2e/__tests__/dev-test.ts`, `plan-test.ts`                                                                                                                                                                                                                                                                                                                                                           |
| §A current build is not an installed app     | `src/device/__tests__/appPresence-test.ts`; `src/plan/__tests__/resolveAsync-test.ts`, `resolveDevice-test.ts`, `decide-test.ts`; `e2e/__tests__/dev-test.ts`                                                                                                                                                                                                                                                                                                                |
| §A stale build is two questions              | `src/impact/__tests__/classify-test.ts`, `fromRecord-test.ts`; `src/plan/__tests__/decide-test.ts`; `e2e/__tests__/dev-test.ts`                                                                                                                                                                                                                                                                                                                                              |
| §Not an Expo app                             | `e2e/__tests__/project-shapes-test.ts`; `src/project/__tests__/expoApp-test.ts`                                                                                                                                                                                                                                                                                                                                                                                              |
| §Dependencies not installed                  | `e2e/__tests__/project-shapes-test.ts` ("an Expo app whose dependencies are not installed"), `install-bootstrap-test.ts`                                                                                                                                                                                                                                                                                                                                                     |
| §Plan contract                               | `src/plan/__tests__/decide-test.ts`, `resolveDevice-test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                 |
| §Sub-features                                | `src/project/__tests__/expoGo-test.ts`, `expoGoModules-test.ts`, `impact-test.ts`; `src/install/__tests__/impactReport-test.ts`                                                                                                                                                                                                                                                                                                                                              |
| §Status                                      | `e2e/__tests__/status-test.ts`, `status-builds-test.ts`, `status-devices-test.ts`, `status-expo-go-test.ts`, `status-impact-test.ts`, `dev-eas-test.ts` ("after a SIGKILL, status names dev:stop --eas"); `src/status/__tests__/sections-test.ts`, `nextAction-test.ts`, `statusAsync-test.ts`; `src/dev/__tests__/advertisedUrl-test.ts`                                                                                                                                    |
| §Discovery ladder                            | `src/runtime/__tests__/devServerDiscovery-test.ts`, `devServerLockDiscovery-test.ts`; `src/status/__tests__/statusAsync-test.ts`; `e2e/__tests__/runtime-reload-test.ts` (the lock's budget)                                                                                                                                                                                                                                                                                 |
| §Dev-server lock                             | `src/devLock/__tests__/runState-test.ts` (one case per cell of the transition table), `runLock-test.ts`, `lock-test.ts`, `address-test.ts`, `port-test.ts`, `publishPort-test.ts`; `src/dev/__tests__/stopAsync-test.ts`; `e2e/__tests__/wrapper-test.ts` ("answers with the port the dev server reported"), `dev-eas-test.ts`, `dev-detach-test.ts`, `dev-test.ts` (`building` through `expo run:*` on iOS and Android), `status-devices-test.ts`, `status-expo-go-test.ts` |
| §Daemonization                               | `e2e/__tests__/dev-detach-test.ts`, `dev-detach-outcome-test.ts`, `dev-eas-test.ts`, `dev-logs-test.ts`, `stop-test.ts` ("after a SIGKILL of a foreground dev"), `dev-test.ts` (signal exits); `src/dev/__tests__/detach-test.ts`, `detachAsync-test.ts`, `untrackedDevServer-test.ts`; `src/devLock/__tests__/lock-test.ts`, `publishPort-test.ts` (the run record)                                                                                                         |
| §A busy port                                 | `src/dev/__tests__/runningDevServer-test.ts`, `portCollision-test.ts`, `devAsync-test.ts`, `detachAsync-test.ts`; `src/runtime/__tests__/waitReady-test.ts` (the root rule); `e2e/__tests__/dev-test.ts`, `dev-detach-test.ts`, `stop-test.ts`                                                                                                                                                                                                                               |
| §A native change beside a running dev server | `src/plan/__tests__/rebuildNeed-test.ts` (the table); `src/dev/__tests__/runningDevServer-test.ts`, `devAsync-test.ts`; `src/status/__tests__/nextAction-test.ts`; `e2e/__tests__/dev-detach-test.ts` ("names dev:stop and then dev, not smoke"), `cloud-binding-test.ts`, `dev-eas-test.ts`, `dev-device-test.ts`, `smoke-binding-test.ts`                                                                                                                                  |
| §What the answer is                          | `src/installedApp/__tests__/installedAppAsync-test.ts`; `src/project/__tests__/sourceDiff-test.ts`; `src/status/__tests__/installed-test.ts`; `e2e/__tests__/status-installed-test.ts`, `status-unbound-simulators-test.ts`                                                                                                                                                                                                                                                  |
| §Reported by status                          | `e2e/__tests__/status-installed-test.ts`, `status-unbound-simulators-test.ts`, `subprocess-deadline-test.ts`                                                                                                                                                                                                                                                                                                                                                                 |
| §What this cannot see                        | `src/installedApp/__tests__/embedSupport-test.ts`, `installedAppAsync-test.ts`; `e2e/__tests__/status-installed-test.ts`                                                                                                                                                                                                                                                                                                                                                     |
