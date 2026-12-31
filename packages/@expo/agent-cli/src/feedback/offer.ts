// @ref llp/0029-feedback.rfc.md §Feedback offers
// One stderr line that offers the `feedback` command. Synchronous, so the crash handler can print it.
import { PROGRAM_PREFIX } from '../programName';
import { getAgentTelemetryContext } from '../utils/agent';
import { env, isTelemetryDisabled } from '../utils/env';
import { renderForInvoker } from '../utils/invoker';
import { claimOncePerSession } from '../utils/oncePerSession';

const LABEL_WIDTH = 16;

type Outcome = { kind: 'success' } | { kind: 'failure'; code: string };

let offerSubject: string | null = null;

/** Select the command eligible for a feedback offer, or clear it for help output. */
export function setFeedbackOfferSubject(subject: string | null): void {
  offerSubject = subject;
}

/** The offer line for this outcome, or null. Records the offer, so the next call may return null. */
export function feedbackOfferLine(outcome: Outcome): string | null {
  try {
    if (offerSubject == null || isTelemetryDisabled() || env.EXPO_NO_FEEDBACK_PROMPT) {
      return null;
    }
    if (getAgentTelemetryContext() == null) {
      return null;
    }
    if (outcome.kind === 'success' && Math.random() >= env.AGENT_CLI_FEEDBACK_OFFER_RATE) {
      return null;
    }
    const mark = outcome.kind === 'success' ? 'success' : `error:${outcome.code}`;
    if (!claimOncePerSession('feedback-offers.json', mark)) {
      return null;
    }
    return formatOffer(offerSubject, outcome);
  } catch {
    return null;
  }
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
