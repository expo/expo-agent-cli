// @ref llp/0006-agent-native-cli-surface.rfc.md §The `@expo/agent-cli` launcher, §Errors are prompts
// Shared contract of `@expo/agent-cli agents:setup`: what the command was asked to do, and what it did.
import type { DocsAutoSyncResult } from '../docs/autoSync';

export interface SetupOptions {
  /** Agent ids from `--agent`, resolved the same way `@expo/agent-cli skills:sync` resolves them. */
  agents: string[];
  /** Maintain the shared instructions and Claude import. Disabled by `--no-agents-md`. */
  agentsMd: boolean;
  /** Link the agent skills of the installed packages. Disabled by `--no-agent-skills`. */
  agentSkills: boolean;
  /** Sync the Expo docs of the project's SDK. Disabled by `--no-docs`. */
  docs?: boolean;
  /** Install official Expo plugins or skills. Disabled by --no-plugins. */
  plugins?: boolean;
  /** Accept the setup plan without prompting. */
  yes?: boolean;
  /** Install in the project instead of user home. Requires an Expo project. */
  project?: boolean;
  /** Print the report as one JSON object instead of the text summary. */
  json?: boolean;
}

/** What happened to the managed block. `skipped` means the file already held this exact block. */
export type AgentsMdAction = 'created' | 'updated' | 'skipped';

export interface AgentsMdResult {
  /** Project-relative path of the maintained file, always `AGENTS.md`. */
  path: string;
  action: AgentsMdAction;
}

export interface AgentsMdRewriteResult extends AgentsMdResult {
  /** Changed lines outside the block, numbered from 1 in the original file. */
  rewrittenLines: { line: number; before: string; after: string }[];
}

export interface SetupSkillsResult {
  /** False only when the sync was skipped, which `--no-agent-skills` never reaches. */
  synced: boolean;
  /** Skills the installed packages ship. */
  discovered: number;
  /** Packages those skills come from. */
  packages: number;
  /** Agent ids the skills were linked for. */
  agents: string[];
  /** Project-relative directories the links live in, e.g. `[".claude/skills"]`. */
  skillsDirs: string[];
}

/** The whole answer of one `@expo/agent-cli agents:setup` run, and the shape `--json` prints. */
export interface SetupReport {
  projectRoot: string | null;
  scope: SetupScope;
  cancelled: boolean;
  plugins: PluginSetupResult[];
  errors: string[];
  /** Null when `--no-agent-skills` skipped the sync. */
  skills: SetupSkillsResult | null;
  /** Null when `--no-agents-md` skipped the file. */
  agentsMd: AgentsMdRewriteResult | null;
  /** The Claude import, when Claude was selected and instruction setup ran. */
  claudeMd: ClaudeMdResult | null;
  /** The docs sync. Null without a project, or when `--no-docs` skipped it. */
  docs: DocsAutoSyncResult | null;
  /** Agent ids this run targeted, from the flags, the cached selection, or detection. */
  agents: string[];
  /** Setup notes that are not failures, such as skipped project phases. */
  notes: string[];
}

export type SetupScope = 'user' | 'project';

export interface InstallCommand {
  command: string;
  args: string[];
}

export interface AgentInstallPlan {
  agent: string;
  name: string;
  provider: 'claude' | 'codex' | 'skills';
  scope: SetupScope;
  destination: string;
  commands: InstallCommand[];
}

export interface PluginSetupResult {
  agent: string;
  provider: AgentInstallPlan['provider'];
  scope: SetupScope;
  destination: string;
  status: 'installed' | 'already-present' | 'failed';
  reason: string | null;
}

export interface ClaudeMdResult {
  path: 'CLAUDE.md';
  action: AgentsMdAction;
}
