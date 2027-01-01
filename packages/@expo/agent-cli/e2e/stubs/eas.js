#!/usr/bin/env node
// The one stub `eas` of the e2e tier.
//
// @ref llp/0002-testing-and-evals.plan.md §Tier 0 doubles the dev server, not the app
// @ref llp/0015-backend-selection-and-config.rfc.md §One flag for EAS
//
// Every command that takes `--eas` — `dev`, `smoke`, `navigate`, `runtime:reload`, `runtime:stop` —
// and every section that asks EAS a question (the build lookup of `status`, the auth line) spawns the EAS CLI
// through a package runner (`npx eas-cli` / `bunx eas-cli`, `src/utils/easCli.ts`). This script is
// what that runner hands the argv to under test (`e2e/stubEas.ts` installs it). It used to be three
// scripts, one per test file, each answering the verbs its file happened to need; a command that
// reached a verb another file's stub knew got "unhandled command" and a red test about nothing.
//
// It answers every verb the CLI is known to run, in the shapes the real CLI was observed to print,
// and records every invocation as one JSON line — `{ args, cwd, ci }` — in `stub-eas-invocations.jsonl`
// under the cwd it was spawned in. The argv log is the assertion most tests are for.
//
// Steered with environment variables, so one script covers every path:
//
// Everything
// - STUB_EAS_CRASH=1 (alias STUB_SIM_CRASH): behave like a binary that is not the EAS CLI — exit
//   101 with a Rust backtrace and no Expo vocabulary (`src/utils/wrapperCrash.ts`)
//
// `whoami`
// - STUB_EAS_WHOAMI / STUB_EAS_USER / STUB_EAS_ACCOUNTS: `easWhoami.js`
//
// `build:configure`
// - STUB_EAS_CONFIGURE_EXIT: exit code (default 0). Exit 0 writes an `eas.json` with exactly the
//   profiles the real command writes (`development`, `preview`, `production`), unless one exists
//
// `build`
// - STUB_EAS_BUILD_EXIT / STUB_EAS_BUILD_STDERR: exit code, and what goes to stderr first — where
//   the real CLI puts its auth refusal and its prompt stops
// - STUB_EAS_BUILD_KILLED: SIGTERM ends the build, as it ends the real CLI, which has no handler
// - STUB_EAS_BUILD_ID: the id of the build it reports (default `build-e2e`)
// - STUB_EAS_BUILD_DELAY_MS: how long the build waits before it finishes, as `--wait` does
//   With `--json` it prints the array of `BuildFragment` the real command prints after `--wait`.
//   A finished build is **remembered** in `stub-eas-builds.json` under the cwd, so a later
//   `build:list` names it the way the service would — which is how `dev --eas` learns the id of
//   the build it just made.
//
// `build:list`
// - STUB_EAS_BUILD_LIST: the JSON to print verbatim (wins over the filter below)
// - STUB_EAS_BUILDS: a JSON array of builds to *filter* by the argv — `--platform`, `--status`,
//   `--fingerprint-hash`, `--build-profile`, `--limit` — the way the service does. The builds
//   `build` remembered are listed with them, newest first
// - STUB_EAS_BUILD_LIST_EXIT / STUB_EAS_BUILD_LIST_STDOUT: a refusal, on the stream the real CLI
//   uses (stdout for the explanation, one `Error:` line on stderr)
//
// `fingerprint:compare --build-id <id>`
// - STUB_EAS_COMPARE_JSON: the `{ fingerprint1, fingerprint2 }` payload to print (default: two
//   equal, empty fingerprints)
// - STUB_EAS_COMPARE_EXIT: a refusal, with one `Error:` line on stderr
//
// `build:view <id>`
// - STUB_EAS_BUILD_VIEW_PLATFORM: the platform of the build (default `IOS`)
// - STUB_EAS_BUILD_VIEW_LOG_FILES: a JSON array of URLs printed as `logFileUrls` (default none)
// - STUB_EAS_BUILD_VIEW_EXIT: a refusal
//   (default one `Error:` line naming a build that does not exist)
//
// `simulator:availability`
// - STUB_SIM_AVAILABLE: `false` for an account without the feature
//
// `simulator:list` / `simulator:get`
// - `--status` and `--name` filter as the real command does: `--name` is the start of a name, in any
//   case
// - STUB_SIM_STORE: shared session JSON file for several worktrees on the same EAS project
// - STUB_SIM_SESSIONS: `0` for a project with nothing running (apart from sessions this stub
//   started under the cwd, below)
// - STUB_SIM_ID / STUB_SIM_STATUS / STUB_SIM_PLATFORM / STUB_SIM_TYPE: the one listed session
//   (defaults `sess-e2e`, `IN_PROGRESS`, `IOS`, `agent-device`)
// - STUB_SIM_GET_EXIT / STUB_SIM_STDERR: a refusal, with the real CLI's wording on stderr
//
// `.env.eas-simulator` is handled the way eas-cli 25.0.0 handles it (`build/simulator/env.js`):
// written as the header and `KEY='value'` lines (`writeSimulatorEnvAsync`), read with dotenv
// quoting (`loadSimulatorEnvAsync`), and reset to the header by a stop of the id it names
// (`resetSimulatorEnvAsync`).
//
// `simulator` / `simulator:start`
// - A start with `--open-url`, and an `open` verb of `simulator:exec`, write `stub-eas-app-opened`
//   under the cwd, one line per open: the stub `expo` under STUB_EXPO_TARGETS_AFTER_EAS_OPEN lists
//   its targets from then on
// - A `close` verb writes `stub-expo-target-unlisted`, and an open removes it: the stub `expo` does
//   not list the target STUB_EXPO_UNLIST_TARGET_ID in between
// - STUB_SIM_START_EXIT / STUB_SIM_START_STDERR: a session that never became ready. As the real
//   command does (eas-cli 28.5.0, `commands/simulator/index.js` 466-490), it stops the session and
//   resets the dotenv
// - STUB_SIM_START_LEAVES_SESSION: that stop does not work, so the session stays up and the dotenv
//   names it
// - STUB_SIM_START_DELAY_MS: how long the start takes before it does any of that
// - STUB_SIM_START_REJECT_FLAG: a flag this eas-cli does not know. A start that names it is refused
//   at flag parsing, before it creates a session: `Nonexistent flag: <flag>` and `See more help
//   with --help` on stdout, `Error: simulator command failed.` on stderr, exit 1 [observed —
//   eas-cli 25.0.0, a misspelled flag, 2026-10-30]. eas-cli 27.0.0 and later write the reason to
//   stderr instead
// - STUB_SIM_START_DELAY_MS: how long the start takes; a real one takes minutes
// - STUB_SIM_START_ID: the id of the session it creates (default `sess-e2e-started`). A ready
//   session writes the full dotenv, `--json` or not (index.js 354-358); `--json` prints the object
//   the real command prints. A started session is **remembered** in `stub-eas-sessions.json` under
//   the cwd: `simulator:list` lists it as in progress until `simulator:stop --id <id>` marks it
//   stopped — the service's own memory, so a run that starts a session and then looks for it finds it
//
// `simulator:stop`
// - marks the `--id` session stopped in that file; a bare stop marks whatever `.env.eas-simulator`
//   names. The dotenv is reset when it names the stopped id (`commands/simulator/stop.js` 33-48)
// - STUB_SIM_STOP_DELAY_MS: how long the stop takes before it does any of that
//
// `simulator:exec`
// - STUB_SIM_EXEC_EXIT / STUB_SIM_STDERR: a verb that did not reach the controller
// - STUB_SIM_CONTROLLER_ERROR: the JSON of the `error` that the controller answers, with exit 1
// - STUB_SIM_OPEN_FAILS_AFTER_CLOSE: an `open` that comes after a `close` exits 1
// - STUB_SIM_ALERT: the `data` of `alert get --json` for the alert on the device, as JSON. iOS and
//   Android have different shapes: see `e2e/alertAnswers.ts`. Unset is no alert: exit 0 and
//   `status: "none"`.
// - STUB_SIM_ELEMENTS: the `nodes` of `snapshot --raw --json`, as JSON. Unset is an empty screen.
// - like the real controller, a verb answers with a JSON envelope only when its argv has `--json`
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const LOG_NAME = 'stub-eas-invocations.jsonl';
/** A verb that finishes on a timer; the unhandled-command exit below must not end it first. */
let deferred = false;
/** Where sessions this stub started are remembered for `simulator:list`, under the cwd. */
const SESSIONS_NAME = 'stub-eas-sessions.json';
/** Where a finished `build` is remembered for `build:list`, under the cwd. */
const BUILDS_NAME = 'stub-eas-builds.json';
let args = process.argv.slice(2);
const controller = args[0] === '__controller';
if (controller) args = ['simulator:exec', ...args.slice(1)];
const cwd = process.cwd();

