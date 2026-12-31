// @ref llp/0010-agent-conventions.rfc.md §Exit codes — the outcome band.
//
// `@expo/agent-cli typecheck` is the gate F34 was written for: a friction run finished a feature with
// `dev:wait` at 0, `runtime:errors --fail-on-error` at 0 and `doctor` at 21/21, then found seven
// type errors — one of them `Spacing.md` on a constant with no `md`, which is `undefined` at
// runtime, so the screen rendered with no padding and nothing threw anywhere.
//
// These tests drive the published CLI against a stub `tsc` installed into the fixture's
// `node_modules/.bin` — the only place the resolver looks — so the exit code, the parse and the
// three output channels are asserted across the real process boundary. The stub's output is a
// trimmed copy of a real run; the full recordings live in `src/typecheck/__tests__/fixtures/`
// with their provenance.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import {
  collectOutput,
  executeAgentCliAsync,
  installStubBinAsync,
  readProjectFile,
  readStubExpoInvocations,
  setupFixtureAsync,
  spawnAgentCli,
  waitForAsync,
  waitForExitAsync,
} from '../utils';
import { INSTALL_DEPENDENCIES_COMMAND } from '../../src/project/expoApp';

const STUB_LOG_NAME = 'stub-tsc-invocations.jsonl';
const ROUTE_TYPES = '.expo/types/router.d.ts';

/**
 * Stub `tsc` bin. It records its invocation and prints what the compiler prints.
 *
 * Environment variables the tests steer it with:
 * - STUB_TSC_MODE: `errors` (default), `clean`, `pretty`, `unreadable`, `slow`, or `routes`: an
 *   error on a correct link while the generated types are absent or old, and nothing when they are
 *   current
 */
const STUB_TSC = `#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const args = process.argv.slice(2);
const cwd = process.cwd();
fs.appendFileSync(
  path.join(cwd, ${JSON.stringify(STUB_LOG_NAME)}),
  JSON.stringify({ args, cwd }) + '\\n'
);

const mode = process.env.STUB_TSC_MODE || 'errors';

if (mode === 'clean') {
  process.exit(0);
}

if (mode === 'slow') {
  setTimeout(() => process.exit(0), 20000);
  return;
}

if (mode === 'routes') {
  const read = (...file) => {
    try {
      return fs.readFileSync(path.join(cwd, ...file), 'utf8');
    } catch {
      return '';
    }
  };
  const routes = fs.readdirSync(path.join(cwd, 'src', 'app')).join(' ');
  if (read('expo-env.d.ts') && read('.expo', 'types', 'router.d.ts') === '// ' + routes) {
    process.exit(0);
  }
  process.stdout.write("src/app/index.tsx(6,13): error TS2322: Type '/new' is not assignable.\\n");
  process.exit(2);
}

if (mode === 'unreadable') {
  // A compiler that failed and printed nothing a parse can read.
  process.stderr.write('Killed: 9\\n');
  process.exit(1);
}

if (mode === 'pretty') {
  // The pretty form, colors included, which a project can turn on in its own tsconfig.json.
  process.stdout.write(
    '\\u001b[96msrc/app/notes.tsx\\u001b[0m:\\u001b[93m66\\u001b[0m:\\u001b[93m22\\u001b[0m - ' +
      "\\u001b[91merror\\u001b[0m\\u001b[90m TS2339: \\u001b[0mProperty 'md' does not exist on type '{ readonly two: 8; }'.\\n"
  );
  process.stdout.write('\\n');
  process.stdout.write('\\u001b[7m66\\u001b[0m     padding: Spacing.md,\\n');
  process.stdout.write('\\u001b[7m  \\u001b[0m \\u001b[91m                     ~~\\u001b[0m\\n');
  process.stdout.write('\\n\\nFound 1 error in src/app/notes.tsx\\n');
  process.exit(2);
}

process.stdout.write(
  "src/app/notes.tsx(12,7): error TS2322: Type '(value: number) => void' is not assignable to type '(value: string) => void'.\\n"
);
process.stdout.write("  Types of parameters 'value' and 'value' are incompatible.\\n");
process.stdout.write("src/app/notes.tsx(66,22): error TS2339: Property 'md' does not exist on type '{ readonly two: 8; }'.\\n");
process.exit(2);
`;

