# 0011: Impact and freshness

**Type:** RFC
**Status:** Active
**Systems:** the change classifier (`src/impact/`, the engine under `@expo/agent-cli status`); the last-build record (`src/plan/lastBuild.ts`); the fingerprint CLI wrapper (`src/project/fingerprint.ts`); the project-state probe (`src/project/probe.ts`, `src/status/statusAsync.ts`); `@expo/fingerprint`; `eas-cli` `fingerprint:compare` and `build:list`
**Author:** Kudo (drafted with Tuft agent)
**Date:** 2026-08-24
**Revised:** 2026-08-30
**Related:** [[0004-smart-start-and-project-state]], [[0006-agent-native-cli-surface]], [[0009-smart-followups]], [[0010-agent-conventions]]

## Summary

This answers the question an agent asks after every edit: do I need to build again? And the one it should ask before every release: can this be shipped over the air? Those are two questions about two different systems. A tool answering both must never derive one from the other.

There is no `@expo/agent-cli impact` command. The classifier is the engine under `status`. The status UI, the `--assert` / `--build` flags, and the exit codes of the gate live in [[0004-smart-start-and-project-state]]. Every run carries the per-source list, the OTA verdict and the EAS lookup. The fingerprints and the EAS answer are cached under `.expo` (§What `status` remembers of the answer, [[0023-fingerprint-caching]]). The OTA verdict is not.

## Two things called impact

`src/project/impact.ts` classifies one package, asking "what does the app need after installing this?". `src/impact/` classifies one change. They are the same question at two scales. The module paths are what tell them apart.

## What an installed package needs

`install` says what each named package needs, one entry for each package under `impact`. It reads the project after the install. Three commands can answer "does this app need a build": `install`, `status` and `dev`. So `install` states only what the package adds, and its next step is `dev`, which reads the fingerprint and the builds that exist. A text that names a build step is wrong for some project: a CNG project that gets its builds from EAS never runs `prebuild`.

| Question                                 | Fact that answers it                                                                               |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Which native modules does it add?        | The package itself when autolinking links it, or the modules that the app links only because of it |
| Does the running app need a build?       | No in a project that runs in Expo Go (the rule of the plan)                                        |
| Does a build apply its config plugin?    | The `plugins` of the app config, then the plugin history of the evaluated config                   |
| Which packages must the project add too? | The required peers that `package.json` does not list, and that the app links or does not have      |

Rules:

- The links of the project decide, not the files of the package. `jest-expo` has an `ios/` directory, and no app links it. Before SDK 54 nothing exports the links, so the files decide there. They decide for `react-native` too, because autolinking does not list it.
- A native package answers for the modules below it.
- The app links a module because of a package when autolinking links the module, and when the project does not reach it without the JavaScript packages of the command. So the answer is the same for a second install and for another version. It does not say that the app has no build with the module, because nothing tells `install` if somebody made one.
- The report names the platforms that need the build, and the next step is for one of them: a module for Android only needs no iOS build.
- A package does not bring a peer that `package.json` lists. That peer belongs to the project.
- A file, a URL or a repository has no entry, because the command does not show the name of its package.
- The list of automatic plugins in the Expo CLI is not the answer for a config plugin, because it has a package whose plugin does not run (`expo-navigation-bar`, SDK 58 and 59). The history has the version of the package only when its own plugin ran.
- No build applies a config plugin to a platform whose native directory is in the repository.
- When the app config cannot be evaluated, the report says that the state of the plugin is unknown. It asks for a build, because a build that is not necessary costs less than a missing native change.
- `install` names a missing peer and does not install it: `expo install` is the command that must add it, and a second pass changes `package.json` for a package that nobody named. The next step adds it, with `--dev` when only development dependencies need it, and with the range of the peer when the SDK does not select the version. There is no reload step then, because the peer can need a build.

The test is `e2e/__tests__/install-needs-test.ts`, with the real autolinking.

## `reload` has two reasons

An install reaches `action: 'reload'` in two ways:

1. The package adds nothing native to the app. The native runtime is unchanged.
2. The package is native, Expo Go has it or runs without it, and the project runs in Expo Go.

`expo` in such a project has `action: 'restart'`: each SDK has its own Expo Go, so the next step is `dev`.

Reason 2 is conditional on the runtime. Reason 1 is not. `targetsExpoGo` is the rule of the plan ([[0015-backend-selection-and-config]] §The run target). When the plan stops using Expo Go, for example after `expo-dev-client` or a module that Expo Go does not have is installed, the same package needs a build. So the next step says which reason applies. A set that mixes both says only what is true of the set.

## What the vocabulary actually is

The classifier's entire input is the `reasons` array on a fingerprint source. Read out of the sourcer (`@expo/fingerprint` 0.20.9, `src/sourcer/{Expo,Bare,PatchPackage,Packages}.ts`):

