// @ref llp/0010-agent-conventions.rfc.md §Forwarded codes, and the exception
// The bare install of an app whose dependencies are not installed: the package manager's own
// install, with the manager and the workspace root that `@expo/package-manager` resolves.

import {
  createForProject,
  type NodePackageManager,
  resolveWorkspaceRoot,
} from '@expo/package-manager';
import os from 'os';

import * as Log from '../log';
import { describeMissing, missingDependenciesSync } from '../project/expoApp';
import { CommandError } from '../utils/errors';
import { USE_PROCESS_GROUP } from '../utils/processGroup';
import { forwardTerminalSignals } from '../utils/subprocess';
import { tryCloneWorktreeDependenciesAsync } from './cloneWorktreeDependencies';
import type { InstallReport } from './types';

interface BareInstallResult extends Pick<InstallReport, 'method' | 'exitCode'> {
  command: string;
  /** Where the command ran. */
  cwd: string;
  /** What the package manager printed. Empty when a person watched it. */
  output: string;
  /** The signal that stopped the command, when one did. */
  signal?: NodeJS.Signals;
}

/**
 * Run the bare install, in the workspace root the project belongs to, or in the project.
 *
 * Output follows `expo install`'s: inherited for a person, captured and sent to stderr under
 * `--json`, whose stdout holds one object.
 *
 * @param flags the arguments for the package manager. A clone cannot apply them, so they stop it.
 * @param manager the package manager to use. Defaults to the one of the lockfile.
 * @param canAsk give the package manager the terminal, so that a person can answer a question, such
 * as the passphrase of an SSH key.
 * @throws {CommandError} `PACKAGE_MANAGER_NOT_FOUND` when the manager could not be started, and
 * `DEPENDENCIES_NOT_INSTALLED` when it exited 0 and a declared package still does not resolve.
 */
export async function runBareInstallAsync(
  projectRoot: string,
  {
    json,
    flags = [],
    manager: name,
    canAsk = false,
  }: {
    json: boolean;
    flags?: string[];
    manager?: NodePackageManager['name'];
    canAsk?: boolean;
  }
): Promise<BareInstallResult> {
  const cwd = resolveWorkspaceRoot(projectRoot) ?? projectRoot;
  // Its own log goes to stdout, so it is replaced by the line below.
  const manager = createForProject(projectRoot, {
    cwd,
    log: () => {},
    // In a process group, so that a stop of this process also stops what the install started. That
    // group has no terminal. With `canAsk`, the terminal sends Ctrl-C to each process itself.
    detached: USE_PROCESS_GROUP && !canAsk,
    stdio: [canAsk ? 'inherit' : 'ignore', json ? 'pipe' : 'inherit', json ? 'pipe' : 'inherit'],
    ...(name && { [name]: true }),
  });
  const command = [manager.bin, 'install', ...flags].join(' ');
  if (
    manager.bin === 'npm' &&
    !flags.length &&
    cwd === projectRoot &&
    (await tryCloneWorktreeDependenciesAsync(cwd))
  ) {
    (json ? Log.error : Log.log)('Cloned node_modules from the main checkout.');
    return { exitCode: 0, method: 'worktree-clone', command, cwd, output: '' };
  }

  (json ? Log.error : Log.log)(`Installing the dependencies with ${command} in ${cwd}`);

  const install = manager.installAsync(flags);
  const child = 'child' in install ? await install.child : null;
  const stopForwardingSignals = child && forwardTerminalSignals(child);
  const result: SpawnOutcome = await install.catch(asSpawnOutcome);
  const received = stopForwardingSignals?.();
  // `@expo/spawn-async` rejects a process that could not start with no status and no signal.
  if (result.status == null && result.signal == null) {
    throw packageManagerNotFoundError(manager.bin, command, cwd, result.code);
  }
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim();
  // npm catches a signal and exits 1, so the signal that this process received decides.
  const signal =
    result.status === 0 ? undefined : (received ?? (result.signal as NodeJS.Signals) ?? undefined);
  const exitCode = signal ? 128 + os.constants.signals[signal] : (result.status ?? 1);
  // Under `--json`, what the package manager printed goes to stderr.
  if (output) Log.error(output);
  // @ref llp/0021-honest-reports.rfc.md — a 0 exit is not the answer; declared packages that
  // resolve are. No Try: line, because running the bare install again would only repeat this.
  const missing = exitCode === 0 ? missingDependenciesSync(projectRoot) : [];
  if (missing.length) {
    throw stillUnresolvedError(command, cwd, missing);
  }
  return { exitCode, method: 'package-manager', command, cwd, output, signal };
}

/** What `@expo/spawn-async` resolves with, and attaches to the error it rejects with. */
interface SpawnOutcome {
  status?: number | null;
  signal?: string | null;
  code?: string;
  stdout?: string;
  stderr?: string;
}

function asSpawnOutcome(error: unknown): SpawnOutcome {
  return typeof error === 'object' && error != null ? (error as SpawnOutcome) : {};
}

function stillUnresolvedError(command: string, cwd: string, missing: string[]): CommandError {
  const names = describeMissing(missing);
  return new CommandError(
    'DEPENDENCIES_NOT_INSTALLED',
    [
      `"${command}" exited 0 in ${cwd}, but no node_modules of this project or a directory above it holds ${names}, so its dependencies are not installed.`,
      `Why: what that install installed does not include ${names}, for example because of a flag such as --omit=dev, or a workspace that does not list this package.`,
      `How: install this project with its package manager directly, and check that package.json and the lockfile list ${names}.`,
    ].join('\n')
  );
}

function packageManagerNotFoundError(
  bin: string,
  command: string,
  cwd: string,
  code: string | undefined
): CommandError {
  return new CommandError(
    'PACKAGE_MANAGER_NOT_FOUND',
    [
      `"${bin}" is not installed on this machine, so the dependencies were not installed.`,
      `Why: ${bin} is the package manager of this project, and starting "${command}" in ${cwd} failed${code ? ` with ${code}` : ''}.`,
      `How: install ${bin}, then run "${command}" in ${cwd}.`,
    ].join('\n')
  );
}
