// @ref llp/0015-backend-selection-and-config.rfc.md §The run target
// Which app the project is planned into, when the developer has an opinion. Pure, and tiny: the
// only question is which of two things said it, and what sentence the plan prints for that.

import { PROGRAM_NAME } from '../programName';
import type { ProjectState } from '../project/types';
import type { RunTarget } from '../settings/types';

/** What asked for a run target. */
export type RunTargetSource = 'flag' | 'config';

/** A run target somebody asked for, and the sentence that says who. */
export interface RunTargetChoice {
  target: RunTarget;
  source: RunTargetSource;
  /** Named here so `--plan`, `status` and the follow-ups all say it the same way. */
  why: string;
}

export interface SelectRunTargetInput {
  /** What a flag on this command line asked for, or null when none did. */
  requested: RunTarget | null;
  /** What the project's config asked for, or null when it says nothing. */
  configured: RunTarget | null;
}

/**
 * Pick the run target somebody asked for, or `null` when nobody did.
 *
 * `null` is the common case and the important one: with nobody asking, the decision table decides
 * on the project's own facts, exactly as it always has. Only an explicit preference reaches here,
 * and a flag beats the config for the same reason it does everywhere else — it is the most recent
 * thing anyone said.
 */
export function selectRunTarget({
  requested,
  configured,
}: SelectRunTargetInput): RunTargetChoice | null {
  if (requested) {
    return { target: requested, source: 'flag', why: whyOf(requested, 'flag') };
  }
  if (configured) {
    return { target: configured, source: 'config', why: whyOf(configured, 'config') };
  }
  return null;
}

function whyOf(target: RunTarget, source: RunTargetSource): string {
  const app = target === 'dev-build' ? 'a development build' : 'Expo Go';
  const flag = target === 'dev-build' ? '--dev-client' : '--go';
  return source === 'flag'
    ? `${flag} asked for ${app}.`
    : `The ${PROGRAM_NAME} config asks for ${app}.`;
}

/** What a run-target preference did to this plan, or nothing when nobody expressed one. */
export function runTargetReasons(
  runTarget: { target: string; why: string } | null,
  state: ProjectState
): string[] {
  if (!runTarget) {
    return [];
  }
  if (runTarget.target === 'dev-build') {
    return [
      state.expoGo.compatible
        ? `${runTarget.why} Expo Go could run this project, and the plan builds one anyway.`
        : `${runTarget.why} Expo Go could not have run this project in any case.`,
    ];
  }
  // `expo-go` asked for, which this CLI can honour and cannot enforce.
  return [
    state.expoGo.compatible
      ? `${runTarget.why} Expo Go can run this project, so that is what the plan uses.`
      : `${runTarget.why} Expo Go cannot run this project, so the plan is a development build regardless — the reasons are above.`,
  ];
}

export function describeExpoGo(state: ProjectState): string {
  if (state.expoGo.compatible) {
    return 'Expo Go can run this project.';
  }
  const details = state.expoGo.reasons.map((reason) => reason.detail).filter(Boolean);
  if (!details.length) {
    return 'Expo Go cannot run this project.';
  }
  // Probe details are sentences of their own, which may already end in a period.
  const joined = details.join('; ');
  return `Expo Go cannot run this project: ${joined.endsWith('.') ? joined : `${joined}.`}`;
}

/** The kind of native app this project targets, independent of how it gets built or opened. */
export function selectNativePlanTarget(
  state: ProjectState,
  preference: RunTargetChoice | null
): 'bare' | 'dev-client' | 'expo-go' {
  if (state.nativeDirs.ios || state.nativeDirs.android) return 'bare';
  return state.usesDevClient || !state.expoGo.compatible || preference?.target === 'dev-build'
    ? 'dev-client'
    : 'expo-go';
}