`expoConfig`, `expoConfigExternalFile`, `expoConfigPlugins`, `expoAutolinkingIos`, `expoAutolinkingAndroid`, `rncoreAutolinking`, `rncoreAutolinkingIos`, `rncoreAutolinkingAndroid`, `bareNativeDir`, `bareGitIgnore`, `expoCNGPatches`, `patchPackage`, `easBuild`, `packageJson:scripts`, and the `package:<name>` family.

Three values that a design document listed as reasons are not reasons at all. `expoAutolinkingConfig:ios` / `:android` is the source's `id`. Its `reasons` are `expoAutolinkingIos` / `expoAutolinkingAndroid`. `rncoreAutolinkingConfig` and its `:ios` / `:android` forms are a `contentsId`. The `reasons` are `rncoreAutolinking*`. `expoConfigExternalFile:contentsOnly` is an `overrideHashKey`. The reason stays `expoConfigExternalFile`.

The classifier reads a vocabulary owned by another package, so its table is transcription. A test over captured output is the only thing that keeps it honest. One test asserts that no source in a real fingerprint falls through to `unknown`.

## The classifier reads `reasons`

Every reason maps to `needs-native-build`. The nuance lives one level down. A fingerprint source is the native surface. If one moved, the binary differs, and there is no fourth class between "the app has to be rebuilt" and "it does not". What varies is the `ChangeKind`: `native-module`, `native-project`, `config-plugin`, `app-config`, `build-config`, `build-scripts`, or `unknown`. That is what decides the follow-up. An autolinked module needs a prebuild and a build. An `eas.json` edit needs only a new cloud build.

Four details:

- The strongest class wins. A diff holding one autolinked module and forty config edits needs a native build.
- The reasons have one order: native modules, config plugins and patches, the app config, the native project, then the rest. A new module also moves the app config and `.gitignore`, and the first reason is the one that a report prints.
- A reason this CLI has never heard of is `unknown`, and `unknown` costs a build. Reporting an unrecognised source as free is the one answer a caller cannot recover from.
- The prefix families are matched after the exact table, and exact wins. `expoConfigPlugins` starts with `expoConfig`, whose family is `app-config`, so a prefix-first matcher would report every config-plugin change as a config edit. Prefixes exist because `package:<name>` and `packageJson:<key>` grow without this table.
- A `changed` item is classified from its `afterSource`. The reasons of a source that is still there are what it is there for now.

## An undecided fingerprint is not an unchanged one

A platform whose comparison could not be decided reports `needs-native-build`. The file-level view is not consulted for it at all.

A project on which `@expo/agent-cli dev` has never run a native build has no record, so `fingerprintChanged` is `null`. Treating that as falsy and falling through to the changed files reports a cheap class on no evidence, for a project that has no build at all. It also contradicts `dev`, which treats unrecorded as stale ([[0004-smart-start-and-project-state]]). `--assert js-only` would have passed there.

The fall-through condition is `fingerprintChanged === false` rather than merely falsy. The per-platform reason says the native surface could not be established, so this reports the answer that is safe to be wrong about.

`src/impact/fromRecord.ts` is where the nullable class lives. The report answers `class: null` where nothing was established. `status --assert` exits 22 there rather than rounding `null` up to a conservative class. See [[0004-smart-start-and-project-state]].

## When the fingerprint did not move

An empty diff is not the answer. It is the absence of the strongest one. The class then comes from the changed files. A file the running dev server read once, at start-up (`metro.config.*`, `babel.config.*`, `.env*`, `tsconfig.json`, a lockfile) needs Metro restarted. Everything else is picked up by Fast Refresh. That is the whole content of `dev-client-compatible`: the installed app is still the right one, and only the bundler has to come back.

Two limits, both reported:

- The file-level answer can never reach `needs-native-build`. A file under `ios/` that the fingerprint did not react to is one the active preset ignores.
- A project outside git has no file-level answer at all. `git status --porcelain -z` is where the list comes from. The answer is `null` and the payload says the class came from the fingerprint alone.

## The record has to hold the sources

`.expo/agent-cli-last-build.json` stores the whole `{sources, hash}` per platform, and the install that the build became ([[0004-smart-start-and-project-state]] §The recorded build on the device). A bare hash answers "is the last build stale" and nothing else. `fingerprint:diff` needs both sides' `sources` to say what changed.

**One platform compares only its own sources.** The record and the probe hold the fingerprint of both platforms. An edit under `android/`, or in a module that only Android links, does not make the iOS build stale. Each source says in its `reasons` which platform it is for; a source that names no platform counts for both. So the app config counts for both, also when only its `android` key changed: `@expo/fingerprint` hashes it as one source. Without the sources of both sides, the two hashes decide.

