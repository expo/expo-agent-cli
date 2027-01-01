// @ref llp/0012-build-explain.rfc.md §Which match wins
//
// The fixture table is the feature. Every `.log` under `fixtures/` has a `.json` next to it
// holding the phases, the located failure and every other match, and this suite asserts the
// extractor still answers exactly that. `fixtures/README.md` says which logs were captured on a
// real machine and which were written from a documented format; both are pinned the same way,
// because the extractor cannot tell them apart and neither may this test.
//
// The suite below the table is the adversarial half: the cases a rule table gets wrong when
// nobody writes them down.
import fs from 'node:fs';
import path from 'node:path';

import { ANCHORS } from '../anchors';
import { collectErrorLines, extractFailure, logTail, MAX_ERROR_LINES } from '../extract';
import { detectPhases } from '../phases';
import { readLogFileAsync, readLogStreamAsync } from '../readLog';
import type { Phase } from '../types';

// The suite-wide `fs` mock is memfs, and these read logs committed to this repository.
// `vi.unmock` is hoisted above the imports, so it belongs below them (`import/first`).
vi.unmock('fs');
vi.unmock('node:fs');
// The fixtures pin the spelling of an EAS command line, and this file reads the real filesystem —
// where this repository's own `bun.lock` would make `easCommandPrefix()` answer `bunx eas-cli`
// for the cwd. What the fixtures are about is the anchor's verb, not this machine's runner.
vi.mock('../../../utils/easCli', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../utils/easCli')>()),
  easCommandPrefix: () => 'npx --yes eas-cli',
}));

const FIXTURES = path.join(__dirname, 'fixtures');

/** What a fixture's `.json` holds. Deliberately small: the whole report is pinned elsewhere. */
type Expectation = {
  phases: { name: string; status: string; startLine: number; endLine: number }[];
  failure: {
    phase: string;
    signature: string;
    line: number;
    matchedLine: string;
    confidence: string;
    suggestedCommand: string | null;
  } | null;
  /** `<line>:<signature>` for every other match, which is what `--all` reports. */
  otherSignatures: string[];
};

function fixtureNames(): string[] {
  return fs
    .readdirSync(FIXTURES)
    .filter((file) => file.endsWith('.log'))
    .sort();
}

/** Read one fixture the way the command does, and extract from it with `--all`. */
async function runFixtureAsync(name: string) {
  const read = await readLogFileAsync(path.join(FIXTURES, name));
  const phases = detectPhases(read.lines, null);
  return { read, ...extractFailure(read.lines, phases, { all: true }) };
}

describe('extractFailure, over the committed fixtures', () => {
  it.each(fixtureNames())('%s', async (name) => {
    const expected: Expectation = JSON.parse(
      fs.readFileSync(path.join(FIXTURES, name.replace(/\.log$/, '.json')), 'utf8')
    );
    const { failure, phases, otherFailures } = await runFixtureAsync(name);

    expect(phases).toEqual(expected.phases);
    expect(
      failure && {
        phase: failure.phase,
        signature: failure.signature,
        line: failure.line,
        matchedLine: failure.matchedLine,
        confidence: failure.confidence,
        suggestedCommand: failure.suggestedCommand,
      }
    ).toEqual(expected.failure);
    expect(otherFailures.map((other) => `${other.line}:${other.signature}`)).toEqual(
      expected.otherSignatures
    );
  });

  it('quotes the located line from the log itself, so nothing is invented', async () => {
    for (const name of fixtureNames()) {
      const { failure, read } = await runFixtureAsync(name);
      if (!failure) {
        continue;
      }
      expect(read.lines[failure.line - 1]!.trimEnd()).toBe(failure.matchedLine);
      expect(failure.context.match).toBe(failure.matchedLine);
    }
  });

  it('has a fixture for every rule in the table', () => {
    const covered = new Set<string>();
    for (const name of fixtureNames()) {
      const expected: Expectation = JSON.parse(
        fs.readFileSync(path.join(FIXTURES, name.replace(/\.log$/, '.json')), 'utf8')
      );
      if (expected.failure) {
        covered.add(expected.failure.signature);
      }
      for (const other of expected.otherSignatures) {
        covered.add(other.split(':').slice(1).join(':'));
      }
    }
    // The rules with no fixture yet, named rather than counted: a rule nobody has seen fire is a
    // rule nobody knows is right, and this list is what a reviewer argues with.
    const uncovered = ANCHORS.map((anchor) => anchor.signature).filter(
      (signature) => !covered.has(signature)
    );
    expect(uncovered).toEqual([
      'deps.module-not-found',
      'prebuild.plugin-invalid',
      // Reachable only for a `PluginError:` that is not a resolution failure: the captured
      // fixture's first line matches the narrower `prebuild.plugin-not-found` rule instead.
      'prebuild.plugin-error',
      'pods.version-conflict',
      'bundle.transform-error',
      'ios.clang.compile-error',
      'ios.script-phase-failed',
      'ios.export.profile-mismatch',
    ]);
  });
});

