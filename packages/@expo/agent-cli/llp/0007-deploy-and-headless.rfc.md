# 0007: Deploy and headless project creation

**Type:** RFC
**Status:** Active
**Systems:** EAS Hosting; launch.expo.dev; EAS auth; `create-expo`; `src/deploy/`; `src/new/`
**Author:** Kudo (drafted with Tuft agent)
**Date:** 2026-08-20
**Revised:** 2026-08-30
**Related:** [[0001-agentic-cli-on-expo-cli]], [[0006-agent-native-cli-surface]], [[0010-agent-conventions]]

## Summary

`deploy` ships a web or native app. `new` creates a project with no TTY. Cloudflare Workers tools, chat-driven development, and device-code auth are not in v1.

## deploy

One command, two rails: web via EAS Hosting, native via launch.expo.dev. The orchestration is deterministic (export, upload, URLs back). It pairs with smart `dev` ([[0004-smart-start-and-project-state]]): one command to run, one to ship.

### Native rail

launch.expo.dev consumes project source as one gzip tarball. It generates and runs the EAS workflow itself. `@expo/agent-cli deploy --native` delegates to `create-launch` as a subprocess. [confirmed, Kudo, 2026-08-22] The tarball, the auth, and the upload stay on the other side of the process boundary.

- Resolution order: the project bin, then PATH, then `npx create-launch@latest`. Always `--json`.
- `--upload-root <dir>` runs the subprocess from that directory with `--project <app>`.
- Auth failure maps to `Try: npx expo login`. A machine-readable error object from `create-launch --json` is a recorded upstream ask. Today the auth case is scraped from stderr.
- The browser handoff is a required UX step. App Store setup needs a browser Apple login. Launch sessions expire after 8 hours. The expiry is hardcoded because the service returns no `expiresAt`.
- `--platform` and `--profile` are typed errors. A launch covers both platforms.

### Web rail

`deploy --web` is two subprocesses: `expo export --platform web`, then `eas deploy`. A successful run prints the project, the targets, the export directory, and the web URL. Follow-ups name the URL and `npx eas deploy --prod`. A preview deployment is what `eas deploy` makes without `--prod`.

A bundler that cannot export is a project defect. `deploy` reports it, names `Try: npx expo export --platform web`, and exits 1. Exit 7 is a step only a person can complete ([[0010-agent-conventions]]).

### An unlinked project

The app config decides it: after a failed deploy, a signed-in account and no `extra.eas.projectId` is an unlinked project ([[0027-everything-on-eas]] §What EAS said). The `Why:` also quotes what EAS printed.

1. The fix is the non-interactive form: `eas init --account <name> --non-interactive` to create, `eas init --id <project-id> --non-interactive` to link. Both are in the `How:`. The account is the `owner` of the app config, else the only account of `eas whoami --json`. With more than one account, the `How:` lists them (e2e `deploy-test.ts`).
2. A generic needs-human row must not overwrite a fix the site already knows. `handoffOr` prefers the diagnosis's own command when there is one.

## new

`@expo/agent-cli new <dir> [--name] [--template <template> | --example <example>] [--no-install] [--no-git] [--json]` runs `create-expo --yes --no-install` as a subprocess, installs the dependencies, does a git init when appropriate, and offers follow-ups into the new project. Zero-TTY is asserted in e2e.

`create-expo` writes the files and makes the repository. `new` does each step after that itself, because `create-expo` exits 0 when its own install fails. Each step then has an outcome of its own. The rules, enforced by e2e `new-test.ts`:

| What happens                            | What `new` reports                                                                                                                     |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| the scaffold fails                      | `created: false`, and the exit code of `create-expo`                                                                                   |
| a signal stops the scaffold             | `created: false`, exit code 128 + the signal, and no install starts                                                                    |
| the install fails, or a signal stops it | `created: true`, `installed: false`, the end of the package manager output in `errors`, the install first in `followups`, exit code 20 |
| `--no-install`                          | `created: true`, `installed: false`, no error, the install first in `followups`, exit code 0                                           |
| `create-expo` made the repository       | its initial commit holds the lockfile, `AGENTS.md` and the `--name` change                                                             |

- `installed` is true when the package manager exits 0 and each declared package resolves. An `expo` in a parent directory does not hide a failed install.
- The package manager is the one of the workspace that the project is in, or else the one that started `new`, or else npm. `create-expo` configures the project for the same one.
- The install can change a lockfile on CI too, because a new project does. So can the install that `new` names as a next step.
- After a signal stops the install, `new` starts no docs sync.
- `new` prints one set of next steps, its own. The output of `create-expo` appears only when the scaffold fails.
- `new` does not set up iOS native dependencies. `expo run:ios` installs the pods. For a template with an `ios` directory that uses Swift Package Manager, a follow-up names the setup command.

`--template` (`-t`) and `--example` (`-e`) forward their values unchanged to `create-expo`. Both require an explicit, non-empty value to preserve headless creation, and cannot be combined. Template and example availability is resolved by the scaffolder. [observed, 2026-09-16]

`--no-git` leaves no repository that `create-expo` made, and never removes a repository that was in the directory before the command, whether or not the directory existed. Enforced by e2e `new-test.ts`.

After successful scaffolding, `new` writes the same project-root `AGENTS.md` instructions as `agents:setup`, including migration of all wrapped and registered passthrough Expo command examples and `expo-doctor`, as described in [[0006-agent-native-cli-surface]] §Shared instruction files. This also runs with `--no-install`, where unavailable installed-package facts remain unknown. It does not run agent installers or interactive setup. [confirmed, Kudo, 2026-09-08; expanded command migration, 2026-09-09]

The JSON report adds `agentsMd` (created/updated/skipped, or null) and `errors`. An instruction failure preserves `created: true` and the scaffold, reports the error, and exits 20. A failed scaffold does not write instructions and retains the scaffolder's exit code. [observed]

EAS init, a first-boot check, and the one-line-description form are not in v1.
