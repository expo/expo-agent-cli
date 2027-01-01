#!/usr/bin/env node
// Stub `expo` bin. It stands in for the real Expo CLI, so the e2e tests can assert the
// subprocess boundary of `@expo/agent-cli install` and `@expo/agent-cli start` without network or Metro.
//
// Behavior is controlled through environment variables set by the test:
// - STUB_EXPO_EXIT_CODE: exit code to return (default 0), to test exit code forwarding
// - STUB_EXPO_START_EXIT_CODE: the same for `start` only, so the calls before it still succeed
// - STUB_EXPO_DELAY_MS: milliseconds to stay alive before exiting (default 0), for `start`
// - STUB_EXPO_CATCHES_SIGNALS: exit 0 on SIGINT and SIGTERM, as the real CLI does
//   [observed - expo 58.1.5, `expo export`]
// - STUB_EXPO_BUILD_GATES: hold prebuild and run:* --no-bundler until the test creates
//   "prebuild" and "run" respectively in this directory.
// - STUB_EXPO_BUILD_DELAY_MS: how long `run:*` builds before it prints the install markers: then
//   `run:* --no-bundler` exits, and `run:*` with STUB_EXPO_LISTEN serves (default 0)
// - STUB_EXPO_BUILD_GATE: hold the build until this file exists (append .busy for the busy-port attempt)
// - STUB_EXPO_BUILD_ARTIFACT: the local .app or .apk path that a successful run installs
// - STUB_EXPO_LOG: file the invocation is appended to (default `<cwd>/stub-expo-invocations.jsonl`)
// - STUB_EXPO_DEV_SERVER_PORT: port to report as a `metro:instantiate` event, the way the real CLI
//   does. Unset means no port is reported, which is what the dev-server lock has to fall back from.
//   A `--port` on the command line wins over it, because a real dev server listens on the port it
//   was given.
// - STUB_EXPO_2G: path of the `2g` module. The port is reported through it to the parent's event
//   log, as `@expo/cli` 58 does; the fixture is copied out of the repo, so it cannot resolve `2g`.
// - STUB_EXPO_TUNNEL_HOST: host to print the way the real CLI prints a tunnelled dev server's
//   address — `Waiting on http://<host>` — and after a delay, because the real tunnel is
//   established *after* the bundler answers. That gap is the thing under test: a caller that reads
//   the log the moment the dev server is up finds the local address and no tunnel.
// - STUB_EXPO_STDERR: text to write to stderr before exiting, for the failures a wrapper reads out
//   of the real CLI's output (e.g. its non-interactive stop)
// - STUB_EXPO_STDOUT: text to write to stdout at the start, for the output of a build. A reader of
//   the log must not take it for this CLI's own lines.
// - STUB_EXPO_NO_PORT_REPORT: `start` and `run:*` report no port, even the one `--port` named, the
//   way a dev server that is still compiling has reported none yet, or a report the run cannot read.
// - STUB_EXPO_PORT_BUSY: a port number. `start` without `--port` stops the way the real CLI stops
//   on a busy port and exits 1; `start` *with* a `--port` succeeds. That is the shape the caller
//   under test has to get past on its own, and it cannot be produced by a stateless exit code.
//   `run:ios` / `run:android` without `--port` print what the real CLI prints with no terminal,
//   the unanswered question and `Skipping dev server`, then build and exit 0, serving nothing
//   [observed - live suite, 2026-10-05]. With `--port` naming that port they build, then stop with
//   `Port "<port>" became busy ...` and exit 1, as `ensurePortAvailabilityAsync` does.
// - STUB_EXPO_EADDRINUSE_PORT: a port number. `start` on that port fails the way Metro's own bind
//   fails when another process took the port after it was picked: `Error: listen EADDRINUSE` and
//   exit 1. Any other port serves [observed - two worktrees resolving the port at once, 2026-10-05].
// - STUB_EXPO_CHECK_JSON: the object `expo install --check` prints on stdout, written verbatim so a
//   multi-line value stays multi-line. Unset means the run printed no report at all, which is what
//   the real CLI does when it throws PACKAGE_NOT_FOUND before reaching its own reporting step.
//   The real CLI prints the *passing* report on one line and the *failing* one pretty-printed
//   [observed - `@expo/cli` src/install/checkPackages.ts, SDK 57], which is F130's whole shape: a
//   single-line double made the parse look correct on the only case it never had to read.
// - STUB_EXPO_TARGETS: with STUB_EXPO_LISTEN, the JSON array `GET /json/list` answers instead of
//   the empty one, for a run that needs an app attached to the dev server it started.
// - STUB_EXPO_TARGETS_DELAY_MS: with STUB_EXPO_TARGETS, list them only this long after the start.
// - STUB_EXPO_TARGETS_AFTER_EAS_OPEN: with STUB_EXPO_TARGETS, list them only once the stub `eas`
//   opened an app on a session (`stub-eas-app-opened` under the cwd), as an app attaches after its
//   open. Before that `GET /json/list` answers the empty list. `{opens}` in the list becomes how
//   many opens the stub `eas` saw, so a target id can change with each open, as a reload does.
// - STUB_EXPO_EMPTY_POLLS_AFTER_OPEN: with STUB_EXPO_TARGETS_AFTER_EAS_OPEN, after each open the
//   list stays empty for this many `GET /json/list` requests, whoever sends them, then shows the
//   targets. Only a reader that asks again after an empty answer sees the app.
// - STUB_EXPO_LIST_DELAY_MS: `GET /json/list` blocks the server this long before its answer, as a
//   Metro that transforms a first bundle does.
// - STUB_EXPO_RUN_LAUNCH_FAILS: `run:ios` / `run:android` print what the real CLI prints for a
//   build that compiled and installed the app, then fail at the *launch* the way F121's own run
//   did. Nothing else is affected, which is the point: `prebuild` in the same plan still exits 0.
// - STUB_EXPO_INSTALL_FAILS: `run:*` prints the same install lines, and the installer then fails, so
//   the app does not reach the device. The real CLI prints the lines before it installs.
// - STUB_EXPO_NO_EVENTS: send no `2g` event, as `@expo/cli` 57 does. For `run:*`, newer versions send
//   `run:device:selected` before the build and `run:install` after the installer returned.
// - STUB_EXPO_CONFIG_JSON: file whose contents `expo config` prints verbatim, for the config
//   commands. The real CLI prints one JSON object and nothing else there, so the stub prints the
//   payload last and skips its own finish line — the `stub_expo_start` line stays above it, which
//   is what makes this an honest test of the "last JSON line wins" parse.
// - STUB_EXPO_BUNDLE_DELAY_MS: with STUB_EXPO_LISTEN, the entry bundle is answered this many
//   milliseconds late, which is what a dev server that has never bundled does while it transforms
//   the dependency graph. The knob a test needs to prove that a first compile is not charged to
//   the window `smoke --timeout` bounds.
// - STUB_EXPO_BUNDLE_ERROR: a file path. With STUB_EXPO_LISTEN and while the file exists, the entry
//   bundle answers 500 with the JSON of the file, as Metro does for a bundle that does not compile
//   (`metro/src/lib/formatBundlingError.js`).
// - STUB_EXPO_WEB_PAGE: with STUB_EXPO_LISTEN, the HTML that `GET /` answers a browser
// - EXPO_NO_TYPESCRIPT_SETUP: `customize tsconfig.json` writes the two generated declaration files
//   and edits `.gitignore` and `tsconfig.json`, all in its own folder, as the real CLI does with
//   typed routes on. Without this variable the real CLI also installs an absent `@types/react`, and
//   the stub fails [observed - `@expo/cli` 58.1.27 and 59.0.6, 2026-12-31].
// - STUB_EXPO_NO_TYPES: the error that `customize` prints before it exits 0 with no file written,
//   as the real CLI does for a `ConfigError` [observed - the same versions].
// - STUB_EXPO_LISTEN: `start` (and `run:ios`/`run:android`, which serve too) binds the port it
//   reports, answers the manifest and the entry
//   bundle, answers `GET /json/list` with an empty
//   target list — the answer that makes a dev server *reachable* to this CLI — and `GET /status` with
//   `packager-status:running` and the project root header, the way a real dev server does once its
//   bundler has finished. Without it the stub reports a port nothing listens on, which is all most
//   tests need; with it, `--wait-ready` can be driven end to end without Metro.
// - STUB_EXPO_LISTEN_GATE: a file path. With STUB_EXPO_LISTEN, `start` binds its port only once
//   this file exists, the way Metro binds after its start-up work. The test decides the moment, so
//   a test that holds the port meanwhile never races the bind.
// - STUB_EXPO_DIE_AFTER_STATUS_MS: with STUB_EXPO_LISTEN, `start` exits 1 this many milliseconds
//   after it has answered the **first** `GET /status`, printing the macOS Automation refusal the
//   real CLI dies of. That ordering is F140's whole shape and the reason it is keyed on the request
//   rather than on the clock [observed — 2026-08-28, `friction/run9`: `/status` answered at ~450ms
//   and the process was gone at ~700ms]. The first request is the run's own check of the reported
//   port, so the death can land before the run's lock says `serving`, or after it.
'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const args = process.argv.slice(2);
const cwd = process.cwd();
const logPath = process.env.STUB_EXPO_LOG || path.join(cwd, 'stub-expo-invocations.jsonl');
const exitCode = Number(
  (args[0] === 'start' && process.env.STUB_EXPO_START_EXIT_CODE) ||
    process.env.STUB_EXPO_EXIT_CODE ||
    0
);
const delayMs = Number(process.env.STUB_EXPO_DELAY_MS || 0);
const devServerPort = process.env.STUB_EXPO_DEV_SERVER_PORT
  ? Number(process.env.STUB_EXPO_DEV_SERVER_PORT)
  : null;