try {
  fs.appendFileSync(
    path.join(cwd, LOG_NAME),
    JSON.stringify({
      args: controller ? ['__controller', ...args.slice(1)] : args,
      cwd,
      ci: process.env.CI ?? null,
      executedSessionId: controller ? process.env.EAS_SIMULATOR_SESSION_ID : undefined,
    }) + '\n'
  );
} catch {
  // A log that cannot be written costs the assertion, not the run under test.
}

const command = args[0];
const has = (flag) => args.includes(flag);
const valuesOf = (flag) => args.flatMap((arg, index) => (arg === flag ? [args[index + 1]] : []));
const valueOf = (flag) => {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
};
const exitWith = (stream, text, code) => {
  stream.write(text.endsWith('\n') ? text : text + '\n');
  process.exit(code);
};
const printJson = (value) => process.stdout.write(JSON.stringify(value) + '\n');
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

if (process.env.STUB_EAS_CRASH === '1' || process.env.STUB_SIM_CRASH === '1') {
  // What a shim, a stale link, or a binary from another project looks like: a crash with no Expo
  // vocabulary anywhere in it.
  process.stderr.write("thread 'main' panicked at src/main.rs:12:9\nStack backtrace:\n");
  process.exit(101);
}

// ---- The account --------------------------------------------------------------------------------

