import fs from 'fs';
import path from 'path';

import { Log } from '../log';
import { writeFileAtomicAsync } from '../utils/atomicWrite';
import { directoryExistsAsync, ensureDirectoryAsync, maybeRealpathSync } from '../utils/dir';
import { spawnCaptureAsync } from '../utils/spawnCapture';
import { getAllAgents } from './agents';
import {
  copySkillAsync,
  type EntryOwner,
  GENERATED_HEADER,
  isCopyOfAsync,
  needsSkillCopies,
  readDirectoryOwnerAsync,
} from './copying';
import { debugEvent } from './events';
import type { DiscoveredSkill, SkippedSkillLink } from './types';

interface WriteOptions {
  /** Compute the changes and report them without touching the file system. */
  dryRun?: boolean;
}

interface SyncOptions extends WriteOptions {
  /** Remove managed links that are not in the desired set. Defaults to true. */
  prune?: boolean;
}

/**
 * Link every discovered skill into every agent directory and remove links that are no longer wanted.
 * A link is a symlink, and on Windows a copy of the skill (see `copying.ts`).
 *
 * The third list is as load-bearing as the other two. A skill can be *wanted and not linked* — a
 * name the user already owns, or a name two packages both ship — and until F131 [live, wave 31]
 * that was a warning on the terminal and nothing else, so a `--json` run reported `linked: []`,
 * `removed: []` and gave a caller no way to tell "nothing to do" from "one of your skills is not
 * linked". Both cases are the user's to resolve, which is exactly why they have to survive into
 * the report.
 */
export async function syncSkillLinksAsync(
  projectRoot: string,
  skills: DiscoveredSkill[],
  agentDirs: string[],
  options: SyncOptions = {}
): Promise<{ created: string[]; pruned: string[]; skipped: SkippedSkillLink[] }> {
  const created: string[] = [];
  const pruned: string[] = [];
  const skipped: SkippedSkillLink[] = [];
  const wanted = dedupeByLinkName(skills, skipped);

  for (const agentDir of agentDirs) {
    const agentDirPath = path.join(projectRoot, agentDir);

    if (wanted.length && !options.dryRun) {
      await ensureAgentDirAsync(agentDirPath);
    }

    for (const skill of wanted) {
      const linkPath = path.join(agentDirPath, skill.linkName);

      if (
        (await readOwnerAsync(linkPath)) === 'theirs' &&
        !(await resolvesToAsync(linkPath, skill))
      ) {
        const link = path.relative(projectRoot, linkPath);
        Log.warn(
          `Skipped the "${skill.name}" skill from ${skill.packageName} because ${link} already exists and was not created by Expo. Remove or rename it, then run the command again.`
        );
        skipped.push({
          link,
          package: skill.packageName,
          skill: skill.name,
          reason: 'occupied',
        });
        continue;
      }

      if (await isUpToDateAsync(linkPath, skill)) {
        continue;
      }

      if (!options.dryRun) {
        await createLinkAsync(linkPath, skill);
      }
      created.push(path.relative(projectRoot, linkPath));
    }

    if (options.prune !== false) {
      // A managed link that no package needs is stale, e.g. the package was uninstalled.
      for (const linkName of await listManagedLinksAsync(agentDirPath)) {
        if (wanted.some((skill) => skill.linkName === linkName)) {
          continue;
        }
        const linkPath = path.join(agentDirPath, linkName);
        if (!options.dryRun) {
          await removeLinkAsync(linkPath);
        }
        pruned.push(path.relative(projectRoot, linkPath));
      }
    }
  }

  if (!options.dryRun) {
    await ignoreManagedLinksAsync(projectRoot);
  }

  return { created, pruned, skipped };
}

