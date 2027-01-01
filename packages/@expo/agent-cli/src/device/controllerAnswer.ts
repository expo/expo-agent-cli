// @ref llp/0005-runtime-loop-tools.rfc.md §Cloud simulator
// The JSON envelope that `agent-device --json` prints on stdout for each verb: `{ success: true,
// data }`, or `{ success: false, error }` and exit 1 [observed — agent-device 0.22.21].

export interface ControllerError {
  code: string;
  /** `details.reason`, which tells failures of one code apart. */
  reason: string | null;
  message: string;
  hint: string | null;
  /** `details.dispatched`. `no`: the controller did not send the command to the device. */
  dispatched: string | null;
  /** The controller session that holds the device, on `DEVICE_IN_USE`. */
  session: string | null;
}

export type ControllerAnswer = { data: Record<string, unknown> } | { error: ControllerError };

/** The controller's answer, or null when stdout has none: the verb did not reach the controller. */
export function readControllerAnswer(stdout: string): ControllerAnswer | null {
  const envelope = parseEnvelope(stdout);
  if (!envelope) return null;
  if (envelope.success === true) return { data: recordOf(envelope.data) };
  const error = recordOf(envelope.error);
  const code = textOf(error.code);
  if (envelope.success !== false || !code) return null;
  const details = recordOf(error.details);
  return {
    error: {
      code,
      reason: textOf(details.reason),
      message: textOf(error.message) ?? code,
      hint: textOf(error.hint),
      dispatched: textOf(details.dispatched),
      session: textOf(details.session),
    },
  };
}

/** The error of a failed verb, or null when it worked or when no controller answered. */
export function controllerErrorOf(result: {
  controller: ControllerAnswer | null;
}): ControllerError | null {
  return result.controller && 'error' in result.controller ? result.controller.error : null;
}

/** The data of a verb that worked, or null when it failed or when no controller answered. */
export function controllerDataOf(result: {
  controller: ControllerAnswer | null;
}): Record<string, unknown> | null {
  return result.controller && 'data' in result.controller ? result.controller.data : null;
}

/** The sentence that the controller has for a verb that worked, or an empty string. */
export function controllerMessageOf(result: { controller: ControllerAnswer | null }): string {
  return textOf(controllerDataOf(result)?.message) ?? '';
}

/** One line for a failure reason, such as `COMMAND_FAILED (some_reason): "It did not open."`. */
export function describeControllerError(error: ControllerError): string {
  const reason = error.reason ? ` (${error.reason})` : '';
  const notSent = error.dispatched === 'no' ? ', and it sent no command to the device' : '';
  const hint = error.hint ? ` (hint: "${error.hint}")` : '';
  return `${error.code}${reason}: "${error.message}"${notSent}${hint}`;
}

/** The package runner and EAS can print to stdout before the envelope, which starts its own line. */
function parseEnvelope(stdout: string): Record<string, unknown> | null {
  const start = stdout.search(/^\{/m);
  if (start < 0) return null;
  try {
    return recordOf(JSON.parse(stdout.slice(start)));
  } catch {
    return null;
  }
}

function recordOf(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function textOf(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}
