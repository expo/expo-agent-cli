// @ref llp/0009-smart-followups.rfc.md §Examples per command — `new`.
// The one command whose follow-ups do not run where it ran: the project it created is a directory
// away, so every command here carries the `cd` that makes it pasteable.

import type { InstallState } from '../new/install';
import { PROGRAM_PREFIX } from '../programName';
import { devCommand, hostPlatform } from '../smoke/suggest';
import { shellLine } from '../utils/shellLine';
import { capFollowUps, type FollowUp } from './types';

export interface NewFollowUpInput {
  /** Directory as typed on the command line, so the printed commands match what was run. */
  directory: string;
  /** How the dependency install ended. */
  install: InstallState;
  /** The line that installs the dependencies, with its `cd`. */
  installCommand: string;
  /** The project has an `ios` directory without its Swift Package Manager setup. */
  needsSwiftPMSetup: boolean;
}

/** One line for the reader's shell that runs `command` in the new project. */
export function inProject(directory: string, command: string): string {
  return `${shellLine(['cd', directory])} && ${command}`;
}

/** What to do with a project that exists but has never run. */
export function buildNewFollowUps({
  directory,
  install,
  installCommand,
  needsSwiftPMSetup,
}: NewFollowUpInput): FollowUp[] {
  const followups: FollowUp[] = [];

  if (install !== 'installed') {
    // Nothing else on this list can work before `node_modules` exists, so it goes first.
    followups.push({
      id: 'install-dependencies',
      command: installCommand,
      why:
        install === 'skipped'
          ? '--no-install skipped the dependency install, so nothing in the project can run yet.'
          : 'The dependency install failed, so nothing in the project can run yet.',
    });
  }

  if (needsSwiftPMSetup) {
    followups.push({
      id: 'ios-setup',
      command: inProject(directory, `${PROGRAM_PREFIX} prebuild --platform ios`),
      why: 'The ios directory uses Swift Package Manager, and its setup is not done yet.',
    });
  }

  followups.push(
    {
      id: 'status',
      command: inProject(directory, `${PROGRAM_PREFIX} status`),
      why: 'Prints what the new project is and what would happen next, without starting anything.',
    },
    {
      id: 'dev',
      command: inProject(directory, devCommand(hostPlatform())),
      why: 'Runs the app, deciding between Expo Go, a development build and a plain dev server from the project state.',
    },
    {
      id: 'agents-setup',
      command: inProject(directory, `${PROGRAM_PREFIX} agents:setup`),
      why: 'Links the agent skills of the installed packages and writes the managed AGENTS.md block.',
    }
  );

  return capFollowUps(followups);
}
