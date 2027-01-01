// @ref llp/0006-agent-native-cli-surface.rfc.md §Surface improvements
// One managed block inside a file the user owns. Supported Expo command instructions are
// migrated to agent-cli; other instructions outside the markers are preserved.
import fs from 'fs';
import path from 'path';
import semver from 'semver';

import { forwardedCommands } from '../commandRegistry';
import { PROGRAM_PREFIX } from '../programName';
import { writeFileAtomicAsync } from '../utils/atomicWrite';
import { CommandError } from '../utils/errors';
import { nextFence } from '../utils/markdownFence';
import { BLOCK_END, BLOCK_START, SKILLS_END, SKILLS_START } from './templateFormat';
import type { AgentsMdResult, ClaudeMdResult } from './types';

const { version } = require('../../package.json') as { version: string };

/** The file the block is maintained in, relative to the project root. */
export const AGENTS_MD_FILE = 'AGENTS.md';

const EXPO_COMMANDS = new Set(['install', 'start', 'add', ...forwardedCommands]);

/**
 * Return the contents of `AGENTS.md` with the managed block set to `blockBody`. Every command that
 * writes the block writes it here.
 *
 * Pure, so the byte-for-byte guarantee is testable without a file system: the lines outside the
 * markers are never rebuilt, only spliced around. Git for Windows checks files out with CRLF, so a
 * marker matches with either line ending, and the block keeps the ending of its start marker.
 */
export function applyManagedBlock(contents: string | null, blockBody: string): string {
  const body = [...blockBody.replace(/\n+$/, '').split('\n'), ''];
  // Each line keeps its own ending.
  const lines = (contents ?? '').split(/(?<=\n)/);
  const start = findMarker(lines, BLOCK_START);
  const eol = lineEndingOf(lines[Math.max(start, 0)]!);

  if (start < 0) {
    // No block yet: append it after the user's content, separated by one blank line.
    const text = (contents ?? '').replace(/[\r\n]+$/, '');
    return [...(text ? [text, ''] : []), BLOCK_START, ...body, BLOCK_END, ''].join(eol);
  }

  const end = findMarker(lines, BLOCK_END, start);
  if (end < 0) {
    throw new CommandError(
      'AGENTS_MD_UNCLOSED_BLOCK',
      `${AGENTS_MD_FILE} has a "${BLOCK_START}" marker without a matching "${BLOCK_END}" marker, so the managed block has no end and rewriting it would delete the rest of the file. Add the end marker back, or delete the start marker to let the block be appended again, then run the command again.`
    );
  }

  // Older versions did not find a CRLF block, and appended another one after a blank line.
  const rest = lines.slice(end);
  while (true) {
    const extra = findMarker(rest, BLOCK_START);
    const extraEnd = findMarker(rest, BLOCK_END, extra);
    if (extra < 0 || extraEnd < 0) break;
    const from = rest[extra - 1]!.trim() ? extra : extra - 1;
    rest.splice(from, extraEnd - from + 1);
  }
  return [...lines.slice(0, start + 1), ...body.map((line) => line + eol), ...rest].join('');
}

/** The ending of the first line. */
function lineEndingOf(text: string): string {
  return /^[^\n]*\r\n/.test(text) ? '\r\n' : '\n';
}

const SKILLS_INDEX = new RegExp(`${SKILLS_START}[^]*?${SKILLS_END}`);
const WRITER = /^<!-- Written by @expo\/agent-cli (\S+) -->\n/;

/**
 * The body to write over the one in `contents`. Agents with two CLI versions share `AGENTS.md`, and
 * each sync writes it. So an older version keeps the text of a newer one and changes only the index
 * of package skills. Without this rule the two texts replace each other again and again.
 */
function resolveBlockBody(contents: string | null, blockBody: string): string {
  const lines = (contents ?? '').replace(/\r\n/g, '\n').split(/(?<=\n)/);
  const start = findMarker(lines, BLOCK_START);
  const current = lines.slice(start + 1, findMarker(lines, BLOCK_END, start)).join('');
  const textOf = (body: string) => body.replace(WRITER, '').replace(SKILLS_INDEX, '').trim();

  const writer = semver.valid(WRITER.exec(current)?.[1]);
  const isNewer = writer != null && semver.gt(writer, version);
  if (start >= 0 && (isNewer || textOf(current) === textOf(blockBody))) {
    const index = SKILLS_INDEX.exec(blockBody)?.[0] ?? '';
    return current.replace(SKILLS_INDEX, () => index);
  }
  return `<!-- Written by @expo/agent-cli ${version} -->\n${blockBody}`;
}

