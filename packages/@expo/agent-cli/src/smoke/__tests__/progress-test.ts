// @ref llp/0005-runtime-loop-tools.rfc.md §The gate says what it is doing while it does it

import { stripVTControlCharacters } from 'node:util';
import { buildSmokeProgress } from '../progress';
import { resolveNativeSmokeOptions as resolveSmokeOptions } from './nativeOptions';
import * as Log from '../../log';

function said(
  argv: string[],
  phase: Parameters<ReturnType<typeof buildSmokeProgress>>[0],
  budgetMs: number | null
): string {
  const progress = vi.spyOn(Log, 'progress').mockImplementation(() => {});
  try {
    buildSmokeProgress(resolveSmokeOptions(argv))(phase, budgetMs);
    return stripVTControlCharacters(progress.mock.calls[0]!.join(' '));
  } finally {
    progress.mockRestore();
  }
}

describe(buildSmokeProgress, () => {
  it.each([
    ['bundle', null, `Checking that this project's own code compiles for ios`],
    ['boot-device', null, 'Booting an ios device'],
    // A bound is printed only where the walk knows one, in minutes once it is measured in them.
    ['errors', 120_000, '(up to 2m)'],
    ['errors', 8_000, '(up to 8.0s)'],
    // The app phase's cheap look and its long wait read as two sentences.
    ['app', null, 'Looking for an app attached to the dev server'],
    ['app', 120_000, 'Opening the app on the device, and waiting for it to attach'],
  ] as const)(`says %s with a budget of %s as %j`, (phase, budgetMs, text) => {
    expect(said(['--ios'], phase, budgetMs)).toContain(text);
  });

  // A bound under a few seconds is not one anybody plans around.
  it.each([
    ['errors', null],
    ['reload', 800],
  ] as const)(`states no budget for %s with %s`, (phase, budgetMs) => {
    expect(said(['--ios'], phase, budgetMs)).not.toContain('up to');
  });

  it(`names the route it is opening`, () => {
    expect(said(['--ios', '--route', '/notes'], 'route', null)).toContain('/notes');
  });
});
