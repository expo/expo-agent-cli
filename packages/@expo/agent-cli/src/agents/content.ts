// @ref llp/0006-agent-native-cli-surface.rfc.md §Shared instruction files
import { FALLBACK_PROGRAM_NAME, PROGRAM_NAME } from '../programName';
import { renderSkillIndex, type PackageSkillEntry } from './skillIndex';
import template from './template.json';
import { EMPTY_SKILLS } from './templateFormat';

export interface AgentsMdContext {
  /** Verified package skills reachable through project-local agent links. */
  packageSkills: PackageSkillEntry[] | null;
}

// Edit expo/llm-configs:expo-app/AGENTS.md. The version bump pins the offline snapshot.
export function generateAgentsMdBlock({ packageSkills }: AgentsMdContext): string {
  return template.lines
    .map((line) =>
      line === EMPTY_SKILLS
        ? renderSkillIndex(packageSkills)
        : line.replaceAll(FALLBACK_PROGRAM_NAME, () => PROGRAM_NAME)
    )
    .join('\n');
}
