# 0039: Clone installed npm dependencies into a worktree

**Type:** RFC
**Status:** Draft
**Systems:** install, project dependencies, git worktrees

A new worktree has no dependencies, even when the main checkout already has them. Bare `install`
can reuse the main checkout's installed tree when npm's hidden lock describes the same packages as
the worktree's lockfile. Comparing the two checkout lockfiles alone would miss a main checkout
whose lockfile changed after its last install. The clone is a snapshot of the installed tree and
carries in-place edits to its files. The installed lock does not authenticate file contents.

| Contract                                                                                                                                                                                     | Evidence                                           |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| A standalone npm app in a linked worktree with matching install metadata can receive an independent copy of `node_modules`. The source and destination lockfiles are untouched on this path. | e2e `install-bootstrap-test.ts`, matching worktree |
| A different lockfile, stale installed metadata, missing executables or missing source uses the existing package manager install.                                                             | e2e `install-bootstrap-test.ts`, fallback cases    |
| A normal Expo install still reports its own outcome.                                                                                                                                         | `installAsync-test.ts`, JSON report                |

Use a forced filesystem clone because macOS `cp -c` can silently copy bytes. Stage the whole tree
beside its destination and publish it with a rename. Without clone support, the caller uses its
package manager. The copy is limited to `node_modules`; native build state and Expo caches are
outside it. Skip nested worktrees and layouts that require external links or install scripts.

npm workspaces can populate other directories. Bun, pnpm and Yarn use different install metadata
or layouts, including Yarn Plug'n'Play. They use the package manager path until the CLI can prove
their installed trees match the lockfile and are usable from a different checkout.
