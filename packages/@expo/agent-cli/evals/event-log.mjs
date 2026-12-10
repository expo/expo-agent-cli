/** A file survives package runners and detached commands and can be shared across invocations.
 * @param {NodeJS.ProcessEnv} env
 * @param {string} file
 */
export function withEventLogFile(env, file) {
  // 2g prefers an inherited IPC connection over LOG_EVENTS.
  const { __eventLogIpc, __eventLogProcessOrigin, __eventLogDebug, ...rest } = env;
  return { ...rest, LOG_EVENTS: file };
}
