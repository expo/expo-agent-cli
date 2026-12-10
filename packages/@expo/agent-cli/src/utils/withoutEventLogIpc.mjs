// 2g 1.0.x gives its private IPC variables precedence over LOG_EVENTS.
/** @param {NodeJS.ProcessEnv} env */
export function withoutEventLogIpc(env) {
  const clean = { ...env };
  for (const key of Object.keys(clean)) {
    const name = key.toLowerCase();
    if (
      name === '__eventlogipc' ||
      name === '__eventlogprocessorigin' ||
      name === '__eventlogdebug'
    ) {
      delete clean[key];
    }
  }
  return clean;
}
