import fs from 'node:fs';
import path from 'node:path';
import { runInNewContext } from 'node:vm';

import type { CdpTarget } from '../src/runtime/cdpClient';
import { makeTarget } from '../src/runtime/__tests__/targetSelectionFixtures';
import { APP_LOADED_EXPRESSION } from '../src/runtime/appLoaded';
import { BOOTED_SIMULATOR, bindingFixture, stubDeviceLogPath } from './__tests__/installedAppStubs';
import { METHOD_NOT_FOUND, NO_ANSWER } from './stubDevServer';
import { expoHomeOf } from './utils';

/** A reloadable app whose protocol socket can identify which device was evaluated. */
export function runtimeTarget(id: string, overrides: Partial<CdpTarget> = {}): CdpTarget {
  return makeTarget({
    id,
    webSocketDebuggerUrl: `ws://127.0.0.1:1/inspector/debug?device=${id}&page=1`,
    reactNative: { capabilities: { nativePageReloads: true }, logicalDeviceId: id },
    ...overrides,
  });
}

const EXPO_GO = {
  ios: { appId: 'host.exp.Exponent', deviceName: BOOTED_SIMULATOR.name },
  android: { appId: 'host.exp.exponent', deviceName: 'sdk_gphone64_arm64 - 15 - API 35' },
} as const;

/** Expo Go on a stub device of `platform`, with a runtime that the default target selector asks. */
export function expoGoRuntimeTarget(
  platform: keyof typeof EXPO_GO,
  overrides: Partial<CdpTarget> = {}
): CdpTarget {
  return runtimeTarget(platform, { ...EXPO_GO[platform], ...overrides });
}

/**
 * The JavaScript runtime of one app, as an `inspectorEvaluate` responder. It evaluates each
 * expression with `globals` as `globalThis`. `{}` is a runtime that ran no bundle. `{ __r() {} }`
 * is a runtime that ran one: `__r` is the Metro `require` that each bundle defines.
 *
 * `loadedAfterAsks: n` defines `__r` after `n` evaluates. It counts evaluates and reads no clock,
 * because the start time of the CLI varies.
 */
export function appRuntime(
  globals: Record<string, unknown>,
  { loadedAfterAsks }: { loadedAfterAsks?: number } = {}
) {
  const answers: unknown[] = [];
  return {
    evaluate(expression: string): unknown {
      if (loadedAfterAsks != null && answers.length >= loadedAfterAsks) {
        globals.__r = function () {};
      }
      const answer: unknown = runInNewContext(expression, { globalThis: globals });
      answers.push(answer);
      return answer;
    },
    /** The value of each evaluate, in order. */
    answers: () => [...answers],
  };
}

/**
 * The runtime, without the answers to the bundle question that `answers` refuses. `answers` gets the
 * number of the bundle question, from 0. The question of the target selector always gets its answer.
 */
export function losingAnswers(
  runtime: ReturnType<typeof appRuntime>,
  answers: (question: number) => boolean
) {
  let question = 0;
  return {
    ...runtime,
    evaluate: (expression: string) =>
      expression !== APP_LOADED_EXPRESSION || answers(question++)
        ? runtime.evaluate(expression)
        : NO_ANSWER,
  };
}

/**
 * The runtime of an app that reloads: it refuses the first `refusals` evaluates with `-32601`. Then a
 * new runtime exists before its bundle runs: one question gets no answer, because the app is busy, and
 * the next one gets an empty runtime. It counts evaluates and reads no clock, because the start time
 * of the CLI varies.
 */
export function reloadingRuntime(runtime: ReturnType<typeof appRuntime>, refusals: number) {
  const empty = appRuntime({});
  let asked = 0;
  return {
    ...runtime,
    evaluate: (expression: string) => {
      asked += 1;
      if (asked <= refusals) return METHOD_NOT_FOUND;
      if (asked === refusals + 1) return NO_ANSWER;
      return asked === refusals + 2 ? empty.evaluate(expression) : runtime.evaluate(expression);
    },
  };
}

/** The global function that an app logs to one stub device with, as React Native does. */
export function deviceLogGlobals(root: string, serial: string) {
  return {
    nativeLoggingHook: (message: string) =>
      fs.appendFileSync(stubDeviceLogPath(root, serial), `I ReactNativeJS: ${message}\n`),
  };
}

/** An app that ran its bundle on one stub device. */
export function appOnDevice(root: string, serial: string) {
  return appRuntime({ __r() {}, ...deviceLogGlobals(root, serial) });
}

/** Another existing worktree's binding in this fixture's machine-wide registry. */
export async function bindOtherWorktreeAsync(
  root: string,
  udid: string,
  name: string,
  expiresAt?: string
) {
  const otherRoot = await fs.promises.mkdtemp(path.join(root, 'other-worktree-'));
  const file = await bindingFixture(otherRoot, udid, name, expiresAt);
  const registry = path.join(expoHomeOf(root), 'agent-cli', 'bindings');
  await fs.promises.mkdir(registry, { recursive: true });
  await fs.promises.rename(file, path.join(registry, path.basename(file)));
  return otherRoot;
}
