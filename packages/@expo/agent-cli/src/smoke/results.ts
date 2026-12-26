import type { ScreenshotResult } from '../device/screenshot';
import type { BundleCheckResult } from '../runtime/bundleCheck';
import type { RuntimeErrorRecord } from '../runtime/runtimeErrorCollector';
import type { SmokePhase, SmokeReloadJson } from './types';

// Exported so the report and the follow-ups count what the verdict is decided on.
export function isFailingRecord(record: RuntimeErrorRecord): boolean {
  // React Native reports an uncaught throw through the console path, so `isError` is the signal.
  // `exception` stays for a runtime that does use that channel.
  return record.isError === true || record.source === 'exception';
}

// A fresh object each call: the run mutates it.
export function noReload(): SmokeReloadJson {
  return {
    disposition: 'not-needed',
    verifiedBy: null,
    screenChange: null,
    knownTargetIds: [],
    freshTargets: null,
    commandSocketReconnected: null,
    targetOutcomes: [],
    bundleServed: null,
    reachedOtherPlatforms: [],
  };
}

/** @ref llp/0006-agent-native-cli-surface.rfc.md §Output contract. */
export function noScreenshot(reason: string): ScreenshotResult {
  return {
    path: '',
    ok: false,
    reason,
    platform: null,
    deviceId: null,
    command: null,
    bytes: null,
  };
}

export function appendReason(phase: SmokePhase, finding: string): void {
  phase.reason = phase.reason == null ? finding : `${phase.reason} · ${finding}`;
}

export type ScreenshotSubject = 'project' | 'dev-launcher' | 'device' | 'route-pending';

/** What an `ok` screenshot says it captured, or null when it is the app itself. */
export function showingReason(showing: ScreenshotSubject): string | null {
  switch (showing) {
    case 'project':
      return null;
    case 'route-pending':
      return "the device's screen before the requested route could be delivered";
    case 'dev-launcher':
      return `the dev launcher's own screen — the loading link was opened and this project's bundle never ran, so this is not a picture of the app`;
    case 'device':
      return `the device's screen — no app of this project was connected, so this is not a picture of it running`;
  }
}

export function bundleErrorSentence(bundle: BundleCheckResult): string {
  if (bundle.error?.source === 'manifest') {
    return [bundle.error.message, bundle.error.snippet].filter(Boolean).join('\n');
  }
  const where = [bundle.error?.filename, bundle.error?.lineNumber, bundle.error?.column]
    .filter((part) => part != null)
    .join(':');
  return `${where ? `${where}: ` : ''}${bundle.error?.message ?? 'the bundler reported an error'}`;
}
