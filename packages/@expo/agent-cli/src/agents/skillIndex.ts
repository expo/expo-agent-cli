// @ref llp/0003-knowledge-tools-and-skills.rfc.md §Instruction skill index
import fs from 'fs';
import path from 'path';

import { PROGRAM_PREFIX } from '../programName';
import type { DiscoveredSkill } from '../skills/types';
import { toPosixPath } from '../utils/filePath';

const INDEX_START = '<!-- BEGIN EXPO PACKAGE SKILLS -->';
const INDEX_END = '<!-- END EXPO PACKAGE SKILLS -->';

export interface PackageSkillEntry {
  packageName: string;
  name: string;
  /** The package's own `SKILL.md`, relative to the project root. */
  path: string;
}

/** Resolve direct package paths independently of agent discovery links. */
export async function collectPackageSkillsAsync(
  projectRoot: string,
  skills: DiscoveredSkill[]
): Promise<PackageSkillEntry[]> {
  const entries: PackageSkillEntry[] = [];
  for (const skill of skills) {
    const target = await fs.promises.realpath(path.join(skill.path, 'SKILL.md')).catch(() => null);
    if (!target) continue;
    entries.push({
      packageName: skill.packageName,
      name: skill.name,
      path: await packageSkillPathAsync(projectRoot, skill, target),
    });
  }
  return entries.sort((a, b) => compare(a.packageName, b.packageName) || compare(a.name, b.name));
}

/** Prefer `node_modules/<package>/…` over the resolved path, which names a store version under pnpm. */
async function packageSkillPathAsync(
  projectRoot: string,
  skill: DiscoveredSkill,
  target: string
): Promise<string> {
  const direct = path.join(
    projectRoot,
    'node_modules',
    skill.packageName,
    'skills',
    skill.name,
    'SKILL.md'
  );
  if ((await fs.promises.realpath(direct).catch(() => null)) === target) {
    return toPosixPath(path.relative(projectRoot, direct));
  }
  const root = await fs.promises.realpath(projectRoot).catch(() => projectRoot);
  return toPosixPath(path.relative(root, target));
}

export function renderSkillIndex(entries: PackageSkillEntry[] | null): string {
  const body = entries?.length
    ? [
        'Before using or modifying a package listed below, read its relevant skill for package-specific guidance.',
        '',
        '| Package | Skill | Read |',
        '| --- | --- | --- |',
        ...entries.map(
          (entry) =>
            `| ${escapeCell(entry.packageName)} | ${escapeCell(entry.name)} | [${escapeCell(
              entry.path
            )}](${markdownHref(entry.path)}) |`
        ),
      ]
    : [
        entries == null
          ? 'Package skills could not be inspected.'
          : 'No package skills are available.',
      ];
  return [
    INDEX_START,
    '',
    '## Package skills',
    '',
    ...body,
    '',
    `Run \`${PROGRAM_PREFIX} skills:sync\` after changing dependencies to refresh this index. Run \`${PROGRAM_PREFIX} skills:list\` to see available package skills.`,
    '',
    INDEX_END,
  ].join('\n');
}

/** Keep the `@` and `+` of scoped and pnpm store paths, so the raw link is the real path. */
function markdownHref(filePath: string): string {
  return filePath
    .split('/')
    .map((segment) => encodeURIComponent(segment).replace(/%40/g, '@').replace(/%2B/g, '+'))
    .join('/');
}

function escapeCell(value: string): string {
  const escapes: Record<string, string> = {
    '@': '&#64;',
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '|': '&#124;',
    '`': '&#96;',
    '[': '&#91;',
    ']': '&#93;',
    '\\': '&#92;',
  };
  return value.replace(/\s+/g, ' ').replace(/[@&<>|`[\]\\]/g, (char) => escapes[char]!);
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