describe('the rules the fixtures exist to prove', () => {
  it('reports the full disk that stopped an earlier phase, not what failed after it', async () => {
    const logs = ['pod-install-disk-full.log', 'xcodebuild-pods-out-of-sync.log'];
    const lines = logs.flatMap((name) =>
      fs.readFileSync(path.join(FIXTURES, name), 'utf8').split('\n')
    );

    const { failure, phases } = extractFailure(lines, detectPhases(lines, 'ios'));

    expect(failure).toMatchObject({ signature: 'machine.disk-full', phase: 'pod-install' });
    expect(phases.at(-1)).toMatchObject({ name: 'xcodebuild' });
  });

  it('reports the phase the build stopped in, not one an error word appeared in earlier', async () => {
    // A pod install that printed eight `[!]` lines and succeeded, then an xcodebuild that failed.
    const { failure, phases } = await runFixtureAsync(
      'adversarial-warning-in-successful-phase.log'
    );

    expect(phases.map((phase) => `${phase.name}:${phase.status}`)).toEqual([
      'pod-install:succeeded',
      'xcodebuild:failed',
    ]);
    expect(failure?.signature).toBe('ios.pods.sandbox-out-of-sync');
    expect(failure?.phase).toBe('xcodebuild');
  });

  it('reports the earliest cause in the failing phase, not the tool’s trailing summary', async () => {
    // Gradle prints `* What went wrong:` and `Execution failed for task` *after* the compiler
    // output that explains them. Reading the last match would name the task every time.
    const { failure, otherFailures } = await runFixtureAsync('gradle-aapt-resource-error.log');

    expect(failure?.signature).toBe('android.aapt.resource-error');
    expect(otherFailures.map((other) => other.signature)).toContain('android.gradle.task-failed');
    expect(otherFailures.every((other) => other.line !== failure!.line)).toBe(true);
  });

  it('falls back to the summary, at low confidence, when no rule matched a cause', () => {
    const lines = [
      '> Task :app:someTaskNobodyHasARuleFor',
      'FAILURE: Build failed with an exception.',
      '* What went wrong:',
    ];
    const { failure } = extractFailure(lines, detectPhases(lines));

    expect(failure).toMatchObject({
      signature: 'android.gradle.build-failed',
      confidence: 'low',
      phase: 'gradle',
    });
  });

  it('reports a cause outside every named phase at medium confidence', async () => {
    // Raw `swiftc` output with no build driver above it: the *what* is as certain as ever and only
    // the *where* is a guess, which is what `medium` says.
    const { failure } = await runFixtureAsync('swiftc-compile-errors.log');

    expect(failure).toMatchObject({
      signature: 'ios.swift.compile-error',
      phase: 'unknown',
      confidence: 'medium',
    });
  });

  it('reports nothing rather than something, for a log with no failure in it', async () => {
    const { failure, otherFailures } = await runFixtureAsync(
      'no-failure-successful-pod-install.log'
    );

    expect(failure).toBeNull();
    expect(otherFailures).toEqual([]);
  });

  it('narrows the rules to one platform when the caller names one', async () => {
    const read = await readLogFileAsync(path.join(FIXTURES, 'gradle-kotlin-compile-error.log'));

    // With `--platform ios`, every gradle rule is off the table, so an Android log answers
    // nothing at all rather than answering wrongly.
    const iosPhases = detectPhases(read.lines, 'ios');
    expect(extractFailure(read.lines, iosPhases, { platform: 'ios' }).failure).toBeNull();

    const androidPhases = detectPhases(read.lines, 'android');
    expect(
      extractFailure(read.lines, androidPhases, { platform: 'android' }).failure?.signature
    ).toBe('android.kotlin.compile-error');
  });

  it('reports no other failures unless --all was asked for', async () => {
    const read = await readLogFileAsync(path.join(FIXTURES, 'gradle-kotlin-compile-error.log'));
    const phases = detectPhases(read.lines);

    expect(extractFailure(read.lines, phases).otherFailures).toEqual([]);
    expect(extractFailure(read.lines, phases, { all: true }).otherFailures.length).toBeGreaterThan(
      0
    );
  });

  it('reads a log whose last line was cut off mid-write', async () => {
    const { read, failure } = await runFixtureAsync('adversarial-truncated-mid-stream.log');

    // The file ends without a newline. The partial line is still a line, and the failure above it
    // is still found.
    expect(read.lines[read.lines.length - 1]).not.toBe('');
    expect(failure?.signature).toBe('ios.swift.compile-error');
  });

  it('strips ANSI before matching, so a coloured log answers like a plain one', async () => {
    const coloured = fs.readFileSync(path.join(FIXTURES, 'metro-syntax-error.log'), 'utf8');
    // The captured log really is coloured: this is the recording, not a construction.
    expect(coloured).toContain('\u001b[');

    const { failure } = await runFixtureAsync('metro-syntax-error.log');
    expect(failure?.signature).toBe('bundle.syntax-error');
    expect(failure?.matchedLine).not.toContain('\u001b[');
    expect(failure?.context.after.join('\n')).not.toContain('\u001b[');
  });

  it('carries the caller’s context window, before and after the match', async () => {
    const read = await readLogFileAsync(path.join(FIXTURES, 'xcodebuild-pods-out-of-sync.log'));
    const phases = detectPhases(read.lines);
    const { failure } = extractFailure(read.lines, phases, {
      contextBefore: 2,
      contextAfter: 5,
    });

    expect(failure!.context.before).toHaveLength(2);
    expect(failure!.context.after).toHaveLength(5);
    expect(failure!.context.before[1]).toBe(read.lines[failure!.line - 2]!.trimEnd());
  });
});

