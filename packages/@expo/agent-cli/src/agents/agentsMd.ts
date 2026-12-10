// @ref llp/0006-agent-native-cli-surface.rfc.md §Surface improvements
// One managed block inside a file the user owns. Supported Expo command instructions are
// migrated to agent-cli; other instructions outside the markers are preserved.
import fs from 'fs';
import path from 'path';

import { forwardedCommands } from '../commandRegistry';
import { PROGRAM_PREFIX } from '../programName';
import { CommandError } from '../utils/errors';
import { nextFence } from '../utils/markdownFence';
import type { AgentsMdRewriteResult, ClaudeMdResult } from './types';

/** The file the block is maintained in, relative to the project root. */
export const AGENTS_MD_FILE = 'AGENTS.md';

export const BLOCK_START = '<!-- BEGIN EXPO AGENT CLI MANAGED BLOCK -->';
export const BLOCK_END = '<!-- END EXPO AGENT CLI MANAGED BLOCK -->';

const EXPO_COMMANDS = new Set(['install', 'start', 'add', ...forwardedCommands]);

type BlockRange = { start: number; end: number };

/** Lines are split on LF so a splice can retain the original CRLF bytes. */
export function findManagedBlock(lines: string[]): BlockRange | null {
  const markers: { line: string; index: number }[] = [];
  let fence: string | null = null;
  let markersBeforeFence = 0;
  for (const [index, rawLine] of lines.entries()) {
    const line = rawLine.replace(/\r$/, '');
    const next = nextFence(line, fence);
    if (!fence && next) markersBeforeFence = markers.length;
    // A closed example can contain marker text without owning an instructions block.
    if (fence && !next) markers.length = markersBeforeFence;
    fence = next;
    if (line === BLOCK_START || line === BLOCK_END) markers.push({ line, index });
  }
  const openingIndex = markers.findIndex(({ line }) => line === BLOCK_START);
  if (openingIndex < 0) return null;
  const closing = markers[openingIndex + 1];
  if (closing?.line !== BLOCK_END) {
    throw new CommandError(
      'AGENTS_MD_UNCLOSED_BLOCK',
      `${AGENTS_MD_FILE} has a "${BLOCK_START}" marker without a matching "${BLOCK_END}" marker, so the managed block has no end and rewriting it would delete the rest of the file. Add the end marker back, or delete the start marker to let the block be appended again, then run the command again.`
    );
  }
  return { start: markers[openingIndex]!.index, end: closing.index };
}

/** Keep the opening marker's newline style and the closing marker's original terminator. */
export function replaceManagedBlock(
  lines: string[],
  { start, end }: BlockRange,
  body: string
): string {
  const eol = lines[start]!.endsWith('\r') ? '\r\n' : '\n';
  const bodyLines = body.replace(/(?:\r?\n)+$/, '').split(/\r?\n/);
  const block = [BLOCK_START, ...bodyLines, lines[end]!].join(eol);
  return [...lines.slice(0, start), block, ...lines.slice(end + 1)].join('\n');
}

export function applyManagedBlock(
  contents: string | null,
  body: string,
  rewriteUserLine?: (line: string, index: number) => string
): string {
  const lines = contents ? contents.split('\n') : [];
  const block = findManagedBlock(lines);
  if (rewriteUserLine) {
    let offset = 0;
    let nextBlock = block;
    for (let index = 0; index < lines.length; index++) {
      if (nextBlock && index === offset + nextBlock.start) {
        index = offset + nextBlock.end;
        // Earlier CLI versions could append a second block to a CRLF file.
        offset = index + 1;
        nextBlock = findManagedBlock(lines.slice(offset));
      } else {
        lines[index] = rewriteUserLine(lines[index]!, index);
      }
    }
  }
  if (block) return withTrailingNewline(replaceManagedBlock(lines, block, body));

  const wrapped = [BLOCK_START, body.replace(/\n+$/, ''), BLOCK_END].join('\n');
  // Append after the user's content, separated by one blank line.
  if (!contents) return wrapped + '\n';
  while (lines.at(-1) === '') lines.pop();
  return [...lines, '', wrapped, ''].join('\n');
}

/**
 * Write the managed block into the project's `AGENTS.md`, creating the file when it is missing.
 *
 * A file that already holds this exact block is left untouched, so the report can say `skipped`
 * and a rerun never shows up in `git status`.
 */