if (process.env.STUB_EXPO_CATCHES_SIGNALS) {
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(0));
}

// `browser` tells whether Expo CLI would open the user's browser (`none` opens nothing).
// `ci` and `isTTY` are recorded because the wrapper's needs-human protocol is *about* them:
// a captured step is told `CI=1`, the dev-server step deliberately is not, and both rely on
// stdout never being a TTY (llp/0010 §Needs-human protocol, layer 2).
fs.appendFileSync(
  logPath,
  JSON.stringify({
    args,
    cwd,
    ci: process.env.CI ?? null,
    browser: process.env.BROWSER ?? null,
    isTTY: Boolean(process.stdout.isTTY),
    pid: process.pid,
  }) + '\n'
);

function emit(event) {
  process.stdout.write(JSON.stringify({ timestamp: Date.now(), ...event }) + '\n');
}

/** `2g`, loaded on the first event sent through it; null until then. */
let twoG = null;

/**
 * Send one event through `2g`, as `@expo/cli` 58 does.
 *
 * `2g` is loaded only here: an `installEventLogger()` on every invocation would add a `root:init` to
 * runs that report nothing.
 */
function sendEvent(category, name, fields) {
  if (process.env.STUB_EXPO_NO_EVENTS) return;
  if (!twoG) {
    twoG = require(process.env.STUB_EXPO_2G);
    twoG.installEventLogger();
  }
  twoG.events(category)(name, fields);
}