describe('logTail', () => {
  it('is the last lines of the log, blank lines dropped', () => {
    const lines = ['a', '', 'b', '   ', 'c'];
    expect(logTail(lines, 2)).toBe('b\nc');
  });

  it('is present for a log with nothing located, which is what makes that a report', async () => {
    const read = await readLogFileAsync(
      path.join(FIXTURES, 'no-failure-successful-pod-install.log')
    );
    expect(logTail(read.lines).split('\n').length).toBeGreaterThan(1);
  });
});

describe('a log too big to hold', () => {
  /** A readable stream of `count` lines, produced lazily so the test never holds the whole log. */
  function hugeLogStream(count: number, tail: string[]): NodeJS.ReadableStream {
    const { Readable } = require('node:stream') as typeof import('node:stream');
    let emitted = 0;
    return new Readable({
      read() {
        if (emitted < count) {
          // A chunk per read, not a line: this is what a real stream hands over, and cutting
          // lines out of chunks is the part that can go wrong.
          const chunk = Array.from(
            { length: 1_000 },
            (_unused, index) => `> Task :app:someTask${emitted + index}: UP-TO-DATE`
          ).join('\n');
          emitted += 1_000;
          this.push(chunk + '\n');
        } else if (tail.length) {
          this.push(tail.join('\n') + '\n');
          tail.length = 0;
        } else {
          this.push(null);
        }
      },
    });
  }

  it('keeps the tail, reports what it dropped, and still finds the failure', async () => {
    const read = await readLogStreamAsync(
      hugeLogStream(400_000, [
        'e: file:///home/expo/app/src/main/java/Note.kt:3:9 Unresolved reference: NoteFormatter',
        'FAILURE: Build failed with an exception.',
      ])
    );

    expect(read.truncated).toBe(true);
    expect(read.droppedLines).toBeGreaterThan(0);
    expect(read.lines).toHaveLength(100_000);
    // The point of keeping the *tail*: a build fails at its end, so truncation must not cost the
    // answer.
    const { failure } = extractFailure(read.lines, detectPhases(read.lines));
    expect(failure?.signature).toBe('android.kotlin.compile-error');
  });

  it('never reads a log file into memory whole', async () => {
    const realFs = await vi.importActual<typeof import('fs')>('fs');
    const fsApi = ((realFs as { default?: typeof import('fs') }).default ??
      realFs) as typeof import('fs');
    const readFileSync = vi.spyOn(fsApi, 'readFileSync');
    const readFile = vi.spyOn(fsApi.promises, 'readFile');

    await readLogFileAsync(path.join(FIXTURES, 'xcodebuild-pods-out-of-sync.log'));

    // `fs.createReadStream` is the only supported way in, and a regression to `readFileSync`
    // would only show up on a machine with a log large enough to kill the process.
    expect(readFileSync).not.toHaveBeenCalled();
    expect(readFile).not.toHaveBeenCalled();
    readFileSync.mockRestore();
    readFile.mockRestore();
  });
});