/** Remove every link created by `expo skills` and leave all other entries alone. */
export async function cleanSkillLinksAsync(
  projectRoot: string,
  agentDirs: string[],
  options: WriteOptions = {}
): Promise<{ pruned: string[] }> {
  const pruned: string[] = [];

  for (const agentDir of agentDirs) {
    const agentDirPath = path.join(projectRoot, agentDir);

    for (const linkName of await listManagedLinksAsync(agentDirPath)) {
      const linkPath = path.join(agentDirPath, linkName);
      if (!options.dryRun) {
        await removeLinkAsync(linkPath);
      }
      pruned.push(path.relative(projectRoot, linkPath));
    }
  }

  if (!options.dryRun) {
    await ignoreManagedLinksAsync(projectRoot);
  }

  return { pruned };
}

/**
 * Keep the managed links out of git, with a `.gitignore` beside them that also ignores itself. This
 * covers every agent directory: a link of an agent that is not selected any more can still be there.
 *
 * @ref llp/0003-knowledge-tools-and-skills.rfc.md §Links and git
 */
async function ignoreManagedLinksAsync(projectRoot: string): Promise<void> {
  for (const agentDir of new Set(getAllAgents().map((agent) => agent.skillsDir))) {
    const filePath = path.join(projectRoot, agentDir, '.gitignore');
    const contents = await fs.promises.readFile(filePath, 'utf8').catch(() => null);
    const linkNames = (await listManagedLinksAsync(path.join(projectRoot, agentDir))).sort();

    if (contents != null && !contents.startsWith(GENERATED_HEADER)) {
      const shown = await listLinksShownByGitAsync(projectRoot, agentDir, linkNames);
      if (shown.length) {
        Log.warn(
          `Git shows skill links of this checkout, and ${agentDir}/.gitignore was not created by Expo, so it stays as it is. Add these lines to it: ${shown.map((linkName) => `/${linkName}`).join(' ')}`
        );
      }
      continue;
    }

    if (!linkNames.length) {
      if (contents != null) {
        await fs.promises.rm(filePath, { force: true });
      }
      continue;
    }
    const next = [
      `${GENERATED_HEADER}: the skill links of this checkout. Do not edit: a sync writes it again.`,
      '/.gitignore',
      ...linkNames.map((linkName) => `/${linkName}`),
      '',
    ].join('\n');
    if (next !== contents) {
      await writeFileAtomicAsync(filePath, next);
    }
  }
}

/** The links that git neither tracks nor ignores. None when git cannot answer. */
async function listLinksShownByGitAsync(
  projectRoot: string,
  agentDir: string,
  linkNames: string[]
): Promise<string[]> {
  if (!linkNames.length) {
    return [];
  }
  const links = linkNames.map((linkName) => `${agentDir}/${linkName}`);
  const { stdout } = await spawnCaptureAsync(
    'git',
    ['ls-files', '--others', '--exclude-standard', '-z', '--', ...links],
    { cwd: projectRoot, timeoutMs: 3_000 }
  );
  const shown = new Set(stdout.split('\0'));
  return linkNames.filter((_, i) => shown.has(links[i]!));
}

/** Deduplicate same-named skills from different packages, the first package in sorted order wins. */
function dedupeByLinkName(
  skills: DiscoveredSkill[],
  skipped: SkippedSkillLink[]
): DiscoveredSkill[] {
  const byLinkName = new Map<string, DiscoveredSkill>();
  for (const skill of skills) {
    const existing = byLinkName.get(skill.linkName);
    if (existing) {
      debugEvent('skipped_skill', {
        package: skill.packageName,
        skill: skill.name,
        reason: 'duplicate-name',
      });
      Log.warn(
        `Skipped the "${skill.name}" skill from ${skill.packageName} because ${existing.packageName} already provides a skill with the same name.`
      );
      skipped.push({
        link: null,
        package: skill.packageName,
        skill: skill.name,
        reason: 'duplicate-name',
        wonBy: existing.packageName,
      });
      continue;
    }
    byLinkName.set(skill.linkName, skill);
  }
  return [...byLinkName.values()];
}

