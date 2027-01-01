import type { RuntimeErrorWindow } from '../runtimeErrorCollector';

/** A quiet window that ran to its end on an app that ran its bundle. */
export function makeErrorWindow(overrides: Partial<RuntimeErrorWindow> = {}): RuntimeErrorWindow {
  return {
    errors: [],
    observedMs: 2000,
    endedBy: 'duration',
    endEvidence: null,
    capability: { blind: false, evidence: 'the runtime answered Runtime.evaluate' },
    appLoaded: true,
    ...overrides,
  };
}
