import fs from 'fs';
import path from 'path';

import { parseDevServerLogEntries, readDevServerLogErrors } from '../logErrors';

// `vi.unmock` is hoisted above the imports, so it belongs below them (`import/first`).
vi.unmock('fs');
vi.unmock('node:fs');

/**
 * A real detached dev server log, captured while an Android app threw
 * [observed — 2026-08-25, notesapp on SDK 57 in Expo Go on an Android emulator, port 8250].
 * A parser must not be tested against a hand-written copy of another program's output.
 */
const LIVE_LOG = readFixture('dev-detached-android-error.log');

/**
 * Real output of `expo start` for an import that does not resolve and for a syntax error, on both
 * platforms [observed — Expo CLI 57.0.21, 2027-01-01]. The root path and the Node stack are shorter.
 */
const FAILED_BUNDLE_LOG = readFixture('dev-detached-bundle-failed.log');

function readFixture(name: string): string[] {
  return fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8').split('\n');
}

describe(parseDevServerLogEntries, () => {
  it('reads the thrown error out of a real log, with its code frame and stack', () => {
    const entries = parseDevServerLogEntries(LIVE_LOG);

    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      level: 'ERROR',
      message: '[Error: boom from HomeScreen]',
      // Expo's logger prefixes a platform only when the app is not bridgeless.
      platform: null,
      line: 11,
    });
    expect(entries[0]!.details).toContain('src/app/index.tsx:33:18');
    expect(entries[0]!.details).toContain("throw new Error('boom from HomeScreen')");
  });

  // A code frame's leading spaces line up the caret, so details keep their indentation.
  it.each([
    [
      'the platform prefix when the logger writes one',
      ['Android  ERROR  [Error: boom]', 'Call Stack'],
      [{ platform: 'Android', message: '[Error: boom]' }],
    ],
    [
      'a log checked out with Windows CRLF line endings',
      [' ERROR  [Error: boom]\r', 'Call Stack\r', '  HomeScreen (src/app/index.tsx:33:18)\r'],
      [
        {
          level: 'ERROR',
          message: '[Error: boom]',
          details: 'Call Stack\n  HomeScreen (src/app/index.tsx:33:18)',
        },
      ],
    ],
    [
      'only the error levels',
      [
        ' LOG  hello',
        ' WARN  careful',
        ' ERROR  boom',
        'iOS Bundled 409ms node_modules/expo-router/entry.js (1404 modules)',
      ],
      [{ message: 'boom' }],
    ],
    [
      'one entry up to where the next log line begins',
      [' ERROR  first', '  detail', ' ERROR  second'],
      [{ details: '  detail' }, { message: 'second' }],
    ],
    ['nothing in a log with no errors', ['Starting Metro Bundler', 'Android Bundled 12ms'], []],
  ])('reads %s', (_name, lines, expected) => {
    expect(parseDevServerLogEntries(lines)).toMatchObject(expected);
  });
});

describe(readDevServerLogErrors, () => {
  // Only the syntax error has a level. A failed bundle of another platform says nothing of this app.
  it.each(['ios', 'android'])('reads the failed bundles of %s', (platform) => {
    const { errors } = readDevServerLogErrors(FAILED_BUNDLE_LOG, 0, [platform]);

    expect(errors.map(({ message }) => message)).toEqual([
      'Unable to resolve "./missing-module" from "apps/eas-example/src/gate-missing.ts"',
      "SyntaxError: /project/apps/eas-example/src/gate-syntax.ts: Unexpected keyword 'const'. (2:6)",
    ]);
    expect(errors[0]!.details).toContain("> 1 | import { missing } from './missing-module';");
  });

  // The tags that Expo CLI 57.0.21 writes for a part of an app and for a bundle on the server.
  it.each([
    ['DOM', true],
    ['RSC(iOS)', true],
    ['RSC(Android)', false],
    ['Web', false],
    ['λ', false],
  ])('counts a failed bundle with the tag %s for an iOS app: %s', (tag, counts) => {
    const lines = [`${tag} Bundling failed 0.4ms src/a.ts (1 module)`, ' ERROR  SyntaxError: boom'];

    expect(readDevServerLogErrors(lines, 0, ['ios']).errors).toHaveLength(counts ? 1 : 0);
  });

  it('reports only the lines written after the mark', () => {
    const before = readDevServerLogErrors(LIVE_LOG, 0, ['android']);
    expect(before.errors).toHaveLength(1);
    expect(before.older).toBe(0);
    // The same error, older: the app threw before the window opened.
    expect(readDevServerLogErrors(LIVE_LOG, LIVE_LOG.length, ['android'])).toMatchObject({
      errors: [],
      older: 1,
    });
  });
});