if (command === 'whoami') {
  require('./easWhoami')(args);
}

// ---- EAS Build ----------------------------------------------------------------------------------

if (command === 'build:configure') {
  const exitCode = Number(process.env.STUB_EAS_CONFIGURE_EXIT || 0);
  if (exitCode !== 0) {
    exitWith(process.stderr, 'build:configure failed', exitCode);
  }
  const easJson = path.join(cwd, 'eas.json');
  if (!fs.existsSync(easJson)) {
    // Exactly the profiles the real command writes [observed — eas-cli 23.2 `build/configure.ts`
    // EAS_JSON_DEFAULT] — and so **no** simulator dev-client profile: `development` is a device
    // build, and adding the simulator one is `dev --eas`'s own act (`src/utils/easJson.ts`).
    fs.writeFileSync(
      easJson,
      JSON.stringify(
        {
          cli: { version: '>= 23.0.0', appVersionSource: 'remote' },
          build: {
            development: { developmentClient: true, distribution: 'internal' },
            preview: { distribution: 'internal' },
            production: { autoIncrement: true },
          },
          submit: { production: {} },
        },
        null,
        2
      ) + '\n'
    );
  }
  exitWith(process.stdout, 'eas.json written', 0);
}

/** One finished build in the `BuildFragment` shape, for the platform and profile of the argv. */
function stubBuild() {
  const platform = valueOf('--platform') || valueOf('-p') || 'ios';
  const id = process.env.STUB_EAS_BUILD_ID || 'build-e2e';
  return {
    id,
    status: 'FINISHED',
    platform: platform.toUpperCase(),
    buildProfile: valueOf('--profile') || valueOf('-e') || 'development',
    createdAt: '2026-09-01T10:00:00.000Z',
    artifacts: {
      applicationArchiveUrl: `https://expo.dev/artifacts/eas/${id}.tar.gz`,
      buildUrl: `https://expo.dev/accounts/e2e-user/projects/e2e/builds/${id}`,
    },
  };
}

/** Finish the build the argv names: fail, or remember it and print it the way the CLI does. */
function finishBuild() {
  if (process.env.STUB_EAS_BUILD_KILLED) {
    process.kill(process.pid, 'SIGTERM');
    return;
  }
  const exitCode = Number(process.env.STUB_EAS_BUILD_EXIT || 0);
  if (exitCode !== 0) {
    process.stdout.write('Build failed\n');
    process.exit(exitCode);
  }
  const build = stubBuild();
  // Remembered, newest first, so `build:list` answers about it the way the service would.
  let remembered = [];
  try {
    remembered = JSON.parse(fs.readFileSync(path.join(cwd, BUILDS_NAME), 'utf8'));
  } catch {
    remembered = [];
  }
  fs.writeFileSync(path.join(cwd, BUILDS_NAME), JSON.stringify([build, ...remembered]));
  if (has('--json')) {
    // `--json` puts the progress on stderr and one array on stdout [observed — eas-cli 23.2
    // `runBuildAndSubmit.ts`, `printJsonOnlyOutput(builds)` after the wait].
    process.stderr.write('Build finished\n');
    printJson([build]);
    process.exit(0);
  }
  process.stdout.write(`Build finished\n\n🍎 iOS app:\n${build.artifacts.applicationArchiveUrl}\n`);
  process.exit(0);
}

