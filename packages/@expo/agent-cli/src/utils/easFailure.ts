// @ref llp/0021-honest-reports.rfc.md §The rules
// @ref llp/0027-everything-on-eas.rfc.md §What EAS said
// What a failed `eas` run printed, for each place that quotes it. The text is a quote and never an
// input to a decision: `src/needsHuman/easBlocker.ts` asks for the state behind a failure.

import { stripVTControlCharacters } from 'node:util';

import { runnerNoiseReason, withoutRunnerNoise } from './wrapperCrash';

export type EasSaid =
  /** Every line that EAS printed, as one line. */
  | { kind: 'text'; text: string }
  | { kind: 'runner-only'; runnerLine: string }
  | { kind: 'nothing' };

const TEXT_MAX_LENGTH = 2000;

/**
 * All that a failed `eas` run said, without the lines of the package runner.
 *
 * No line is selected as "the error": EAS prints notices, progress and receipts around it, and a
 * new notice would then hide it. EAS prints the error last, so a long text loses its start.
 */
export function readEasFailure(result: { stdout: string; stderr: string }): EasSaid {
  // FORCE_COLOR in the caller's environment reaches eas-cli, and chalk then colors every line.
  const output = stripVTControlCharacters(`${result.stderr}\n${result.stdout}`);
  const text = linesOf(withoutRunnerNoise(output)).join(' | ');
  if (text) {
    return {
      kind: 'text',
      text: text.length > TEXT_MAX_LENGTH ? `…${text.slice(-TEXT_MAX_LENGTH).trimStart()}` : text,
    };
  }
  const runnerLine = linesOf(output)[0];
  return runnerLine ? { kind: 'runner-only', runnerLine } : { kind: 'nothing' };
}

/** {@link readEasFailure} as one reason: `"<invocation>" exited 1: <what it said>`. */
export function easFailureReason(
  result: { exitCode: number | null; stdout: string; stderr: string },
  invocation: string
): string {
  const said = readEasFailure(result);
  if (said.kind === 'runner-only') {
    return runnerNoiseReason(
      { tool: 'eas', exitCode: result.exitCode },
      invocation,
      said.runnerLine
    );
  }
  return `"${invocation}" exited ${result.exitCode ?? 'on a signal'}: ${
    said.kind === 'text' ? said.text : 'it printed nothing'
  }`;
}

function linesOf(output: string): string[] {
  return output
    .split(/\r?\n|\r/)
    .map((line) => line.trim())
    .filter(Boolean);
}
