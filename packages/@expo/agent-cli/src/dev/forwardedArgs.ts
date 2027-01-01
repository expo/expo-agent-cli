// @ref llp/0015-backend-selection-and-config.rfc.md §The plan approved is the plan run
// @ref llp/0021-honest-reports.rfc.md §How they show up
// The caller's `expo start` options go onto the plan's steps before the plan is printed, so the
// printed plan, the `cli:start_plan` event and the subprocess read one argv.

import { isPlatformFlag } from '../plan/platformFlags';
import type { NativePlatform } from '../plan/types';
import type { PlanStep, StartPlan } from '../project/types';

/**
 * The arguments a step runs with, without the CLI name. Only the last step takes the caller's
 * options, and a flag the step already has is not added again.
 *
 * `dropped` holds the options a last step that is not `expo start` cannot take, so the caller can
 * say so. Without it an unknown option reads as understood. Platform flags are not in it: the plan
 * already acted on them.
 */
export function forwardedStepArgs(
  step: PlanStep,
  expoArgs: readonly string[],
  { isLast }: { isLast: boolean }
): { args: string[]; dropped: string[] } {
  const args = step.argv.slice(1);
  if (!isLast || expoArgs.length === 0) {
    return { args, dropped: [] };
  }
  if (step.argv[0] !== 'expo' || step.argv[1] !== 'start') {
    return { args, dropped: expoArgs.filter((arg) => !isPlatformFlag(arg)) };
  }
  return { args: [...args, ...expoArgs.filter((arg) => !args.includes(arg))], dropped: [] };
}

/** @returns the plan with the caller's `expo start` options on its last step, and `dropped`. */
export function withForwardedExpoArgs(
  plan: StartPlan,
  expoArgs: readonly string[]
): { plan: StartPlan; dropped: string[] } {
  if (expoArgs.length === 0 || plan.steps.length === 0) {
    return { plan, dropped: [] };
  }
  const lastIndex = plan.steps.length - 1;
  let dropped: string[] = [];
  const steps = plan.steps.map((step, index) => {
    const resolved = forwardedStepArgs(step, expoArgs, { isLast: index === lastIndex });
    if (resolved.dropped.length) {
      dropped = resolved.dropped;
    }
    return { ...step, argv: [step.argv[0]!, ...resolved.args] };
  });
  return { plan: { ...plan, steps }, dropped };
}

/**
 * Whether this step starts the dev server: `expo start`, or an `expo run:*` that serves. An install
 * step with `--no-bundler` does not. Run as a dev-server step, it would publish a lock for a port
 * that nothing listens on, and `status`, `smoke` and `dev:stop` would report a dev server.
 */
export function isDevServerStep(step: PlanStep): boolean {
  if (step.argv[0] !== 'expo' || step.argv.includes('--no-bundler')) {
    return false;
  }
  const command = step.argv[1];
  return command === 'start' || buildsBeforeServing(command);
}

/** The platform an `expo run:<platform>` step builds, or null for a step that builds nothing locally. */
export function resolveBuildPlatform(step: PlanStep): NativePlatform | null {
  if (step.argv[0] !== 'expo') {
    // @ref llp/0015-backend-selection-and-config.rfc.md §What the EAS route is made of
    return null;
  }
  if (step.argv[1] === 'run:ios') {
    return 'ios';
  }
  return step.argv[1] === 'run:android' ? 'android' : null;
}

/** Whether an `expo` command compiles the app before it serves: `run:ios` and `run:android`. */
export function buildsBeforeServing(command: string | undefined): boolean {
  return command === 'run:ios' || command === 'run:android';
}

/**
 * The last value of a flag, and the options without it. Reads only before `--`. The value is
 * undefined for a flag that was not passed, and null for one that ends the options.
 */
export function takeValueFlag(
  args: readonly string[],
  names: readonly string[]
): { value: string | null | undefined; rest: string[] } {
  const separator = args.indexOf('--');
  const own = separator >= 0 ? args.slice(0, separator) : args;
  const rest: string[] = [];
  let value: string | null | undefined;
  for (let index = 0; index < own.length; index++) {
    const arg = own[index]!;
    const equals = arg.indexOf('=');
    if (names.includes(arg)) value = own[++index] ?? null;
    else if (equals >= 0 && names.includes(arg.slice(0, equals))) value = arg.slice(equals + 1);
    else rest.push(arg);
  }
  return { value, rest: separator >= 0 ? [...rest, ...args.slice(separator)] : rest };
}

/**
 * The options without `--port`, which `dev` sets itself on every step that serves. Only before
 * `--`, as `resolvePort` reads it.
 */
export function withoutPortArgs(args: readonly string[]): string[] {
  return takeValueFlag(args, ['--port', '-p']).rest;
}

const DETACH_FLAGS = ['--detach', '--wait-ready', '--json'];

/** The options without the three of a detached run. `dev` reads them also after `--`. */
export function withoutDetachArgs(args: readonly string[]): string[] {
  return args.filter((arg) => !DETACH_FLAGS.includes(arg));
}

/** Step arguments with `--port <port>` before any `--`, replacing any port they already name. */
export function withPortArg(args: readonly string[], port: number): string[] {
  const rest = withoutPortArgs(args);
  const separator = rest.indexOf('--');
  const portArgs = ['--port', String(port)];
  return separator >= 0
    ? [...rest.slice(0, separator), ...portArgs, ...rest.slice(separator)]
    : [...rest, ...portArgs];
}

/**
 * @ref llp/0035-one-device-per-worktree.rfc.md §How `dev` uses it
 * Call it after `withForwardedExpoArgs`, so the bound device replaces a caller's `--device`.
 */
export function withDevice(plan: StartPlan, deviceId: string): StartPlan {
  return {
    ...plan,
    steps: plan.steps.map((step) => {
      if (step.id === 'install-stored-build') {
        return {
          ...step,
          argv: step.argv.map((arg) => (arg === '<bound-device>' ? deviceId : arg)),
        };
      }
      return step.id === 'run' || step.id === 'install'
        ? { ...step, argv: [...withoutDeviceArgs(step.argv), '--device', deviceId] }
        : step;
    }),
  };
}

function withoutDeviceArgs(argv: readonly string[]): string[] {
  const rest: string[] = [];
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === '--device' || arg === '-d') {
      index++;
    } else if (!/^(--device|-d)=/.test(arg)) {
      rest.push(arg);
    }
  }
  return rest;
}

/**
 * The same plan, with `--port` on every step that serves, and on no other step.
 *
 * @ref llp/0004-smart-start-and-project-state.rfc.md §A busy port.
 * An install step with `--no-bundler` gets none: the Expo CLI refuses `--port` with `--no-bundler`.
 */
export function withDevServerPort(plan: StartPlan, port: number): StartPlan {
  return {
    ...plan,
    steps: plan.steps.map((step) =>
      isDevServerStep(step)
        ? { ...step, argv: [step.argv[0]!, ...withPortArg(step.argv.slice(1), port)] }
        : step
    ),
  };
}
