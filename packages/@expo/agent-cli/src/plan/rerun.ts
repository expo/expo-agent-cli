// @ref llp/0035-one-device-per-worktree.rfc.md §Choice
import { takeValueFlag, withoutDetachArgs } from '../dev/forwardedArgs';
import type { LastDevRequest } from '../dev/lastRequest';
import { PROGRAM_PREFIX } from '../programName';
import { quoteArgument } from '../utils/shellLine';
import { isPlatformFlag } from './platformFlags';
import type { PlanPlatform } from './types';

/**
 * The caller's `dev` command again: the platform first and an optional device. By default,
 * turn plans and foreground commands into detached runs. A plan cannot wait for readiness.
 */
export function rerunDevCommand(
  platform: PlanPlatform,
  callerArgv: readonly string[],
  { device, preserveRunMode = false }: { device?: string; preserveRunMode?: boolean } = {}
): string {
  const separator = callerArgv.indexOf('--') < 0 ? callerArgv.length : callerArgv.indexOf('--');
  const own = callerArgv.slice(0, separator);
  const keepPlan = preserveRunMode && own.includes('--plan');
  const addDetach = !preserveRunMode && !own.includes('--detach');
  const args = [
    ...own.filter((arg) => !isPlatformFlag(arg) && arg !== (keepPlan ? '--wait-ready' : '--plan')),
    ...(device === undefined ? [] : ['--device', device]),
    ...(addDetach ? ['--detach'] : []),
    ...(addDetach && !own.includes('--wait-ready') ? ['--wait-ready'] : []),
    ...callerArgv.slice(separator),
  ];
  return `${PROGRAM_PREFIX} dev --${platform}${args.map((arg) => ` ${quoteArgument(arg)}`).join('')}`;
}

/** The caller's `dev --detach` command in the foreground, to watch a start that failed. */
export function foregroundDevCommand(
  platform: PlanPlatform,
  callerArgv: readonly string[]
): string {
  const { rest } = takeValueFlag(callerArgv, ['--timeout']);
  return rerunDevCommand(platform, withoutDetachArgs(rest), { preserveRunMode: true });
}

/** The backend and target flags of the saved request, so a re-run does not take the config's route. */
export function savedRequestArgs(
  request: Pick<LastDevRequest, 'buildBackend' | 'runTarget'> | null,
  backend: string | null = request?.buildBackend ?? null
): string[] {
  return [
    ...(backend ? [`--${backend}`] : []),
    ...(request?.runTarget ? [request.runTarget === 'expo-go' ? '--go' : '--dev-client'] : []),
  ];
}