if (command === 'build') {
  if (process.env.STUB_EAS_BUILD_STDERR) {
    process.stderr.write(process.env.STUB_EAS_BUILD_STDERR + '\n');
  }
  const delayMs = Number(process.env.STUB_EAS_BUILD_DELAY_MS || 0);
  if (delayMs > 0) {
    process.stdout.write('Waiting for build to complete.\n');
    // A timer, so a SIGTERM ends the wait at once, as it ends a real `eas build`.
    deferred = true;
    setTimeout(finishBuild, delayMs);
  } else {
    finishBuild();
  }
}

if (command === 'build:list') {
  const exitCode = Number(process.env.STUB_EAS_BUILD_LIST_EXIT || 0);
  if (exitCode !== 0) {
    // The explanation goes to stdout and one summary line to stderr — the real CLI's own order
    // [observed — live against an unlinked project, 2026-08-26].
    process.stdout.write((process.env.STUB_EAS_BUILD_LIST_STDOUT || 'refused') + '\n');
    exitWith(process.stderr, '    Error: build:list command failed.', exitCode);
  }
  if (process.env.STUB_EAS_BUILD_LIST) {
    exitWith(process.stdout, process.env.STUB_EAS_BUILD_LIST, 0);
  }
  let builds = [];
  try {
    builds = JSON.parse(process.env.STUB_EAS_BUILDS || '[]');
  } catch {
    builds = [];
  }
  try {
    builds = [...JSON.parse(fs.readFileSync(path.join(cwd, BUILDS_NAME), 'utf8')), ...builds];
  } catch {
    // No build was made under this cwd.
  }
  const platform = valueOf('--platform');
  const status = valueOf('--status');
  const fingerprint = valueOf('--fingerprint-hash');
  const profile = valueOf('--build-profile') || valueOf('--profile');
  const limit = Number(valueOf('--limit') || builds.length || 0);
  const listed = builds.filter(
    (build) =>
      (!platform || same(build.platform, platform)) &&
      (!status || same(build.status, status)) &&
      (!fingerprint || build.fingerprintHash === fingerprint) &&
      (!profile || build.buildProfile === profile)
  );
  printJson(limit > 0 ? listed.slice(0, limit) : listed);
  process.exit(0);
}

// ---- Fingerprints and builds by id --------------------------------------------------------------

if (command === 'fingerprint:compare') {
  const exitCode = Number(process.env.STUB_EAS_COMPARE_EXIT || 0);
  if (exitCode !== 0) {
    exitWith(process.stderr, '    Error: fingerprint:compare command failed.', exitCode);
  }
  // `fingerprint1` is the build's, `fingerprint2` the working directory's; there is no diff.
  exitWith(
    process.stdout,
    process.env.STUB_EAS_COMPARE_JSON ||
      JSON.stringify({
        fingerprint1: { hash: 'stub-build-hash', sources: [] },
        fingerprint2: { hash: 'stub-build-hash', sources: [] },
      }),
    0
  );
}

if (command === 'build:view') {
  const exitCode = Number(process.env.STUB_EAS_BUILD_VIEW_EXIT || 0);
  if (exitCode !== 0) {
    exitWith(process.stderr, `    Error: Build with ID ${args[1]} does not exist.`, exitCode);
  }
  printJson({
    id: args[1],
    status: 'FINISHED',
    platform: process.env.STUB_EAS_BUILD_VIEW_PLATFORM || 'IOS',
    buildProfile: 'simulator',
    createdAt: '2026-08-19T17:37:12.674Z',
    logFileUrls: JSON.parse(process.env.STUB_EAS_BUILD_VIEW_LOG_FILES || '[]'),
  });
  process.exit(0);
}

// ---- EAS Simulator ------------------------------------------------------------------------------

