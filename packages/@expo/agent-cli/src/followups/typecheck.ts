// @ref llp/0009-smart-followups.rfc.md §Examples per command — `typecheck`.
// The three outcomes need three different next steps: a project that does not type-check has one
// thing worth doing, a clean one has the checks this gate cannot make, and a project with no
// `tsconfig.json` needs to know that nothing was checked rather than that everything passed.

import type { NativePlatform } from '../plan/types';
import { PROGRAM_PREFIX } from '../programName';
import { smokeCommand } from '../smoke/suggest';
import { capFollowUps, type FollowUp } from './types';

export interface TypeCheckFollowUpInput {
  /** Whether a compiler ran at all. */
  checked: boolean;
  /** How many diagnostics it reported. */
  errorCount: number;
  /** The platform the `smoke` gate this points at should run for. */
  platform: NativePlatform;
}

export function buildTypeCheckFollowUps({
  checked,
  errorCount,
  platform,
}: TypeCheckFollowUpInput): FollowUp[] {
  if (!checked) {
    return capFollowUps([
      {
        id: 'typecheck-not-run',
        command: smokeCommand(platform),
        why: 'Nothing was type-checked, so this proves nothing about the code: the bundle check inside the smoke gate is what still applies to a project with no tsconfig.json.',
      },
    ]);
  }

  if (errorCount > 0) {
    return capFollowUps([
      {
        id: 'typecheck-rerun',
        command: `${PROGRAM_PREFIX} typecheck`,
        why: 'Fix the diagnostics above and run this again — a type error the bundler is happy to compile is one nothing else in this CLI can see.',
      },
    ]);
  }

  return capFollowUps([
    {
      id: 'typecheck-smoke',
      command: smokeCommand(platform),
      why: 'The types are consistent, which is not the same as the project bundling and running: this builds the entry bundle, opens the app and reports where it stops.',
    },
    {
      id: 'typecheck-runtime-errors',
      command: `${PROGRAM_PREFIX} runtime:errors --fail-on-error`,
      why: 'Types and a bundle both being fine still says nothing about what the running app throws, which is the last of the three.',
    },
  ]);
}
