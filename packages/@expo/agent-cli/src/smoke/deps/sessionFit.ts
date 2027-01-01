// @ref llp/0035-one-device-per-worktree.rfc.md §Preserved sessions
import { staleLiveSessionIdAsync } from '../../dev/sessionApp';
import type { SmokeAppFit } from '../contract';
import type { SmokeDepsContext } from './shared';

/**
 * The mismatch when the EAS session of this worktree holds an app that is not the project's.
 * `readId` is the session that the run already reads.
 */
export async function sessionAppMismatchAsync(
  ctx: SmokeDepsContext,
  readId?: string
): Promise<SmokeAppFit | null> {
  const { projectRoot, options } = ctx;
  const { platform } = options;
  const target = (await ctx.targetAsync(true)).installWithKind;
  const expoGo = target == null ? null : target === 'expo-go';
  const sessionId = await staleLiveSessionIdAsync(projectRoot, { platform, expoGo });
  if (sessionId == null || (readId != null && readId !== sessionId)) return null;
  return {
    mismatch: `the app on EAS Simulator session ${sessionId} does not match this project. A session keeps the app it started with, so a reading there is about that app`,
    kind: 'stale-build',
    note: null,
    onSession: true,
  };
}