function reportPort(port) {
  sendEvent('metro', 'instantiate', { port });
}

const isRun = args[0] === 'run:ios' || args[0] === 'run:android';

function runEvent(name, fields) {
  sendEvent('run', name, { platform: args[0].slice('run:'.length), ...fields });
}

/** The lines and the event of an install, in the order of the real CLI. */
function installApp(binary) {
  const device = args[0] === 'run:ios' ? 'iPhone 17 Pro' : 'tuft-pixel';
  process.stdout.write(
    [
      args[0] === 'run:ios' ? '\u203a Build Succeeded' : 'BUILD SUCCESSFUL in 4m 11s',
      ...(binary ? [`\u203a Installing ${binary}`] : []),
      `\u203a Installing on ${device}`,
    ].join('\n') + '\n'
  );
  if (process.env.STUB_EXPO_INSTALL_FAILS) {
    process.stderr.write('Error: xcrun simctl install exited with non-zero code: 1\n');
    exitAfterFlush(1);
    return false;
  }
  runEvent('install', { appId: 'com.example.stub' });
  process.stdout.write(
    args[0] === 'run:ios'
      ? `\u203a Opening on ${device} (com.example.stub)\n`
      : `\u203a Opening com.example.stub/.MainActivity on ${device}\n`
  );
  return true;
}

