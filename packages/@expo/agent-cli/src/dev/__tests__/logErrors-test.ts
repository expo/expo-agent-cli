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
const LIVE_LOG = fs
  .readFileSync(path.join(__dirname, 'fixtures/dev-detached-android-error.log'), 'utf8')
  .split('\n');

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
  it('reports only the lines written after the mark', () => {
    const before = readDevServerLogErrors(LIVE_LOG, 0);
    expect(before.errors).toHaveLength(1);
    expect(before.older).toBe(0);
    // The same error, older: the app threw before the window opened.
    expect(readDevServerLogErrors(LIVE_LOG, LIVE_LOG.length)).toMatchObject({
      errors: [],
      older: 1,
    });
  });
});
