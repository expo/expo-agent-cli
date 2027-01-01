/** What a verb prints when the controller answers an error: the envelope on stdout, and exit 1. */
export function controllerRefusal(error: {
  code: string;
  message: string;
  hint?: string;
  details?: Record<string, unknown>;
}): { stdout: string; exitCode: 1 } {
  return { stdout: `${JSON.stringify({ success: false, error }, null, 2)}\n`, exitCode: 1 };
}
