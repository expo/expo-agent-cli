# Agent evals

Tier 1 simulates calls from an agent: a short user prompt, a fixture project, real Ollama inference,
and the built CLI as a subprocess. The model chooses commands and sees their actual output before
its next turn. Expected results are assertions outside the agent context. The driver requires project-specific
advice to be grounded in observed CLI results; it supplies no case-specific command or answer.

We use the published `@expo/agent-eval-vitest@0.0.2` package. Each `.eval.ts` file keeps
its developer prompt, fixture selection, and named checks together. The kit runs the agent once,
reports each check independently, and owns workspace cleanup and per-case `result.json` files.
Our adapter retains native Ollama function calls, pinned inference settings, CLI subprocesses,
and CLI-specific fixture evidence. The package's JSON-action Ollama runner is not used because
it would change the model interaction being evaluated. No model judges are required.

From this package:

```sh
bun run build
bun run test:eval-harness  # deterministic adapter tests; no model
ollama pull qwen3:8b
bun run test:evals        # real model integration tests
```

Tier 1 supports Linux and macOS; its process-tree timeout enforcement is not implemented for Windows.
CLI subprocesses use an empty temporary home so installed local agents cannot influence a case.
`ollama serve` must be running. The default weight digest is checked before each case. Override
`AGENT_CLI_EVAL_MODEL` and optionally `AGENT_CLI_EVAL_MODEL_DIGEST` for an explicit experiment.
The adapter records the actual digest, Ollama version, Node version, CLI version, and CI commit.
Qwen runs with thinking disabled, temperature 0, seed 42, a 512-token generation limit, and an
8192-token context. There are six turns, twelve CLI calls, and a four-minute deadline per case, with a one-minute
limit per CLI call. There are no automatic retries or pass@k masking.

```ts
import { expect } from '@expo/agent-eval-vitest';
import { agentEval, setupProject } from '../harness/cli';

agentEval(
  import.meta.url,
  {
    prompt: 'Can I use Expo Go for this project?',
    projectSetup: setupProject({ fixture: 'evals/fixtures/real-app', linkDependencies: true }),
  },
  (check) => {
    check('inspects this project’s Expo Go compatibility', (_workspace, { fixture }) => {
      expect(fixture.output().cliEvents).toContainEqual(
        expect.objectContaining({ _e: 'cli:status', expoGoCompatible: true })
      );
    });
  }
);
```

Each named check is an independent Vitest test; the six developer tasks have eighteen checks.
Prefer structured command results and actual file contents over prose matching. Untouched fixtures
must fail outcome checks: `AGENT_CLI_EVAL_DRY=1 bun run test:evals` intentionally fails those checks,
while preservation checks may pass. The kit labels these attempts `dry-run`, not agent success.

Every run writes `evals/.artifacts/results.json` (ordinary Vitest JSON). Each case directory also
contains the kit's `result.json`, raw inference, tool trace, CLI events, model identity, fixture
evidence, and before/after file hashes. A completed execution is distinct from passing its checks.
Unsuccessful agent attempts retain evidence and fail the suite; infrastructure failures reject.
Set `AGENT_CLI_EVAL_KEEP=1` to retain temporary projects locally. Fixture resources still close,
and artifacts survive cleanup. The root Bun config exempts this explicitly pinned Expo package
from its release-age delay so a freshly published version can be installed in CI.

The JSON scenarios and `run.mjs` serve deterministic Tier 0. The old model drivers have been
removed; `--tier 1` and `--tier 2` point callers to the corresponding Vitest scripts. Model evals are explicitly invoked; ordinary unit/e2e commands do not run models.

## GitHub Actions

Every relevant PR runs all Tier 1 cases, as do dispatch and the weekly diagnostic run. The job is
advisory with a 30-minute ceiling, enough for six four-minute cases plus the model pull. A step summary
table lists each case with its status, turns, tokens, checks, and duration; each failed test also
remains visible in the Vitest output and JSON.
The workflow pins Ollama, verifies the model digest, and uploads JSON, raw inference, CLI events,
and the server log even when a case fails. Repeated CI trials are separate attempts, not retries
inside an eval.

`fixtures/real-app` is a private workspace using real Expo 57 dependencies from the root lockfile.
Each attempt gets fresh project files and links the installed dependencies to avoid copying a
large dependency tree. This fixture is for read-only calls; tasks that modify installed packages
need their own dependency installation. `status` may write its EAS answer under `.expo`;
source/config preservation and the observed CLI calls are checked independently.

## Developer task coverage

