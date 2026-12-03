import { stripVTControlCharacters } from 'util';

import type { SubprocessResult } from '../utils/subprocess';
import { looksLikeWrapperCrash } from '../utils/wrapperCrash';

type WhoamiAnswer =
  | { status: 'signed-in'; user: string | null }
  | { status: 'signed-out' }
  | { status: 'token-rejected' }
  | { status: 'failed' }
  | { status: 'unavailable' };

/** Decode the EAS machine response, or the human response from other EAS invocations and Expo CLI. */
export function readWhoamiAnswer(
  result: SubprocessResult,
  format: 'eas-json' | 'eas' | 'expo'
): WhoamiAnswer {
  if (result.spawnError) {
    return { status: 'unavailable' };
  }
  if (result.signal || result.timedOut || result.exitCode === null) {
    return { status: 'failed' };
  }
  const { stdout } = result;
  if (format === 'eas-json') {
    return readEasJson(stdout, result.exitCode);
  }
  if (looksLikeWrapperCrash({ tool: format, ...result })) {
    return { status: 'unavailable' };
  }
  if (result.exitCode === 0) {
    return { status: 'signed-in', user: parseWhoamiUser(stdout) };
  }
  const said = stripVTControlCharacters(`${stdout}\n${result.stderr}`);
  if (/The bearer token is invalid\./.test(said)) {
    return { status: 'token-rejected' };
  }
  return { status: /^Not logged in\s*$/m.test(said) ? 'signed-out' : 'failed' };
}

function readEasJson(stdout: string, exitCode: number): WhoamiAnswer {
  let payload: unknown;
  try {
    payload = JSON.parse(stdout);
  } catch {
    return { status: 'failed' };
  }
  if (!payload || typeof payload !== 'object' || !('status' in payload)) {
    return { status: 'failed' };
  }
  switch (payload.status) {
    case 'signed-out':
    case 'token-rejected':
      return { status: exitCode === 1 ? payload.status : 'failed' };
    case 'signed-in': {
      const actor = 'actor' in payload ? payload.actor : null;
      if (
        exitCode === 0 &&
        actor &&
        typeof actor === 'object' &&
        'displayName' in actor &&
        typeof actor.displayName === 'string' &&
        actor.displayName.trim() &&
        !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(actor.displayName)
      ) {
        return { status: 'signed-in', user: actor.displayName };
      }
      return { status: 'failed' };
    }
    default:
      return { status: 'failed' };
  }
}

/** Legacy EAS prints the display name above email and team memberships. Expo prints it alone. */
function parseWhoamiUser(stdout: string): string | null {
  for (const raw of stdout.split('\n')) {
    // Everything below this belongs to the account list, and every line of it is a role.
    if (raw.trim() === ACCOUNT_LIST_HEADING) {
      return null;
    }
    const line = raw.trim().replace(EXPO_TOKEN_NOTE, '').trim();
    if (line && /^[\w.@+-]+$/.test(line)) {
      return line;
    }
  }
  return null;
}

/** The line `eas whoami` prints above the account list, and the end of anything worth reading. */
const ACCOUNT_LIST_HEADING = 'Accounts:';

/** How `eas whoami` notes that the session came from the variable rather than from a login. */
const EXPO_TOKEN_NOTE = /\s*\(authenticated using EXPO_TOKEN\)$/;
