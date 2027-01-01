// @ref llp/0007-deploy-and-headless.rfc.md §new — "create-expo, git init".
// Git is a convenience here, never a requirement: a machine without git, or a project created
// inside an existing repository, must still end up with a working app.

import fs from 'fs';
import path from 'path';

import { directoryExistsSync } from '../utils/dir';
import { spawnCaptureAsync } from '../utils/spawnCapture';

export interface GitState {
  /** The new project is its own git repository. */
  initialized: boolean;
  /** Why it is, or why it is not, in the words the summary prints. */
  detail: string;
}

/**
 * Give the new project a git repository, unless it already has one or should not have one.
 *
 * `create-expo` runs `git init` itself, so the normal path is to find the repository already there
 * and report it. The rest of the branches exist for the cases where it did not: an older
 * `create-expo`, a project created inside another repository (a nested repository is almost never
 * what was meant), and a machine with no git at all.
 *
 * @param hadRepository whether the directory had a `.git` before `create-expo` ran. It is what
 * makes `--no-git` safe: see {@link removeCreateExpoRepositoryAsync}.
 */
export async function resolveGitStateAsync(
  projectRoot: string,
  { git, hadRepository }: { git: boolean; hadRepository: boolean }
): Promise<GitState> {
  if (!git) {
    return await removeCreateExpoRepositoryAsync(projectRoot, hadRepository);
  }

  if (directoryExistsSync(path.join(projectRoot, '.git'))) {
    return {
      initialized: true,
      detail: hadRepository ? 'left alone (it was here already)' : 'initialized by create-expo',
    };
  }

  const inside = await spawnCaptureAsync('git', ['rev-parse', '--is-inside-work-tree'], {
    cwd: projectRoot,
  });
  if (inside.spawnError) {
    return { initialized: false, detail: 'skipped (git is not available)' };
  }
  // The command answers with a word, and exits 128 outside a repository. Both have to agree
  // before a repository is assumed, or a broken git would silently skip the init.
  if (inside.exitCode === 0 && inside.stdout.trim() === 'true') {
    return { initialized: false, detail: 'skipped (inside an existing git repository)' };
  }

  const init = await spawnCaptureAsync('git', ['init'], { cwd: projectRoot });
  if (init.exitCode !== 0) {
    return { initialized: false, detail: 'skipped (git init failed)' };
  }
  return { initialized: true, detail: 'initialized' };
}

/**
 * Put the files that `new` wrote after `create-expo` committed into that commit: the lockfile, the
 * `--name` change and AGENTS.md. A worktree of the new project then has its lockfile.
 *
 * Only for a repository that was made in this run. The install can add git hooks, such as husky, and
 * the first commit does not run them. When git refuses the commit, for example on a machine with no
 * git identity, the files stay staged, as `create-expo` leaves its own.
 */
export async function amendInitialCommitAsync(projectRoot: string): Promise<void> {
  await spawnCaptureAsync('git', ['add', '--all'], { cwd: projectRoot });
  await spawnCaptureAsync('git', ['commit', '--amend', '--no-edit', '--no-verify'], {
    cwd: projectRoot,
  });
}

/**
 * The environment for a `create-expo` whose repository `--no-git` removes. After a commit, git starts
 * its maintenance in the background, and the removal fails while that still writes into `.git`.
 */
export function withoutGitMaintenance(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const index = Number(env.GIT_CONFIG_COUNT) || 0;
  return {
    GIT_CONFIG_COUNT: String(index + 1),
    [`GIT_CONFIG_KEY_${index}`]: 'maintenance.auto',
    [`GIT_CONFIG_VALUE_${index}`]: 'false',
  };
}

/**
 * Undo the `git init` `create-expo` does on its own, for a caller who passed `--no-git`.
 *
 * @ref llp/0010-agent-conventions.rfc.md §Upstream asks — `create-expo` has **no flag to skip it**
 * [observed — `create-expo@latest --help`, 2026-08-28], so a wrapper that means "no repository"
 * has to remove one. Until that ask lands this is the only way the flag can be true, and the
 * alternative — reporting `gitInitialized: false` beside a `.git` holding an "Initial commit", which
 * is what this did before [F110, observed live 2026-08-28] — is a false statement in a documented
 * `--json` field.
 *
 * A repository that was there before `create-expo` ran can hold somebody's history, and no
 * scaffolding flag may delete that. It stays, and the state reports it.
 *
 * Only `.git` is removed. A removal that fails is reported as the repository it left behind, for
 * the same reason: the report has to describe the directory, not the intention.
 */
async function removeCreateExpoRepositoryAsync(
  projectRoot: string,
  hadRepository: boolean
): Promise<GitState> {
  const repository = path.join(projectRoot, '.git');
  if (!directoryExistsSync(repository)) {
    return { initialized: false, detail: 'skipped (--no-git)' };
  }
  if (hadRepository) {
    return {
      initialized: true,
      detail:
        'left alone (--no-git does not remove a repository that was here before this command)',
    };
  }
  try {
    await fs.promises.rm(repository, { recursive: true, force: true });
  } catch (error) {
    return {
      initialized: true,
      detail: `--no-git could not be honored: create-expo initialized a repository and it could not be removed (${(error as Error).message})`,
    };
  }
  return {
    initialized: false,
    detail: 'skipped (--no-git); create-expo initializes git itself, so its repository was removed',
  };
}