/** The sessions this stub started under this cwd, newest first. */
function rememberedSessions() {
  try {
    return JSON.parse(
      fs.readFileSync(process.env.STUB_SIM_STORE || path.join(cwd, SESSIONS_NAME), 'utf8')
    );
  } catch {
    return [];
  }
}

function writeRememberedSessions(sessions) {
  fs.writeFileSync(
    process.env.STUB_SIM_STORE || path.join(cwd, SESSIONS_NAME),
    JSON.stringify(sessions)
  );
}

/** The session the environment describes, which `simulator:list` and `simulator:get` answer with. */
function stubSession() {
  return {
    id: process.env.STUB_SIM_ID || 'sess-e2e',
    name: 'e2e session',
    type: process.env.STUB_SIM_TYPE || 'agent-device',
    status: process.env.STUB_SIM_STATUS || 'IN_PROGRESS',
    platform: process.env.STUB_SIM_PLATFORM || 'IOS',
    createdAt: '2026-08-26T10:00:00.000Z',
  };
}

const DOTENV = path.join(cwd, '.env.eas-simulator');
/** `SIMULATOR_DOTENV_FILE_HEADER` (env.js 25). */
const DOTENV_HEADER =
  '# Do not commit this file.\n# Do not modify these values manually. They are managed by eas-cli.\n# It holds configuration only for the current simulator session.\n\n';
/** The agent-device keys `loadSimulatorEnvAsync` takes from the file together, or deletes (env.js 37-50). */
const SESSION_KEYS = [
  'EAS_SIMULATOR_SESSION_ID',
  'AGENT_DEVICE_DAEMON_BASE_URL',
  'AGENT_DEVICE_DAEMON_AUTH_TOKEN',
];

/** `writeSimulatorEnvAsync` (env.js 69-77). */
function writeSessionEnv(variables) {
  fs.writeFileSync(
    DOTENV,
    DOTENV_HEADER +
      Object.entries(variables)
        .map(([key, value]) => `${key}='${value}'`)
        .join('\n') +
      '\n'
  );
}

