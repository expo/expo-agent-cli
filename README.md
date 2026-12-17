# expo-agent-cli

Monorepo for Expo's agent CLI.

**One-time setup:** run `npx @expo/agent-cli agents:setup` so your coding agent uses agent-cli and Expo skills for Expo work.

**Usage:** see the [`@expo/agent-cli` README](packages/@expo/agent-cli/README.md).

## Packages

- [`@expo/agent-cli`](./packages/@expo/agent-cli) — the agent-native CLI
- [`expo-agent-cli`](./packages/expo-agent-cli) — npm alias for [`@expo/agent-cli`](https://www.npmjs.com/package/@expo/agent-cli)

## Development

From the repository root:

```sh
bun install --frozen-lockfile
bun run check
```

`check` verifies formatting, CLI types and lint, and the repository, alias, and CLI unit tests.
It does not build the CLI. For process-level coverage, run `bun run test:e2e`; it builds first.
Both commands are model-free. Live device tests and model evals have separate prerequisites in
the [live-test guide](packages/@expo/agent-cli/e2e-live/README.md) and
[eval guide](packages/@expo/agent-cli/evals/README.md).

For a focused change:

```sh
bun run test:cli -- src/impact/__tests__/classify-test.ts
bun run test:e2e -- help-test
bun run format README.md
```

`bun run test` runs both test runners; bare `bun test` does not run the supported combined suite.
`bun run test:repo` runs only the release-script and alias-launcher tests. `oxfmt` owns formatting
for the whole repository through `.oxfmtrc.json`.

## Finding the right code

Read the [CLI package guide](packages/@expo/agent-cli/AGENTS.md) before editing.
The [design index](packages/@expo/agent-cli/llp/0000-expo-monorepo.explainer.md) links
the subsystem contracts; follow the `@ref llp/...` comments in code for the relevant decision.

| Working on                      | Start here                                                                                                                       |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Command routing, flags, or help | [`src/cli.ts`](packages/@expo/agent-cli/src/cli.ts), [`src/commandRegistry.ts`](packages/@expo/agent-cli/src/commandRegistry.ts) |
| CLI behavior                    | The command's directory under [`src/`](packages/@expo/agent-cli/src), with tests in `__tests__/`                                 |
| Process boundaries              | [`e2e/`](packages/@expo/agent-cli/e2e), which runs the built CLI against fixtures and subprocess stubs                           |
| npm alias                       | [`packages/expo-agent-cli/src/`](packages/expo-agent-cli/src); run `bun run bundle` after edits                                  |
| Releases or CI                  | [`scripts/`](scripts) and [`.github/workflows/`](.github/workflows)                                                              |

## Updating the Expo app instructions

Edit the managed block in [expo/llm-configs](https://github.com/expo/llm-configs/blob/main/expo-app/AGENTS.md). Keep the line `No package skills are available.` inside the package skills markers. The CLI replaces that line with the app’s package skills.

Run `bun scripts/publish.ts --dry-run` to preview a release. When bumping `@expo/agent-cli`, the script fetches the block at the current `llm-configs/main` commit. If the instructions changed, review the diff and confirm in a terminal. The script commits the snapshot and its source SHA alongside the version bump. A revision-only change needs no prompt.

Retrying the same version reuses the committed snapshot. The workflow checks the release commit before building, tests the bundled instructions, and records the source SHA in `build/llm-configs-revision.txt` in the npm package. Neither the build nor the installed CLI fetches the template.
