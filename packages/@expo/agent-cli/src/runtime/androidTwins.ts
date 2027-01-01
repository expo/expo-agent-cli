// @ref llp/0035-one-device-per-worktree.rfc.md §Readers
// On which device an Android app runs, when two attached devices have one model. The dev server does
// not say it, and what a device tool lists is not proof: a device can run the app and not be the one
// on this dev server. So the app writes a mark to the log of its device, and `adb` looks for it on
// each of them.

import { randomUUID } from 'crypto';

import { runAdbAsync } from '../device/adb';
import { isExpoGoAppId } from '../navigate/target';
import { runsOnAndroidDeviceAsync } from './appProcess';
import { evaluateJsFromCdpAsync, isMethodNotFoundError, type CdpTarget } from './cdpClient';
import { androidAppKey, type AndroidPlacement } from './targetSelection';

const MARK_TIMEOUT_MS = 2000;

/** One for each app for the whole command: a slow app can write it after the ask gave up. */
const marks = new Map<string, string>();

/** The apps that this command found on the bound device. A reload does not move one that goes silent. */
const found = new Set<string>();

/** Where each app runs, by {@link androidAppKey}: on the device `serial`, or on one of `others`. */
export async function placeAndroidAppsAsync(
  targets: readonly CdpTarget[],
  serial: string,
  others: readonly string[],
  timeoutMs: number
): Promise<Record<string, AndroidPlacement>> {
  const deadline = Date.now() + timeoutMs;
  const left = () => Math.max(1, deadline - Date.now());

  const apps = [...new Set(targets.map(androidAppKey))].map((key) => {
    const pages = targets.filter((target) => androidAppKey(target) === key);
    const mark = marks.get(key) ?? `expo-agent-cli ${randomUUID()}`;
    marks.set(key, mark);
    return { key, appId: pages[0]!.appId, pages, mark };
  });
  const asked = await Promise.all(
    apps.map(async (app) => ({
      ...app,
      answer: await askForMarkAsync(app.pages, app.mark, Math.min(MARK_TIMEOUT_MS, left())),
    }))
  );
  const writers = asked.filter(({ answer }) => answer !== 'cannot write');
  const readLogAsync = async (device: string) =>
    writers.length > 0 ? await readAppLogAsync(device, left()) : '';
  const log = await readLogAsync(serial);
  const isProven = ({ mark }: (typeof asked)[number]) => log?.includes(mark) === true;
  const otherLogs = writers.every(isProven) ? [] : await Promise.all(others.map(readLogAsync));

  const isOnOther = ({ mark }: (typeof asked)[number]) =>
    otherLogs.some((other) => other?.includes(mark));

  const placeAsync = async (app: (typeof asked)[number]): Promise<AndroidPlacement> => {
    if (isProven(app)) return 'bound';
    // A device runs an app once.
    const sameApp = asked.filter(({ appId }) => appId === app.appId);
    if (sameApp.some(isProven) || isOnOther(app)) return 'other';
    const runsOnAsync = async (device: string) =>
      await runsOnAndroidDeviceAsync(device, app.appId, { timeoutMs: left() });
    const runs = await runsOnAsync(serial);
    if (runs === false) return 'other';
    if (runs && app.answer === 'cannot write') {
      return sameApp.filter((each) => !isOnOther(each)).length > 1 ? 'either' : 'bound';
    }
    if (found.has(app.key)) return 'bound';
    if (runs && app.answer === 'refused') {
      const runsElsewhere = await Promise.all(others.map(runsOnAsync));
      if (runsElsewhere.every((answer) => answer === false)) return 'bound';
    }
    // No log shows the mark. That is no proof: it can be on its way.
    return runs && log != null ? 'app-silent' : 'adb-silent';
  };
  const placed = await Promise.all(
    asked.map(async (app) => [app.key, await placeAsync(app)] as const)
  );
  for (const [key, place] of placed) if (place === 'bound') found.add(key);
  return Object.fromEntries(placed);
}

/** Writes `mark` to the device log through the function React Native logs with, at level "info". */
export function logMarkExpression(mark: string): string {
  return `(function () {
  var log = globalThis.nativeLoggingHook;
  if (typeof log !== 'function') return '';
  log(${JSON.stringify(mark)}, 1);
  return 'written';
})()`;
}

/**
 * - `can write`: the app wrote the mark, or it gave no answer and can write the mark later.
 * - `cannot write`: it has no log function, or it is an Expo Go that refused to evaluate.
 * - `refused`: a development build refused to evaluate. It can be one that loads its bundle.
 */
type MarkAnswer = 'can write' | 'cannot write' | 'refused';

async function askForMarkAsync(
  pages: CdpTarget[],
  mark: string,
  timeoutMs: number
): Promise<MarkAnswer> {
  const expression = logMarkExpression(mark);
  const answers = await Promise.all(
    pages.map((page) =>
      evaluateJsFromCdpAsync(page.webSocketDebuggerUrl, expression, timeoutMs).then(
        (answer): MarkAnswer => (answer === 'written' ? 'can write' : 'cannot write'),
        (error): MarkAnswer => {
          if (!isMethodNotFoundError(error)) return 'can write';
          return isExpoGoAppId(page.appId) ? 'cannot write' : 'refused';
        }
      )
    )
  );
  const order: MarkAnswer[] = ['can write', 'refused', 'cannot write'];
  return order.find((answer) => answers.includes(answer)) ?? 'cannot write';
}

/** What React Native apps logged on a device, or null when `adb` gave no answer. */
async function readAppLogAsync(serial: string, timeoutMs: number): Promise<string | null> {
  const { stdout, exitCode } = await runAdbAsync(
    ['-s', serial, 'logcat', '-d', '-s', 'ReactNativeJS:I'],
    { timeoutMs }
  );
  return exitCode === 0 ? stdout : null;
}
