// @ref llp/0006-agent-native-cli-surface.rfc.md §Shared instruction files
import fs from 'fs';
import path from 'path';

import { readProjectPackageJsonAsync } from '../project/nodeModules';
import { getAllAgents } from '../skills/agents';
import { discoverSkillsAsync } from '../skills/discovery';
import type { DiscoveredSkill } from '../skills/types';
import {
  AGENTS_MD_FILE,
  applyManagedBlock,
  BLOCK_START,
  resolveAgentsMdPathAsync,
  writeManagedBlockAsync,
} from './agentsMd';
import { generateAgentsMdBlock } from './content';
import { collectLinkedSkillsAsync, type LinkedSkill } from './skillIndex';
import type { AgentsMdResult } from './types';

/** Shared by setup and scaffolding, including projects whose dependencies are not installed. */
export async function writeProjectInstructionsAsync(
  projectRoot: string,
  discovered?: DiscoveredSkill[] | null
): Promise<AgentsMdResult> {
  discovered ??= await discoverSkillsAsync(projectRoot).catch(() => null);
  const linkedSkills =
    discovered == null
      ? null
      : await collectLinkedSkillsAsync(
          projectRoot,
          discovered,
          getAllAgents().map((agent) => agent.skillsDir)
        );
  return writeManagedBlockAsync(projectRoot, await renderBlockAsync(projectRoot, linkedSkills));
}

/**
 * Rewrite an existing managed block after a skill sync, an auto-sync or a cleanup. Creates no file
 * and changes nothing outside the markers. The block states no project fact, so a rerun on the
 * same links writes the same bytes; a block that an older version wrote is replaced as a whole.
 *
 * @ref llp/0003-knowledge-tools-and-skills.rfc.md §Instruction skill index
 */
export async function refreshProjectInstructionsAsync(
  projectRoot: string,
  skills: DiscoveredSkill[],
  skillsDirs: string[]
): Promise<void> {
  const contents = await fs.promises
    .readFile(path.join(projectRoot, AGENTS_MD_FILE), 'utf8')
    .catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
  if (contents == null) return;
  // Git for Windows checks files out with CRLF line endings, and the markers are matched by line.
  const crlf = contents.includes('\r\n');
  const lf = crlf ? contents.replace(/\r\n/g, '\n') : contents;
  if (!lf.split('\n').includes(BLOCK_START)) return;
  const filePath = await resolveAgentsMdPathAsync(projectRoot);
  const rewritten = applyManagedBlock(
    lf,
    await renderBlockAsync(
      projectRoot,
      await collectLinkedSkillsAsync(projectRoot, skills, skillsDirs)
    )
  );
  const next = crlf ? rewritten.replace(/\n/g, '\r\n') : rewritten;
  if (next !== contents) await fs.promises.writeFile(filePath, next);
}

async function renderBlockAsync(
  projectRoot: string,
  linkedSkills: LinkedSkill[] | null
): Promise<string> {
  const packageJson = await readProjectPackageJsonAsync(projectRoot);
  return generateAgentsMdBlock({ projectName: packageJson?.name ?? null, linkedSkills });
}
