// @ref llp/0006-agent-native-cli-surface.rfc.md §Shared instruction files
import { checkExpoGoCompatibilityAsync } from '../project/expoGo';
import { readProjectNativeDirsAsync } from '../project/nativeCode';
import {
  isInstalledDependencyAsync,
  listDependencyNames,
  readProjectPackageJsonAsync,
  readSdkVersionAsync,
} from '../project/nodeModules';
import { getAllAgents } from '../skills/agents';
import { discoverSkillsAsync } from '../skills/discovery';
import type { DiscoveredSkill } from '../skills/types';
import { refreshManagedBlockAsync, writeManagedBlockAsync } from './agentsMd';
import { generateAgentsMdBlock } from './content';
import { collectLinkedSkillsAsync } from './skillIndex';
import type { AgentsMdResult } from './types';

/** Shared by setup and scaffolding, including projects whose dependencies are not installed. */
export async function writeProjectInstructionsAsync(
  projectRoot: string,
  discovered?: DiscoveredSkill[] | null
): Promise<AgentsMdResult> {
  return writeManagedBlockAsync(projectRoot, await generateBlockAsync(projectRoot, discovered));
}

/**
 * Regenerate the block after a command changed the facts it states, such as `install`.
 * Returns null when the project has no managed block, so nothing is created.
 */
export async function refreshProjectInstructionsAsync(
  projectRoot: string
): Promise<AgentsMdResult | null> {
  return refreshManagedBlockAsync(projectRoot, () => generateBlockAsync(projectRoot));
}

async function generateBlockAsync(
  projectRoot: string,
  discovered?: DiscoveredSkill[] | null
): Promise<string> {
  const packageJson = await readProjectPackageJsonAsync(projectRoot);
  // The facts of the project-state probe that the block states, without its fingerprint.
  const [sdkVersion, nativeDirs, usesDevClient, expoGo] = await Promise.all([
    readSdkVersionAsync(projectRoot),
    readProjectNativeDirsAsync(projectRoot),
    isInstalledDependencyAsync(projectRoot, listDependencyNames(packageJson), 'expo-dev-client'),
    checkExpoGoCompatibilityAsync(projectRoot),
  ]);
  discovered ??= await discoverSkillsAsync(projectRoot).catch(() => null);
  const linkedSkills =
    discovered == null
      ? null
      : await collectLinkedSkillsAsync(
          projectRoot,
          discovered,
          getAllAgents().map((agent) => agent.skillsDir)
        );
  return generateAgentsMdBlock({
    state: { sdkVersion, nativeDirs, usesDevClient, expoGo },
    projectName: packageJson?.name ?? null,
    linkedSkills,
  });
}
