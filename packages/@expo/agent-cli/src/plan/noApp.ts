// @ref llp/0004-smart-start-and-project-state.rfc.md §Not an Expo app, §Dependencies not installed
// The states with no app to act on: a package.json that does not parse, no app here, or an app with
// nothing installed to read the facts from. Only `status` describes them: every command that acts on
// the app stops first.

import { PROGRAM_PREFIX } from '../programName';
import { INSTALL_DEPENDENCIES_COMMAND } from '../project/expoApp';
import type { NoAppRule } from '../project/types';

interface NoAppState {
  /** The `next` of `status`: the one command that gives this directory an app to act on. */
  command: string;
  /** Why `next` names it. The one `status` follow-up says the same, as a sentence. */
  why: string;
  /** Said on the `status` project line. */
  label: string;
  /** Said by each `status` section that has no answer without an app. */
  noAnswer: string;
}

export const NO_APP: Record<NoAppRule, NoAppState> = {
  'package-json-unreadable': {
    command: `${PROGRAM_PREFIX} status`,
    why: 'package.json was not read, so nothing says what this project is — correct the file, for example the markers of a merge conflict, and then run status again',
    label: 'package.json not read',
    noAnswer: 'unknown until package.json can be read',
  },
  'not-expo-app': {
    // The safe one of the three recoveries `NOT_EXPO_APP` spells out: creating an app changes
    // nothing that is already here, where adding Expo to this package would write into a repository
    // the caller most likely only walked past.
    command: `${PROGRAM_PREFIX} new my-app`,
    why: "this directory is not an Expo app, so there is nothing here to get onto a device — change to the app's own directory, or create one here",
    label: 'not an Expo app',
    noAnswer: 'no answer: this directory is not an Expo app',
  },
  'dependencies-not-installed': {
    command: INSTALL_DEPENDENCIES_COMMAND,
    why: 'package.json declares a package that node_modules does not hold, so a build or a dev server would fail on it — this installs the lockfile; run status again after it',
    label: 'dependencies not installed',
    noAnswer: 'unknown until the dependencies are installed',
  },
};