/** The dotenv's variables with dotenv quoting stripped, quoted or not; null without a file. */
function readSessionEnv() {
  let text;
  try {
    text = fs.readFileSync(DOTENV, 'utf8');
  } catch {
    return null;
  }
  const variables = {};
  for (const line of text.split('\n')) {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (match) variables[match[1]] = /^(['"`])(.*)\1$/.exec(match[2])?.[2] ?? match[2];
  }
  return variables;
}

/** `loadSimulatorEnvAsync` (env.js 29-68) over `env`: no file, or no id in it, keeps what is inherited. */
function loadSessionEnv(env) {
  const file = readSessionEnv() ?? {};
  if (file.EAS_SIMULATOR_SESSION_ID) {
    for (const key of SESSION_KEYS) {
      if (file[key] === undefined) delete env[key];
      else env[key] = file[key];
    }
  }
  for (const [key, value] of Object.entries(file)) env[key] ??= value;
  return env;
}

function sessionUrl(id) {
  return `https://expo.dev/accounts/e2e-user/projects/e2e/simulator-sessions/${id}`;
}

function rememberSession(id, status) {
  writeRememberedSessions([
    {
      id,
      name: valueOf('--name') ?? 'stub session',
      type: valueOf('--type') || 'agent-device',
      status,
      platform: (valueOf('--platform') || 'ios').toUpperCase(),
      createdAt: new Date().toISOString(),
      deviceRunSessionUrl: sessionUrl(id),
      // What the session was started with, so a test can read the app off the listing too.
      app: has('--expo-go')
        ? 'expo-go'
        : valueOf('--build-id')
          ? `build:${valueOf('--build-id')}`
          : null,
    },
    ...rememberedSessions(),
  ]);
}

if (command === 'simulator:availability') {
  const available = process.env.STUB_SIM_AVAILABLE !== 'false';
  printJson({
    available,
    accountName: process.env.STUB_EAS_USER || 'e2e-user',
    ...(available ? {} : { billingUrl: 'https://expo.dev/accounts/e2e-user/settings/billing' }),
  });
  process.exit(0);
}

if (command === 'simulator:list') {
  const exitCode = Number(process.env.STUB_SIM_GET_EXIT || 0);
  if (exitCode !== 0) {
    exitWith(process.stderr, process.env.STUB_SIM_STDERR || 'Session not found', exitCode);
  }
  const wanted = valuesOf('--status').map((status) => status.replace('-', '_'));
  const name = valueOf('--name')?.toLowerCase();
  const remembered = rememberedSessions();
  const sessions = [
    ...remembered,
    ...(process.env.STUB_SIM_SESSIONS === '0' ? [] : [stubSession()]),
  ];
  printJson({
    sessions: sessions.filter(
      (session) =>
        (!wanted.length || wanted.some((status) => same(session.status, status))) &&
        (!name || session.name?.toLowerCase().startsWith(name))
    ),
    pageInfo: { hasNextPage: false },
  });
  process.exit(0);
}

if (command === 'simulator:get') {
  const exitCode = Number(process.env.STUB_SIM_GET_EXIT || 0);
  if (exitCode !== 0) {
    exitWith(process.stderr, process.env.STUB_SIM_STDERR || 'Session not found', exitCode);
  }
  const session = stubSession();
  printJson({
    ...session,
    remoteConfig: {
      __typename: 'AgentDeviceRunSessionRemoteConfig',
      agentDeviceRemoteSessionUrl: 'https://stub-daemon.example',
      agentDeviceRemoteSessionToken: 'stub-token',
    },
  });
  process.exit(0);
}

if (command === 'simulator' || command === 'simulator:start') {
  const delayMs = Number(process.env.STUB_SIM_START_DELAY_MS || 0);
  if (delayMs > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);
  const exitCode = Number(process.env.STUB_SIM_START_EXIT || 0);
  const id = process.env.STUB_SIM_START_ID || 'sess-e2e-started';
  const json = has('--json');
  const rejectedFlag = process.env.STUB_SIM_START_REJECT_FLAG;
  if (rejectedFlag && has(rejectedFlag)) {
    process.stdout.write(`Nonexistent flag: ${rejectedFlag}\nSee more help with --help\n`);
    exitWith(process.stderr, '    Error: simulator command failed.', 1);
  }
  // Only the id-only write right after the create mutation is gated on `--json` (index.js 276).
  const saved = json ? '' : ', saved to .env.eas-simulator';
  if (exitCode !== 0) {
    // The session is created before the wait for readiness, so a start that fails still names the
    // id it billed [observed — expo-ci, 2026-09-06]. The real command then stops that session and
    // resets the dotenv, or leaves both when the stop does not work (index.js 673-690).
    const leftUp = Boolean(process.env.STUB_SIM_START_LEAVES_SESSION);
    if (leftUp) writeSessionEnv({ EAS_SIMULATOR_SESSION_ID: id });
    else if (!json) fs.writeFileSync(DOTENV, DOTENV_HEADER);
    rememberSession(id, leftUp ? 'IN_PROGRESS' : 'STOPPED');
    process.stderr.write(`Simulator session created (id: ${id}${saved})\n`);
    exitWith(
      process.stderr,
      process.env.STUB_SIM_START_STDERR ||
        `Timed out after 600s waiting for agent-device session to be ready.`,
      exitCode
    );
  }
  writeSessionEnv({
    AGENT_DEVICE_DAEMON_BASE_URL: 'https://stub-daemon.example',
    AGENT_DEVICE_DAEMON_AUTH_TOKEN: 'stub-token',
    EAS_SIMULATOR_SESSION_ID: id,
  });
  rememberSession(id, 'IN_PROGRESS');
  if (has('--open-url')) markAppOpened();
  process.stderr.write(`Simulator session created (id: ${id}${saved}) ${sessionUrl(id)}\n`);
  if (json) {
    printJson({
      id,
      name: valueOf('--name') ?? null,
      type: valueOf('--type') || 'agent-device',
      deviceRunSessionUrl: sessionUrl(id),
      remoteConfig: {
        __typename: 'AgentDeviceRunSessionRemoteConfig',
        agentDeviceRemoteSessionUrl: 'https://stub-daemon.example',
        agentDeviceRemoteSessionToken: 'stub-token',
      },
    });
  } else {
    process.stdout.write(
      `When you are done, stop the session with: eas simulator:stop --id ${id}\n`
    );
  }
  process.exit(0);
}

/** Say that an app was opened on the session: the stub `expo` lists its targets from then on. */
function markAppOpened() {
  fs.appendFileSync(path.join(cwd, 'stub-eas-app-opened'), 'open\n');
  fs.rmSync(path.join(cwd, 'stub-expo-target-unlisted'), { force: true });
}

/** Stop the session the argv or the dotenv names, the way `simulator:stop` does. */
function stopSession() {
  if (process.env.STUB_SIM_STOP_EXIT)
    exitWith(process.stderr, 'Stop refused', Number(process.env.STUB_SIM_STOP_EXIT));
  const id = valueOf('--id') || loadSessionEnv({ ...process.env }).EAS_SIMULATOR_SESSION_ID;
  writeRememberedSessions(
    rememberedSessions().map((session) =>
      session.id === id ? { ...session, status: 'STOPPED' } : session
    )
  );
  if (id && readSessionEnv()?.EAS_SIMULATOR_SESSION_ID === id) {
    fs.writeFileSync(DOTENV, DOTENV_HEADER);
  }
  exitWith(process.stdout, `Simulator session stopped${id ? ` (id: ${id})` : ''}`, 0);
}

if (command === 'simulator:stop') {
  const delayMs = Number(process.env.STUB_SIM_STOP_DELAY_MS || 0);
  if (delayMs > 0) {
    deferred = true;
    setTimeout(stopSession, delayMs);
  } else {
    stopSession();
  }
}

if (command === 'simulator:exec') {
  // Plain-JS copy of `unwrapGuardedExec` in src/device/cloudCommand.ts: a guarded argv has `-e` at
  // index 2.
  if (!controller && args[2] === '-e') {
    // Execute the real guard and its prepared target unchanged after loading the same connection
    // file as EAS. The npx stub routes agent-device to this file as __controller, after cmd.exe has
    // decoded the Windows shim arguments just as it would for the real package runner.
    const env = loadSessionEnv({ ...process.env });
    const result = require('node:child_process').spawnSync(args[1], args.slice(2), {
      env,
      stdio: 'inherit',
    });
    if (result.error) process.stderr.write(result.error.message + '\n');
    process.exit(result.status ?? 1);
  }
  if (
    process.env.STUB_SIM_OPEN_FAILS_AFTER_CLOSE &&
    args.includes('open') &&
    fs.readFileSync(path.join(cwd, LOG_NAME), 'utf8').includes('"close"')
  ) {
    exitWith(process.stderr, 'open failed', 1);
  }
  const exitCode = Number(process.env.STUB_SIM_EXEC_EXIT || 0);
  if (exitCode !== 0) {
    exitWith(
      process.stderr,
      process.env.STUB_SIM_STDERR || 'Remote daemon is unavailable',
      exitCode
    );
  }
  if (process.env.STUB_SIM_CONTROLLER_ERROR) {
    const error = JSON.parse(process.env.STUB_SIM_CONTROLLER_ERROR);
    if (!has('--json')) exitWith(process.stderr, `Error (${error.code}): ${error.message}`, 1);
    printJson({ success: false, error });
    process.exit(1);
  }
  const answer = (data) => {
    if (!has('--json')) exitWith(process.stdout, data.message, 0);
    printJson({ success: true, data });
    process.exit(0);
  };
  // What the real controller answers a `close`, verbatim, whatever id it is given [observed — live
  // session 01a03d80, 2026-08-26]. It is the reason `wasRunning` is null on this backend, so the
  // stub has to say it rather than something more convenient.
  if (has('close')) {
    fs.writeFileSync(path.join(cwd, 'stub-expo-target-unlisted'), '');
    answer({ session: 'default', message: 'Closed: default' });
  }
  if (has('snapshot') && has('--raw')) {
    answer({ nodes: JSON.parse(process.env.STUB_SIM_ELEMENTS || '[]'), truncated: false });
  }
  if (has('alert') && has('get')) {
    answer(
      process.env.STUB_SIM_ALERT
        ? JSON.parse(process.env.STUB_SIM_ALERT)
        : { kind: 'alertStatus', alert: null, status: 'none', message: 'No alert visible' }
    );
  }
  if (has('alert')) answer({ message: 'Accepted' });
  if (has('install-from-source') || has('install')) answer({ message: 'Installed' });
  if (has('open')) markAppOpened();
  answer({ message: `Opened: ${args[args.indexOf('open') + 1]}` });
}

if (!deferred) exitWith(process.stderr, 'stub eas: unhandled command ' + args.join(' '), 1);
