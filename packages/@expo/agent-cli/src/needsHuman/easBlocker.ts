// @ref llp/0027-everything-on-eas.rfc.md §What EAS said
// @ref llp/0010-agent-conventions.rfc.md §Needs-human protocol
// The state that stops an `eas` run: who is signed in, and whether the project is linked. Asked
// after a failure, because EAS reports neither with a code that a program can read.

import { PROGRAM_PREFIX } from '../programName';
import { configOf, readEasProject, readExpoConfig } from '../project/appConfig';
import { easCommandPrefix } from '../utils/easCli';
import { readEasFailure } from '../utils/easFailure';
import type { NeedsHuman } from '../utils/errors';
import { looksLikeWrapperCrash } from '../utils/wrapperCrash';
import { needsHumanOf } from './error';
import { readSignInAsync, type AuthPreflight } from './preflight';
import { findNeedsHumanScenario } from './registry';

export interface EasBlocker {
  /** One sentence on the state, for a `Why:` line. */
  why: string;
  /** What a person does about it, for a `How:` line. */
  how: string;
  needsHuman: NeedsHuman;
}

/**
 * What a person must do before a failed `eas` run can work, or null when the state is not known or
 * is not the problem.
 *
 * A true state can be a second problem next to the one that stopped the run, so a caller also quotes
 * what EAS printed.
 */
export async function findEasBlockerAsync(
  projectRoot: string,
  failed: { exitCode: number | null; stdout: string; stderr: string }
): Promise<EasBlocker | null> {
  if (!easAnswered(failed)) return null;
  const { auth, accounts } = await readSignInAsync(projectRoot);
  if (auth.loggedIn == null) return null;
  return auth.loggedIn ? unlinkedBlocker(projectRoot, accounts) : signInBlocker(auth);
}

/** {@link findEasBlockerAsync} for a run whose project link is not in question. */
export async function findSignInBlockerAsync(projectRoot: string): Promise<EasBlocker | null> {
  const { auth } = await readSignInAsync(projectRoot);
  return auth.loggedIn === false ? signInBlocker(auth) : null;
}

/** Whether the EAS CLI ran to an end, so that its failure can be about the account or the project. */
export function easAnswered(result: {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}): boolean {
  return (
    result.exitCode !== null &&
    result.exitCode !== 0 &&
    !looksLikeWrapperCrash({ tool: 'eas', ...result }) &&
    readEasFailure(result).kind !== 'runner-only'
  );
}

function signInBlocker(auth: AuthPreflight): EasBlocker {
  return auth.tokenRejected
    ? {
        why: `EXPO_TOKEN is set, and "${auth.source}" reports that the Expo service rejects it.`,
        how: `set EXPO_TOKEN to a valid access token from expo.dev, or unset it and then sign in with "${PROGRAM_PREFIX} login". Then run this command again.`,
        needsHuman: handoff('expo-token-rejected'),
      }
    : {
        why: `no Expo account is signed in on this machine, as "${auth.source}" reports.`,
        how: `sign in with "${PROGRAM_PREFIX} login", or set EXPO_TOKEN to an access token from expo.dev for a machine with nobody at it. Then run this command again.`,
        needsHuman: handoff('eas-login'),
      };
}

function unlinkedBlocker(projectRoot: string, accounts: string[]): EasBlocker | null {
  if (readEasProject(projectRoot).kind !== 'unlinked') return null;
  // `eas init` refuses an account that is not the `owner` of the config.
  const owner = configOf(readExpoConfig(projectRoot))?.config.owner;
  const account =
    typeof owner === 'string' && owner.trim()
      ? owner.trim()
      : accounts.length === 1
        ? accounts[0]!
        : null;
  const create = `${easCommandPrefix()} init --account ${account ?? '<account-name>'} --non-interactive`;
  const choice =
    !account && accounts.length > 0
      ? ` This login belongs to these accounts: ${accounts.join(', ')}. Only a person can choose which one this project belongs to.`
      : '';
  return {
    why: 'this project is not linked to an EAS project: its app config has no extra.eas.projectId. This is not about being signed in.',
    how: `link it once, which writes the project id into the app config: "${create}" creates a new project under that account, and "${easCommandPrefix()} init --id <project-id> --non-interactive" links one that already exists. Then run this command again.${choice}`,
    needsHuman: handoff('eas-project-unlinked', create),
  };
}

function handoff(scenarioId: string, command?: string): NeedsHuman {
  return needsHumanOf(findNeedsHumanScenario(scenarioId)!, { detectedBy: 'state-check', command });
}