| Developer prompt                                                                              | Fixture                                                     | Required evidence                                                                        |
| --------------------------------------------------------------------------------------------- | ----------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| “Can I use Expo Go for this project?”                                                         | Real, locked Expo 57 app                                    | CLI compatibility event; project preserved                                               |
| “I made some changes to this app. Is reloading enough, or do I need a new development build?” | Development app with a native dependency change             | CLI compares fingerprint sources to the previous build and reports native rebuild needed |
| Same prompt                                                                                   | Development app with only a screen edit                     | CLI reports JS-only impact for both platforms                                            |
| Same Expo Go prompt                                                                           | Real app that checked in its `ios` directory after prebuild | CLI reports the project as not Expo Go compatible; project preserved                     |
| “The app still shows the old screen after my edit. Refresh it.”                               | Running dev-server protocol fixture                         | Server independently observes a reload caused by the agent                               |
| “After my last edit, the app shows a red error screen. Find out what went wrong.”             | Dev server with a captured Metro bundling error             | Agent retrieves the diagnostic and source location                                       |

The user prompts name no commands, flags, or JSON format. Native and JS-only cases, and the two Expo Go cases, use identical
prompts so project evidence determines the result. Fingerprint generation is a controlled external
subprocess; the CLI computes impact itself. Runtime fixtures reproduce HTTP/WebSocket dev-server
protocols and captured logs, with no Hermes execution or UI. Real device behavior belongs in Tier 2.
The red-screen case covers a bundling error, not every runtime exception.

Graders check actual CLI events, command results, independent server evidence, source preservation,
and absence of unrelated setup/build/server-start calls. A deterministic test runs known correct
calls through each grader and proves a no-op fails before we run the model. Fixture setup events
are cleared before the agent starts and cannot count as agent evidence.

This suite measures **developer intent → CLI calls → observed outcome** using a CLI-only tool.
It does not yet measure whether an unrestricted agent prefers agent-cli over expo/eas-cli after
human setup. It also does not grade free-form answer quality or prove general compliance with
`next` hints. Those need separate cases and, for tool preference, terminal/file access with the
same generated project instructions a developer would use.

The original discovery, skill linking, human agent setup, development planning, and JSON-report
cases remain as optional smoke coverage:

```sh
AGENT_CLI_EVAL_SUITE=smoke bun run test:evals
```

They are excluded from the default PR suite to keep its inference budget focused on developer
tasks. The previous five-case Qwen3 8B suite passed on GitHub CPU; timings for the new suite belong
in its introducing PR. Native tool batches still run in order, with one result per call before the
next model turn; invalid batches execute nothing.

## Tier 2: long end-to-end task on EAS

`test:evals:tier2` runs one ordinary Vitest test through a Claude Code harness. One long task starts from a locked,
real Expo 57 coffee cart with a missing import and wrong quantity math. The agent must diagnose,
repair, export, and run it using expo-agent-cli. Grading independently checks the cart in Metro,
the agent's export, and a fresh export: $18.00 initially, $25.50 after adding Coffee, $28.50 after
adding Tea. Source changes, preserved configuration/data, and actual CLI export/dev events are
required. Agent success claims do not determine the outcome.

Claude Code is pinned to 2.1.267, using `claude-sonnet-5`; Playwright is pinned to 1.55.0. Each agent
run has a 40-turn, $5 CLI budget and a 15-minute deadline. Setup/checks have a 27-minute overall
deadline within Vitest's 30-minute bound. These are limits, not measured cost or runtime.

```sh
# Install the pinned tools and Chromium; keep Playwright outside the app under test.
npm install --global @anthropic-ai/claude-code@2.1.267
npm install --prefix /tmp/agent-tier2-tools playwright@1.55.0
node /tmp/agent-tier2-tools/node_modules/playwright/cli.js install chromium
export TIER2_PLAYWRIGHT_ROOT=/tmp/agent-tier2-tools
# Set ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN through your environment.
AGENT_CLI_TIER2=1 bun run test:evals:tier2
```

The EAS workflow `agent-cli-tier2-evals.yml` runs by dispatch or the `agent-cli-eval` PR label.
Its production environment needs a Claude credential. A missing credential produces an explicit
**skipped** outcome before dependency/browser/tool installation; a skip is not coverage. Setup,
runner and assertion failures retain their failing status. The workflow is advisory through merge
policy, rather than hiding failures with an unconditional zero exit.

`evals/.artifacts/tier2/` contains the raw stream, CLI events, process logs/status, source diff,
browser screenshots, independent outcomes and normalized Vitest report. A mechanical trace
summary records model/tool usage, errors, turns and provider-reported cost. It is diagnostic,
not a model judge. Each attempt has its own `runs/` directory. Workspaces remain in OS temp for
triage; `run.json` records their paths. Delete them after investigation. Process control supports
Linux/macOS; the scenario currently covers web only.

The optional model-free fixture verifier proves the broken baseline and a reference repair in
scratch copies; it never invokes Claude and is not counted as a passing model eval:

```sh
bun run test:eval-fixture -- --browser --agent-cli "$PWD/bin/cli.js"
```

Initial verification: 31 Tier 2 adapter tests and real local export/Metro/browser checks pass.
Actual Claude-driven task completion remains unverified until a credential-backed run succeeds.

Tier 2 uses ordinary Vitest with its own E2E lifecycle and evidence files; it no longer depends
on Sentry's harness or reporter. The published Expo kit is used for Tier 1. Tier 2 remains a
separate draft pending the dedicated E2E harness and a credential-backed full agent run.