/** Exit once `2g` has written its buffered events; a bare `process.exit` drops them. */
function exitAfterFlush(code) {
  if (!twoG) {
    process.exit(code);
  }
  const exit = () => process.exit(code);
  // A flush that fails (the parent's socket is gone) must not keep this process alive.
  twoG.flushEventLogger().then(exit, exit);
}

// `expo install --check` answers on stdout with one JSON object and exits, or throws before it
// prints one — the two shapes `@expo/agent-cli install --check` has to tell apart (F29). Nothing is
// emitted here, so that "no report" really is no JSON on stdout.
if (args[0] === 'install' && args.includes('--check')) {
  if (process.env.STUB_EXPO_CHECK_JSON) {
    process.stdout.write(process.env.STUB_EXPO_CHECK_JSON.trim() + '\n');
  }
  if (process.env.STUB_EXPO_STDERR) {
    process.stderr.write(process.env.STUB_EXPO_STDERR + '\n');
  }
  process.exit(exitCode);
}

emit({ type: 'stub_expo_start', command: args[0] ?? null, args });

// A bare `expo install` runs the package manager, which moves each installed package to the
// version that package.json asks for [observed - npm, SDK 58].
if (args[0] === 'install' && args.length === 1 && exitCode === 0) {
  const manifest = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8'));
  const ranges = { ...manifest.devDependencies, ...manifest.dependencies };
  for (const [name, range] of Object.entries(ranges)) {
    const file = path.join(cwd, 'node_modules', name, 'package.json');
    if (/^[~^]?\d+\.\d+\.\d+$/.test(range) && fs.existsSync(file)) {
      const installed = JSON.parse(fs.readFileSync(file, 'utf8'));
      const version = range.replace(/^[~^]/, '');
      fs.writeFileSync(file, JSON.stringify({ ...installed, version }));
    }
  }
}

if (args[0] === 'customize' && args[1] === 'tsconfig.json' && exitCode === 0) {
  if (!process.env.EXPO_NO_TYPESCRIPT_SETUP) {
    process.stderr.write('stub expo: the real CLI would install @types/react\n');
    process.exit(1);
  }
  if (process.env.STUB_EXPO_NO_TYPES) {
    process.stderr.write(process.env.STUB_EXPO_NO_TYPES + '\n');
    process.exit(0);
  }
  const { expo } = JSON.parse(fs.readFileSync(path.join(cwd, 'app.json'), 'utf8'));
  if (expo.experiments?.typedRoutes) {
    // Joined, so an absolute root is not a folder of the project: the real CLI refuses it.
    const routes = fs.readdirSync(path.join(cwd, expo.extra?.router?.root ?? 'src/app')).join(' ');
    fs.mkdirSync(path.join(cwd, '.expo', 'types'), { recursive: true });
    fs.writeFileSync(path.join(cwd, '.expo', 'types', 'router.d.ts'), `// ${routes}`);
    fs.writeFileSync(path.join(cwd, 'expo-env.d.ts'), '/// <reference types="expo/types" />');
    // The real CLI edits these two when they have no entry for the types.
    fs.appendFileSync(path.join(cwd, '.gitignore'), '\nexpo-env.d.ts\n');
    fs.appendFileSync(path.join(cwd, 'tsconfig.json'), '\n');
  }
}