function findMarker(lines: string[], marker: string, from = 0): number {
  return lines.findIndex(
    // A Windows editor can put a byte order mark before the first line.
    (line, index) => index >= from && line.replace(/^\uFEFF/, '').trimEnd() === marker
  );
}

/** Whether the project has a managed block to refresh. */
export async function hasManagedBlockAsync(projectRoot: string): Promise<boolean> {
  return hasManagedBlock(await readIfExistsAsync(path.join(projectRoot, AGENTS_MD_FILE)));
}

function hasManagedBlock(contents: string | null): boolean {
  return contents != null && findMarker(contents.split('\n'), BLOCK_START) >= 0;
}

/**
 * Write the managed block into the project's `AGENTS.md`, creating the file when it is missing.
 *
 * A file that already holds this exact block is left untouched, so the report can say `skipped`
 * and a rerun never shows up in `git status`. With `blockOnly`, a block that is there changes and
 * nothing else: no file or block is made, and the text of the user keeps its Expo commands.
 *
 * Two syncs can run at the same time, so a reader must never see half a file.
 */
export async function writeManagedBlockAsync(
  projectRoot: string,
  blockBody: string,
  { blockOnly = false }: { blockOnly?: boolean } = {}
): Promise<AgentsMdResult> {
  const filePath = await resolveAgentsMdPathAsync(projectRoot);
  const contents = await readIfExistsAsync(filePath);
  if (blockOnly && !hasManagedBlock(contents)) {
    return { path: AGENTS_MD_FILE, action: 'skipped' };
  }
  const next = applyManagedBlock(
    contents == null || blockOnly ? contents : rewriteExpoCommands(contents),
    resolveBlockBody(contents, blockBody)
  );

  if (next === contents) {
    return { path: AGENTS_MD_FILE, action: 'skipped' };
  }

  await writeFileAtomicAsync(filePath, next);
  return { path: AGENTS_MD_FILE, action: contents == null ? 'created' : 'updated' };
}

async function readIfExistsAsync(filePath: string): Promise<string | null> {
  return await fs.promises.readFile(filePath, 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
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
async function resolveAgentsMdPathAsync(projectRoot: string): Promise<string> {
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
  const eol = lineEndingOf(contents);
  const breaks = /(?:\r?\n)*$/.exec(contents)![0].split('\n').length - 1;
  const separator = contents ? eol.repeat(Math.max(0, 2 - breaks)) : '';
  await fs.promises.writeFile(filePath, `${contents}${separator}@AGENTS.md${eol}`);
  return { path: 'CLAUDE.md', action: stats ? 'updated' : 'created' };
}

type MarkdownBlock = { kind: 'prose' } | { kind: 'comment' } | { kind: 'fence'; marker: string };

/** Imports inside Markdown examples and comments do not load shared instructions. */
function claudeImportText(contents: string): { prose: string; openBlock: boolean } {
  let block: MarkdownBlock = { kind: 'prose' };
  const lines: string[] = [];
  for (const line of contents.split('\n')) {
    block = scanImportLine(line, block, lines);
  }
  return {
    prose: lines.join('\n').replace(/(`+)[\s\S]*?\1/g, ''),
    openBlock: block.kind !== 'prose',
  };
}

function scanImportLine(line: string, block: MarkdownBlock, lines: string[]): MarkdownBlock {
  // Inside a fence only its closing marker matters, even when the example contains "<!--".
  if (block.kind === 'fence') {
    return nextFence(line, block.marker) == null ? { kind: 'prose' } : block;
  }
  if (block.kind === 'prose') {
    const marker = nextFence(line, null);
    if (marker) return { kind: 'fence', marker };
    if (/^( {4}|\t)/.test(line)) return block;
  }

  let prose = '';
  let offset = 0;
  while (true) {
    if (block.kind === 'comment') {
      const end = line.indexOf('-->', offset);
      if (end < 0) break;
      offset = end + 3;
      block = { kind: 'prose' };
    }
    const start = line.indexOf('<!--', offset);
    if (start < 0) {
      prose += line.slice(offset);
      break;
    }
    prose += line.slice(offset, start);
    offset = start + 4;
    block = { kind: 'comment' };
  }
  if (prose) lines.push(prose);
  return block;
}