/** Names of the managed links inside an agent directory, ignoring everything the user owns. */
async function listManagedLinksAsync(agentDirPath: string): Promise<string[]> {
  if (!(await directoryExistsAsync(agentDirPath))) {
    return [];
  }

  const names: string[] = [];
  for (const name of await fs.promises.readdir(agentDirPath)) {
    if ((await readOwnerAsync(path.join(agentDirPath, name))) === 'ours') {
      names.push(name);
    }
  }
  return names;
}

async function readOwnerAsync(linkPath: string): Promise<EntryOwner> {
  // One call, because another sync can remove the link after an `lstat`.
  const target = await fs.promises.readlink(linkPath).catch(() => null);
  if (target != null) {
    // A link into node_modules is ours, even when its target is gone.
    const resolved = path.resolve(path.dirname(linkPath), target);
    return resolved.split(path.sep).includes('node_modules') ? 'ours' : 'theirs';
  }
  const stats = await lstatAsync(linkPath);
  if (!stats) {
    return 'none';
  }
  return stats.isDirectory() ? await readDirectoryOwnerAsync(linkPath) : 'theirs';
}

/** Whether the entry gives the agent this skill. An own link of the user to the skill does too. */
async function isUpToDateAsync(linkPath: string, skill: DiscoveredSkill): Promise<boolean> {
  if (needsSkillCopies()) {
    const target = await fs.promises.readlink(linkPath).catch(() => null);
    if (target == null) {
      return await isCopyOfAsync(linkPath, skill.path);
    }
    // An absolute target is a junction. A symbolic link on Windows comes from git, so it stays.
    if (path.isAbsolute(target)) {
      return false;
    }
  }
  return await resolvesToAsync(linkPath, skill);
}

async function resolvesToAsync(linkPath: string, skill: DiscoveredSkill): Promise<boolean> {
  const realPath = maybeRealpathSync(linkPath);
  return realPath != null && realPath === maybeRealpathSync(skill.path);
}

/**
 * Another sync can change the same entry between two steps of this one. Each sync wants the same
 * result, so after an error look again: the link can be right, or its place can be free.
 */
async function createLinkAsync(linkPath: string, skill: DiscoveredSkill): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      if (!(await isUpToDateAsync(linkPath, skill))) {
        await (needsSkillCopies() ? createCopyAsync : createSymlinkAsync)(linkPath, skill);
      }
      return;
    } catch (error) {
      if (attempt === 5) throw error;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
}

async function createCopyAsync(linkPath: string, skill: DiscoveredSkill): Promise<void> {
  if ((await lstatAsync(linkPath))?.isSymbolicLink()) {
    await fs.promises.unlink(linkPath);
  }
  await copySkillAsync(skill.path, linkPath);
}

async function createSymlinkAsync(linkPath: string, skill: DiscoveredSkill): Promise<void> {
  if ((await readOwnerAsync(linkPath)) === 'ours') {
    await removeLinkAsync(linkPath);
  }
  // A relative target survives a move of the project. The agent directory can itself be a link.
  const from = await fs.promises.realpath(path.dirname(linkPath));
  await fs.promises.symlink(path.relative(from, skill.installedPath), linkPath);
}

async function removeLinkAsync(linkPath: string): Promise<void> {
  if ((await lstatAsync(linkPath))?.isDirectory()) {
    await fs.promises.rm(linkPath, { recursive: true, force: true });
    return;
  }
  await fs.promises.unlink(linkPath).catch((error) => {
    // Another sync removed it first.
    if (error.code !== 'ENOENT') throw error;
  });
}

/** `mkdir -p`, also when `.claude` or `.claude/skills` is a committed link to a missing directory. */
async function ensureAgentDirAsync(agentDirPath: string): Promise<void> {
  for (const dir of [path.dirname(agentDirPath), agentDirPath]) {
    const target = await fs.promises.readlink(dir).catch(() => null);
    const parent = await fs.promises.realpath(path.dirname(dir));
    await ensureDirectoryAsync(path.resolve(parent, target ?? path.basename(dir)));
  }
}

async function lstatAsync(filePath: string): Promise<fs.Stats | null> {
  return await fs.promises.lstat(filePath).catch(() => null);
}