// `expo config --json` answers on stdout and exits; nothing is started and nothing is written.
if (args[0] === 'config') {
  const payloadPath = process.env.STUB_EXPO_CONFIG_JSON;
  if (payloadPath) {
    process.stdout.write(fs.readFileSync(payloadPath, 'utf8').trim() + '\n');
  } else if (!args.includes('--type')) {
    // The real CLI gives the static config to a function in `app.config.js`.
    const app = JSON.parse(fs.readFileSync(path.join(cwd, 'app.json'), 'utf8'));
    const config = app.expo ?? app;
    const dynamicPath = path.join(cwd, 'app.config.js');
    const dynamic = fs.existsSync(dynamicPath) ? require(dynamicPath) : config;
    process.stdout.write(
      JSON.stringify(typeof dynamic === 'function' ? dynamic({ config }) : dynamic) + '\n'
    );
  }
  // A config that cannot be evaluated throws, and a thrown Node error writes its message *first*
  // and its frames after it - which is the order F133 was about. The stub can produce that shape.
  if (process.env.STUB_EXPO_STDERR) {
    process.stderr.write(process.env.STUB_EXPO_STDERR + '\n');
  }
  process.exit(exitCode);
}

// The real CLI exits 0 on both signals, in each command, also in the middle of a build.
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    emit({ type: 'stub_expo_signal', signal });
    exitAfterFlush(0);
  });
}

if (isRun) {
  const device = args.includes('--device') ? args[args.indexOf('--device') + 1] : 'stub-device';
  runEvent('device:selected', { id: device, name: device });
}

// `expo run:*` is one subprocess that builds, installs *and* serves, so its failure says nothing
// about which of the three got as far as it did. This is the shape F121 is about: the compiler
// finished, the app is on the device, and the launch is what stopped [observed — wave 29,
// `evidence/07-dev-build-ios-2.log`].
if (isRun && (process.env.STUB_EXPO_RUN_LAUNCH_FAILS || process.env.STUB_EXPO_INSTALL_FAILS)) {
  if (installApp(`/tmp/build/app.${args[0] === 'run:ios' ? 'app' : 'apk'}`)) {
    process.stderr.write('Error: could not open the app\n');
    exitAfterFlush(1);
  }
  return;
}

if (process.env.STUB_EXPO_STDOUT) {
  process.stdout.write(process.env.STUB_EXPO_STDOUT + '\n');
}

function afterBuild(finish, busy = false) {
  const gate = process.env.STUB_EXPO_BUILD_GATE;
  setTimeout(
    function checkGate() {
      if (gate && !fs.existsSync(busy ? gate + '.busy' : gate)) {
        if (process.uptime() > 120) process.exit(1);
        setTimeout(checkGate, 50);
        return;
      }
      finish();
    },
    Number(process.env.STUB_EXPO_BUILD_DELAY_MS || 0)
  );
}

// `expo run:* --no-bundler` builds, installs and launches the app, then exits: it starts no dev
// server, so it does not stay alive for STUB_EXPO_DELAY_MS the way `start` does. A failed build
// (STUB_EXPO_EXIT_CODE) installs nothing.
if (isRun && args.includes('--no-bundler')) {
  afterBuild(() => {
    if (process.env.STUB_EXPO_TTY_FAIL) {
      const tty = [process.stdin, process.stdout, process.stderr].map((stream) => !!stream.isTTY);
      process.stdout.write('native terminal: ' + tty.join(',') + '\n');
      return exitAfterFlush(1);
    }
    if (exitCode !== 0) return exit();
    installApp(process.env.STUB_EXPO_BUILD_ARTIFACT);
    exit();
  });
  // This invocation ends with that timer: nothing below may serve or exit first.
  return;
}

const askedRunPort = args.includes('--port') ? args[args.indexOf('--port') + 1] : null;
// With an explicit `--port` the real CLI asks nothing: it builds, then finds the port taken
// (`ensurePortAvailabilityAsync`) and exits 1.
if (isRun && process.env.STUB_EXPO_PORT_BUSY && askedRunPort === process.env.STUB_EXPO_PORT_BUSY) {
  // The port check comes after the build, so a busy port costs the build time first.
  afterBuild(() => {
    process.stdout.write(
      (args[0] === 'run:ios' ? '\u203a Build Succeeded' : 'BUILD SUCCESSFUL in 4m 11s') + '\n'
    );
    process.stderr.write(
      `CommandError: Port "${askedRunPort}" became busy running another process while the app was compiling. Re-run command to use a new port.\n`
    );
    exitAfterFlush(1);
  }, true);
  // This invocation ends with that timer: nothing below may serve or exit first.
  return;
}

