# 0030: Local Expo docs — `docs:sync` and `docs:search`

**Type:** RFC
**Status:** Draft
**Systems:** the docs group (`src/docs/index.ts`); the bundle format and unpack safety (`src/docs/bundle.ts`); the local cache, its lock and its swap (`src/docs/cache.ts`); the download (`src/docs/sync.ts`); SDK version selection (`src/docs/version.ts`); ranking (`src/docs/search.ts`); the follow-up (`src/followups/docs.ts`); the Expo home directory (`src/utils/expoHome.ts`); the bundled `AGENTS.md` block (`src/agents/template.json`)
**Author:** Vojtech Novak (drafted with Claude agent)
**Date:** 2026-09-30
**Related:** [[0003-knowledge-tools-and-skills]], [[0006-agent-native-cli-surface]], [[0009-smart-followups]], [[0010-agent-conventions]]

## Summary

Agents work best when docs are local files they can grep. Today an agent fetches docs.expo.dev pages one at a time.

`docs:sync` downloads the full Markdown of the Expo docs, versioned by SDK, and unpacks it to plain `.md` files. `docs:search` ranks those files for a query. Agents read the matching files with their own tools.

## Decisions

**Plain `.md` files on disk, not SQLite FTS.** Agents use their own grep and read tools on files. At about 10 MB, an in-process JS scan is fast enough.

**One gzipped JSONL file per docs version.** `zlib` reads it. The CLI needs no tar parser and no new dependency.

Hosted files:

```
index.json
docs-shared.jsonl.gz
docs-v54.0.0.jsonl.gz … docs-v58.0.0.jsonl.gz
```

"Shared" means the pages outside `versions/`. The name "unversioned" is already used in expo/docs for the next SDK, so this document does not use it.

`index.json`, format `1`:

```json
{
  "format": 1,
  "generatedAt": "2026-09-30T12:00:00Z",
  "latest": "v57.0.0",
  "beta": "v58.0.0",
  "bundles": {
    "shared": { "file": "docs-shared.jsonl.gz", "sha256": "…", "pages": 475 },
    "v57.0.0": { "file": "docs-v57.0.0.jsonl.gz", "sha256": "…", "pages": 246 }
  }
}
```

A bundle line is `{ "path": "versions/v57.0.0/sdk/camera", "title": "Camera", "content": "<markdown>" }`. `path` is the site path, so `https://docs.expo.dev/<path>.md` is the page URL. There is no `latest` bundle: `index.json` maps `latest` to a concrete version. An unknown `format` is rejected, so a later format cannot be misread.

**Change detection by `sha256` in `index.json`.** It works the same on any static host. `index.json` is fetched with `cache: 'no-store'`. The digest of the downloaded bytes is checked before anything is unpacked.

**Base URL.** `DEFAULT_DOCS_BUNDLE_URL` is `https://docs.expo.dev/static/agents`. `AGENT_CLI_DOCS_URL` overrides it. Until the docs build publishes the bundles there, that `index.json` is HTTP 404, and a sync fails with `DOCS_UNAVAILABLE`, which names the variable. So this CLI can ship first, and the commands start to work when the docs deploy, with no new release. A temporary host for testing is the `docs-bundle-poc` release of `vonovak/expo-video-tests`. The CLI always fetches the base URL, follows redirects, ignores the content type, and never stores a redirect target: a signed release-asset URL expires within an hour.

## Local cache

The directory is `$AGENT_CLI_DOCS_DIR`, else `<Expo home>/agent-cli/docs`. The Expo home follows the rules the `expo` CLI family uses (`src/utils/expoHome.ts`), so it is usually `~/.expo`.

```
guides/overview.md
eas/...
index.md                          (the home page)
versions/v57.0.0/sdk/camera.md
versions/latest -> v57.0.0        (symlink, junction on Windows)
manifest.json
.lock
```

The cache root mirrors site paths. A link URL without `https://docs.expo.dev/` is the file path. The `versions/latest` link resolves the `versions/latest/...` links inside shared pages. A successful sync caches the published latest SDK even when the project selects an older SDK. The “keeps the project’s SDK and resolves latest links” end-to-end test reads a shared page’s link through the cache and checks that the selected SDK reference also remains available.

`manifest.json` is `{ baseUrl, latest, available, syncedAt, bundles: { [name]: { sha256, pages, usedAt?, latest? } } }`. It is written after each bundle, so a partial sync is recorded correctly. `usedAt` is on version bundles only; §Retention uses it. `latest` is on the `shared` entry only: the SDK that its pages' note names.

