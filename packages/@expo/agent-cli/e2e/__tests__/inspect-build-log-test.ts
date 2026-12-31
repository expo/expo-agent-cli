// @ref llp/0012-build-explain.rfc.md
//
// `@expo/agent-cli inspect:build-log` at the process boundary, through the published bin. The unit suite pins
// what the extractor answers for each committed log; this pins the things only a real process
// shows — that `--json` is one parseable object, that a piped log is read off a real pipe with no
// TTY anywhere, that a report is exit 0 even when it located nothing, and that a log that could
// not be read is exit 1 with the `--json` error envelope.
import { type ChildProcess, spawn } from 'node:child_process';
import fs from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import { installStubEasAsync, stubEasArgs } from '../stubEas';
import {
  bin,
  collectOutput,
  executeAgentCliAsync,
  installStubPackageAsync,
  setupFixtureAsync,
  waitForExitAsync,
  type ExecuteResult,
  readEvents,
} from '../utils';

/**
 * The unit fixtures, read from where they live rather than copied.
 *
 * One set of logs with one set of expectations: an e2e copy would be a second place for a fixture
 * to drift, and these are large enough that duplicating them is not free either.
 */
const LOG_FIXTURES = path.resolve(__dirname, '../../src/builds/explain/__tests__/fixtures');

function fixture(name: string): string {
  return path.join(LOG_FIXTURES, name);
}

/** The shape `inspect:build-log --json` prints, per `src/builds/explain/types.ts`. */
type ExplainReport = {
  source: {
    kind: 'file' | 'stdin' | 'eas' | 'last';
    path: string | null;
    writtenAt: string | null;
    buildId: string | null;
    logFiles: number | null;
    platform: 'ios' | 'android' | null;
    bytes: number;
    lines: number;
    truncated: boolean;
    droppedLines: number;
  };
  phases: {
    name: string;
    status: string;
    startLine: number;
    endLine: number;
  }[];
  failure: {
    phase: string;
    signature: string;
    line: number;
    message: string;
    matchedLine: string;
    context: { before: string[]; match: string; after: string[] };
    confidence: string;
    suggestedCommand: string | null;
    docsUrl: string | null;
  } | null;
  otherFailures: { signature: string; line: number }[];
  errorLines: { line: number; text: string }[];
  logTail: string;
  followups: { id: string; command: string; why: string }[];
};

/**
 * Run the CLI with a log written to its stdin, over a real pipe.
 *
 * The shared `spawnAgentCli` wires stdin to `ignore`, which is the right default for every other
 * command and is exactly what this one must not be tested with: `--stdin` reading `/dev/null`
 * would pass whatever the pipe handling did.
 */
const BUILD_ID = '2f1c9f0e-6b1e-4a3d-9c1a-0b6f1e2d3c4a';

async function setupEasProjectAsync(): Promise<string> {
  const projectRoot = await setupFixtureAsync('go-app');
  await installStubEasAsync(projectRoot);
  await installStubPackageAsync(projectRoot, 'eas-cli', '^22.0.0', 'devDependencies');
  return projectRoot;
}

