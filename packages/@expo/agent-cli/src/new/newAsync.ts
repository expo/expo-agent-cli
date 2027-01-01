// @ref llp/0007-deploy-and-headless.rfc.md §new
// One project, created from flags alone: `create-expo` writes the files and makes the repository,
// and `new` does each step after that itself, so that each step has its own outcome in the report.
import chalk from 'chalk';
import path from 'path';

import { docsSummary, syncDocsForProjectAsync, type DocsAutoSyncResult } from '../docs/autoSync';
import { writeProjectInstructionsAsync } from '../agents/projectInstructions';
import type { AgentsMdResult } from '../agents/types';
import { EXIT_OUTCOME_FAILED } from '../exitCodes';
import { followUpsEnabled, reportFollowUps } from '../followups';
import { buildNewFollowUps, inProject } from '../followups/new';
import type { FollowUp } from '../followups/types';
import * as Log from '../log';
import { directoryExistsSync } from '../utils/dir';
import { CommandError } from '../utils/errors';
import { spawnSubprocessAsync, type SubprocessResult } from '../utils/subprocess';
import { applyAppNameAsync } from './appName';
import { buildCreateExpoArgs, resolveCreateExpoCli } from './createExpo';
import { debugEvent, event } from './events';
import { amendInitialCommitAsync, resolveGitStateAsync, withoutGitMaintenance } from './git';
import type { InstallOutcome, InstallState } from './install';
import {
  installNewProjectAsync,
  needsSwiftPMSetup,
  newProjectInstallCommand,
  resolveNewProjectManager,
} from './install';
import type { NewOptions } from './resolveOptions';

/** Width of the label column of the human readable summary, as in `@expo/agent-cli status`. */
const LABEL_WIDTH = 12;

/** The frames of create-expo's spinner. With no terminal, nothing separates them. */
const SPINNER_FRAMES = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] [^⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏✔✖\n]*/g;

/** The shape `@expo/agent-cli new --json` prints. Top-level keys are the stable contract (llp/0006). */
export interface NewProjectReport {
  /** Absolute path of the project directory, whether or not it was created. */
  projectRoot: string;
  /** Display name written into `app.json`, or null when `--name` was not used or not applicable. */
  name: string | null;
  /** `create-expo` finished successfully. */
  created: boolean;
  /** The dependency install finished. False after `--no-install` and after an install that failed. */
  installed: boolean;
  /** The project is its own git repository. */
  gitInitialized: boolean;
  /** Instructions written after scaffolding, or null when creation or instruction setup failed. */
  agentsMd: AgentsMdResult | null;
  /** The docs sync after scaffolding, or null when `--no-docs` or a failed creation skipped it. */
  docs: DocsAutoSyncResult | null;
  errors: string[];
  followups: FollowUp[];
}

/**
 * Create a new Expo project without a terminal.
 *
 * @returns the scaffolder's exit code on failure, or 20 if the project was created but its
 * dependency install failed or its instructions could not be written.
 */