### The latest-SDK note

Shared pages describe the latest SDK, and most of them name no SDK. An agent on an older SDK reads one, for example a migration guide, and writes code for the wrong SDK. So the sync puts one line on every shared page, after the frontmatter and one blank line, or at the top of a page without frontmatter:

```
> This page describes the latest Expo SDK (v58.0.0). For an older SDK, check each API in versions/<your SDK>/ before you use it.
```

- **The note names no project SDK.** One cache serves every project on the machine. `<your SDK>` is literal text.
- **The wording is measured.** In an eval (an SDK 55 project migrates legacy `expo-contacts` and `expo-calendar` code, Haiku and Sonnet, 5 runs each), 11 of 20 runs passed without a note, 16 of 20 with a note that named the project's SDK, and 18 of 20 with this note. Change the wording only with a new eval.
- **A new latest SDK reinstalls `shared`** even when its `sha256` is unchanged, so the note never names an old SDK. A `shared` entry without `latest` reinstalls too (`sync-test` "reinstalls the unchanged shared bundle").
- **Search skips the note.** It is the first non-blank body line and starts with a fixed prefix, so `docs:search` reads it as neither body text nor a regex match, and line numbers stay those of the file (`search-test` "skips the latest-SDK note").
- Version pages under `versions/` get no note.
- **An older CLI drops `latest`** from the manifest when it syncs, and its search does not skip the note. The next sync of a newer CLI reinstalls `shared`. The cache stays correct; a machine that alternates CLI versions downloads `shared` more often.
- **The real note gives the same gain.** A cache built by this sync, same eval: Haiku 9 of 10 (5 of 10 without the note). Every Sonnet failure fetched `docs.expo.dev/versions/latest/` from the web and never read a local page.

### Unpack safety

Every `path` is validated before anything is written:

- Absolute paths, `..` segments and backslashes are rejected. A path must match `^[A-Za-z0-9][A-Za-z0-9._/-]*$`.
- The resolved file must stay inside the bundle's target directory.
- A version bundle must use its own `versions/<v>/` prefix. The shared bundle must not use `versions/`.
- A path that occurs twice in one bundle is rejected.

### Swap

Each bundle is unpacked into `.tmp-<pid>/`. Then one top-level entry at a time is swapped: the old entry is renamed to `.old-<pid>/<name>`, the new entry is renamed into place, and the old copy is deleted. A rename onto a non-empty directory fails, so one rename is not enough.

- A version bundle has one top-level entry: `versions/<v>`.
- The shared bundle has many: `guides`, `eas`, `router`, the home page `index.md`, and more. Each entry is always complete. During a sync some can be new and some still old. That is acceptable.
- Top-level entries that the new shared bundle no longer has are deleted. The shared swap never touches `versions/`, `manifest.json` or dot-files.
- A failure while unpacking leaves the old cache and its manifest entry as they were.
- **The manifest lists a bundle only while its files are complete.** The sync writes the manifest before the first page, so an interrupted first sync still leaves a directory that is recognizably the cache. Right before a bundle's first swap, its entry leaves the manifest, and it comes back after the last one. A run killed mid-swap therefore leaves a bundle that the next sync downloads again, never an old digest over mixed or missing files [reported in review, with a kill between two renames].
- A killed run leaves a `.tmp-*` or `.old-*` directory behind. The next run that holds the lock first moves each parked entry back if its replacement never arrived, then deletes both.
- **Ownership.** A sync writes into a directory that has other files only if its `manifest.json` parses as a docs manifest. A file of that name alone is not enough, because a web app has one too.

### Concurrency

`.lock` is taken with an exclusive create, and it names its holder as `<pid> <host> <token>`.

- A holder on this host is asked whether it is alive. A dead holder's lock is replaced at once: a sync stopped with Ctrl-C, or killed by a closed pipe, releases nothing [observed — a sync piped into a failing `jq` left its lock, and the next sync waited]. A live holder keeps the lock however long its download takes.
- Only a holder this host cannot ask, on another machine that shares the directory or in an unreadable file, ages out after ten minutes.
- A run deletes an abandoned lock only if the file still holds what it read, so two runs that found the same dead holder do not both take the lock. Node has no OS file locks, so a window of one read and one delete remains. A second run waits, then reads `manifest.json` again. It then usually has nothing to download, because the digests match.
- Windows refuses to create or delete a file with `EPERM` while another run deletes that file [documented for `CreateFile`; the create error was observed with two syncs at the same time in the `tier0-windows` CI job]. A sync tries again for one second, and reads the holder again before each delete. Then it fails, because a directory that is not writable gives the same error. The “when a call on the lock fails with EPERM” cache tests enforce this.