async function withLogServerAsync<T>(
  files: { br?: string; rawBr?: string; oversized?: boolean },
  run: (origin: string) => Promise<T>
): Promise<T> {
  const server = createServer((request, response) => {
    if (request.url === '/br' && files.br != null) {
      response.writeHead(200, { 'content-encoding': 'br' });
      response.end(zlib.brotliCompressSync(files.br));
    } else if (request.url === '/raw-br' && files.rawBr != null) {
      response.writeHead(200).end(zlib.brotliCompressSync(files.rawBr));
    } else if (request.url === '/oversized' && files.oversized) {
      const line = `> Task :app:compileDebug UP-TO-DATE ${' '.repeat(1024)}\n`;
      const body = line.repeat(Math.ceil((129 * 1024 * 1024) / line.length));
      response
        .writeHead(200)
        .end(
          zlib.brotliCompressSync(body, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 0 } })
        );
    } else {
      response.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    return await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function buildViewEnv(platform: 'ios' | 'android', urls: string[]): Record<string, string> {
  return {
    STUB_EAS_BUILD_VIEW_PLATFORM: platform.toUpperCase(),
    STUB_EAS_BUILD_VIEW_LOG_FILES: JSON.stringify(urls),
  };
}

async function plantBuildLogAsync(
  projectRoot: string,
  platform: 'ios' | 'android',
  fixtureName: string
): Promise<string> {
  const logPath = path.join(projectRoot, '.expo', 'dev', 'logs', `build-${platform}.log`);
  await fs.promises.mkdir(path.dirname(logPath), { recursive: true });
  await fs.promises.copyFile(fixture(fixtureName), logPath);
  return logPath;
}

async function pipeIntoAgentCliAsync(
  cwd: string,
  args: string[],
  input: string,
  env: Record<string, string> = {}
): Promise<ExecuteResult> {
  const { npm_config_minimum_release_age, ...processEnv } = process.env;
  const child: ChildProcess = spawn(process.execPath, [bin, ...args], {
    cwd,
    env: { ...processEnv, CI: '1', FORCE_COLOR: '0', NO_COLOR: '1', ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const output = collectOutput(child);
  child.stdin!.end(input);
  return waitForExitAsync(child, output);
}

it('keeps the raw tail when only an unrelated error line is marked', async () => {
  const cwd = await setupFixtureAsync('go-app');
  const result = await pipeIntoAgentCliAsync(
    cwd,
    ['inspect:build-log', '--stdin'],
    'error: optional metadata unavailable\nThe requested signing identity could not be found.\n'
  );
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toContain('error: optional metadata unavailable');
  expect(result.stdout).toContain('The requested signing identity could not be found.');
});

it('keeps EAS error hook output out of Gradle error lines', async () => {
  const cwd = await setupFixtureAsync('go-app');
  const result = await pipeIntoAgentCliAsync(
    cwd,
    ['inspect:build-log', '--android', '--stdin', '--json'],
    [
      'Start phase: RUN_GRADLEW',
      '> Task :app:compileDebugKotlin FAILED',
      'e: Main.kt:45: Unresolved reference',
      '* What went wrong:',
      'End phase: RUN_GRADLEW',
      'Start phase: ON_BUILD_ERROR_HOOK',
      'Error: could not send build notification',
      'Duplicate class example.Type found in modules first.jar and second.jar',
      '* What went wrong:',
    ].join('\n')
  );
  expect(result.exitCode).toBe(0);
  const report: ExplainReport = JSON.parse(result.stdout);
  expect(report.failure).toMatchObject({ phase: 'gradle', line: 4 });
  expect(report.errorLines.map(({ text }) => text)).toEqual([
    '> Task :app:compileDebugKotlin FAILED',
    'e: Main.kt:45: Unresolved reference',
  ]);
});

describe('@expo/agent-cli inspect:build-log --file', () => {
  it('reports the failure in a real xcodebuild log, and exits 0', async () => {
    const projectRoot = await setupFixtureAsync('go-app');

    const result = await executeAgentCliAsync(projectRoot, [
      'inspect:build-log',
      '--file',
      fixture('xcodebuild-pods-out-of-sync.log'),
    ]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('ios.pods.sandbox-out-of-sync');
    expect(result.stdout).toContain('xcodebuild');
    // The quoted line, from the log, with its number: the whole claim of the command is that
    // nothing has to be taken on trust.
    expect(result.stdout).toContain('231');
    expect(result.stdout).toContain('The sandbox is not in sync with the Podfile.lock');
    expect(result.stdout).toContain('npx pod-install --non-interactive');
  });

  it('prints exactly one JSON object under --json, with the progress on the event stream', async () => {
    const projectRoot = await setupFixtureAsync('go-app');
    const eventsFile = path.join(projectRoot, 'events.jsonl');

    const result = await executeAgentCliAsync(
      projectRoot,
      ['inspect:build-log', '--file', fixture('metro-unresolved-module.log'), '--json'],
      { env: { LOG_EVENTS: eventsFile } }
    );

    // One object and nothing else: a `JSON.parse` of the whole stream is the assertion.
    const report: ExplainReport = JSON.parse(result.stdout);
    expect(result.stdout.trim().startsWith('{')).toBe(true);
    expect(result.stdout.trim().endsWith('}')).toBe(true);
    // The follow-up section is a terminal affordance and stays off stdout here.
    expect(result.stdout).not.toContain('Suggested next:');

    expect(report.failure).toMatchObject({
      phase: 'bundle-js',
      signature: 'bundle.unresolved-module',
      confidence: 'high',
    });
    expect(report.source).toMatchObject({ kind: 'file', truncated: false });
    // Real ANSI in the recording, and none of it in the payload. JSON writes ESC as `\u001b`.
    expect(result.stdout).not.toContain('\\u001b');

    const events = readEvents(eventsFile);
    expect(events.find((entry) => entry._e === 'cli:build_explain')).toMatchObject({
      source: 'file',
      signature: 'bundle.unresolved-module',
      confidence: 'high',
    });
  });

  it('reads a positional file relative to the caller', async () => {
    const projectRoot = await setupEasProjectAsync();
    const logName = 'gradle-kotlin-compile-error.log';
    const logPath = path.join(await fs.promises.realpath(projectRoot), logName);
    await fs.promises.copyFile(fixture(logName), logPath);
    const result = await executeAgentCliAsync(projectRoot, [
      'inspect:build-log',
      logName,
      '--json',
    ]);

    expect(result.exitCode).toBe(0);
    const report: ExplainReport = JSON.parse(result.stdout);
    expect(report.source).toMatchObject({ kind: 'file', path: logPath });
  });

  it('suggests a re-run that actually runs', async () => {
    const projectRoot = await setupFixtureAsync('go-app');
    const logPath = fixture('gradle-kotlin-compile-error.log');

    const first: ExplainReport = JSON.parse(
      (await executeAgentCliAsync(projectRoot, ['inspect:build-log', '--file', logPath, '--json']))
        .stdout
    );
    const rerun = first.followups.find((followup) => followup.id === 'explain-all')!;

    // A follow-up is the next thing to *run* (llp/0009), so the suggested command is executed
    // here rather than pattern-matched: a rung that dropped `--file` would read this run's stdin
    // and fail with BAD_ARGS, and a substring assertion would not notice.
    expect(rerun.command).toContain(logPath);
    const args = rerun.command.replace(/^npx @expo\/agent-cli /, '').split(' ');
    const rerunResult = await executeAgentCliAsync(projectRoot, [...args, '--json']);

    expect(rerunResult.exitCode).toBe(0);
    expect(JSON.parse(rerunResult.stdout).otherFailures.length).toBeGreaterThan(0);
  });

  // A pod install that printed eight `[!]` warnings, and an EAS Android build whose `expo doctor`
  // step failed without failing the build. "No error located" is a report, and a report is exit 0
  // (llp/0012 §Exit codes).
  it.each([
    ['no-failure-successful-pod-install.log', '[!] hermes-engine has added 1 script phase.'],
    ['no-failure-eas-android-build.log', 'Start phase: ON_BUILD_SUCCESS_HOOK'],
  ])('exits 0 with failure: null and the log tail for %s', async (name, lastLine) => {
    const projectRoot = await setupFixtureAsync('go-app');
    const args = ['inspect:build-log', '--file', fixture(name)];

    const json = await executeAgentCliAsync(projectRoot, [...args, '--json']);
    const human = await executeAgentCliAsync(projectRoot, args);

    expect(json.exitCode).toBe(0);
    const report: ExplainReport = JSON.parse(json.stdout);
    expect(report.failure).toBeNull();
    expect(report.errorLines).toEqual([]);
    expect(human.stdout).toContain('The last lines of the log:');
    expect(human.stdout).toContain(lastLine);
  });

  it('lists the other matches only when --all is passed', async () => {
    const projectRoot = await setupFixtureAsync('go-app');
    const args = [
      'inspect:build-log',
      '--file',
      fixture('gradle-kotlin-compile-error.log'),
      '--json',
    ];

    const plain: ExplainReport = JSON.parse((await executeAgentCliAsync(projectRoot, args)).stdout);
    const all: ExplainReport = JSON.parse(
      (await executeAgentCliAsync(projectRoot, [...args, '--all'])).stdout
    );

    expect(plain.otherFailures).toEqual([]);
    expect(all.otherFailures.length).toBeGreaterThan(0);
    expect(all.failure!.signature).toBe('android.kotlin.compile-error');
  });
});

describe('@expo/agent-cli inspect:build-log --stdin', () => {
  it('reads a log off a pipe, with no TTY anywhere', async () => {
    const projectRoot = await setupFixtureAsync('go-app');
    const log = fs.readFileSync(fixture('npm-package-not-found.log'), 'utf8');

    const result = await pipeIntoAgentCliAsync(
      projectRoot,
      ['inspect:build-log', '--stdin', '--json'],
      log
    );

    expect(result.exitCode).toBe(0);
    const report: ExplainReport = JSON.parse(result.stdout);
    expect(report.source).toMatchObject({ kind: 'stdin', path: null });
    expect(report.failure).toMatchObject({
      phase: 'install-dependencies',
      signature: 'deps.package-not-found',
    });
  });

  it('implies --stdin when something is piping in and no source was named', async () => {
    const projectRoot = await setupFixtureAsync('go-app');
    const log = fs.readFileSync(fixture('gradle-duplicate-class.log'), 'utf8');

    const result = await pipeIntoAgentCliAsync(projectRoot, ['inspect:build-log', '--json'], log);

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout).failure.signature).toBe('android.gradle.duplicate-class');
  });

  it('reads a log arriving in many small writes', async () => {
    const projectRoot = await setupFixtureAsync('go-app');
    const log = fs.readFileSync(fixture('xcodebuild-swift-compile-error.log'), 'utf8');

    // A chunk boundary lands in the middle of a line here, which is what a real subprocess pipe
    // does and what a naive reader gets wrong.
    const { npm_config_minimum_release_age, ...processEnv } = process.env;
    const child = spawn(process.execPath, [bin, 'inspect:build-log', '--stdin', '--json'], {
      cwd: projectRoot,
      env: { ...processEnv, CI: '1', FORCE_COLOR: '0', NO_COLOR: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const output = collectOutput(child);
    for (let offset = 0; offset < log.length; offset += 37) {
      child.stdin!.write(log.slice(offset, offset + 37));
    }
    child.stdin!.end();
    const result = await waitForExitAsync(child, output);

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout).failure.signature).toBe('ios.swift.compile-error');
  });

  it('exits 1 when nothing arrives, rather than reporting a clean log', async () => {
    const projectRoot = await setupFixtureAsync('go-app');

    // The shared runner wires stdin to `ignore`, so this is a run with stdin at EOF and no TTY —
    // exactly the "the log never arrived" case.
    const result = await executeAgentCliAsync(projectRoot, ['inspect:build-log', '--json'], {
      reject: false,
    });

    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout).error).toMatchObject({
      code: 'EMPTY_LOG',
    });
    expect(result.stderr).toContain('An empty log is not a log with no errors in it');
  });
});

// @ref llp/0012-build-explain.rfc.md §What ships
describe('@expo/agent-cli inspect:build-log <build-id>', () => {
  const PREFIX = 'Fetching the build\nRunning gradle\n';
  const GRADLE = fs.readFileSync(fixture('gradle-duplicate-class.log'), 'utf8');

  it("reads every log file of the build, decoded, under the build's own platform", async () => {
    const projectRoot = await setupEasProjectAsync();

    const result = await withLogServerAsync({ br: PREFIX, rawBr: GRADLE }, (origin) =>
      executeAgentCliAsync(projectRoot, ['inspect:build-log', BUILD_ID, '--json'], {
        env: buildViewEnv('android', [`${origin}/br`, `${origin}/raw-br`]),
      })
    );

    expect(result.exitCode).toBe(0);
    const report: ExplainReport = JSON.parse(result.stdout);
    expect(report.source).toMatchObject({
      kind: 'eas',
      path: null,
      buildId: BUILD_ID,
      logFiles: 2,
      platform: 'android',
    });
    expect(report.failure).toMatchObject({
      signature: 'android.gradle.duplicate-class',
      line: PREFIX.split('\n').length - 1 + 12,
    });
    expect(stubEasArgs(projectRoot)).toEqual([['build:view', BUILD_ID, '--json']]);
  });

  it('rejects a log that exceeds the decoded size limit', async () => {
    const projectRoot = await setupEasProjectAsync();
    const result = await withLogServerAsync({ oversized: true }, (origin) =>
      executeAgentCliAsync(projectRoot, ['inspect:build-log', BUILD_ID, '--json'], {
        env: buildViewEnv('android', [`${origin}/oversized`]),
        reject: false,
      })
    );

    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout).error).toMatchObject({
      code: 'EAS_BUILD_LOG_UNAVAILABLE',
      message: expect.stringContaining('128 MiB'),
    });
  });

  it('names the build in the human report', async () => {
    const projectRoot = await setupEasProjectAsync();

    const result = await withLogServerAsync({ rawBr: GRADLE }, (origin) =>
      executeAgentCliAsync(projectRoot, ['inspect:build-log', BUILD_ID], {
        env: buildViewEnv('android', [`${origin}/raw-br`]),
      })
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(`EAS build ${BUILD_ID} (1 log file, fetched from EAS)`);
  });

  const UNLINKED = [
    'EAS project not configured. This command cannot configure it in non-interactive mode. Run one of the following, then re-run this command:',
    '  eas init --account <account-name> --non-interactive',
    'Accounts you can create projects in: e2e-user',
    '    Error: build:view command failed.',
  ].join('\n');

  it.each([
    {
      name: 'a build of the other platform',
      args: ['--ios'],
      files: { rawBr: GRADLE },
      env: (origin: string) => buildViewEnv('android', [`${origin}/raw-br`]),
      exitCode: 1,
      code: 'EAS_BUILD_PLATFORM_MISMATCH',
      says: `npx @expo/agent-cli inspect:build-log --android ${BUILD_ID}`,
    },
    {
      name: 'an id eas refuses',
      args: [],
      files: {},
      env: () => ({ STUB_EAS_BUILD_VIEW_EXIT: '1' }),
      exitCode: 1,
      code: 'EAS_BUILD_NOT_FOUND',
      says: `Build with ID ${BUILD_ID} does not exist.\nWhy:`,
    },
    {
      name: 'a project not linked to EAS',
      args: [],
      files: {},
      env: () => ({ STUB_EAS_BUILD_VIEW_EXIT: '1', STUB_EAS_BUILD_VIEW_STDERR: UNLINKED }),
      exitCode: 1,
      code: 'EAS_BUILD_NOT_FOUND',
      says: 'eas-cli init --account e2e-user --non-interactive',
    },
    {
      name: 'a build with no log files',
      args: [],
      files: {},
      env: () => buildViewEnv('ios', []),
      exitCode: 1,
      code: 'EAS_BUILD_LOG_UNAVAILABLE',
      says: 'has no log files',
    },
    {
      name: 'a log file that does not download',
      args: [],
      files: {},
      env: (origin: string) => buildViewEnv('ios', [`${origin}/expired`]),
      exitCode: 1,
      code: 'EAS_BUILD_LOG_UNAVAILABLE',
      says: 'HTTP 404',
    },
    {
      name: 'a log file that is empty',
      args: [],
      files: { br: '' },
      env: (origin: string) => buildViewEnv('ios', [`${origin}/br`]),
      exitCode: 1,
      code: 'EMPTY_LOG',
      says: `The log files of EAS build ${BUILD_ID} hold no bytes`,
    },
    {
      name: 'a log file that is not text',
      args: [],
      files: { rawBr: '\u0000\u0001\u0002\u0003'.repeat(500) },
      env: (origin: string) => buildViewEnv('ios', [`${origin}/raw-br`]),
      exitCode: 22,
      code: 'LOG_NOT_TEXT',
      says: `eas-cli build:view ${BUILD_ID}`,
    },
  ])('exits $exitCode for $name', async ({ args, files, env, exitCode, code, says }) => {
    const projectRoot = await setupEasProjectAsync();

    const result = await withLogServerAsync(files, (origin) =>
      executeAgentCliAsync(projectRoot, ['inspect:build-log', ...args, BUILD_ID, '--json'], {
        env: env(origin),
        reject: false,
      })
    );

    expect(result.exitCode).toBe(exitCode);
    const { error } = JSON.parse(result.stdout);
    expect(error.code).toBe(code);
    expect(`${error.message}\n${error.suggestedCommand}`).toContain(says);
  });

  it('exits 1 outside a project, before it asks EAS', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-cli-no-project-'));
    try {
      const result = await executeAgentCliAsync(
        outside,
        ['inspect:build-log', BUILD_ID, '--json'],
        {
          reject: false,
        }
      );

      expect(result.exitCode).toBe(1);
      const { error } = JSON.parse(result.stdout);
      expect(error.code).toBe('NO_PROJECT');
      expect(error.message).toContain('change to the directory of the app the build was made from');
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});

// @ref llp/0012-build-explain.rfc.md §What ships
describe('@expo/agent-cli inspect:build-log --last', () => {
  it('names the log, its platform and when dev wrote it', async () => {
    const projectRoot = await setupFixtureAsync('go-app');
    const logPath = await plantBuildLogAsync(projectRoot, 'android', 'gradle-duplicate-class.log');

    const json = await executeAgentCliAsync(projectRoot, [
      'inspect:build-log',
      '--android',
      '--last',
      '--json',
    ]);
    const human = await executeAgentCliAsync(projectRoot, [
      'inspect:build-log',
      '--android',
      '--last',
    ]);

    const { source, failure } = JSON.parse(json.stdout) as ExplainReport;
    expect(source).toMatchObject({ kind: 'last', platform: 'android' });
    // Windows hands a temp directory to the test in its 8.3 short form, and the CLI the long form.
    expect(fs.realpathSync.native(source.path!)).toBe(fs.realpathSync.native(logPath));
    expect(source.writtenAt).toBe(fs.statSync(logPath).mtime.toISOString());
    expect(failure!.signature).toBe('android.gradle.duplicate-class');
    expect(human.stdout).toContain(
      `${source.path} (the last android build dev ran here, written ${source.writtenAt})`
    );
  });

  it('says why there is no log, and how to read an EAS build instead', async () => {
    const projectRoot = await setupFixtureAsync('go-app');

    const result = await executeAgentCliAsync(
      projectRoot,
      ['inspect:build-log', '--ios', '--last', '--json'],
      { reject: false }
    );

    expect(result.exitCode).toBe(1);
    const { error } = JSON.parse(result.stdout);
    expect(error).toMatchObject({
      code: 'NO_LOCAL_BUILD_LOG',
      suggestedCommand: 'npx @expo/agent-cli dev --ios --detach',
    });
    expect(error.message).toContain('--last reads only the log of the last local native build');
    expect(error.message).toContain('build:list --platform ios --status errored');
  });
});

// @ref llp/0012-build-explain.rfc.md §Summary
describe('the error lines of the failing phase', () => {
  it('carries them in --json, the matched line among them', async () => {
    const projectRoot = await setupFixtureAsync('go-app');

    const result = await executeAgentCliAsync(projectRoot, [
      'inspect:build-log',
      '--file',
      fixture('xcodebuild-no-profile.log'),
      '--ios',
      '--json',
    ]);

    expect(result.exitCode).toBe(0);
    const report: ExplainReport = JSON.parse(result.stdout);
    expect(report.errorLines.map((entry) => entry.line)).toContain(report.failure!.line);
  });

  it('prints the others under the located failure, leaving out the ones the context shows', async () => {
    const projectRoot = await setupFixtureAsync('go-app');

    const result = await executeAgentCliAsync(projectRoot, [
      'inspect:build-log',
      '--file',
      fixture('gradle-duplicate-class.log'),
      '--android',
    ]);

    expect(result.exitCode).toBe(0);
    // Lines 4 and 6 are above the printed context; line 17 is inside it.
    expect(result.stdout).toContain('Other lines marked as errors in this phase (2):');
  });

  it('prints them alongside the raw tail when no rule matched', async () => {
    const projectRoot = await setupFixtureAsync('go-app');
    const logPath = path.join(projectRoot, 'unknown-failure.log');
    await fs.promises.writeFile(
      logPath,
      [
        'Command line invocation:',
        '    /usr/bin/xcodebuild -workspace App.xcworkspace',
        'ld: error: undefined symbol: _OBJC_CLASS_$_Nope',
        'ld: error: 1 duplicate symbol for architecture arm64',
        'the build stopped',
        '',
      ].join('\n')
    );

    const result = await executeAgentCliAsync(projectRoot, [
      'inspect:build-log',
      '--file',
      logPath,
      '--ios',
    ]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('none located');
    expect(result.stdout).toContain('The last lines marked as errors in the log (2)');
    expect(result.stdout).toContain('undefined symbol');
    expect(result.stdout).toContain('The last lines of the log');
  });
});

describe('every calling path, on both platforms', () => {
  const PLATFORMS = ['ios', 'android'] as const;

  function expectReport(result: ExecuteResult, kind: string, platform: string) {
    expect(result.exitCode).toBe(0);
    const report: ExplainReport = JSON.parse(result.stdout);
    expect(report.source).toMatchObject({ kind, platform });
  }

  it.each(PLATFORMS)('--file --%s', async (platform) => {
    const projectRoot = await setupFixtureAsync('go-app');
    const result = await executeAgentCliAsync(projectRoot, [
      'inspect:build-log',
      '--file',
      fixture('npm-peer-conflict.log'),
      `--${platform}`,
      '--json',
    ]);
    expectReport(result, 'file', platform);
  });

  it.each(PLATFORMS)('--stdin --%s', async (platform) => {
    const projectRoot = await setupFixtureAsync('go-app');
    const result = await pipeIntoAgentCliAsync(
      projectRoot,
      ['inspect:build-log', '--stdin', `--${platform}`, '--json'],
      fs.readFileSync(fixture('npm-peer-conflict.log'), 'utf8')
    );
    expectReport(result, 'stdin', platform);
  });

  it.each(PLATFORMS)('--%s --last', async (platform) => {
    const projectRoot = await setupFixtureAsync('go-app');
    await plantBuildLogAsync(projectRoot, platform, 'npm-peer-conflict.log');
    const result = await executeAgentCliAsync(projectRoot, [
      'inspect:build-log',
      `--${platform}`,
      '--last',
      '--json',
    ]);
    expectReport(result, 'last', platform);
  });

  it.each(PLATFORMS)('<build-id> --%s', async (platform) => {
    const projectRoot = await setupEasProjectAsync();
    const log = fs.readFileSync(fixture('npm-peer-conflict.log'), 'utf8');
    const result = await withLogServerAsync({ rawBr: log }, (origin) =>
      executeAgentCliAsync(
        projectRoot,
        ['inspect:build-log', BUILD_ID, `--${platform}`, '--json'],
        {
          env: buildViewEnv(platform, [`${origin}/raw-br`]),
        }
      )
    );
    expectReport(result, 'eas', platform);
  });
});

describe('when no report can be produced', () => {
  it('answers the retired --platform with the flag that replaced it', async () => {
    const projectRoot = await setupFixtureAsync('go-app');

    const result = await executeAgentCliAsync(
      projectRoot,
      ['inspect:build-log', '--file', fixture('npm-peer-conflict.log'), '--platform', 'android'],
      { reject: false }
    );

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('--platform is not an option of inspect:build-log any more');
    expect(result.stderr).toContain('How: pass --android');
  });

  it.each([
    ['--file', 'nope.log'],
    // The log that `dev --detach` writes, before any detached run.
    ['.expo/dev/logs/dev-detached.log'],
  ])('exits 1 with the --json error envelope when %s %s is not there', async (...source) => {
    const projectRoot = await setupFixtureAsync('go-app');
    const eventsFile = path.join(projectRoot, 'events.jsonl');

    const result = await executeAgentCliAsync(
      projectRoot,
      ['inspect:build-log', ...source, '--json'],
      { reject: false, env: { LOG_EVENTS: eventsFile } }
    );

    expect(result.exitCode).toBe(1);
    // Under `--json` the caller has committed to parsing stdout, so a failure prints one object
    // there too (llp/0010 §The `--json` error envelope).
    expect(JSON.parse(result.stdout)).toEqual({
      error: {
        code: 'LOG_UNREADABLE',
        message: expect.stringContaining('there is nothing at that path'),
        suggestedCommand: 'npx @expo/agent-cli inspect:build-log --help',
        needsHuman: null,
        data: null,
      },
    });

    const events = readEvents(eventsFile);
    expect(events.find((entry) => entry._e === 'cli:error')).toMatchObject({
      code: 'LOG_UNREADABLE',
      suggestedCommand: 'npx @expo/agent-cli inspect:build-log --help',
    });
  });

  it('reports an unknown flag rather than ignoring it', async () => {
    const projectRoot = await setupFixtureAsync('go-app');

    const result = await executeAgentCliAsync(
      projectRoot,
      ['inspect:build-log', '--file', fixture('npm-peer-conflict.log'), '--bogus'],
      { reject: false }
    );

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('--bogus');
  });
});

describe('the registry', () => {
  // @ref llp/0016-v1-scope.rfc.md §Experimental is per command
  // Wave 36 graduated this action and kept the one beside it, so the group listing is where the
  // per-command rule is visible at the process boundary: one line tagged, one not, one footnote.
  it('lists inspect:build-log in the group, untagged beside the action that kept the tag', async () => {
    const projectRoot = await setupFixtureAsync('go-app');

    const result = await executeAgentCliAsync(projectRoot, ['inspect', '--help']);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('inspect:build-log');
    expect(result.stdout).not.toMatch(/build-log.*\[experimental\]/);
    expect(result.stdout).toMatch(/config-plugins.*\[experimental\]/);
    expect(result.stdout).toContain('experimental commands may change or vanish');
  });

  // The bare verb belongs to the EAS CLI, and this one never wrapped it (llp/0016).
  it('answers the bare build verb with the CLI that does start a build', async () => {
    const projectRoot = await setupFixtureAsync('go-app');

    const result = await executeAgentCliAsync(projectRoot, ['build', '--platform', 'ios'], {
      reject: false,
    });

    expect(result.exitCode).toBe(1);
    expect(result.all).toContain('npx --yes eas-cli build');
    expect(result.all).toContain('npx @expo/agent-cli inspect:build-log');
  });

  it('prints usage for --help without reading anything', async () => {
    const projectRoot = await setupFixtureAsync('go-app');

    const result = await executeAgentCliAsync(projectRoot, ['inspect:build-log', '--help']);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('--file <path>');
    expect(result.stdout).toContain('--stdin');
    expect(result.stdout).toContain('<build-id>');
  });
});

// @ref llp/0012-build-explain.rfc.md §Is this a log at all — live run S8.
//
// An EAS build log fetched without decoding its brotli body was read as a clean build: exit 0,
// `failure: null`, and ten kilobytes of control characters in `logTail`.
describe('input that is not a log', () => {
  /** High-entropy bytes with no line structure, which is what an undecoded brotli body is. */
  function compressedBytes(): Buffer {
    return Buffer.from(Array.from({ length: 4000 }, (_unused, index) => index % 256));
  }

  it(`exits 22 and reports no failure at all, rather than a clean build`, async () => {
    const projectRoot = await setupFixtureAsync('go-app');
    const file = path.join(projectRoot, 'build.log.br');
    await fs.promises.writeFile(file, compressedBytes());

    const result = await executeAgentCliAsync(
      projectRoot,
      ['inspect:build-log', '--file', file, '--json'],
      { reject: false }
    );

    expect(result.exitCode).toBe(22);
    const envelope = JSON.parse(result.stdout);
    expect(envelope.error.code).toBe('LOG_NOT_TEXT');
    expect(envelope.error.message).toMatch(/brotli/i);
  });

  it(`puts none of the bytes it refused on either stream`, async () => {
    const projectRoot = await setupFixtureAsync('go-app');
    const file = path.join(projectRoot, 'binary.log');
    await fs.promises.writeFile(file, compressedBytes());

    const result = await executeAgentCliAsync(projectRoot, ['inspect:build-log', '--file', file], {
      reject: false,
    });

    // Nothing but the message: no NUL, no escape sequences, nothing a terminal would act on.
    // oxlint-disable-next-line no-control-regex -- the test looks for control bytes
    const control = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
    // Colour is off on a pipe, so any escape byte here would be one that came from the input.
    expect(control.test(result.stdout)).toBe(false);
    expect(control.test(result.stderr)).toBe(false);
    expect(result.stderr).toContain('is not a build log');
  });
});
