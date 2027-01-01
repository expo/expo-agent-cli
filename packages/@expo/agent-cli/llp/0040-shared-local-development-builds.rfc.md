# 0040: Share local development builds by fingerprint

**Type:** RFC
**Status:** Draft
**Systems:** local development build store, `dev`, `status`
**Related:** [[0004-smart-start-and-project-state]], [[0011-impact-and-freshness]], [[0027-everything-on-eas]], [[0035-one-device-per-worktree]]

A worktree can lack a build record even though the same machine just built its native fingerprint. On a local development-client run that would compile or reinstall, the machine can install an existing app and start the worktree's own Metro.

| Local development build                     | What the run does                                                                             |
| ------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Matching, intact artifact                   | Installs on the worktree's bound device and records the installation locally.                 |
| A build for this fingerprint is in progress | Waits, then checks the store again. A timeout exits 22 and a retry follows the running build. |
| No usable artifact                          | Builds normally. The successful run publishes a complete copy for peers.                      |

Artifacts live in `~/.expo/agent-cli/local-builds-v1/<platform>-<fingerprint>/` by default. The fingerprint is the one of the project that the build compiled, the same as in the worktree's build record. To force a local rebuild, stop all runs using that fingerprint, move the matching artifact directory outside the store, and move the worktree’s `.expo/agent-cli-last-build.json` aside. This resets the worktree record for both platforms. Check `dev --plan` before starting. Expo CLI’s own configured build cache can still supply an artifact.

A lock records the owner’s PID and process start time when available. A reused PID cannot keep a previous process’s lock alive when the start times differ. The store tests cover both recovery and exclusion of a live owner.

Publication is atomic. Readers verify the artifact before installing it and fall back to a normal build if validation or installation fails. The store expires artifacts after 14 days and prunes the oldest entries over 5 GiB after a build or reuse. Cleanup skips entries another process is using.

When a dev server already serves this worktree, the restart guidance says whether the next run installs a stored artifact or compiles.

The last-build record still describes what this worktree ran. The store describes what the machine can install. `dev --plan` previews that choice without populating the store and `status` reports the local option and the store size. The lookup is local to the machine. Release builds and the EAS route have separate lifecycles.

The store tests check publication, expiry and integrity. The shared-local-build CLI test checks one build across roots, the waiter’s timeout and retry, and the restart guidance on both platforms.

An interactive local build owns the terminal. It can reuse a stored artifact. Publication requires a successful build whose artifact path the CLI can observe, so an interactive cache miss uses the native toolchain without publishing. The lock still serializes native builds. A waiting peer may need to build after the interactive run finishes.

During a detached wait, the worktree lock says whether the child is still waiting for a peer. Once the child has the shared lock, a deadline describes the current build preparation.