if (isRun && process.env.STUB_EXPO_PORT_BUSY && askedRunPort == null) {
  const busy = Number(process.env.STUB_EXPO_PORT_BUSY);
  process.stdout.write(
    [
      `\u203a Port ${busy} is being used by another process`,
      "Input is required, but 'npx expo' is in non-interactive mode.",
      `\u203a Use port ${busy + 1} instead?`,
      '\u203a Skipping dev server',
    ].join('\n') + '\n'
  );
  installApp();
  process.stdout.write(
    `\u203a Opening exp+stub://expo-development-client/?url=http%3A%2F%2F127.0.0.1%3A${busy}\n`
  );
  exitAfterFlush(0);
  return;
}

// `expo run:*` builds, installs and serves in one subprocess. With STUB_EXPO_LISTEN it plays the
// serving half too: the install first, then the same dev server the `start` path binds. This is the shape the F140 grace-window e2e needs: a run step
// whose launch dies *after* the bundler has answered.
if (isRun && process.env.STUB_EXPO_LISTEN) {
  afterBuild(serveAfterRunBuild);
} else if (isRun && exitCode === 0) {
  installApp();
}

function serveAfterRunBuild() {
  installApp();
  // The port `--port` named, as the real CLI serves on it.
  const listeningPort = askedRunPort != null ? Number(askedRunPort) : (devServerPort ?? 8081);
  if (!process.env.STUB_EXPO_NO_PORT_REPORT) reportPort(listeningPort);
  emit({ type: 'stub_expo_dev_server_ready', url: `http://localhost:${listeningPort}` });
  listen(listeningPort);
}

// The busy-port stop, which is recoverable rather than a question for a person: the CLI refuses
// until it is given a port, and the wrapper's job is to pick one and run again.
if (args[0] === 'start' && process.env.STUB_EXPO_PORT_BUSY) {
  const busy = process.env.STUB_EXPO_PORT_BUSY;
  const asked = args.includes('--port') ? args[args.indexOf('--port') + 1] : null;
  // Free unless it is *the* busy port: a wrapper that picked another one gets a dev server.
  if (asked != null && asked !== busy) {
    // Fall through to the ordinary `start` path below.
  } else {
    process.stderr.write(
      `Port ${busy} is running node in another window\n` +
        "Input is required, but 'npx expo' is in non-interactive mode.\n" +
        `Required input:\n> Use port ${Number(busy) + 1} instead?\n`
    );
    process.exit(1);
  }
}

if (args[0] === 'start' && process.env.STUB_EXPO_EADDRINUSE_PORT) {
  const taken = process.env.STUB_EXPO_EADDRINUSE_PORT;
  const asked = args.includes('--port') ? args[args.indexOf('--port') + 1] : null;
  if ((asked ?? String(devServerPort ?? 8081)) === taken) {
    process.stdout.write('Starting project at ' + cwd + '\n');
    process.stderr.write(
      `Error: listen EADDRINUSE: address already in use :::${taken}\n` +
        '    at Server.setupListenHandle [as _listen2] (node:net:1940:16)\n' +
        '    at listenInCluster (node:net:1997:12)\n'
    );
    process.exit(1);
  }
}

if (args[0] === 'start') {
  // A dev server listens on the port it was given. The real CLI reports *that* port in its
  // `metro:instantiate` event, so a stub that reported the env var instead would describe a
  // dev server on a port it was never asked for — which is exactly the fact the caller under
  // test reads back out of the lock (F48-4).
  // The last one wins, also after `--` [observed - `@expo/cli` 58.1.27].
  const askedPort = args.includes('--port') ? Number(args[args.lastIndexOf('--port') + 1]) : null;
  const listeningPort = Number.isInteger(askedPort) ? askedPort : devServerPort;
  if (listeningPort != null && !process.env.STUB_EXPO_NO_PORT_REPORT) {
    reportPort(listeningPort);
  }
  emit({
    type: 'stub_expo_dev_server_ready',
    url: `http://localhost:${listeningPort ?? 8081}`,
  });
  // The real CLI prints this once the server is up, and for a tunnelled run the URL is the tunnel
  // origin rather than the listen address (`BundlerDevServer.getDevServerUrl`). Delayed on purpose:
  // see STUB_EXPO_TUNNEL_HOST above.
  if (process.env.STUB_EXPO_TUNNEL_HOST) {
    setTimeout(
      () => {
        tunnelUp = true;
        process.stdout.write(`Waiting on http://${process.env.STUB_EXPO_TUNNEL_HOST}\n`);
      },
      Number(process.env.STUB_EXPO_TUNNEL_DELAY_MS || 300)
    );
  }
  if (process.env.STUB_EXPO_LISTEN && process.env.STUB_EXPO_LISTEN_GATE) {
    const gate = setInterval(() => {
      if (fs.existsSync(process.env.STUB_EXPO_LISTEN_GATE)) {
        clearInterval(gate);
        listen(listeningPort ?? 8081);
      }
    }, 50);
    gate.unref();
  } else if (process.env.STUB_EXPO_LISTEN) {
    listen(listeningPort ?? 8081);
  }
}