/** Copy a fixture, then make it look like a TypeScript project with the stub compiler in it. */
async function setupTypeScriptProjectAsync(): Promise<string> {
  const projectRoot = await setupFixtureAsync('go-app');
  const stubScript = path.join(projectRoot, 'stub-tsc.js');
  await fs.promises.writeFile(stubScript, STUB_TSC);
  await installStubBinAsync(path.join(projectRoot, 'node_modules', '.bin'), 'tsc', stubScript);
  await fs.promises.writeFile(path.join(projectRoot, 'tsconfig.json'), '{}');
  return projectRoot;
}

/** The same project with typed routes on, as `create-expo` scaffolds it. */
async function setupTypedRoutesProjectAsync({
  typedRoutes = true,
  include = ['**/*.ts', '**/*.tsx', '.expo/types/**/*.ts', 'expo-env.d.ts'],
}: { typedRoutes?: boolean; include?: string[] } = {}): Promise<string> {
  const projectRoot = await setupTypeScriptProjectAsync();
  await fs.promises.writeFile(path.join(projectRoot, 'tsconfig.json'), JSON.stringify({ include }));
  await fs.promises.mkdir(path.join(projectRoot, 'src', 'app'), { recursive: true });
  const appJsonPath = path.join(projectRoot, 'app.json');
  const { expo } = JSON.parse(await fs.promises.readFile(appJsonPath, 'utf8'));
  await fs.promises.writeFile(
    appJsonPath,
    JSON.stringify({ expo: { ...expo, experiments: { typedRoutes } } })
  );
  return projectRoot;
}

function typecheckAsync(projectRoot: string, env: Record<string, string> = {}) {
  return executeAgentCliAsync(projectRoot, ['typecheck', '--json'], { reject: false, env });
}

