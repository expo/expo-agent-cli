// @ref llp/0006-agent-native-cli-surface.rfc.md §Shared instruction files
import { discoverSkillsAsync } from '../skills/discovery';
import type { DiscoveredSkill } from '../skills/types';
import { hasManagedBlockAsync, writeManagedBlockAsync } from './agentsMd';
import { generateAgentsMdBlock } from './content';
import { collectPackageSkillsAsync } from './skillIndex';
import type { AgentsMdResult } from './types';

/** Shared by setup and scaffolding, including projects whose dependencies are not installed. */
export async function writeProjectInstructionsAsync(
  projectRoot: string,
  discovered?: DiscoveredSkill[] | null
): Promise<AgentsMdResult> {
  discovered ??= await discoverSkillsAsync(projectRoot).catch(() => null);
  const packageSkills =
    discovered == null ? null : await collectPackageSkillsAsync(projectRoot, discovered);
  return writeManagedBlockAsync(projectRoot, generateAgentsMdBlock({ packageSkills }));
}

/**
 * Refresh the managed block after skill sync. Keep existing user text and skip unmanaged files.
 *
 * @ref llp/0003-knowledge-tools-and-skills.rfc.md §Instruction skill index
 */
export async function refreshProjectInstructionsAsync(
  projectRoot: string,
  skills?: DiscoveredSkill[]
): Promise<void> {
  if (!(await hasManagedBlockAsync(projectRoot))) return;
  const packageSkills = await collectPackageSkillsAsync(
    projectRoot,
    skills ?? (await discoverSkillsAsync(projectRoot))
  );
  await writeManagedBlockAsync(projectRoot, generateAgentsMdBlock({ packageSkills }), {
    blockOnly: true,
  });
}