// @ref llp/0012-build-explain.rfc.md §Summary
describe(collectErrorLines, () => {
  const PHASES: Phase[] = [
    { name: 'pod-install', status: 'succeeded', startLine: 1, endLine: 2 },
    { name: 'xcodebuild', status: 'failed', startLine: 3, endLine: 6 },
  ];
  const LINES = [
    'error: in a phase that succeeded',
    'Pod installation complete!',
    'Command line invocation:',
    'Foo.swift:12:3: error: cannot find Bar in scope',
    'Foo.swift:12:3: error: cannot find Bar in scope',
    '** BUILD FAILED **',
  ];
  const FAILING_PHASE = [
    { line: 4, text: 'Foo.swift:12:3: error: cannot find Bar in scope' },
    { line: 6, text: '** BUILD FAILED **' },
  ];

  it.each([
    ['the failing phase, a repeat once', PHASES, FAILING_PHASE],
    [
      'the whole log when no phase failed',
      PHASES.map((phase) => ({ ...phase, status: 'unknown' as const })),
      [{ line: 1, text: 'error: in a phase that succeeded' }, ...FAILING_PHASE],
    ],
  ])('reads %s', (_name, phases, expected) => {
    expect(collectErrorLines(LINES, phases)).toEqual(expected);
  });

  it.each([
    ['Foo.swift:12:3: error: cannot find Bar in scope', true],
    ['fatal error: file not found', true],
    ['TypeError: Cannot read properties of undefined', true],
    ['RuntimeError - [Expo] Could not resolve `expo-modules-macros`', true],
    ['e: file:///app/Foo.kt:24:31 Unresolved reference: Bar', true],
    ['> Task :app:compileDebugKotlin FAILED', true],
    ['FAILURE: Build failed with an exception.', true],
    ['npm error code ERESOLVE', true],
    ['error Command failed with exit code 1.', true],
    ['✖ Bundling failed', true],
    ["❌  EASExample/EASExample: cannot find 'Bar' in scope", true],
    ["⚠️  EASExample/EASExample: var 'x' was never mutated", false],
    ['[!] Unable to find a specification for `Foo`', true],
    ["warning: var 'x' was never mutated; this is an error in the Swift 6 language mode", false],
    ["w: file:///app/Foo.kt:19:86 'getLegacyID' is deprecated", false],
    ['Tests: 0 failed, 12 passed', false],
    ['  - Error and warning improvements', false],
    ['{"errorCode":"E404"} while compiling Errors.swift', false],
  ])('reads %j in a failing phase as marked: %p', (text, marked) => {
    const failing: Phase[] = [{ name: 'unknown', status: 'failed', startLine: 1, endLine: 1 }];
    expect(collectErrorLines([text], failing)).toHaveLength(marked ? 1 : 0);
  });

  it('reads the cause of a real EAS build that stopped in pod install, where no rule matches', async () => {
    const read = await readLogFileAsync(
      path.join(FIXTURES, 'pod-install-eas-unresolved-module.log')
    );
    const { phases } = extractFailure(read.lines, detectPhases(read.lines, null));
    expect(collectErrorLines(read.lines, phases)).toEqual([
      { line: 182, text: expect.stringMatching(/^RuntimeError - \[Expo\] Could not resolve/) },
    ]);
  });

  it.each([
    ['first', [{ name: 'gradle', status: 'failed', startLine: 1, endLine: 50 }] as Phase[], 1],
    ['last', [], 31],
  ])('keeps the %s of too many', (_name, phases, firstLine) => {
    const many = Array.from({ length: 50 }, (_, index) => `error: number ${index}`);
    const found = collectErrorLines(many, phases);
    expect(found).toHaveLength(MAX_ERROR_LINES);
    expect(found[0]!.line).toBe(firstLine);
  });
});
