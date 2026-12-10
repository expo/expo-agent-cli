// @ref llp/0006-agent-native-cli-surface.rfc.md §Shared instruction files
import fs from 'fs';
import path from 'path';

import { readProjectPackageJsonAsync } from '../project/nodeModules';
import { discoverSkillsAsync } from '../skills/discovery';
import type { DiscoveredSkill } from '../skills/types';
import {
  AGENTS_MD_FILE,
  parseManagedInstructions,
  replaceManagedBlock,
  resolveAgentsMdPathAsync,
  writeManagedBlockAsync,
} from './agentsMd';
import { generateAgentsMdBlock } from './content';
import { collectPackageSkillsAsync, type PackageSkillEntry } from './skillIndex';
import type { AgentsMdRewriteResult } from './types';

/** Shared by setup and scaffolding, including projects whose dependencies are not installed. */
export async function writeProjectInstructionsAsync(
  projectRoot: string,
  discovered?: DiscoveredSkill[] | null
): Promise<AgentsMdRewriteResult> {
  discovered ??= await discoverSkillsAsync(projectRoot).catch(() => null);
  const packageSkills =
    discovered == null ? null : await collectPackageSkillsAsync(projectRoot, discovered);
  return writeManagedBlockAsync(projectRoot, await renderBlockAsync(projectRoot, packageSkills));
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
  const contents = await fs.promises
    .readFile(path.join(projectRoot, AGENTS_MD_FILE), 'utf8')
    .catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
  if (contents == null) return;
  const {
    lines,
    blocks: [block],
  } = parseManagedInstructions(contents);
  if (!block) return;
  const filePath = await resolveAgentsMdPathAsync(projectRoot);
  const packageSkills = await collectPackageSkillsAsync(
    projectRoot,
    skills ?? (await discoverSkillsAsync(projectRoot))
  );
  const next = replaceManagedBlock(
    lines,
    block,
    await renderBlockAsync(projectRoot, packageSkills)
  );
  if (next !== contents) await fs.promises.writeFile(filePath, next);
}

async function renderBlockAsync(
  projectRoot: string,
  packageSkills: PackageSkillEntry[] | null
): Promise<string> {
  const packageJson = await readProjectPackageJsonAsync(projectRoot);
  return generateAgentsMdBlock({ projectName: packageJson?.name ?? null, packageSkills });
}
