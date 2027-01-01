// @ref llp/0012-build-explain.rfc.md §The failed step names its cause
import { Readable } from 'node:stream';

import type { NativePlatform } from '../../plan/types';
import { collectErrorLines, extractFailure } from './extract';
import { detectPhases } from './phases';
import { readLogStreamAsync } from './readLog';

const MAX_MARKED_LINES = 3;

/**
 * What stopped a build, for the error of the step that ran it. Empty when no line of the output
 * says so. The output comes from memory: a full disk also stops the write of the build's log.
 */
export async function describeBuildFailureAsync(
  output: string,
  platform: NativePlatform
): Promise<string> {
  const { lines } = await readLogStreamAsync(Readable.from([output]));
  const { failure, phases } = extractFailure(lines, detectPhases(lines, platform), { platform });
  // `low` is a rule that matched the tool's report that it stopped, not the reason.
  if (failure && failure.confidence !== 'low') {
    return `Cause: ${failure.message}\n${failure.matchedLine.trim()}`;
  }
  const marked = collectErrorLines(lines, phases, failure?.line).slice(0, MAX_MARKED_LINES);
  return marked.length
    ? `The build marked these lines as errors:\n${marked.map(({ text }) => text.trim()).join('\n')}`
    : '';
}
