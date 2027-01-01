import { stripVTControlCharacters } from 'util';

import type { SubprocessResult } from '../utils/subprocess';
import { looksLikeWrapperCrash } from '../utils/wrapperCrash';

type WhoamiAnswer =
  | {
      status: 'signed-in';
      user: string | null;
      /** The accounts this login belongs to. Empty when the CLI does not name them. */
      accounts: string[];
    }
  | { status: 'signed-out' }
  | { status: 'token-rejected' }
  | { status: 'failed' }
  | { status: 'unavailable' };

/** Decode `eas whoami --json`, or the text of `expo whoami`, which has no JSON form. */
export function readWhoamiAnswer(result: SubprocessResult, tool: 'eas' | 'expo'): WhoamiAnswer {
  if (result.spawnError) {
    return { status: 'unavailable' };
  }
  if (result.signal || result.timedOut || result.exitCode === null) {
    return { status: 'failed' };
  }
  const answer = tool === 'eas' ? readEasJson(result.stdout, result.exitCode) : null;
  if (answer) {
    return answer;
  }
  if (looksLikeWrapperCrash({ tool, ...result })) {
    return { status: 'unavailable' };
  }
  return tool === 'eas' ? { status: 'failed' } : readExpoText(result);
}

function readExpoText(result: SubprocessResult): WhoamiAnswer {
  if (result.exitCode === 0) {
    return { status: 'signed-in', user: parseExpoUser(result.stdout), accounts: [] };
  }
  const said = stripVTControlCharacters(`${result.stdout}\n${result.stderr}`);
  if (/The bearer token is invalid\./.test(said)) {
    return { status: 'token-rejected' };
  }
  return { status: /^Not logged in\s*$/m.test(said) ? 'signed-out' : 'failed' };
}

/** The answer of `eas whoami --json`, or null when stdout is not that answer. */
function readEasJson(stdout: string, exitCode: number): WhoamiAnswer | null {
  let payload: unknown;
  try {
    payload = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!payload || typeof payload !== 'object' || !('status' in payload)) {
    return null;
  }
  switch (payload.status) {
    case 'signed-out':
    case 'token-rejected':
      return { status: exitCode === 1 ? payload.status : 'failed' };
    case 'signed-in': {
      const user = 'actor' in payload ? printableField(payload.actor, 'displayName') : null;
      if (exitCode !== 0 || !user) {
        return { status: 'failed' };
      }
      const accounts =
        'accounts' in payload && Array.isArray(payload.accounts) ? payload.accounts : [];
      return {
        status: 'signed-in',
        user,
        accounts: accounts
          .map((account) => printableField(account, 'name'))
          .filter((name) => name !== null),
      };
    }
    default:
      return { status: 'failed' };
  }
}

/** A string field that is safe to print on one line, or null. */
function printableField(value: unknown, key: string): string | null {
  const field =
    value && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined;
  return typeof field === 'string' && field.trim() && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(field)
    ? field
    : null;
}

/** `expo whoami` prints the name alone, below any notice. */
function parseExpoUser(stdout: string): string | null {
  return (
    stdout
      .split('\n')
      .map((line) => line.trim())
      .find((line) => /^[\w.@+-]+$/.test(line)) ?? null
  );
}