### Retention

Agents grep the whole cache, so a version that no project uses any more adds wrong hits. After a project upgrades from SDK 57 to 58, `versions/v57.0.0` would otherwise stay forever.

- **A version leaves the cache 60 days after its last use.** A use is a sync that downloads or checks the version, a search that selects it, or an install that finds it in the cache. Each use sets `usedAt` in the manifest. The sync that runs under the lock deletes the versions past the limit, and prints their names on stderr. The “removes a version that no sync used for 60 days” sync test enforces this with a fake clock.
- **The selected version and `latest` always stay.** A sync keeps both, whatever their `usedAt`.
- **An old manifest loses nothing at once.** A version without `usedAt` gets the time of the first sync that reads it. So does a `usedAt` in the future, which only a wrong clock writes.
- **An older CLI drops `usedAt`** when it syncs. The next sync of a newer CLI sets every version to that time. Mixing CLI versions delays a deletion, never causes an early one.
- **A search records its use only when the lock is free.** A search never waits for a download only to write `usedAt`, and it writes at most once a day per version. A search on a cache it cannot write still works. Another project that searches a version at least once in 60 days keeps it. One race stays: a search that reads a version while another project's sync deletes it gets only shared hits once. Its next search finds the version missing and syncs it.
- **A stop between the two steps loses nothing.** The entry leaves the manifest first, then the folder goes. A folder in `versions/` with no manifest entry is deleted by the next sync, or reinstalled when that sync selects it. The “deletes versions unused for 60 days and folders with no entry” cache test enforces both rules.

## SDK version selection

One result with three cases (`src/docs/version.ts` §SdkSelection):

1. `explicit`: `--sdk <N>`. When there is no bundle for it, the run fails with `DOCS_SDK_UNAVAILABLE` and lists the versions that exist.
2. `project`: the installed SDK of the project at or above the current directory, else the minimum version allowed by its Expo declaration (`findUpProjectRootOrCwd`, `projectSdkVersionAsync`, `sdkMajor`). `docs` also works outside a project.
3. `latest`: `latest` from `index.json`. It is also the fallback for a canary or an unknown major. The reason is printed on stderr.

## Commands

Agents can use their own tools on the synced files. `docs:search` adds ranking, SDK version selection and automatic sync.

The `docs` group has no default action. Bare `docs` prints the group listing. It is in the `Learn` help section.

**`docs:sync [--sdk N] [--force] [--json] [--no-followups]`** fetches `index.json`, then downloads `shared`, the chosen version, and the published latest version when their digests differ from the manifest. The human output ends with two directories: the cache root, and `versions/<v>` of the chosen SDK. JSON keys: `dir, sdkDir, sdk, latest, baseUrl, bundles, followups`. The follow-up is a first `docs:search`.

**`docs:search <query> [--regex] [--sdk N] [--limit 20] [--json] [--no-followups]`**:

- It syncs when the bundles it needs are missing, unless `EXPO_OFFLINE` is set (read through `env.EXPO_OFFLINE`, so `false` means online). Offline with nothing cached, it fails with `DOCS_NOT_SYNCED` and names `docs:sync`.
- It selects the version with the same rule as sync, from the versions the host published at the last sync (`available` in the manifest). A project on an SDK without docs therefore searches the latest docs it synced, instead of asking the host on every search.
- A version newer than every one in `available` may have been published since, so search asks the host again instead of answering from the stored list. A version named with `--sdk` is asked for every time; a project's SDK at most once an hour, because a canary SDK stays newer than every published one [reported in review: `--sdk 58` failed against a cache synced when 57 was the newest]. When that check for a project's SDK fails, for example offline or with the host down, search warns and uses the docs the last sync selected, which are complete on disk. For `--sdk`, the error stands.
- It reads at most 32 files at a time, far below the 256 open files a macOS shell allows, and skips a file that a concurrent sync removed between the listing and the read.
- When the cache is older than seven days, it searches the current copy and starts a background sync. When automatic syncs are off, it warns on stderr instead.
- Scope: everything outside `versions/`, plus `versions/<chosen>/`. It never descends through `versions/latest`.
- Default mode: case-insensitive terms that must all be on the page. The frontmatter and the latest-SDK note are not body text.
- Score, highest weight first: title, path slug (`sdk/camera`), headings, body.
- `line` is the first line with the highest-weight matching term. `heading` is the nearest `##` or `###` at or above it.
- `--regex`: a case-insensitive, line-level grep. The pattern is used as typed, whitespace included.
- Each hit: `{ path, file, url, title, heading, line, snippet }`. `file` is absolute, so an agent opens it at `line`.
- Human output: `title  file:line`, then one snippet line.
- JSON keys: `dir, sdkDir, sdk, query, hits, followups`. `followups` is empty today: the next step is to read a file.