/** Every recorded invocation of the stub compiler. */
function invocations(projectRoot: string): { args: string[]; cwd: string }[] {
  const logPath = path.join(projectRoot, STUB_LOG_NAME);
  if (!fs.existsSync(logPath)) {
    return [];
  }
  return fs
    .readFileSync(logPath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

describe('@expo/agent-cli typecheck', () => {
  it(`should exit 20 with the parsed diagnostics when the project does not type-check`, async () => {
    const projectRoot = await setupTypeScriptProjectAsync();

    const result = await executeAgentCliAsync(projectRoot, ['typecheck', '--json'], {
      reject: false,
    });

    expect(result.exitCode).toBe(20);
    const payload = JSON.parse(result.stdout);
    expect(payload.checked).toBe(true);
    expect(payload.errorCount).toBe(2);
    expect(payload.errors[1]).toEqual({
      file: 'src/app/notes.tsx',
      line: 66,
      column: 22,
      code: 'TS2339',
      message: `Property 'md' does not exist on type '{ readonly two: 8; }'.`,
    });
    // The nested explanation travels with the diagnostic it explains.
    expect(payload.errors[0].message).toContain(
      `Types of parameters 'value' and 'value' are incompatible.`
    );
    expect(payload.followups.map((followup: any) => followup.id)).toEqual(['typecheck-rerun']);

    // The compiler is asked for the terse form, and run in the project. `cwd` is compared by its
    // last segment, because macOS reports the temporary directory through its `/private` symlink.
    const calls = invocations(projectRoot);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args).toEqual(['--noEmit', '--pretty', 'false']);
    expect(calls[0]!.cwd).toContain(path.basename(path.dirname(projectRoot)));
  });

  // @ref llp/0010-agent-conventions.rfc.md §The fourth: `typecheck` — the generated types.
  describe('the types that the Expo CLI generates for typed routes', () => {
    it(`should be current before the compiler runs, with no dev server`, async () => {
      const projectRoot = await setupTypedRoutesProjectAsync();

      // A fresh worktree, and then one with a route that is newer than the types.
      for (const route of ['index.tsx', 'new.tsx']) {
        await fs.promises.writeFile(path.join(projectRoot, 'src', 'app', route), '');
        const result = await typecheckAsync(projectRoot, { STUB_TSC_MODE: 'routes' });

        expect(result.exitCode).toBe(0);
        expect(JSON.parse(result.stdout)).toMatchObject({ checked: true, errorCount: 0 });
      }
    });

    it(`should not be generated when tsconfig.json has no entry for them`, async () => {
      const projectRoot = await setupTypedRoutesProjectAsync({ include: ['**/*.ts'] });

      const result = await typecheckAsync(projectRoot);

      expect(result.exitCode).toBe(20);
      expect(readProjectFile(projectRoot, ROUTE_TYPES)).toBeNull();
    });

    // The compiler reads the file while it is there, and then rejects a link to a new route.
    it(`should be removed when typed routes are off`, async () => {
      const projectRoot = await setupTypedRoutesProjectAsync({ typedRoutes: false });
      await fs.promises.mkdir(path.join(projectRoot, '.expo', 'types'), { recursive: true });
      await fs.promises.writeFile(path.join(projectRoot, ROUTE_TYPES), '// index.tsx');

      const result = await typecheckAsync(projectRoot);

      expect(result.exitCode).toBe(20);
      expect(readProjectFile(projectRoot, ROUTE_TYPES)).toBeNull();
    });

    // The package runner would download an Expo CLI for a package that has none.
    it(`should be generated only for the apps that the tsconfig.json of a workspace root names`, async () => {
      const appRoot = await setupTypedRoutesProjectAsync();
      const root = path.dirname(appRoot);
      const app = path.basename(appRoot);
      await fs.promises.writeFile(path.join(root, 'package.json'), '{"workspaces":["*"]}');
      await fs.promises.writeFile(
        path.join(root, 'tsconfig.json'),
        JSON.stringify({ include: ['.expo/types/**/*.ts', `${app}/.expo/types/**/*.ts`] })
      );
      await installStubBinAsync(
        path.join(root, 'node_modules', '.bin'),
        'tsc',
        path.join(appRoot, 'stub-tsc.js')
      );

      const result = await typecheckAsync(root);

      expect(JSON.parse(result.stdout)).toMatchObject({ checked: true, errorCount: 2 });
      expect(readProjectFile(appRoot, ROUTE_TYPES)).not.toBeNull();
      expect(fs.existsSync(path.join(root, '.expo'))).toBe(false);
    });

    // The project's own Expo CLI reads the config, with the variables that the caller has.
    it.each([
      ['has a comment in app.json', 'app.json', (appJson: string) => `// A comment\n${appJson}`],
      [
        'turns typed routes off in CI',
        'app.config.js',
        () =>
          'module.exports = ({ config }) => ({ ...config, experiments: { typedRoutes: !process.env.CI } });',
      ],
      [
        'has an absolute route root',
        'app.config.js',
        () =>
          'module.exports = ({ config }) => ({ ...config, extra: { router: { root: `${__dirname}/src/app` } } });',
      ],
    ])(`should be generated when the app config %s`, async (_state, file, contents) => {
      const projectRoot = await setupTypedRoutesProjectAsync();
      const appJson = readProjectFile(projectRoot, 'app.json')!;
      await fs.promises.writeFile(path.join(projectRoot, file), contents(appJson));

      const result = await typecheckAsync(projectRoot, { STUB_TSC_MODE: 'routes', CI: '' });

      expect(result.exitCode).toBe(0);
    });

    // In each of these states, the Expo CLI edits the file of the project that it runs in.
    it.each([
      ['.gitignore', 'node_modules/\n'],
      ['expo-env.d.ts', '/// <reference types="expo/types" />\n'],
      ['tsconfig.json', '{\n  // "include": [".expo/types/**/*.ts", "expo-env.d.ts"]\n}'],
    ])(`should be generated with no write to %s`, async (file, contents) => {
      const projectRoot = await setupTypedRoutesProjectAsync();
      const filePath = path.join(projectRoot, file);
      await fs.promises.writeFile(filePath, contents);
      const { mtimeMs } = fs.statSync(filePath);

      const result = await typecheckAsync(projectRoot, { STUB_TSC_MODE: 'routes' });

      expect(result.exitCode).toBe(0);
      expect(readProjectFile(projectRoot, file)).toBe(contents);
      expect(fs.statSync(filePath).mtimeMs).toBe(mtimeMs);
    });

    it.each([
      [
        'the app config throws',
        'Missing API_URL',
        {
          STUB_EXPO_EXIT_CODE: '1',
          STUB_EXPO_STDERR: 'Error reading Expo config: Missing API_URL',
        },
      ],
      [
        'the Expo CLI writes no types',
        'ConfigError: no types',
        { STUB_EXPO_NO_TYPES: 'ConfigError: no types' },
      ],
      ['the project folder cannot be written', '.expo', {}],
    ])(`should stop the check when %s`, async (state, reason, env) => {
      const projectRoot = await setupTypedRoutesProjectAsync();
      if (state === 'the project folder cannot be written') {
        // A file with that name fails on each platform, and for each user.
        await fs.promises.writeFile(path.join(projectRoot, '.expo'), '');
      }

      const result = await typecheckAsync(projectRoot, env);

      expect(result.exitCode).toBe(1);
      const { error } = JSON.parse(result.stdout);
      expect(error.code).toBe('TYPECHECK_TYPES_NOT_GENERATED');
      expect(error.message).toContain(reason);
      expect(invocations(projectRoot)).toEqual([]);

      // The suggested command checks the code without the generated types.
      const suggested = spawnSync(error.suggestedCommand, {
        cwd: projectRoot,
        shell: process.platform === 'win32' ? 'powershell.exe' : true,
        encoding: 'utf8',
      });
      expect(suggested.stdout).toContain('src/app/notes.tsx(66,22): error TS2339');
    });

    // Without a local `expo`, the package runner would download one of another version. Without the
    // package of a config plugin, the app config throws.
    it.each([
      ['expo', {}],
      ['expo-camera', { STUB_EXPO_EXIT_CODE: '1' }],
    ])(`should stop and name the install when %s is not installed`, async (name, env) => {
      const projectRoot = await setupTypedRoutesProjectAsync();
      await fs.promises.rm(path.join(projectRoot, 'node_modules', name), { recursive: true });

      const result = await typecheckAsync(projectRoot, env);

      expect(result.exitCode).toBe(1);
      expect(JSON.parse(result.stdout).error).toMatchObject({
        code: 'DEPENDENCIES_NOT_INSTALLED',
        suggestedCommand: INSTALL_DEPENDENCIES_COMMAND,
      });
    });
  });

  it(`should exit 0 when the project type-checks`, async () => {
    const projectRoot = await setupTypeScriptProjectAsync();

    const result = await executeAgentCliAsync(projectRoot, ['typecheck', '--json'], {
      env: { STUB_TSC_MODE: 'clean' },
    });

    expect(result.exitCode).toBe(0);
    const payload = JSON.parse(result.stdout);
    expect(payload).toMatchObject({ checked: true, errorCount: 0, errors: [], reason: null });
    expect(payload.followups.map((followup: any) => followup.id)).toEqual([
      'typecheck-smoke',
      'typecheck-runtime-errors',
    ]);
  });

  // Both children can exit 0 after a signal, and a check that did not finish is not a pass.
  it.skipIf(process.platform === 'win32').each([
    ['the Expo CLI', { STUB_EXPO_DELAY_MS: '20000' }, readStubExpoInvocations],
    ['the compiler', { STUB_TSC_MODE: 'slow' }, invocations],
  ])(`should stop on Ctrl-C while %s runs`, async (_child, env, started) => {
    const projectRoot = await setupTypedRoutesProjectAsync();
    const child = spawnAgentCli(projectRoot, ['typecheck', '--json'], { env });
    const output = collectOutput(child);
    const exited = waitForExitAsync(child, output);

    expect(await waitForAsync(() => started(projectRoot).length > 0, 10000)).toBe(true);
    child.kill('SIGINT');

    expect((await exited).exitCode).toBe(130);
    expect(JSON.parse(output.stdout).error.code).toBe('TYPECHECK_INTERRUPTED');
  });

  // `--pretty` is a compiler option as well as a flag, so a project can print the other form
  // whatever this CLI asks for. A parser that only knew one would report "no errors" for it.
  it(`should read the pretty form to the same answer`, async () => {
    const projectRoot = await setupTypeScriptProjectAsync();

    const result = await executeAgentCliAsync(projectRoot, ['typecheck', '--json'], {
      reject: false,
      env: { STUB_TSC_MODE: 'pretty' },
    });

    expect(result.exitCode).toBe(20);
    const payload = JSON.parse(result.stdout);
    expect(payload.errorCount).toBe(1);
    expect(payload.errors[0]).toEqual({
      file: 'src/app/notes.tsx',
      line: 66,
      column: 22,
      code: 'TS2339',
      message: `Property 'md' does not exist on type '{ readonly two: 8; }'.`,
    });
  });

  // A gate that went red for the absence of TypeScript would be red for every JavaScript project
  // forever, and a red that is not about the code is a red nobody can act on.
  it(`should exit 0 and check nothing in a project without TypeScript`, async () => {
    const projectRoot = await setupFixtureAsync('go-app');

    const result = await executeAgentCliAsync(projectRoot, ['typecheck', '--json']);

    expect(result.exitCode).toBe(0);
    const payload = JSON.parse(result.stdout);
    expect(payload.checked).toBe(false);
    expect(payload.reason).toContain('no TypeScript in it');
    expect(payload.errors).toEqual([]);
    expect(payload.followups.map((followup: any) => followup.id)).toEqual(['typecheck-not-run']);
  });

  // @ref llp/0010-agent-conventions.rfc.md §The fourth: `typecheck` — the state between the two
  // above. A `tsconfig.json` with no compiler behind it is a broken setup, and reporting it as
  // "nothing to check" passed every gate that reads the exit code [F43, friction run 4].
  it(`should exit 1 on a TypeScript project whose compiler is missing`, async () => {
    const projectRoot = await setupFixtureAsync('go-app');
    await fs.promises.writeFile(path.join(projectRoot, 'tsconfig.json'), '{}');

    const result = await executeAgentCliAsync(projectRoot, ['typecheck', '--json'], {
      reject: false,
    });

    expect(result.exitCode).toBe(1);
    const { error } = JSON.parse(result.stdout);
    expect(error.code).toBe('TYPECHECK_CLI_MISSING');
    expect(error.suggestedCommand).toBe('npx @expo/agent-cli install typescript --dev');
    // The two reasons must not read the same: that is the whole finding.
    expect(error.message).not.toContain('nothing to type-check');
  });

  // @ref llp/0010-agent-conventions.rfc.md §The fourth: `typecheck`
  it(`should stop and name the bare install when the app's dependencies are not installed`, async () => {
    const projectRoot = await setupFixtureAsync('go-app');
    await fs.promises.writeFile(path.join(projectRoot, 'tsconfig.json'), '{}');
    await fs.promises.rm(path.join(projectRoot, 'node_modules', 'expo'), { recursive: true });

    const result = await executeAgentCliAsync(projectRoot, ['typecheck', '--json'], {
      reject: false,
    });

    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout).error).toMatchObject({
      code: 'DEPENDENCIES_NOT_INSTALLED',
      suggestedCommand: INSTALL_DEPENDENCIES_COMMAND,
    });
  });

  // A compiler that failed without reporting a diagnostic has not answered the question, so it is
  // the tool failing and not a verdict on the code — exit 1, with the envelope.
  it(`should exit 1 when the compiler failed without reporting anything`, async () => {
    const projectRoot = await setupTypeScriptProjectAsync();

    const result = await executeAgentCliAsync(projectRoot, ['typecheck', '--json'], {
      reject: false,
      env: { STUB_TSC_MODE: 'unreadable' },
    });

    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout).error).toMatchObject({ code: 'TYPECHECK_FAILED' });
    expect(result.stderr).toContain('Killed: 9');
  });

  it(`should print the human report as labelled lines`, async () => {
    const projectRoot = await setupTypeScriptProjectAsync();

    const result = await executeAgentCliAsync(projectRoot, ['typecheck'], { reject: false });

    expect(result.exitCode).toBe(20);
    expect(result.stdout).toContain('Typecheck');
    expect(result.stdout).toContain('src/app/notes.tsx:66:22');
    expect(result.stdout).toContain('TS2339');
    expect(result.stdout).toContain('Suggested next:');
  });

  it(`should appear in the top-level help`, async () => {
    const projectRoot = await setupFixtureAsync('go-app');

    const result = await executeAgentCliAsync(projectRoot, ['--help']);

    expect(result.stdout).toContain('typecheck');
  });

  // @ref llp/0010-agent-conventions.rfc.md §The `--json` error envelope — this command parsed its
  // own options before the envelope machinery engaged, so a bad flag printed a bare sentence on
  // stderr and nothing at all on stdout [F44, friction run 4].
  it(`should print the JSON error envelope for an option it does not have`, async () => {
    const projectRoot = await setupFixtureAsync('go-app');

    const result = await executeAgentCliAsync(projectRoot, ['typecheck', '--json', '--bogus'], {
      reject: false,
    });

    expect(result.exitCode).toBe(1);
    const { error } = JSON.parse(result.stdout);
    expect(error.code).toBe('BAD_ARGS');
    expect(error.message).toContain('--bogus');
    expect(error.suggestedCommand).toBe('npx @expo/agent-cli typecheck --help');
    expect(result.stderr).toContain('CommandError');
  });
});

