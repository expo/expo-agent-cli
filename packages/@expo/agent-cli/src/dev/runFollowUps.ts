// @ref llp/0009-smart-followups.rfc.md §Examples per command — the follow-ups of a `dev` run.

import { resolveDevServerPort, type FollowUp } from '../followups';
import type { StartPlan } from '../project/types';
import {
  resolveStartFollowUpsAsync,
  type StartFollowUpOptions,
  type StartTargetHint,
} from '../start/followUps';
import type { DevServerRun } from '../start/startAsync';
import type { DevOptions } from './resolveOptions';

/**
 * Two phases, not a nullable server, so the call after the run cannot fall into the port reading
 * of the call before it.
 */
export type RunFollowUpPhase = { phase: 'planned' } | { phase: 'ran'; devServer: DevServerRun };

export const PLANNED: RunFollowUpPhase = { phase: 'planned' };

type RunFollowUpOptions = Pick<DevOptions, 'followups' | 'deviceBackend'>;

/**
 * What the shared start ladder is asked for, for one `dev` run. The dev-server options are the
 * plan's last step, never the caller's arguments (llp/0015 §The plan approved is the plan run).
 */
export function runFollowUpRequest(
  plan: StartPlan,
  options: RunFollowUpOptions,
  when: RunFollowUpPhase
): { options: StartFollowUpOptions; hint: StartTargetHint } {
  const planArgs = plan.steps.at(-1)?.argv.slice(1) ?? [];
  const port =
    when.phase === 'ran'
      ? when.devServer.port && when.devServer.port.source !== 'default'
        ? when.devServer.port.port
        : null
      : resolveDevServerPort(planArgs);

  return {
    options: { expoArgs: planArgs, followups: options.followups },
    hint: {
      expoGo: plan.target === 'expo-go',
      web: plan.target === 'web',
      eas: options.deviceBackend === 'eas',
      port,
      localBuild: plan.buildLocation?.status ?? null,
    },
  };
}

export async function resolveRunFollowUpsAsync(
  projectRoot: string,
  plan: StartPlan,
  options: RunFollowUpOptions,
  when: RunFollowUpPhase
): Promise<FollowUp[]> {
  const request = runFollowUpRequest(plan, options, when);
  return await resolveStartFollowUpsAsync(projectRoot, request.options, request.hint);
}
