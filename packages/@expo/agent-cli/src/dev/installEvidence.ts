// @ref llp/0004-smart-start-and-project-state.rfc.md §Decision table
// Whether an `expo run:<platform>` step put the app on the device.
//
// `expo run:*` builds, installs and launches in one process, so its exit code does not name the
// part that failed: a launch that fails after the install exits 1, and a build that a signal stops
// exits 0. The Expo CLI sends `run:install` after the installer returned. That event is the answer.

import { deviceIdOf, type BoundDevice } from '../deviceBinding';
import { probeAppPresenceAsync } from '../device/appPresence';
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
  projectRoot: string,
  target: InstallTarget,
  {
    captured,
    stoppedInBuild,
    onInstalled,
  }: { captured: boolean; stoppedInBuild: () => boolean; onInstalled: () => void },
  run: () => Promise<T>
): Promise<{ result: T; installed: boolean }> {
  const since = Date.now();
  const askLogAsync = async () => installIn(await readEventsAsync(since), target);
  let installed = false;
  const settle = () => {
    installed = true;
    onInstalled();
  };

  const done = new AbortController();
  const following = (async () => {
    for await (const event of followEvents('run:install', { since, signal: done.signal })) {
      if (event.platform !== target.platform || !(await askLogAsync())) continue;
      settle();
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
      (!stoppedInBuild() &&
        (await installWithoutEventsAsync(projectRoot, target, result, captured)));
    if (answer) settle();
  }
  return { result, installed };
}

/**
 * What the events of this run's Expo CLI say, or null when it sent none. A shared `LOG_EVENTS` file
 * can hold the install of another run, on another device.
 */
export function installIn(
  events: ParsedEvent[] | null,
  { platform, device }: InstallTarget
): boolean | null {
  const sent = (events ?? []).filter(({ _w }) => _w?.startsWith('event_log_child:'));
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
 * The answer for an Expo CLI that sends no events: `@expo/cli` 57. It prints `› Installing …`
 * before each install, and Android prints `› Failed to locate binary file, installing with
 * Gradle...` when it cannot name the APK. A terminal run has no text, only the exit code. The text
 * comes before the install, so a device that does not have the app overrules it.
 *
 * Delete this function when `@expo/cli` 57 is no longer supported.
 */
async function installWithoutEventsAsync(
  projectRoot: string,
  { platform, device }: InstallTarget,
  { exitCode, stdout, stderr }: StepOutput,
  captured: boolean
): Promise<boolean> {
  const claimed = captured
    ? /^\s*›\s*(?:Installing\b|.*installing with Gradle)/im.test(`${stdout}\n${stderr}`)
    : exitCode === 0;
  if (!claimed) return false;
  const { presence } = await probeAppPresenceAsync(projectRoot, platform, { device, action: null });
  return presence !== 'missing';
}
