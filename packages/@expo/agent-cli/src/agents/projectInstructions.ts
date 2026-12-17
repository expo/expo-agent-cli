// @ref llp/0006-agent-native-cli-surface.rfc.md §Shared instruction files
import fs from 'fs';
import path from 'path';

import { discoverSkillsAsync } from '../skills/discovery';
import type { DiscoveredSkill } from '../skills/types';
import {
  AGENTS_MD_FILE,
  applyManagedBlock,
  resolveAgentsMdPathAsync,
  writeManagedBlockAsync,
} from './agentsMd';
import { generateAgentsMdBlock } from './content';
import { collectPackageSkillsAsync } from './skillIndex';
import { BLOCK_END, BLOCK_START } from './templateFormat';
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
  const contents = await fs.promises
    .readFile(path.join(projectRoot, AGENTS_MD_FILE), 'utf8')
    .catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
  if (contents == null) return;
  // Git for Windows checks files out with CRLF line endings, and setup appends an LF block, so
  // markers are matched without `\r`, the block keeps its own line ending, and the rest is kept.
  const lines = contents.split('\n');
  const bare = lines.map((line) => line.replace(/\r$/, ''));
  const start = bare.indexOf(BLOCK_START);
  if (start < 0) return;
  const filePath = await resolveAgentsMdPathAsync(projectRoot);
  const packageSkills = await collectPackageSkillsAsync(
    projectRoot,
    skills ?? (await discoverSkillsAsync(projectRoot))
  );
  const rewritten = applyManagedBlock(
    bare.join('\n'),
    generateAgentsMdBlock({ packageSkills })
  ).split('\n');
  const end = bare.indexOf(BLOCK_END, start);
  const block = rewritten.slice(start, rewritten.indexOf(BLOCK_END, start) + 1);
  // The end marker keeps its own ending, since a file can end on it without a newline.
  const eol = lines[start]!.endsWith('\r') ? '\r' : '';
  const lastEol = lines[end]!.endsWith('\r') ? '\r' : '';
  const blockLines = block.map((line, i) => line + (i === block.length - 1 ? lastEol : eol));
  const next = [...lines.slice(0, start), ...blockLines, ...lines.slice(end + 1)].join('\n');
  if (next !== contents) await fs.promises.writeFile(filePath, next);
}
