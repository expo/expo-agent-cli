import { PROGRAM_PREFIX } from '../programName';
import type { ScreenChange } from '../runtime/reload/screen';
import { quoteArgument } from '../utils/consent';
import type { FollowUp } from './types';

export function restoreScreenFollowUp(
  command: 'runtime:reload' | 'smoke',
  argv: readonly string[],
  change: ScreenChange | null | undefined
): FollowUp | null {
  // A leaf name may be relative or a route template. Only offer a concrete
  // pathname, and keep the caller's device, server and startup options.
  if (!change || !change.before.startsWith('/')) return null;
  const segments = change.before.slice(1).split('/');
  if (change.before !== '/' && !segments.every((segment) => /^[\w~-][\w.~-]*$/.test(segment))) {
    return null;
  }
  const args = [...argv];
  const end = args.indexOf('--');
  args.splice(end < 0 ? args.length : end, 0, '--route', change.before);
  return {
    id: 'restore-screen',
    command: `${PROGRAM_PREFIX} ${command} ${args.map(quoteArgument).join(' ')}`,
    why: 'The reload changed the focused screen. Run again with the previous path to reopen it.',
  };
}
