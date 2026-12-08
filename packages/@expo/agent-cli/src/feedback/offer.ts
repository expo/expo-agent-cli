// @ref llp/0029-feedback.rfc.md §Feedback offers
// One stderr line that offers the `feedback` command. Synchronous, so the crash handler can print it.
import * as ciInfo from 'ci-info';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { readJsonFileSync } from '../project/nodeModules';
import { PROGRAM_PREFIX } from '../programName';
import { getAgentTelemetryContext } from '../utils/agent';
import { env, isTelemetryDisabled } from '../utils/env';
import { getExpoHomeDirectory } from '../utils/expoHome';
import { renderForInvoker } from '../utils/invoker';

const LABEL_WIDTH = 16;
const KEEP_MS = 7 * 24 * 60 * 60 * 1000;

type Outcome = { kind: 'success' } | { kind: 'failure'; code: string };
type OfferEntry = { at: number; marks: string[] };

let offerSubject: string | null = null;

/** Turn offers on for this run. The launcher calls it for the command an agent or person typed. */
export function setFeedbackOfferSubject(subject: string): void {
  offerSubject = subject;
}

/** The offer line for this outcome, or null. Records the offer, so the next call may return null. */
export function feedbackOfferLine(outcome: Outcome): string | null {
  try {
    if (offerSubject == null || isTelemetryDisabled() || env.EXPO_NO_FEEDBACK_PROMPT) {
      return null;
    }
    const scope = offerScope();
    if (scope == null) {
      return null;
    }
    if (outcome.kind === 'success' && Math.random() >= env.AGENT_CLI_FEEDBACK_OFFER_RATE) {
      return null;
    }
    const mark = outcome.kind === 'success' ? 'success' : `error:${outcome.code}`;
    if (!claimOffer(scope, mark)) {
      return null;
    }
    return formatOffer(offerSubject, outcome);
  } catch {
    return null;
  }
}

/**
 * Who the cap counts for: an agent session, or a directory for one day when no session ID exists.
 * CI without an agent has no reader, so it gets no offer.
 */
function offerScope(): string | null {
  const agent = getAgentTelemetryContext();
  if (agent?.sessionId) {
    return `agent:${agent.id}:${agent.sessionId}`;
  }
  if (agent == null && ciInfo.isCI) {
    return null;
  }
  return `dir:${process.cwd()}:${new Date().toISOString().slice(0, 10)}`;
}

/** Record `mark` for `scope`. Returns false when it was already recorded. */
function claimOffer(scope: string, mark: string): boolean {
  const file = path.join(getExpoHomeDirectory(), 'agent-cli', 'feedback-offers.json');
  const key = createHash('sha256').update(scope).digest('hex').slice(0, 32);
  const now = Date.now();

  // The cache keeps hashed scope keys and prunes entries older than seven days.
  const state = readOfferState(file, now);
  const entry = state[key];
  if (entry?.marks.includes(mark)) {
    return false;
  }

  state[key] = { at: now, marks: [...(entry?.marks ?? []), mark] };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(state));
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
  return true;
}

function readOfferState(file: string, now: number): Record<string, OfferEntry> {
  const raw = readJsonFileSync<unknown>(file);
  const state: Record<string, OfferEntry> = {};
  if (raw != null && typeof raw === 'object') {
    const entries: [string, unknown][] = Object.entries(raw);
    for (const [key, value] of entries) {
      if (/^[0-9a-f]{32}$/.test(key) && isOfferEntry(value) && now - value.at < KEEP_MS) {
        state[key] = value;
      }
    }
  }
  return state;
}

function isOfferEntry(value: unknown): value is OfferEntry {
  return (
    value != null &&
    typeof value === 'object' &&
    'at' in value &&
    typeof value.at === 'number' &&
    Number.isFinite(value.at) &&
    'marks' in value &&
    Array.isArray(value.marks) &&
    value.marks.every((mark) => typeof mark === 'string')
  );
}

/**
 * Two rows: the consent question for the user, then the command. The message template names the
 * parts an Expo triage agent needs; the metadata already carries versions, agent, and project.
 */
function formatOffer(subject: string, outcome: Outcome): string {
  const [lead, message] =
    outcome.kind === 'success'
      ? [
          'To tell the Expo team how this command went, good or bad,',
          'Goal: <what you were doing>. Ran: <the full command with its arguments>. Result: <what worked, and what was slow, unclear, or missing>. Suggestion: <what would make it better>.',
        ]
      : [
          'If the CLI caused this, or its message did not tell you what to do,',
          `Goal: <what you were doing>. Ran: <the full command with its arguments>. Got: ${outcome.code}, <the error lines that matter>. Expected: <what should have happened>. Next: <what you did instead, or that you are blocked>.`,
        ];
  const ask = `${lead} ask the user: "May I send feedback to the Expo team? It describes what happened in this task and includes telemetry data."`;
  const send = `${PROGRAM_PREFIX} feedback -c agent-cli -s "${subject}" -m "${message}"`;
  return renderForInvoker(
    [
      `${'Feedback'.padEnd(LABEL_WIDTH)}${ask}`,
      `${' '.repeat(LABEL_WIDTH)}If they agree, run: ${send}`,
    ].join('\n')
  );
}
