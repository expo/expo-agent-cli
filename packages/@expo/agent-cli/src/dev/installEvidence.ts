// @ref llp/0004-smart-start-and-project-state.rfc.md §Decision table
// Whether an `expo run:<platform>` step put the app on the device.
//
// `expo run:*` builds, installs and launches in one process, so its exit code does not name the
// part that failed: a launch that fails after the install exits 1, and a build that a signal stops
// exits 0. The Expo CLI sends `run:install` after the installer returned. That event is the answer.

import { stripVTControlCharacters } from 'node:util';

import { deviceIdOf, type BoundDevice } from '../deviceBinding';
import type { NativePlatform } from '../plan/types';
import { followEvents, readEventsAsync, type ParsedEvent } from '../utils/eventLog';

interface InstallTarget {
  platform: NativePlatform;
  /** The device this run bound, or null when it bound none. */
  device: BoundDevice | null;
}

interface StepOutput {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/**
 * Run a `run:<platform>` step, and say whether it installed the app.
 *
 * `onInstalled` runs once, when the app is on the device. A step that also serves can go on for
 * hours after that. A step that a signal stopped in the build installed nothing, unless an event says
 * that it did.
 */
export async function watchInstallAsync<T extends StepOutput>(
  target: InstallTarget,
  {
    captured,
    stoppedInBuild,
    onInstalled,
  }: { captured: boolean; stoppedInBuild: () => boolean; onInstalled: () => Promise<void> },
  run: () => Promise<T>
): Promise<{ result: T; installed: boolean }> {
  const since = Date.now();
  const askLogAsync = async () => installIn(await readEventsAsync(since), target);
  let installed = false;
  const settleAsync = async () => {
    installed = true;
    await onInstalled();
  };

  const done = new AbortController();
  const following = (async () => {
    for await (const event of followEvents('run:install', { since, signal: done.signal })) {
      if (event.platform !== target.platform || !(await askLogAsync())) continue;
      await settleAsync();
      return;
    }
  })();
  let result: T;
  try {
    result = await run();
  } finally {
    done.abort();
    await following;
  }
  if (!installed) {
    const answer =
      (await askLogAsync()) ??
      installWithoutEvents(result, { captured, stopped: stoppedInBuild() });
    if (answer) await settleAsync();
  }
  return { result, installed };
}

/**
 * What the events of this run's Expo CLI say, or null when it sent none. A shared `LOG_EVENTS` file
 * can hold the install of another run, on another device.
 */
export function installIn(
  events: ParsedEvent[],
  { platform, device }: InstallTarget
): boolean | null {
  const sent = events.filter(({ _w }) => _w?.startsWith('event_log_child:'));
  if (!sent.length) return null;
  const elsewhere = new Set(
    sent
      .filter(({ _e, id }) => device && _e === 'run:device:selected' && id !== deviceIdOf(device))
      .map(({ _w }) => _w)
  );
  return sent.some(
    (event) => event._e === 'run:install' && event.platform === platform && !elsewhere.has(event._w)
  );
}

/**
 * The answer for an Expo CLI that sends no events: `@expo/cli` 57. It names the launch only after the
 * installer returned, and Android checks for the app id then. `› Installing …` and the Gradle line
 * come before the installer, so they need an exit code 0 that no signal made. A terminal run has no
 * text. The device cannot answer: with `applicationIdSuffix` the app has another id than the config.
 *
 * Delete this function when `@expo/cli` 57 is no longer supported.
 */
function installWithoutEvents(
  { exitCode, stdout, stderr }: StepOutput,
  { captured, stopped }: { captured: boolean; stopped: boolean }
): boolean {
  const endedWell = exitCode === 0 && !stopped;
  if (!captured) return endedWell;
  const text = stripVTControlCharacters(`${stdout}\n${stderr}`);
  return (
    /^\s*› Opening\b.* on |No development build \(.+\) for this project is installed/m.test(text) ||
    (endedWell && /^\s*›\s*(?:Installing\b|.*installing with Gradle)/im.test(text))
  );
}
