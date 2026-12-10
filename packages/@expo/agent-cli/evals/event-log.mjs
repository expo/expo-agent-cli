import { withoutEventLogIpc } from '../src/utils/withoutEventLogIpc.mjs';

/** A file survives package runners and detached commands and can be shared across invocations.
 * @param {NodeJS.ProcessEnv} env
 * @param {string} file
 */
export function withEventLogFile(env, file) {
  return { ...withoutEventLogIpc(env), LOG_EVENTS: file };
}