The read is backwards compatible. A bare string reads as `{hash, sources: null}`. A comparison against such a record still reports whether the surface changed, with a caveat saying it cannot report what. Reading normalizes, so recording one platform rewrites the other's entry in the v2 spelling.

A two-platform record is about 56 KB. No gzip, no subset, no second file. A project where this grows unreasonably loses a comparison and never a command. The record is advisory.

`status --json` explicitly drops the sources to keep the report small. Its freshness section compares the two source lists in memory, and its slow answers (the fingerprints and the EAS lookup) come from the records under `.expo` while they still hold.

The same sources are also in the fingerprint cache ([[0023-fingerprint-caching]]), as `{hash, sources}` per key. A warm run that kept only the hash would keep the freshness verdict and lose the diff.

## The three comparisons

**`last-build` (default).** Fingerprint the working tree once, and compare it with the record per platform (§The record has to hold the sources). The question an agent asks most.

**`eas-build` (`--build <id>`).** `eas fingerprint:compare --build-id <id> --json --non-interactive`. This is server ground truth and needs no local record. It runs once per command, not once per platform. `eas fingerprint:compare` takes no platform. A build was made for exactly one platform. `PlatformImpact.platform` is nullable. `null` means the comparison was not per-platform. `--platform ios --build <id>` fills it in, because then the caller said so.

`fingerprint:compare --json` prints `{ fingerprint1, fingerprint2 }`, each a whole `{ hash, sources }`. It does not print a diff. The diff is produced locally: `compareWithEasBuildAsync` hands the pair to the project's own fingerprint CLI. The two hashes are the server's answer to "did anything change". The diff is a local elaboration of it. A diff that could not be produced costs the detail and not the verdict. `fingerprintChanged` still comes from the hashes. Older guesses stay in the parser as fallbacks. A shape that moves again should degrade to "whether" rather than to nothing.

**`git-refs` (`--base <ref>`) is not implemented**, and says so rather than approximating: exit 1, `IMPACT_MODE_UNAVAILABLE`. Materializing a ref means a linked work tree borrowing this tree's `node_modules`, so a revision whose dependencies differ would be fingerprinted against the wrong module tree. `--build <id>` answers the same question exactly. The upstream ask that would make this cheap is `@expo/fingerprint --git-ref` ([[0010-agent-conventions]]).

## The build-cache lookup

`eas build:list --platform <p> --fingerprint-hash <hash> --status finished --limit 1 --json --non-interactive`, run whenever a build would otherwise be needed and a hash and an `eas` are both in hand. A hit turns "you need a native build" into "a finished build already exists for this exact fingerprint". The follow-up becomes `eas build:download` rather than a new build.

It can never fail the command. No EAS CLI, no account, no network, a timeout, an unrecognised payload: every one answers "no cached build was found" and never "there is none". `--status finished` is load-bearing: a queued or errored build with the same fingerprint is not a build anyone can install.

The lookup answers in three states: `{ state: 'found', build }`, `{ state: 'none' }`, or `{ state: 'unknown', reason }`. Only an empty list from an exit-0 run is `none`. Output this CLI cannot parse is `unknown`, because a shape that moved upstream must never be reported as a fact about an account. The reason of a refusal is read off stdout before stderr. An unlinked project gets the whole explanation on stdout.

`--platform ios` does not isolate the iOS app config. An Android-only edit can move the iOS hash. The whole-project hash still dominates, so an unchanged project hash still implies unchanged per-platform hashes.

### What `status` remembers of the answer

`.expo/agent-cli-eas-builds.json` holds one entry per platform, keyed on the whole-project hash (`src/status/easBuilds.ts`). That hash dominates the per-platform hash, so a matching key means the answer still holds.

- A `found` is believed while the key stands.
- A `none` is believed for five minutes (`EAS_NONE_CACHE_TTL_MS`), because a build may finish soon after. The report shows its age (`none (as of 2m ago)`; `checkedAt` and `ageMs` in `--json`). A `none` without a valid `checkedAt` is dropped.
- `--no-fingerprint-cache` ignores the record ([[0023-fingerprint-caching]] §Every consumer can turn it off).

**An unlinked project is never asked.** When the app config names no `extra.eas.projectId`, `status` answers `unknown` with the `eas init` command and does not call EAS. A dynamic `app.config.js` is evaluated for the id; when it cannot be evaluated, it may still set one, so EAS is asked.

## A fingerprint change is not "OTA-unsafe"

This section is the normative one. `ota.safe` comes from the resolved `runtimeVersion` policy, and never from the class.

A fingerprint answers "does the native binary differ". OTA safety answers "would an update published now reach builds that can run it". The two coincide under exactly one policy:

| policy                                                    | fingerprint changed             | `ota.safe` |
| --------------------------------------------------------- | ------------------------------- | ---------- |
| `fingerprint`                                             | anything, including undecidable | `true`     |
| `appVersion` / `sdkVersion` / `nativeVersion` / a literal | `true`                          | `false`    |
| `appVersion` / `sdkVersion` / `nativeVersion` / a literal | `false`                         | `true`     |
| `appVersion` / `sdkVersion` / `nativeVersion` / a literal | undecidable                     | `null`     |
| a policy this CLI does not know                           | anything                        | `null`     |
| nothing resolved                                          | anything                        | `null`     |

Under `fingerprint` the runtime version moves with the native surface, so EAS Update will not serve a build a bundle it cannot run. Under every other policy it does not move. A native module added without an app-version bump keeps the same runtime version, the update is offered to installed builds that lack the native code, and the app crashes. A tool that derived `safe` from `class` would report it backwards: it would say "unsafe" for a `needs-native-build` under `fingerprint`, which is the one policy where a native change is safest.

Three decisions:

- `null` is not `false`. A report that could not see the policy has not established that an update is unsafe any more than that it is safe.
- A policy this CLI has never heard of is `null`, and is reported verbatim.
- `why` is always a sentence, whatever the verdict.

Resolving the policy uses `expo config --json --type public`, a subprocess that evaluates the config the app itself sees. That holds for a static `app.json` too: the subprocess runs the config plugins it lists, and a plugin may set `runtimeVersion`. The answer is not cached. A dynamic config can read environment variables and `.env` files, which no file stamp sees. A project with no app config file is not evaluated, because `npx expo` could fetch a package for it. When the subprocess fails, the answer is `source: null` and the verdict is unknown. The static file is not a fallback, for the same reasons. The Expo CLI writes event lines to stdout ahead of the answer, so the parse is "last JSON line wins", the same rule `parseFingerprint` uses.

## Precision limits

Every one of these is a string in `caveats` on the payload.

- The preset is part of the question, and it is reported without being passed. `strict` / `balanced` / `relaxed` change what counts as a source, so both sides must use one and the payload always says which.
- `--preset` is forwarded only when the caller names it. The flag exists in this monorepo's `@expo/fingerprint` source and not in the version the registry serves. A real SDK 57 project on 0.20.9 answers `unknown or unexpected option: --preset` and exits non-zero. Sending it unasked would have broken this command against essentially every project that exists today. This is the process boundary of [[0001-agentic-cli-on-expo-cli]] in its most concrete form: the source in this repository is not the CLI the user has. See [[0002-testing-and-evals]] §A flag is not shipped.
- A fingerprint change is not the same as "needs prebuild". `.easignore`, `eas.json`, and `package.json` `scripts` move the hash without changing generated native code. The class is still `needs-native-build`, because a new cloud build is genuinely required, and the `ChangeKind` and the sentence both say prebuild is not.
- `node_modules` is the fingerprint's substrate. Autolinking sources come from the installed tree, so any answer is about this working tree and no other revision. This is the same fact that makes `--base` dishonest.
- `--profile` is reported and not applied. The local `fingerprint` CLI has no way to apply an `eas.json` profile's environment variables. Only `eas fingerprint:generate --build-profile` does.
- A v1 record answers "whether", not "what".

## Command surface and exit codes

There is no `@expo/agent-cli impact`. Every rule below describes `@expo/agent-cli status`, which absorbed it. The status UI lives in [[0004-smart-start-and-project-state]].

| Code | Meaning                                                                                                                                              |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`  | a report was produced, and the assertion held if one was made                                                                                        |
| `20` | `--assert` was given and the real class is stronger than it                                                                                          |
| `22` | `--assert` was given and no class could be established. Nothing to gate on. A dependency or dev dependency that is not installed gives this code too |
| `1`  | the tool could not do its job: bad flag, no fingerprint CLI, an unreadable build                                                                     |

A failed `--assert` is `20`, not `1`. [[0010-agent-conventions]] §Exit codes reserves `20`–`29` for "the tool worked and the operation failed". The classification ran, the report is complete, and the gate the caller opted into did not pass. Without `--assert` the command is `0` always, because it is information rather than judgment. The whole report still prints on the run that exits `20`.

## Testing

Per [[0002-testing-and-evals]]. Unit: the classifier over every value in §What the vocabulary actually is, mixed diffs where the strongest class must win, the empty diff, an unrecognised reason, the exact-beats-prefix case, and the full `runtimeVersion` × `fingerprintChanged` matrix. Fixtures are real captures, trimmed with the trimming stated. E2E: a stub `fingerprint` covering both generate and diff, a stub `eas` recording its argv, each exit code, the v1 and v2 records. Eval (tier 1/2): "I added expo-camera, do I need a new build?", graded on `class` in `--json` and on `ota.safe`.