export async function writeManagedBlockAsync(
  projectRoot: string,
  blockBody: string
): Promise<AgentsMdRewriteResult> {
  const filePath = await resolveAgentsMdPathAsync(projectRoot);
  const contents = await fs.promises.readFile(filePath, 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  const rewrittenLines: AgentsMdRewriteResult['rewrittenLines'] = [];
  const next = applyManagedBlock(contents, blockBody, (before, index) => {
    const after = rewriteExpoCommands(before);
    if (after !== before) {
      rewrittenLines.push({
        line: index + 1,
        before: before.replace(/\r$/, ''),
        after: after.replace(/\r$/, ''),
      });
    }
    return after;
  });
  if (next === contents) return { path: AGENTS_MD_FILE, action: 'skipped', rewrittenLines };

  await fs.promises.writeFile(filePath, next);
  return { path: AGENTS_MD_FILE, action: contents == null ? 'created' : 'updated', rewrittenLines };
}

/** Keep template examples consistent with the managed commands, including Bun runners. */
function rewriteExpoCommands(contents: string): string {
  return (
    contents
      .replace(
        /(?<![\w@/.-])((?:npx|bunx)(?:[ \t]+(?:--yes|-y|--bun))*[ \t]+)(?:expo([ \t]+[a-z][\w:-]*)|expo-doctor(?:@latest)?)(?![\w@./-])/g,
        (match, runner: string, command: string | undefined) =>
          command && !EXPO_COMMANDS.has(command.trim())
            ? match
            : `${runner}@expo/agent-cli${command ?? ' doctor'}`
      )
      // Bare examples start a line or a quoted command; do not rewrite part of another runner.
      .replace(
        /(^[ \t]*|[`'"])(?:expo([ \t]+[a-z][\w:-]*)|expo-doctor(?:@latest)?)(?![\w@./-])/gm,
        (match, prefix: string, command: string | undefined) =>
          command && !EXPO_COMMANDS.has(command.trim())
            ? match
            : `${prefix}${PROGRAM_PREFIX}${command ?? ' doctor'}`
      )
  );
}

/** Only the conventional AGENTS.md → root CLAUDE.md alias is writable through a symlink. */
export async function resolveAgentsMdPathAsync(projectRoot: string): Promise<string> {
  const filePath = path.join(projectRoot, AGENTS_MD_FILE);
  const stats = await fs.promises.lstat(filePath).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (stats?.isSymbolicLink()) {
    const target = path.resolve(path.dirname(filePath), await fs.promises.readlink(filePath));
    const claudePath = path.join(projectRoot, 'CLAUDE.md');
    const claudeStats = await fs.promises.lstat(claudePath).catch(() => null);
    if (target === path.resolve(claudePath) && claudeStats?.isFile()) return claudePath;
    throw new CommandError(
      'AGENTS_MD_SYMLINK',
      'AGENTS.md is a symlink. Setup only writes through a link to the regular CLAUDE.md in this project root. Use a regular AGENTS.md or that shared-file layout.'
    );
  }
  if (stats && !stats.isFile()) {
    throw new CommandError('AGENTS_MD_NOT_FILE', 'AGENTS.md must be a regular file.');
  }
  return filePath;
}

/** Share the project instructions through Claude's file import syntax without replacing user text. */
export async function ensureClaudeMdReferenceAsync(projectRoot: string): Promise<ClaudeMdResult> {
  const filePath = path.join(projectRoot, 'CLAUDE.md');
  const stats = await fs.promises.lstat(filePath).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  const [claudeTarget, agentsTarget] = await Promise.all([
    fs.promises.realpath(filePath).catch(() => null),
    fs.promises.realpath(path.join(projectRoot, AGENTS_MD_FILE)).catch(() => null),
  ]);
  if (claudeTarget != null && claudeTarget === agentsTarget) {
    return { path: 'CLAUDE.md', action: 'skipped' };
  }
  if (stats?.isSymbolicLink() || (stats && !stats.isFile())) {
    throw new CommandError(
      'CLAUDE_MD_NOT_FILE',
      'CLAUDE.md is a symlink to another file or is not a regular file. Setup only reuses a symlink to AGENTS.md; it will not change another target.'
    );
  }
  const contents = stats ? await fs.promises.readFile(filePath, 'utf8') : '';
  const { prose, openBlock } = claudeImportText(contents);
  if (/(?:^|\s)@(?:\.\/)?AGENTS\.md(?=$|[\s,;:!?]|\.(?:\s|$))/.test(prose)) {
    return { path: 'CLAUDE.md', action: 'skipped' };
  }
  if (openBlock) {
    throw new CommandError(
      'CLAUDE_MD_UNCLOSED_BLOCK',
      'CLAUDE.md has an unclosed code block or HTML comment. Close it before rerunning setup so the AGENTS.md import can be read as instructions.'
    );
  }
  const separator = !contents
    ? ''
    : contents.endsWith('\n\n')
      ? ''
      : contents.endsWith('\n')
        ? '\n'
        : '\n\n';
  await fs.promises.writeFile(filePath, contents + separator + '@AGENTS.md\n');
  return { path: 'CLAUDE.md', action: stats ? 'updated' : 'created' };
}

/** Imports inside Markdown examples and comments do not load shared instructions. */
function claudeImportText(contents: string): { prose: string; openBlock: boolean } {
  let openComment = false;
  const uncommented = contents.replace(/<!--[\s\S]*?(?:-->|$)/g, (comment) => {
    if (!comment.endsWith('-->')) openComment = true;
    return '';
  });
  let fence: string | null = null;
  const lines: string[] = [];
  for (const line of uncommented.split('\n')) {
    const before = fence;
    fence = nextFence(line, fence);
    if (before == null && fence == null && !/^( {4}|\t)/.test(line)) {
      lines.push(line);
    }
  }
  return {
    prose: lines.join('\n').replace(/(`+)[\s\S]*?\1/g, ''),
    openBlock: openComment || fence != null,
  };
}

function withTrailingNewline(contents: string): string {
  return contents.endsWith('\n') ? contents : contents + '\n';
}