export async function createNewProjectAsync(cwd: string, options: NewOptions): Promise<number> {
  const projectRoot = path.resolve(cwd, options.directory);
  // Read before create-expo runs, because create-expo makes a repository of its own.
  const hadRepository = directoryExistsSync(path.join(projectRoot, '.git'));
  const manager = resolveNewProjectManager(projectRoot);
  const cli = resolveCreateExpoCli();
  const args = [...cli.args, ...buildCreateExpoArgs(options.directory, options)];
  debugEvent('create_expo', { command: cli.command, args });

  Log.progress(`Creating ${projectRoot} with create-expo`);
  // Captured in each mode: create-expo ends with next steps of its own, which name an install that
  // `new` is about to run. A failure prints what it said.
  const result = await spawnSubprocessAsync(cli.command, args, {
    cwd,
    output: 'capture',
    // create-expo reads this to choose the manager that it configures the project for.
    env: { npm_config_user_agent: `${manager}/?`, ...(!options.git && withoutGitMaintenance()) },
  });

  if (result.spawnError) {
    const error = new CommandError(
      'CREATE_EXPO_UNAVAILABLE',
      [
        `Could not run ${cli.command}, so no project could be created.`,
        `Why: spawning it failed (${result.spawnError.code ?? result.spawnError.message}), which for the npx fallback means npm is not on PATH.`,
        `How: install Node.js with npm, or install the scaffolding tool once with "npm install -g create-expo", then run this command again.`,
      ].join('\n')
    );
    error.suggestedCommand = 'npm install -g create-expo';
    throw error;
  }

  if (result.exitCode !== 0) {
    return reportFailure(projectRoot, options, result);
  }

  const name =
    options.name && (await applyAppNameAsync(projectRoot, options.name)) ? options.name : null;
  if (options.name && !name) {
    Log.warn(
      `The app was created, but its name was left as it is: --name writes to app.json, and this template does not have one.`
    );
  }

  const git = await resolveGitStateAsync(projectRoot, { git: options.git, hadRepository });
  const errors: string[] = [];

  const installCommand = inProject(options.directory, newProjectInstallCommand(manager));
  const install: InstallOutcome = options.install
    ? await installNewProjectAsync(projectRoot, { manager, installCommand, json: options.json })
    : { state: 'skipped' };
  const installed = install.state === 'installed';
  const stoppedBy = install.state === 'failed' ? install.signal : undefined;
  if (install.state === 'failed') errors.push(install.error);

  let agentsMd: AgentsMdResult | null = null;
  try {
    agentsMd = await writeProjectInstructionsAsync(projectRoot);
  } catch (error) {
    errors.push(`AGENTS.md: ${error instanceof Error ? error.message : String(error)}`);
  }
  let docs: DocsAutoSyncResult | null = null;
  if (options.docs) {
    docs = stoppedBy
      ? { status: 'skipped', reason: `${stoppedBy} stopped the install` }
      : await syncDocsForProjectAsync(projectRoot);
  }
  if (options.git && git.initialized && !hadRepository) {
    await amendInitialCommitAsync(projectRoot);
  }
  event('created', {
    projectRoot,
    name,
    installed,
    gitInitialized: git.initialized,
    agentsMdAction: agentsMd?.action ?? null,
    errors,
  });

  const followups = followUpsEnabled(options.followups)
    ? buildNewFollowUps({
        directory: options.directory,
        install: install.state,
        installCommand,
        needsSwiftPMSetup: needsSwiftPMSetup(projectRoot),
      })
    : [];

  const report: NewProjectReport = {
    projectRoot,
    name,
    created: true,
    installed,
    gitInitialized: git.initialized,
    followups,
    agentsMd,
    docs,
    errors,
  };

  if (options.json) {
    Log.log(JSON.stringify(report, null, 2));
  } else {
    for (const line of summaryLines(report, git.detail, install.state)) {
      Log.log(line);
    }
  }

  reportFollowUps('new', followups, { json: options.json });
  for (const error of errors) Log.warn(error);
  return errors.length ? EXIT_OUTCOME_FAILED : 0;
}

/**
 * Report a scaffold that failed or was stopped, and return the exit code.
 *
 * `--json` still prints exactly one object, because a caller that parses stdout has to be able to
 * parse a failure too. What create-expo printed goes to stderr in each mode.
 */
function reportFailure(
  projectRoot: string,
  options: NewOptions,
  { exitCode, signal, stdout, stderr }: SubprocessResult
): number {
  const printed = `${stdout}${stderr}`.replace(SPINNER_FRAMES, '').trim();
  if (printed) Log.error(printed);
  Log.error(
    signal
      ? [
          `Creating the project at ${projectRoot} did not finish: create-expo was stopped by ${signal}.`,
          `How: remove what create-expo wrote to that directory, then run this command again.`,
        ].join('\n')
      : [
          `Creating the project at ${projectRoot} failed: create-expo exited with code ${exitCode}.`,
          `Why: the scaffolding step could not finish; its own output above says what stopped it.`,
          `How: fix what it reported — a directory that already has files, no network access, or an unsupported Node.js version — then run this command again.`,
        ].join('\n')
  );

  if (options.json) {
    const report: NewProjectReport = {
      projectRoot,
      name: null,
      created: false,
      installed: false,
      gitInitialized: false,
      agentsMd: null,
      docs: null,
      errors: [],
      followups: [],
    };
    Log.log(JSON.stringify(report, null, 2));
  }
  return exitCode ?? 1;
}

function summaryLines(
  report: NewProjectReport,
  gitDetail: string,
  installState: InstallState
): string[] {
  const lines: string[] = [];
  const row = (label: string, value: string) =>
    lines.push(`${chalk.dim(label.padEnd(LABEL_WIDTH))}${value}`);

  row('Project', report.projectRoot);
  if (report.name) {
    row('Name', report.name);
  }
  row(
    'Install',
    { installed: 'done', skipped: 'skipped (--no-install)', failed: 'failed (see errors)' }[
      installState
    ]
  );
  row('Git', gitDetail);
  row('AGENTS.md', report.agentsMd?.action ?? 'failed (see errors)');
  if (report.docs) row('Docs', docsSummary(report.docs));

  return lines;
}
