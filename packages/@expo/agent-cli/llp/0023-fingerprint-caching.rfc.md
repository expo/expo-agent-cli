# 0023: One fingerprint per command

**Type:** RFC
**Status:** Active
**Systems:** the fingerprint wrapper (`src/project/fingerprint.ts`); the project-state probe (`src/project/probe.ts`); the EAS build lookup (`src/status/easBuilds.ts`); the status report; `@expo/fingerprint`
**Author:** Kudo (drafted with Tuft agent)
**Date:** 2026-08-27
**Revised:** 2027-01-01
**Related:** [[0004-smart-start-and-project-state]], [[0011-impact-and-freshness]], [[0021-honest-reports]], [[0001-agentic-cli-on-expo-cli]]

## The problem

`status` and `dev` compare the fingerprint of the project with the fingerprint of a build. The answer decides if the app needs a native build. A hash from an earlier run that is no longer true makes `status` say `fresh`, and `dev` opens an app without the native edit.

A fingerprint costs 0.4 to 1.6 seconds. One `status` needs up to three: the project, iOS and Android.

## The decision

**A fingerprint lives as long as the process that measured it.** No run reads the fingerprint of the project from a record under `.expo/`. Inside one process, each fingerprint is measured once.

Only `@expo/fingerprint` knows if a fingerprint changed. A file list cannot know, because a file is only one of the inputs:

| Input of the fingerprint                      | A list of files can see a change |
| --------------------------------------------- | -------------------------------- |
| A file that the last result names             | yes                              |
| A new file in a directory that it names       | yes                              |
| The evaluated app config: env variables, code | no                               |
| A `.env` file that the app config reads       | no                               |
| Autolinking: a new `react-native.config.js`   | no                               |
| The git ignore state outside `.gitignore`     | no                               |

An age limit does not repair such a list. The limit only says how long a wrong answer can live.

The cost of the decision, as the median `status --json` on an Apple M5 Pro with `@expo/fingerprint` 0.23.1. The last column is what a second `status` could save with a record on disk:

| Project                                       | `status` | Saved by a record |
| --------------------------------------------- | -------- | ----------------- |
| SDK 59, no native directories                 | 1.1 s    | 0.8 s             |
| SDK 59, `ios/` and `android/`                 | 1.5 s    | 1.2 s             |
| SDK 59, the same with 88 more native packages | 1.5 s    | 1.3 s             |

One or two seconds is less than the cost of one wrong `fresh`. The place to make it faster is `@expo/fingerprint`: one run that returns the hash of each platform replaces three.

## The contracts

| Rule                                                                                                 | Enforced by                                                                                                  |
| ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| An edit in a checked-in `ios/` or `android/` makes the next `status` and `dev` say stale             | `e2e/__tests__/dev-test.ts`, "the plan after the project changes"                                            |
| Each run measures again, also when no file changed                                                   | `e2e/__tests__/status-impact-test.ts`, "the fingerprint"                                                     |
| One process measures each platform once, and callers at the same moment share the run                | `e2e/__tests__/status-impact-test.ts`; `src/project/__tests__/fingerprint-test.ts`                           |
| `status` measures a platform after the project: the EAS record keeps its hash under the project hash | `src/status/__tests__/statusAsync-test.ts`, "status platform fingerprints"                                   |
| A time limit for EAS or for a device does not include a fingerprint                                  | `src/status/__tests__/easBuilds-test.ts` and `statusAsync-test.ts`; `src/plan/__tests__/rebuildNeed-test.ts` |

### What invalidates an answer

The end of the process, and each plan step that `dev` runs. An install, a prebuild or a build changes the project inside the process that measured it.

### The report says where the answer came from

`status --json` has `freshness.hashSource`. Its `source` is `computed`, also when the measurement failed and the hash is null. It is null when the project has no fingerprint tool. The other fields are null or empty. They stay because a reader of the JSON can depend on them.

### Every consumer can turn it off

`.expo/` keeps one answer that depends on a fingerprint: what EAS said about the builds for it ([[0011-impact-and-freshness]]). `status --no-fingerprint-cache` refuses that answer and asks EAS again. A fingerprint has no record to refuse, so the flag does not change it, and `dev` accepts the flag and ignores it.

## Rejected options

- **A list of files with an age limit.** Each input that the list does not name is a wrong `fresh` until the limit. The list needs a repair for each new input, and the next missing input looks the same as no change.
- **The sizes and times of the files that the last result names.** This sees each native edit in 2 to 80 ms. It does not see the lower four rows of the table.
- **The same, and no record for a project with a dynamic config, a local plugin or `react-native.config.js`.** It is correct only while the list of exceptions is complete. That is the same guess again.
- **The git commit and the changed files.** Each JavaScript edit changes them, so an edit loop measures each time. They do not see `.env` or the environment. A project with no git needs a second rule.