## Automatic sync

The docs must exist before an agent needs them, and they must follow the project's SDK. Four triggers sync without a `docs:sync` call. `src/docs/autoSync.ts` holds all of them.

| Trigger        | How                                                                                 | Report                   |
| -------------- | ----------------------------------------------------------------------------------- | ------------------------ |
| `agents:setup` | In-process, after the `AGENTS.md` block. `--no-docs` skips it.                      | `docs` key, a "Docs" row |
| `new`          | In-process, after the `AGENTS.md` block. `--no-docs` skips it.                      | `docs` key, a "Docs" row |
| `install`      | Background, when the cache is in use and lacks the project's SDK after the install. | nothing                  |
| `docs:search`  | Background, when the cache is older than seven days.                                | a stderr line            |

- **A failed sync fails nothing.** Setup and `new` report `{ status: 'failed', reason }` and exit as they would without the sync. A host without bundles (`DOCS_UNAVAILABLE`, HTTP 404) is `failed` too. The docs build publishes the bundles before this CLI ships, so a 404 means a broken host, and it must be visible.
- **The project's SDK** is resolved by `projectSdkVersionAsync` in `src/project/nodeModules.ts`: installed `expo` first, else `semver.minVersion` of `dependencies.expo` or, when absent, `devDependencies.expo`. A project made with `new --no-install` has only the range. Empty, invalid and non-semver specs yield no version. Broad ranges use their minimum; `*` yields `0.0.0`, whose missing bundle falls back to latest. `readSdkVersionAsync` stays installed-only for runtime probes.
- **A background sync** is a detached `docs:sync --sdk <N> --json --no-followups` of this CLI's own entry script. It carries `__EXPO_AGENT_CLI_INTERNAL_INVOCATION=1` so the parent command owns usage telemetry. The cache lock keeps it from colliding with another sync.
- **After an install, the SDK is chosen as search chooses it.** An upgrade past every version the host had at the last sync starts a background sync for that version, which may have been published since. An SDK without docs falls back to latest and starts nothing.
- **`install` never starts a first sync.** It acts only for a user who already has a manifest, because a download nobody asked for is not part of an install.
- **Off switches.** `AGENT_CLI_NO_DOCS_SYNC` and `EXPO_OFFLINE` turn off every automatic sync. The unit tests and the e2e tier set `AGENT_CLI_NO_DOCS_SYNC`, so no test reaches the network by accident.

## How an agent finds the files

1. **The `AGENTS.md` block.** The [Expo app template](https://github.com/expo/llm-configs/blob/main/expo-app/AGENTS.md) explains how to map a link like `https://docs.expo.dev/<path>.md` to `<path>.md` under the local docs root. The root varies by machine, so the committed instructions omit its absolute path.
2. **`docs:sync` and `docs:search` output.** Both print the root and `versions/<v>`, even when a search has no hits. JSON has `dir` and `sdkDir`.
3. **`docs:search` hits.** Each hit has an absolute `file`.
4. **A fixed default path.** `~/.expo/agent-cli/docs` does not change, so an agent can reuse it after the first sync.
5. **Top-level help.** `docs` is listed in the `Learn` section.

## Testing

Unit tests cover bundle parsing and every rejected path shape, ranking and the regex mode on in-memory pages, version selection, and the swap and lock against a real temporary directory. The sync tests use a mocked `fetch`: first sync, unchanged digest, changed digest, digest mismatch, missing version, a failure mid-unpack, and two concurrent syncs that download once.

The e2e tier serves a fixture `index.json` and small bundles from a local HTTP server, and runs the built CLI with `AGENT_CLI_DOCS_URL` and `AGENT_CLI_DOCS_DIR`. The automatic-sync tests turn `AGENT_CLI_NO_DOCS_SYNC` off for one run: setup syncs the fixture's SDK, `--no-docs` downloads nothing, a failed sync leaves setup successful, and a stale search refreshes the manifest in the background.

The bundle producer is a script in expo/docs, outside this package.