/** Whether the death timer has already been armed, so a second probe does not arm a second one. */
let dying = false;
/** Whether the stub tunnel has "come up" (STUB_EXPO_TUNNEL_HOST, after its delay). */
let tunnelUp = false;

/**
 * Answer `GET /status` the way a dev server whose bundler has finished does, and — when the test
 * asks for it — die shortly after the first one has been answered.
 *
 * The death is an uncaught failure rather than a clean exit, because that is what `expo start --ios`
 * does when macOS refuses it Automation permission: the rejection of an un-awaited
 * `activateWindowAsync` reaches `process.on('uncaughtException')` and takes the whole dev server
 * with it, long after the port was bound.
 */
function listen(port) {
  let opensSeen = 0;
  let emptyAnswers = 0;
  const server = http.createServer((request, response) => {
    const route = (request.url || '').split('?')[0];
    // The inspector proxy's target list, which is how every command in this CLI decides a dev
    // server is *reachable* rather than merely listening (`src/runtime/devServer.ts`). Empty,
    // which is what a real dev server with no app attached answers, and enough to make a detached
    // stub a dev server other commands can find.
    if (route === '/json/list') {
      const listDelayMs = Number(process.env.STUB_EXPO_LIST_DELAY_MS || 0);
      if (listDelayMs > 0)
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, listDelayMs);
      response.writeHead(200, { 'Content-Type': 'application/json' });
      const openedFile = path.join(cwd, 'stub-eas-app-opened');
      const opens = fs.existsSync(openedFile)
        ? fs.readFileSync(openedFile, 'utf8').split('\n').filter(Boolean).length
        : 0;
      if (opens !== opensSeen) {
        opensSeen = opens;
        emptyAnswers = 0;
      }
      const emptyNeeded = Number(process.env.STUB_EXPO_EMPTY_POLLS_AFTER_OPEN || 0);
      let opened = !process.env.STUB_EXPO_TARGETS_AFTER_EAS_OPEN || opens > 0;
      if (process.uptime() * 1000 < Number(process.env.STUB_EXPO_TARGETS_DELAY_MS || 0))
        opened = false;
      if (opened && opens > 0 && emptyAnswers < emptyNeeded) {
        emptyAnswers += 1;
        opened = false;
      }
      const targets = (process.env.STUB_EXPO_TARGETS || '[]').replaceAll('{opens}', String(opens));
      const unlisted = process.env.STUB_EXPO_UNLIST_TARGET_ID;
      const listed =
        unlisted && fs.existsSync(path.join(cwd, 'stub-expo-target-unlisted'))
          ? JSON.stringify(JSON.parse(targets).filter(({ id }) => id !== unlisted))
          : targets;
      response.end(opened ? listed : '[]');
      return;
    }
    // The Expo Updates manifest, which is the only thing that knows this project's entry bundle
    // URL (`src/runtime/bundleCheck.ts` reads `launchAsset.url` from it).
    if (route === '/' && request.headers['expo-platform']) {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(
        JSON.stringify({
          id: 'stub-manifest',
          runtimeVersion: 'exposdk:57.0.0',
          launchAsset: {
            key: 'bundle',
            contentType: 'application/javascript',
            // The origin a device uses: the tunnel's once it is up, this machine's until then —
            // which is what `getDevServerUrl()` answers in the real manifest, and what
            // `src/dev/advertisedUrl.ts` reads to learn a tunnel host a log never printed.
            url:
              (tunnelUp
                ? 'https://' + process.env.STUB_EXPO_TUNNEL_HOST
                : 'http://127.0.0.1:' + port) +
              '/index.bundle?platform=' +
              request.headers['expo-platform'] +
              '&dev=true',
          },
        })
      );
      return;
    }
    // The entry bundle, after STUB_EXPO_BUNDLE_DELAY_MS. The delay is the whole point: a dev
    // server that has never bundled transforms the dependency graph before it answers this, and
    // that first compile is what `smoke` must not charge to the window meant for reading the app.
    if (route === '/index.bundle') {
      setTimeout(
        () => {
          const errorFile = process.env.STUB_EXPO_BUNDLE_ERROR;
          const bundleError =
            errorFile && fs.existsSync(errorFile) ? fs.readFileSync(errorFile, 'utf8') : null;
          response.writeHead(bundleError ? 500 : 200, {
            'Content-Type': bundleError ? 'application/json' : 'application/javascript',
          });
          const body = bundleError || 'var __BUNDLE_START_TIME__=0;';
          response.end(request.method === 'HEAD' ? '' : body);
        },
        Number(process.env.STUB_EXPO_BUNDLE_DELAY_MS || 0)
      ).unref();
      return;
    }
    if (route === '/' && process.env.STUB_EXPO_WEB_PAGE) {
      response.writeHead(200, { 'Content-Type': 'text/html' });
      response.end(process.env.STUB_EXPO_WEB_PAGE);
      return;
    }
    if (route !== '/status') {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, {
      'Content-Type': 'text/plain',
      // `encodeURI`, not `encodeURIComponent`: a real dev server leaves the separators alone, and
      // the reader decodes with `decodeURI`, which does not turn `%2F` back into `/`. Encoding the
      // whole path made this header unreadable and every project root read as another project's.
      'X-React-Native-Project-Root': encodeURI(cwd),
    });
    response.end('packager-status:running');
    const dieAfterMs = Number(process.env.STUB_EXPO_DIE_AFTER_STATUS_MS || 0);
    if (dieAfterMs > 0 && !dying) {
      dying = true;
      setTimeout(() => {
        process.stderr.write(
          'Error: osascript -e tell app "System Events" to count processes whose name is ' +
            '"Simulator" or name is "DeviceHub" exited with non-zero code: 1\n'
        );
        process.exit(1);
      }, dieAfterMs).unref();
    }
  });
  server.listen(port, '127.0.0.1');
  // Unreferenced: `STUB_EXPO_DELAY_MS` decides how long this stub lives, exactly as it does without
  // a listener, so a bound port never turns a short-lived stub into one the test has to signal.
  server.unref();
}

function exit() {
  const gates = process.env.STUB_EXPO_BUILD_GATES;
  if (gates && (args[0] === 'prebuild' || args.includes('--no-bundler'))) {
    const release = path.join(gates, args[0] === 'prebuild' ? 'prebuild' : 'run');
    if (!fs.existsSync(release)) {
      // Bound the wait even if the test runner itself exits.
      if (process.uptime() > 60) process.exit(1);
      setTimeout(exit, 50);
      return;
    }
  }
  emit({ type: 'stub_expo_finish', exitCode });
  if (process.env.STUB_EXPO_STDERR) {
    process.stderr.write(process.env.STUB_EXPO_STDERR + '\n');
  }
  if (exitCode !== 0) {
    process.stderr.write(`stub expo exited with code ${exitCode}\n`);
  }
  exitAfterFlush(exitCode);
}

// A listening server's lifetime must not delay the prebuild that precedes it.
const skipDelay =
  args[0] === 'prebuild' && (process.env.STUB_EXPO_BUILD_GATES || process.env.STUB_EXPO_LISTEN);
if (delayMs > 0 && !skipDelay) {
  setTimeout(exit, delayMs);
} else {
  exit();
}
