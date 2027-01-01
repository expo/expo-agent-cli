// @ref llp/0007-deploy-and-headless.rfc.md §new
// The dependency install of a new project. `new` runs it, and not `create-expo`, because
// `create-expo` exits 0 when its own install fails.

import {
  type NodePackageManager,
  RESOLUTION_ORDER,
  resolvePackageManager,
  resolveWorkspaceRoot,
} from '@expo/package-manager';
import * as ciInfo from 'ci-info';
import fs from 'fs';
import path from 'path';

import { runBareInstallAsync } from '../install/bareInstall';
import { wrapUntrustedAppOutput } from '../runtime/untrusted';
import { CommandError } from '../utils/errors';

export type InstallOutcome =
  | { state: 'installed' | 'skipped' }
  /** `signal` is the one that stopped the install, when one did. */
  | { state: 'failed'; error: string; signal?: string };

export type InstallState = InstallOutcome['state'];

type PackageManagerName = NodePackageManager['name'];

/** How much of a failed run is repeated in the report. */
const FAILURE_TAIL_LINES = 20;

/**
 * The manager of the workspace that the project will be in, or else the one that started this
 * process. Resolved before `create-expo` runs, because it configures the project for one manager.
 */
export function resolveNewProjectManager(
  projectRoot: string,
  env: NodeJS.ProcessEnv = process.env
): PackageManagerName {
  const manager = resolvePackageManager(projectRoot);
  if (manager) return manager;
  // Only pnpm reads this file, so it decides for a workspace that has no lockfile yet.
  const workspaceRoot = resolveWorkspaceRoot(projectRoot);
  if (workspaceRoot && fs.existsSync(path.join(workspaceRoot, 'pnpm-workspace.yaml')))
    return 'pnpm';
  const userAgent = env.npm_config_user_agent ?? '';
  return RESOLUTION_ORDER.find((name) => userAgent.startsWith(name)) ?? 'npm';
}

/** A new project changes the lockfile, and on CI pnpm and Yarn refuse that without these flags. */
function installFlags(manager: PackageManagerName): string[] {
  if (!ciInfo.isCI) return [];
  if (manager === 'pnpm') return ['--no-frozen-lockfile'];
  return manager === 'yarn' ? ['--no-immutable'] : [];
}

/** The install of a new project, as the reader runs it in the project. */
export function newProjectInstallCommand(manager: PackageManagerName): string {
  return [manager, 'install', ...installFlags(manager)].join(' ');
}

/** Install the dependencies. An install that fails is an outcome, because the project exists. */
export async function installNewProjectAsync(
  projectRoot: string,
  {
    manager,
    installCommand,
    json,
  }: { manager: PackageManagerName; installCommand: string; json: boolean }
): Promise<InstallOutcome> {
  try {
    const { exitCode, command, cwd, output, signal } = await runBareInstallAsync(projectRoot, {
      json,
      manager,
      flags: installFlags(manager),
    });
    if (exitCode === 0) return { state: 'installed' };
    const tail = tailLines(output, FAILURE_TAIL_LINES);
    const error = [
      `Dependencies are not installed: "${command}" ${signal ? `was stopped by ${signal}` : `exited with code ${exitCode}`} in ${cwd}.`,
      `How: fix what it reported, run "${installCommand}", then continue with the next steps.`,
      ...(tail ? [wrapUntrustedAppOutput(tail)] : []),
    ].join('\n');
    return { state: 'failed', error, signal };
  } catch (error) {
    if (!(error instanceof CommandError)) throw error;
    return { state: 'failed', error: `Dependencies are not installed: ${error.message}` };
  }
}

/**
 * Whether the project has an `ios` directory that still needs its Swift Package Manager setup.
 * `create-expo` does that setup only after an install of its own.
 */
export function needsSwiftPMSetup(projectRoot: string): boolean {
  if (process.platform !== 'darwin' || !fs.existsSync(path.join(projectRoot, 'ios'))) return false;
  try {
    const config = JSON.parse(fs.readFileSync(path.join(projectRoot, 'app.json'), 'utf8'));
    return config.expo?.ios?.useCocoaPods === false;
  } catch {
    return false;
  }
}

/** The last non-empty lines of a captured run, which is where a tool says what went wrong. */
export function tailLines(output: string, maxLines: number): string {
  return output
    .split('\n')
    .map((line) => line.trimEnd())
    .filter(Boolean)
    .slice(-maxLines)
    .join('\n');
}