// @ref llp/0006-agent-native-cli-surface.rfc.md §Errors are prompts — one central fix, so every
// command answers a bad option the same way [F47, friction run 4].
describe('unknown options across commands', () => {
  it(`should name the command own help when smoke is given an option it has not`, async () => {
    const projectRoot = await setupFixtureAsync('go-app');

    const result = await executeAgentCliAsync(
      projectRoot,
      ['smoke', '--ios', '--bogus', '--json'],
      { reject: false }
    );

    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout).error.suggestedCommand).toBe(
      'npx @expo/agent-cli smoke --help'
    );
  });

  // The sugar itself: `--port` is what the caller has in hand after `@expo/agent-cli dev --port`.
  it(`should accept smoke --port as the dev server on that port`, async () => {
    const projectRoot = await setupFixtureAsync('go-app');

    const result = await executeAgentCliAsync(
      projectRoot,
      // `--no-start`, so this stays a question about the flag: without it the run would try to
      // start a dev server on that port and the first phase would be the start rather than the
      // discovery whose URL this is checking.
      ['smoke', '--ios', '--port', '65533', '--no-start', '--timeout', '1s', '--json'],
      { reject: false }
    );

    // Nothing listens there, so the gate fails on its first phase — and the URL that phase names
    // is the one the port spells, which is the proof that the flag was understood rather than
    // rejected as unknown.
    const report = JSON.parse(result.stdout);
    expect(report.outcome).toBe('failed');
    expect(report.phases[0]).toMatchObject({ id: 'dev-server', status: 'failed' });
    expect(report.phases[0].reason).toContain('http://127.0.0.1:65533');
  });

  it(`should tell runtime:stop --platform ios apart from an unknown option`, async () => {
    const projectRoot = await setupFixtureAsync('go-app');

    const result = await executeAgentCliAsync(
      projectRoot,
      ['runtime:stop', '--platform', 'ios', '--port', '65533', '--json'],
      { reject: false }
    );

    expect(result.stdout).not.toContain('Unknown option');
  });
});
