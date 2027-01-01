// @ref llp/0005-runtime-loop-tools.rfc.md §The gate says what it is doing while it does it
// @ref llp/0006-agent-native-cli-surface.rfc.md §Output contract
// Progress goes to stderr and the event stream, and is said before the work, never after it.

import chalk from 'chalk';

import { event } from '../events';
import * as Log from '../log';
import { formatDuration } from './format';
import type { SmokeOptions } from './resolveOptions';
import type { SmokePhaseId } from './types';

// `budgetMs` is null where the walk does not know the real bound; a wrong bound is worse than none.
export type SmokeProgress = (phase: SmokePhaseId, budgetMs: number | null) => void;

export const silentProgress: SmokeProgress = () => {};

// `app` is a short look for an attached app, or, when bounded, an open plus a long wait.
function phaseSentence(
  phase: SmokePhaseId,
  options: SmokeOptions,
  bounded: boolean,
  context: SmokeProgressContext
): string {
  switch (phase) {
    case 'app':
      return bounded
        ? 'Opening the app on the device, and waiting for it to attach'
        : 'Looking for an app attached to the dev server';
    case 'dev-server':
      return 'Looking for a dev server';
    case 'start-dev-server':
      return 'Starting a dev server for this run';
    case 'bundler-ready':
      return 'Waiting for the bundler — a first build takes a while';
    case 'bundle':
      return `Checking that this project's own code compiles for ${options.platform}`;
    case 'boot-device':
      return `Booting an ${options.platform} device — a cold one takes a minute or two`;
    case 'start-session':
      return `Reaching an EAS Simulator session (${options.platform}) — starting one takes a few minutes; this run stops any session it creates`;
    case 'install-app':
      // @ref llp/0005-runtime-loop-tools.rfc.md §The gate installs the app, whichever app it is
      return context.installKind() === 'native-build'
        ? `Building and installing this project's development build — a native build takes some minutes`
        : `Installing Expo Go on the device — a few hundred megabytes to download first`;
    case 'reload':
      return 'Putting the app back on the code on disk';
    case 'route':
      return `Opening ${options.route ?? 'the route'}`;
    case 'runtime':
      return 'Asking the app whether its runtime answers';
    case 'errors':
      return 'Watching what the app reports';
    case 'screenshot':
      return 'Taking the picture';
  }
}

// A function: the plan that knows the install kind is resolved lazily, after this is built.
interface SmokeProgressContext {
  installKind: () => 'expo-go' | 'native-build' | null;
  /** The live EAS session that this worktree has beside the local device this run reads, or null. */
  sessionBeside?: () => { id: string; command: string } | null;
}

export function buildSmokeProgress(
  options: SmokeOptions,
  context: SmokeProgressContext = { installKind: () => null }
): SmokeProgress {
  let sessionNamed = false;
  return (phase, budgetMs) => {
    event('smoke_phase', { phase, platform: options.platform, budgetMs });
    const bounded = budgetMs != null && budgetMs >= BUDGET_WORTH_SAYING_MS;
    const bound = bounded ? ` (up to ${formatBudget(budgetMs!)})` : '';
    Log.progress(
      chalk.dim(`… ${phaseSentence(phase, options, budgetMs != null, context)}${bound}`)
    );
    // Both phases run only when the local device has no app, and each can take minutes.
    const waitsForDevice = phase === 'boot-device' || (phase === 'app' && budgetMs != null);
    const session = waitsForDevice && !sessionNamed ? context.sessionBeside?.() : null;
    if (session) {
      sessionNamed = true;
      Log.progress(
        `This run reads the local device. To check the app on this worktree's EAS Simulator session ${session.id}, run "${session.command}".${options.bootstrap ? ' If that session ended, the command can start a new one.' : ''}`
      );
    }
  };
}

function formatBudget(ms: number): string {
  return ms >= 60_000 ? `${(ms / 60_000).toFixed(0)}m` : formatDuration(ms);
}

// Nothing under a few seconds is a decision about whether to keep waiting.
const BUDGET_WORTH_SAYING_MS = 5_000;
