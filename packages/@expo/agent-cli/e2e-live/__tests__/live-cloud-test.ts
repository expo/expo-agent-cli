// @ref llp/0022-live-tier.plan.md §live-cloud
//
// The cloud-simulator half of the live tier. Runs against a real EAS Simulator session on the
// expo-ci CI account. There is no macOS gate — the device is remote — so it also runs on a Linux CI
// runner: the `agent-cli-cloud-e2e` EAS workflow runs it for both platforms and both modes, one
// billed session per job, over the dev server's own tunnel.
//
// Every expectation in this file comes from wave 19's live run rather than from the type definitions:
// `wave19-live/` holds the JSON each assertion below was written against, and the sequence it proved is
// the sequence `beforeAll` performs. Four facts decide the whole shape of this suite — the first three
// from that run, the fourth from this suite's own first live run:
//
//  1. **The dev server needs a public origin, and since 2026-09-05 the tunnel is how it gets one.**
//     `exp://127.0.0.1:<port>` names the loopback of the machine that opens it, and that machine is in
//     a datacenter. `--tunnel` is the documented answer and its **v1 does not work**: `@expo/ngrok`
//     logs `Tunnel URL not found … falling back to LAN URL` twelve times and then exits 1 on
//     `TypeError: Cannot read properties of undefined (reading 'body')` [observed — wave19-live,
//     `01-dev-tunnel.err`]. Its v2 does: under `EXPO_UNSTABLE_TUNNEL_V2=1`, `expo start --tunnel` uses
//     `@expo/ws-tunnel` on the Expo account — no ngrok anywhere — and advertises an `….on.expo.app`
//     origin that serves `packager-status:running` to the world [verified live — 2026-09-05, through
//     this CLI's own `dev --tunnel`]. So the suite's default is the server's own tunnel, which also
//     makes the tunnel part of the tested surface instead of harness plumbing. The proxy path is kept
//     as the `AGENT_CLI_LIVE_PUBLIC_ORIGIN` hatch — a reverse proxy the caller already has, advertised
//     via `EXPO_PACKAGER_PROXY_URL` — because the v2 flag is `UNSTABLE`-prefixed and a suite with one
//     way to reach the world stops running the day that way changes. Wave 19 taught `advertisedUrl` to
//     read the origin out of the manifest rather than the log, which is what makes both modes one code
//     path: a proxied run prints `Waiting on http://localhost:<port>` and puts the real origin only in
//     `launchAsset.url`, and a tunnel run is read the same way.
//  2. **A bare cloud session has no app on it.** A session started without `--expo-go` comes up with
//     nothing installed, `apps --platform ios` lists only the controller's own test runner, and every
//     `open` of an `exp://` URL fails with `LSApplicationWorkspaceErrorDomain error 115` [observed —
//     wave19-live, `08-open-plain.json`]. The command is `eas simulator … --expo-go`, and it is
//     `eas simulator` rather than `eas simulator:start` — that is the name in the CLI's own manifest
//     and the one that carries the flag.
//  3. **A cloud reload is a relaunch, proved on the dev server.** Wave 19: `method: "device"`,
//     `verifiedBy: "dev-server-bundle"`, and `commandSocketClients` reported beside `appsConnected`
//     because the two disagree exactly here — an app bundling over a proxy is in the debugger list and
//     holds **zero** clients on the command socket, so a broadcast reaches nobody. The `dev-server`
//     attempt is therefore *not tried* on a cloud session, with a reason that says so.
//  4. **A session started bare has an app that has never launched, and that is not the same thing as
//     a session with an app on it.** `--expo-go` installs and launches Expo Go; nothing has opened
//     the *project* in it. The first `exp://` URL then goes to the **system**, which asks
//     "Open in 'Expo Go'?" — and nobody is there [S10; and this suite's own first run,
//     2026-08-27: `navigate --cloud` exit 22 after 60.9 s, then two 180 s reloads with zero bundles
//     served]. So the session is started with `--open-url`, which is the runner opening the URL in
//     the app it just launched. Wave 19's working session was in exactly that state before any
//     @expo/agent-cli command touched it.
//
// **S11 is amended, and this is where it was amended.** It said a cloud simulator registers zero CDP
// targets over both origins, so `navigate --cloud` could assert the link was opened and nothing more.
// With the session started on the project (fact 4) the app registers a debugger target *and* a
// command-socket client, and `navigate --cloud` confirmed the attach in 206 ms [observed —
// 2026-08-27]. S11 was a session whose app had never loaded. So `attached` is still not *required* —
// a cold first bundle over a proxy can outlive the wait, and 22 with `attached: false` stays honest —
// but the run that does not attach now has to have looked at the screen for the dialog (S10), which is
// what the branch below asserts.
//
// The wall that is left is narrower and upstream: the `/message` reload broadcast does not reload Expo
// Go on a cloud simulator over a proxied origin, and it takes the app's command-socket client with it.
// `runtime:eval` and `runtime:errors` take no `--eas`. The binding of the worktree sends them to the
// session.
// What this suite pins is that the CLI reaches the rung that works and is honest about what it saw.
//
// Cost: an EAS Simulator session bills from start to stop. Hence two opt-ins — `test:live:cloud` and
// `AGENT_CLI_LIVE_CLOUD=1` — one session started in `beforeAll`, reused by every test, and stopped in
// `afterAll` whatever happened.

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { cloudExecArgs, cloudExecCommand } from '../../src/device/cloudSimulator';
import { acquireCloudBindingAsync } from '../../src/deviceBinding/cloud';
import { logMarkExpression } from '../../src/runtime/androidTwins';
import {
  connectMessageSocketAsync,
  peersChanged,
  type MessageSocketPeers,
} from '../../src/runtime/messageSocket';
import { startCloudSessionAsync } from '../cloudSession';

import {
  allOf,
  builtBinGate,
  cloudOptInGate,
  describeLive,
  EAS_EXAMPLE_APP,
  networkGate,
  packageRunnerGate,
  easCiGate,
  writeLivecheckLink,
} from '../prereq';
import {
  LiveRun,
  execAsync,
  expectExit,
  findFreePortAsync,
  fixturesDir,
  parseJson,
  runLiveEasAsync,
  waitForAsync,
} from '../utils';

const easCi = easCiGate();
const gate = allOf(
  builtBinGate(),
  cloudOptInGate(),
  easCi.gate,
  packageRunnerGate(),
  networkGate()
);

/**
 * How long a cloud step gets.
 *
 * Wave 19's successful reload reported `waitedMs: 89913`, and a later one `15179` — two runs of the
 * same command an order of magnitude apart, which is what a datacenter round trip plus a cold Expo Go
 * plus a bundle over a proxy costs. So the bound is generous and the command is given a matching
 * `--timeout`; nothing here asserts how long anything took.
 */
const BOUND_MS = 300_000;

/**
 * How long the session start alone gets.
 *
 * Creating the session is fast; what varies is the wait for the agent-device to become **ready** —
 * the same command's create→ready span was 3.3 minutes at one point on 2026-09-06 and past five at
 * another, on an account with nothing else running. Under {@link BOUND_MS} that variance became a
 * suite failure with a killed `eas simulator` and a session the `catch` had to stop. The device
 * boot is EAS's to pace (Android support is declared in-development by the CLI itself), so the
 * start gets double the bound rather than an assertion about how long a datacenter takes.
 */
const SESSION_START_MS = 600_000;

/** What `--timeout` is set to on a cloud reload, spelled the way that option parses. */
const RELOAD_TIMEOUT = '180s';

/** Allow a slow cloud reconnect without changing the automatic reload path under test. */
const APP_SETTLE_TIMEOUT_MS = 300_000;

/**
 * Which platform the cloud session runs on. A session has one platform (llp/0022 §Limits), so the
 * suite is run once per platform — the EAS workflow sets `AGENT_CLI_LIVE_CLOUD_PLATFORM=android` for
 * the second pass. Everything platform-specific reads this; the mismatch test uses {@link OTHER_PLATFORM}.
 */
const CLOUD_PLATFORM = process.env.AGENT_CLI_LIVE_CLOUD_PLATFORM === 'android' ? 'android' : 'ios';
const OTHER_PLATFORM = CLOUD_PLATFORM === 'ios' ? 'android' : 'ios';

/**
 * What the cloud session runs. `expo-go` (the default) scaffolds a fresh app and starts the session
 * with `--expo-go`. `dev-build` reads the committed `apps/eas-example` in place — already linked to the
 * CI project, with an installed dev client — and starts the session on a real build via `--build-id`.
 * The build id is `AGENT_CLI_LIVE_CLOUD_BUILD_ID`, or the newest finished development build for the
 * platform.
 */
const CLOUD_MODE = process.env.AGENT_CLI_LIVE_CLOUD_MODE === 'dev-build' ? 'dev-build' : 'expo-go';

/**
 * A public origin the caller already has, which switches the suite to proxy mode (fact 1's hatch).
 * Empty means the default: the dev server's own tunnel, v2.
 */
const PROXY_ORIGIN = (process.env.AGENT_CLI_LIVE_PUBLIC_ORIGIN ?? '').replace(/\/+$/, '');
const CLOUD_BUILD_ID = process.env.AGENT_CLI_LIVE_CLOUD_BUILD_ID ?? '';
/** The dev-build app's URL scheme, declared in `apps/eas-example/app.json`. */
const EAS_EXAMPLE_SCHEME = 'easexample';
/** The Android app id, declared in the same file. */
const EAS_EXAMPLE_PACKAGE = 'dev.expo.easexample';
const onAndroidDevBuild = CLOUD_MODE === 'dev-build' && CLOUD_PLATFORM === 'android' ? it : it.skip;
const onDevBuild = CLOUD_MODE === 'dev-build' ? it : it.skip;

/** A route that the app does not start on: the lab screen of the scaffold, or one of the example. */
const SECOND_ROUTE = CLOUD_MODE === 'dev-build' ? '/explore' : '/lab';
/**
 * Expo Go for iOS runs the project and never attaches: the bundle URL is `http` with no port, and
 * React Native then opens the debugger socket to port 8081 of the tunnel host. So a command there can
 * send a route, and cannot read the screen.
 */
const NEVER_ATTACHES = CLOUD_MODE === 'expo-go' && CLOUD_PLATFORM === 'ios';
const read = (answer: unknown) => (NEVER_ATTACHES ? expect.toBeOneOf([answer, null]) : answer);
/** What a command reports on {@link SECOND_ROUTE}. */
const ON_SECOND_ROUTE = { routeShown: read(true), screen: read(SECOND_ROUTE) };
/** How long the app gets to show the effect of a press. */
const TREE_BOUND_MS = 60_000;

/**
 * Expo Go on an iOS session never enters the debugger list of this suite's dev server [observed —
 * 2026-12-31, two workflow runs]. No command can read an app that the dev server does not list.
 */
const onListedApp = CLOUD_MODE === 'expo-go' && CLOUD_PLATFORM === 'ios' ? it.skip : it;

describeLive('live-cloud', gate)('live-cloud: an EAS Simulator session, on expo-ci', () => {
  const run = new LiveRun('live-cloud');
  let projectRoot = '';
  let port = 0;
  /** The origin the dev server advertises, e.g. `https://c-….on.expo.app`. Known up front in proxy
   *  mode; read back from the server's own advertisement in tunnel mode. */
  let origin = '';
  /** Host and port of {@link origin}, which is what an `exp://` link carries. */
  let publicHost = '';
  let sessionId: string | null = null;

  /** `eas` through the same package runner this CLI uses, with the evidence kept. */
  async function easAsync(label: string, args: string[], timeoutMs: number = BOUND_MS) {
    const result = await execAsync('npx', ['--yes', 'eas-cli@latest', ...args], {
      cwd: projectRoot || run.tempDir,
      timeoutMs,
    });
    run.writeArtifact(
      `eas-${label}.txt`,
      `$ eas ${args.join(' ')}\nexit ${result.exitCode}\n\n${result.stdout}\n${result.stderr}`
    );
    return result;
  }

  /**
   * Wait for the previous reload's command-socket peers to stabilize before broadcasting again.
   * In-flight peer churn from that reload could otherwise be credited to the next broadcast.
   * Expo Go can fetch a fresh bundle without registering a debugger or a command-socket peer,
   * so two successful empty peer reads count as stable and a failed read breaks the sequence.
   */
  async function waitForCloudPeersSettledAsync(label: string): Promise<void> {
    let previous: MessageSocketPeers | null = null;
    const startedAt = Date.now();
    const observations: {
      elapsedMs: number;
      peers: string[] | null;
      error: string | null;
      stable: boolean;
    }[] = [];
    let artifact = '';
    const settled = await waitForAsync(
      async () => {
        let peers: MessageSocketPeers | null = null;
        let error: string | null = null;
        try {
          const socket = await connectMessageSocketAsync(`http://127.0.0.1:${port}`);
          try {
            peers = await socket.getPeersAsync();
            if (peers == null) error = 'Metro did not answer the command-socket peer query.';
          } finally {
            socket.close();
          }
        } catch (cause) {
          error = cause instanceof Error ? cause.message : String(cause);
        }
        const stable = peersChanged(previous, peers) === false;
        previous = peers;
        observations.push({
          elapsedMs: Date.now() - startedAt,
          peers: peers == null ? null : Object.keys(peers).sort(),
          error,
          stable,
        });
        artifact = run.writeArtifact(
          `settle-${label}.json`,
          JSON.stringify(
            {
              timeoutMs: APP_SETTLE_TIMEOUT_MS,
              observations,
            },
            null,
            2
          )
        );
        return stable;
      },
      APP_SETTLE_TIMEOUT_MS,
      5_000
    );
    expect(
      settled,
      `Cloud command-socket peers did not settle within ${APP_SETTLE_TIMEOUT_MS}ms. Poll history: ${artifact}\n${JSON.stringify(observations, null, 2)}`
    ).toBe(true);
  }

  /**
   * Whether the dev server lists a debugger target, asked without the CLI. Expo Go on an iOS session
   * can fetch the bundle and stay off that list (ENG-30086).
   */
  function appIsListedAsync(): Promise<boolean> {
    return waitForAsync(async () => {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`).catch(() => null);
      return response?.ok === true && ((await response.json()) as unknown[]).length > 0;
    }, 10_000);
  }

  /**
   * The environment every command in this suite runs with. Proxy mode advertises the caller's
   * origin; tunnel mode opts `expo start --tunnel` into v2. One env for the whole run, because the
   * command that reads it (the dev server start) and the commands that merely inherit it are not
   * worth telling apart here.
   */
  function suiteEnv() {
    return PROXY_ORIGIN ? { EXPO_PACKAGER_PROXY_URL: origin } : { EXPO_UNSTABLE_TUNNEL_V2: '1' };
  }

  beforeAll(async () => {
    run.prepare();
    port = await findFreePortAsync();

    if (CLOUD_MODE === 'dev-build') {
      // The committed dev-build app, read in place. Its installed dev client is what the session runs,
      // and its app.json is already linked to the CI project — so nothing is scaffolded or linked, and
      // there is no lab route to add (it has none; the route-reload test is skipped in this mode).
      projectRoot = EAS_EXAMPLE_APP;
    } else {
      const created = await runLiveEasAsync(
        run,
        run.tempDir,
        ['new', 'cloudapp', '--name', 'Cloud App', '--json'],
        { label: 'new' }
      );
      run.spend.scaffolds += 1;
      expectExit(created, 0);
      projectRoot = parseJson(created).projectRoot;

      // CI's only run of `typecheck` with the real Expo CLI. It has to come before the dev server,
      // which writes the same route types.
      const typecheck = await runLiveEasAsync(run, projectRoot, ['typecheck', '--json'], {
        label: 'typecheck-fresh',
      });
      expectExit(typecheck, 0);
      expect(fs.existsSync(path.join(projectRoot, '.expo', 'types', 'router.d.ts'))).toBe(true);

      // `eas simulator` refuses a project EAS has never heard of, and a scratch scaffold is exactly
      // that. Link it to the suite's standing CI project (the same one `live-eas` deploys to)
      // instead of creating one per run: `eas init --id` is what the refusal itself suggests, but it
      // stops on the slug mismatch in non-interactive mode, so the link is written the way `eas init`
      // would have written it. Identity comes from the livecheck fixture, or from
      // AGENT_CLI_LIVE_EAS_OWNER / AGENT_CLI_LIVE_EAS_PROJECT_ID.
      writeLivecheckLink(projectRoot);

      // The harder Expo Go project: it depends on `expo-dev-client` and runs its JavaScript, it has a
      // plugin of the dev launcher, and its native directories are in git. `dev --go` below picks Expo
      // Go, and every later command has to open Expo Go too (llp/0015 §The run target).
      expectExit(
        await runLiveEasAsync(run, projectRoot, ['install', 'expo-dev-client', '--json'], {
          label: 'install-dev-client',
        }),
        0
      );
      const layoutFile = path.join(projectRoot, 'src', 'app', '_layout.tsx');
      fs.writeFileSync(
        layoutFile,
        `import 'expo-dev-client';\n${fs.readFileSync(layoutFile, 'utf8')}`
      );
      const appJsonFile = path.join(projectRoot, 'app.json');
      const appJson = JSON.parse(fs.readFileSync(appJsonFile, 'utf8'));
      (appJson.expo.plugins ??= []).push(['expo-dev-launcher', { launchMode: 'most-recent' }]);
      fs.writeFileSync(appJsonFile, JSON.stringify(appJson, null, 2));
      const gitignoreFile = path.join(projectRoot, '.gitignore');
      const gitignore = fs.readFileSync(gitignoreFile, 'utf8');
      fs.writeFileSync(gitignoreFile, gitignore.replace(/^\/(ios|android)$/gm, ''));
      for (const file of ['ios/Podfile', 'android/build.gradle']) {
        fs.mkdirSync(path.dirname(path.join(projectRoot, file)));
        fs.writeFileSync(path.join(projectRoot, file), '');
      }

      // The lab screen, so the `--route` reload has somewhere to go that is not the root. Same fixture
      // and same tab-trigger insertion as `live-local`; see that file for why it is an insertion.
      fs.writeFileSync(
        path.join(projectRoot, 'src', 'app', 'lab.tsx'),
        fs.readFileSync(path.join(fixturesDir, 'lab', 'lab.tsx'), 'utf8')
      );
      const tabsFile = path.join(projectRoot, 'src', 'components', 'app-tabs.tsx');
      const tabs = fs.readFileSync(tabsFile, 'utf8');
      const anchor = '</NativeTabs>';
      if (!tabs.includes(anchor)) {
        throw new Error(
          `the scaffold's ${tabsFile} has no ${anchor} to insert the lab tab trigger before — the template ` +
            `changed shape, so this harness needs updating (not a finding about the CLI)`
        );
      }
      fs.writeFileSync(
        tabsFile,
        tabs.replace(
          anchor,
          `  <NativeTabs.Trigger name="lab">\n` +
            `        <NativeTabs.Trigger.Label>Lab</NativeTabs.Trigger.Label>\n` +
            `      </NativeTabs.Trigger>\n    ${anchor}`
        )
      );
    }

    // Cleanups run newest-first, so these are registered cheapest-first: the session that bills is
    // registered last and therefore ends first, and the directory the others run in is deleted last.
    run.onCleanup('scratch project', () => {
      if (process.env.AGENT_CLI_LIVE_KEEP) {
        return;
      }
      if (CLOUD_MODE === 'dev-build') {
        // Read in place: remove only what this run wrote into the committed app, never the app itself.
        for (const artifact of ['.expo', '.env.eas-simulator', 'dist']) {
          fs.rmSync(path.join(projectRoot, artifact), { recursive: true, force: true });
        }
      } else {
        fs.rmSync(run.tempDir, { recursive: true, force: true });
      }
    });
    run.onCleanup('dev:stop', async () => {
      await runLiveEasAsync(run, projectRoot, ['dev:stop', '--json'], {
        label: 'cleanup-dev-stop',
      });
    });
    run.onCleanup('eas simulator:stop', async () => {
      // Unconditional, and it deliberately does not check `sessionId` first: the failure worth guarding
      // is a session that started and whose id this process never learned. `--id` when there is one,
      // because a project can have several and stopping somebody else's is not this suite's to do.
      const args = ['simulator:stop', '--non-interactive'];
      await easAsync('simulator-stop', sessionId ? [...args, '--id', sessionId] : args);
    });

    // A public origin, when the caller brought one (fact 1's hatch). The default is the dev
    // server's own tunnel, whose origin does not exist yet — it is read back after the start below.
    if (PROXY_ORIGIN) {
      origin = PROXY_ORIGIN;
      publicHost = new URL(origin).host;
      console.log(
        `[live] using AGENT_CLI_LIVE_PUBLIC_ORIGIN (${origin}); it has to already forward to port ${port}`
      );
    }

    // In dev-build mode the dev client is installed on the remote cloud sim, not this machine — but
    // `dev` decides serve-vs-build from the *local* last-build record and would try to build one here.
    // Record the project's current fingerprint (what `status` computes) as the last build, so
    // `dev --dev-client --no-open` serves the metro the remote client loads rather than rebuilding.
    // The hash is read at runtime, so it matches whatever machine runs the suite.
    if (CLOUD_MODE === 'dev-build') {
      const status = await runLiveEasAsync(run, projectRoot, ['status', '--json'], {
        label: 'status-fingerprint',
      });
      const hash = parseJson(status)?.freshness?.hash;
      if (!hash) {
        throw new Error(
          `could not read the project fingerprint from "status --json" (harness, not a finding): ${status.artifact}`
        );
      }
      fs.mkdirSync(path.join(projectRoot, '.expo'), { recursive: true });
      fs.writeFileSync(
        path.join(projectRoot, '.expo', 'agent-cli-last-build.json'),
        JSON.stringify({ [CLOUD_PLATFORM]: { hash, sources: null } }) + '\n'
      );
    }

    // The dev server. In tunnel mode `--tunnel` (v2, via suiteEnv) is what makes the origin; in
    // proxy mode the origin is advertised through EXPO_PACKAGER_PROXY_URL instead (fact 1).
    // `--no-open` serves without opening a local device — the device is the cloud sim — and in
    // dev-build mode `--dev-client` serves the installed dev client instead of Expo Go (`--go`).
    const devArgs = [
      'dev',
      `--${CLOUD_PLATFORM}`,
      CLOUD_MODE === 'dev-build' ? '--dev-client' : '--go',
      ...(PROXY_ORIGIN ? [] : ['--tunnel']),
      '--no-open',
      '--detach',
      '--wait-ready',
      '--port',
      String(port),
      '--json',
    ];
    const dev = await runLiveEasAsync(run, projectRoot, devArgs, {
      label: 'dev-public',
      // This machine only hosts Metro; the device lives in the EAS Simulator session below.
      // `--no-open` still binds a local device on hosts with the Android SDK, so disable device
      // acquisition for this one child invocation.
      env: { ...suiteEnv(), AGENT_CLI_NO_DEVICE: '1' },
    });
    expectExit(dev, 0);
    expect(parseJson(dev).port).toBe(port);

    // The origin the server actually advertises, read through the CLI itself. In tunnel mode this
    // is the only place the origin exists at all; in proxy mode the same read verifies the caller's
    // origin is the one being advertised. `--print-url` needs no device and is the cheapest question
    // with this answer for Expo Go; a dev build's route link carries no host, so there the launcher
    // URL in `status` is what names the origin.
    if (CLOUD_MODE === 'expo-go') {
      const printed = await runLiveEasAsync(
        run,
        projectRoot,
        ['navigate', '/', '--print-url', '--json'],
        {
          label: 'print-url',
          env: suiteEnv(),
        }
      );
      expectExit(printed, 0);
      const printedReport = parseJson(printed);
      const advertisedHost = String(printedReport.url).match(/^exp:\/\/([^/]+)/)?.[1] ?? '';
      if (printedReport.hostType !== 'tunnel' || !advertisedHost) {
        throw new Error(
          `the dev server is not advertising a public origin: navigate --print-url reported ` +
            `hostType ${printedReport.hostType} and url ${printedReport.url}. A cloud simulator cannot ` +
            `reach it, so no session is worth starting. Evidence: ${printed.artifact}`
        );
      }
      if (PROXY_ORIGIN && advertisedHost !== publicHost) {
        throw new Error(
          `the dev server advertises ${advertisedHost}, not the supplied origin ${origin}. ` +
            `Evidence: ${printed.artifact}`
        );
      }
      if (!PROXY_ORIGIN) {
        publicHost = advertisedHost;
        // The ws-tunnel host serves https; the launch URL below carries only the host, so the
        // scheme matters only to this suite's own reachability check.
        origin = `https://${advertisedHost}`;
      }
    } else {
      const status = await runLiveEasAsync(run, projectRoot, ['status', '--json'], {
        label: 'status-origin',
        env: suiteEnv(),
      });
      expectExit(status, 0);
      const launcher: string =
        (parseJson(status)?.devServer?.openUrls ?? []).find(
          (entry: any) => entry.target === 'dev-build'
        )?.url ?? '';
      const advertised = launcher.match(/[?&]__expo_url=([^&]+)/)?.[1] ?? '';
      const advertisedOrigin = decodeURIComponent(advertised).replace(/\/+$/, '');
      if (!advertisedOrigin) {
        throw new Error(
          `the dev server advertises no dev-build launcher URL to read the origin from ` +
            `(got "${launcher}"). Evidence: ${status.artifact}`
        );
      }
      if (PROXY_ORIGIN && new URL(advertisedOrigin).host !== publicHost) {
        throw new Error(
          `the dev server advertises ${advertisedOrigin}, not the supplied origin ${origin}. ` +
            `Evidence: ${status.artifact}`
        );
      }
      if (!PROXY_ORIGIN) {
        origin = advertisedOrigin;
        publicHost = new URL(origin).host;
      }
    }

    // That the origin actually reached the world, checked before a session is billed to find out:
    // `packager-status:running` through the public origin proves it forwards to the server the
    // cloud sim will load the bundle from — whichever of the two modes made it.
    const reached = await execAsync('curl', ['-sSL', '-m', '20', `${origin}/status`], {
      timeoutMs: 40_000,
    });
    run.writeArtifact(
      'origin-status.txt',
      `GET ${origin}/status\n\n${reached.stdout}\n${reached.stderr}`
    );
    if (!reached.stdout.includes('packager-status:running')) {
      throw new Error(
        `the dev server is not reachable over the public origin ${origin}: "GET ${origin}/status" ` +
          `answered "${reached.stdout.slice(0, 200)}". A cloud simulator cannot reach it, so no ` +
          `session is worth starting.`
      );
    }

    // The session, with `--expo-go` **and `--open-url`**. `eas simulator`, not
    // `eas simulator:start` — see fact 2.
    //
    // `--open-url` is fact 4, and the first live-cloud run is what taught it. A session started bare
    // comes up with Expo Go installed and **never launched**, so the first thing to send it an
    // `exp://` URL hands that URL to the *system* — and iOS answers with "Open in 'Expo Go'?", a
    // modal nothing on an unattended device presses [S10; and live, 2026-08-27: `navigate --cloud`
    // exit 22 after 60.9 s with the `open` verb having exited 0, then two 180 s reloads that served
    // no bundle]. Wave 19's session, the one that reached exit 0, had Expo Go launched *before* any
    // URL reached it (`wave19-live/12-open-session.json`, `open host.exp.Exponent`), and the flag is
    // the EAS runner's own way to arrive in that state: "Expo or development-client URL to open in
    // the installed application **after it launches**" [observed — `eas simulator --help`,
    // eas-cli@latest, 2026-08-27].
    //
    // So the session comes up with the project already loaded, which is what the rest of this suite
    // is about — a reload of an app that is running, not a first launch. The CLI's own answer to the
    // dialog is not what is relied on here: `navigate --cloud` reads and accepts it
    // (`src/navigate/openDialog.ts`), and this harness gets the session into
    // the state a person following the `eas-simulator` skill would have.
    // `eas simulator` creates the session **before** it waits for the agent-device to be ready, so a
    // start that hangs on readiness — seen on 2 of 3 runs, 2026-09-05 — still bills one. The
    // readiness wait hangs the full timeout, which `execAsync` reports by killing the process and
    // rejecting, so the id has to be pulled from the error too, not only the resolved result. The
    // `simulator:stop` cleanup can only stop what it can name; a bare stop does not reach it.
    // In dev-build mode the session installs and runs a real dev client, named by its build id — the
    // AGENT_CLI_LIVE_CLOUD_BUILD_ID override, or the newest finished development build for this platform.
    // Its launch URL is the dev-launcher form (`<scheme>://?__expo_url=<origin>`), which
    // `--open-url` accepts, rather than Expo Go's `exp://<host>`.
    let appFlags: string[];
    if (CLOUD_MODE === 'dev-build') {
      let buildId = CLOUD_BUILD_ID;
      if (!buildId) {
        const listed = await easAsync('build-list', [
          'build:list',
          '--platform',
          CLOUD_PLATFORM,
          '--build-profile',
          'development',
          '--status',
          'finished',
          '--limit',
          '1',
          '--json',
          '--non-interactive',
        ]);
        buildId = JSON.parse(listed.stdout)?.[0]?.id ?? '';
      }
      if (!buildId) {
        throw new Error(
          `no finished development build for ${CLOUD_PLATFORM}: build one with ` +
            `"eas build --profile development --platform ${CLOUD_PLATFORM}" in apps/eas-example, or set ` +
            `AGENT_CLI_LIVE_CLOUD_BUILD_ID (harness, not a finding)`
        );
      }
      const launchUrl = `${EAS_EXAMPLE_SCHEME}://?__expo_url=${encodeURIComponent(origin)}`;
      appFlags = ['--build-id', buildId, '--open-url', launchUrl];
    } else {
      appFlags = ['--expo-go', '--open-url', `exp://${publicHost}`];
    }

    const startArgs = [
      'simulator',
      '--platform',
      CLOUD_PLATFORM,
      '--type',
      'agent-device',
      ...appFlags,
      '--non-interactive',
      '--name',
      'agent-cli-live',
      '--json',
    ];
    // The start gets one retry. A session is sometimes created and then never becomes ready, and
    // `eas simulator` gives up on it with exit 1 after its own internal wait [observed — expo-ci,
    // 2026-09-06, three workflow runs: the run's *second* Android session missed readiness while
    // its first was fine, on an account with nothing else in progress]. The missed session is
    // stopped before the retry, so whatever slot it holds is returned; a second miss is reported
    // the way a single one always was.
    const started = await startCloudSessionAsync({
      start: (attempt) =>
        easAsync(
          attempt === 1 ? 'simulator-start' : 'simulator-start-retry',
          startArgs,
          SESSION_START_MS
        ),
      stop: (id) =>
        easAsync('simulator-stop-after-miss', ['simulator:stop', '--id', id, '--non-interactive']),
      onSession: (id) => {
        sessionId = id;
        if (id) {
          run.spend.cloudSessions += 1;
        }
      },
    });
    if (!sessionId) {
      throw new Error(
        `eas simulator --json printed no session id: ${started.stdout.slice(0, 500)}`
      );
    }
    // Scaffold, install, a tunnel, a detached dev server and a billed simulator session: minutes.
    // Without its own bound this hook hit vitest's 10s default and the suite never reached a test —
    // which is why it had never been seen run.
  }, 1_500_000);

  afterAll(async () => {
    await run.cleanUpAsync();
    console.log(run.costLine());
  });

  it('the session this suite started is the one the CLI finds', async () => {
    expect(sessionId).toBeTruthy();
    // The CLI reads the session out of `.env.eas-simulator`, which `eas simulator` writes into the
    // project. That file is the handshake between the two CLIs, so its absence is the first thing to
    // know about rather than something to discover three tests later.
    const envFile = path.join(projectRoot, '.env.eas-simulator');
    expect(await waitForAsync(() => fs.existsSync(envFile), 60_000, 2_000)).toBe(true);
    expect(fs.readFileSync(envFile, 'utf8')).toContain(sessionId as string);
  });

  it('navigate --eas opens the route on the cloud simulator, over the public origin', async () => {
    const result = await runLiveEasAsync(run, projectRoot, ['navigate', '/', '--eas', '--json'], {
      label: 'navigate-cloud',
      env: suiteEnv(),
    });
    const report = parseJson(result);
    // `DeviceBackend` is `'cloud'` — one value for both platforms, with `platform` carrying the rest.
    expect(report.deviceBackend).toBe('cloud');
    expect(report.platform).toBe(CLOUD_PLATFORM);
    // The URL has to name where the app really is. In Expo Go that is the public origin (a localhost URL
    // here is the S3 failure, opened onto an error screen rather than refused); in a dev build it is the
    // app's own scheme — `easexample://<route>` — which the dev client resolves against the origin the
    // launcher already handed it.
    if (CLOUD_MODE === 'dev-build') {
      expect(report.url.startsWith(`${EAS_EXAMPLE_SCHEME}://`)).toBe(true);
    } else {
      expect(report.url).toContain(publicHost);
      expect(report.hostType).toBe('tunnel');
    }
    // `attached` is **not** asserted true: S11 says a cloud simulator registers zero CDP targets, so 22
    // with `attached: false` is the honest outcome today. If this ever becomes 0-and-attached, the wall
    // has moved and the branch below is what will say so.
    // Either code also says the `open` itself succeeded: a refused open is the error envelope, exit
    // 1. That is the half `--expo-go` fixed, and the half that answered
    // `LSApplicationWorkspaceErrorDomain error 115` without it.
    expect([0, 22]).toContain(result.exitCode);
    if (result.exitCode === 22) {
      expect(report.attached).toBe(false);
      // And when nothing attached, the run has to have **looked at the screen** before saying so.
      // S10 is the cause this exit code hid for two rounds: the link went to the system, iOS asked
      // "Open in 'Expo Go'?", and the modal was the whole story. `attachAlert` is that look, and it
      // carries which of the three states it found. `found: false` is the expected one here — the
      // session was started with `--open-url`, so Expo Go was already running when the link arrived.
      expect(report.attachAlert).not.toBeNull();
      expect(report.attachAlert.checked).toBe(true);
      expect(typeof report.attachAlert.reason).toBe('string');
      return;
    }
    // @ref llp/0009-smart-followups.rfc.md §Examples per command — the screenshot follow-up names a
    // command that waits for this app, so that command has to run on this session.
    const waitCommand = /"npx @expo\/agent-cli ([^"]+)"/.exec(report.followups[0].why)?.[1];
    expect(waitCommand).toBe(`smoke --${CLOUD_PLATFORM} --eas --route / --no-reload`);
    const waited = parseJson(
      await runLiveEasAsync(run, projectRoot, [...waitCommand!.split(' '), '--json'], {
        label: 'navigate-cloud-wait',
        env: suiteEnv(),
      })
    );
    console.log(`the wait that navigate names: ${JSON.stringify(waited.phases)}`);
    expect(waited.deviceBackend).toBe('cloud');
    expect(waited.reload.disposition).toBe('declined');
  });

  // @ref llp/0005-runtime-loop-tools.rfc.md §The screen that the app shows
  it('navigate --eas proves the screen of a second route', async () => {
    const result = await runLiveEasAsync(
      run,
      projectRoot,
      ['navigate', SECOND_ROUTE, '--eas', '--json'],
      { label: 'navigate-cloud-second', env: suiteEnv() }
    );
    const report = parseJson(result);
    expectExit(result, NEVER_ATTACHES && !report.attached ? 22 : 0);
    expect(report).toMatchObject({ routeSent: true, ...ON_SECOND_ROUTE });
  });

  // @ref llp/0005-runtime-loop-tools.rfc.md §How it reloads, and §The
  // ladder climbs.
  //
  // **What this asserts is the ladder, not the state of one session**, and three live runs between
  // them forced that. Written against wave 19, it read as "a cloud session holds no client on the
  // command socket, so the relaunch is the rung". Then the session was started on the project
  // (fact 4) and the same command reported `commandSocketClients: 1` — the app does register on that
  // socket through the proxy. The broadcast then reached that client and **nothing happened**: no
  // fresh debugger target and no bundle for the whole 180 s budget, while the very next command
  // found the socket empty, climbed to the relaunch, and exited 0 in 18.5 s
  // [observed — 2026-08-27, artifacts 005 and 006 of `live-cloud-…T19-17-35-037Z`]. That pair is
  // F99: `auto` used to stop at a rung it had tried.
  //
  // So both entry states are real and the reload is the relaunch from either. That the broadcast
  // does not reload Expo Go on a cloud simulator is upstream of this CLI; what is asserted here is
  // that the command reaches the rung that works and proves what it did.
  it('runtime:reload --eas reloads the app and proves it, climbing to the rung that works', async () => {
    const result = await runLiveEasAsync(
      run,
      projectRoot,
      ['runtime:reload', '--eas', '--timeout', RELOAD_TIMEOUT, '--json'],
      { label: 'reload-cloud', env: suiteEnv() }
    );
    // EAS does not upload these artifacts, so a path alone hides the cause of a CI failure.
    // `expectExit` prints the output of a wrong exit; an exit 0 with no bundle answer is printed here.
    const report = result.exitCode === 0 ? parseJson(result) : null;
    if (report && report.bundle.ok !== true) {
      console.error(`bundle.ok is ${report.bundle.ok}: ${report.bundle.reason}\n${result.all}`);
    }
    if (result.exitCode !== 0 || report.bundle.ok !== true) {
      const devLog = path.join(projectRoot, '.expo', 'dev', 'logs', 'dev-detached.log');
      if (fs.existsSync(devLog)) {
        console.error(
          `Dev server log (last 12000 characters):\n${fs.readFileSync(devLog, 'utf8').slice(-12_000)}`
        );
      }
    }
    expectExit(result, 0);

    // The test before this one left the app on the second route.
    expect(report).toMatchObject({ screenBefore: ON_SECOND_ROUTE.screen });
    expect(report.reloaded).toBe(true);
    // Never a bare success: `reloaded` is `verifiedBy != null` by construction, and this asserts the
    // label is one of the three that can show its own evidence (F95).
    expect([
      'message-socket-peers',
      'app-relaunch',
      'fresh-debugger-target',
      'dev-server-bundle',
    ]).toContain(report.verifiedBy);
    expect(report.bundle.ok).toBe(true);
    // The check stays on the local dev server and never touches the tunnel (llp/0010 §Other gates).
    // The public origin is proven by the `<origin>/status` curl above and, in expo-go mode, by
    // `navigate`; in dev-build mode the curl is the only proof.
    expect(report.bundle.url).toContain(`http://127.0.0.1:${port}/`);

    // The two lists, reported side by side because they can disagree here (llp/0005 §What proves a reload
    // question). `commandSocketClients` has to be a number rather than null: "nobody asked" and "nobody
    // is registered" are the two answers this field exists to keep apart.
    expect(typeof report.commandSocketClients).toBe('number');

    // **Rung 1 is always taken, and it is always the socket that says what it found.** The rung is
    // never skipped on the strength of `--cloud` — wave 21's correction — so this attempt exists on
    // every run, whichever state the session is in.
    const attempts = Object.fromEntries(report.attempts.map((a: any) => [a.method, a]));
    // **Rung 1 is always taken** — never skipped on the strength of `--cloud` (wave 21) — so this
    // attempt exists on every run, whichever state the session is in.
    expect(attempts['dev-server']).toBeTruthy();

    // **Which rung reloads a cloud session is the platform's to decide** [observed — 2026-09-05, both
    // platforms live in one workflow run]. On an Android cloud Expo Go the command-socket broadcast
    // reaches the app and it acts on it, so rung 1 is enough and the ladder never climbs. On iOS it
    // does not take — zero clients, or one that took the broadcast and did nothing with it (F97, F99,
    // 2026-08-27) — so the ladder climbs to the device relaunch. The CLI reloads at the cheapest rung
    // that works; this asserts whichever one that was, rather than a platform it guessed.
    if (attempts['dev-server'].ok) {
      expect(report.method).toBe('dev-server');
    } else {
      expect(attempts['dev-server'].reason).toContain(
        report.commandSocketClients > 0 ? 'did not act on it' : 'nothing to broadcast to'
      );
      expect(report.method).toBe('device');
      expect(attempts.device.ok).toBe(true);
      // The cloud relaunch is two verbs, and the reason names both — that is the mechanism, quoted.
      expect(attempts.device.reason).toContain('--relaunch');
      expect(attempts.device.reason).toContain('open');
      // The relaunch costs the app's JavaScript state only when an app was there to lose it. The cloud
      // rung shares `withRelaunchCost` with the local rung, which names the cost only for a pre-relaunch
      // app count above zero — so a session that relaunched a not-running app says nothing about a cost
      // that was not spent, and it would be a lie to demand the sentence here. When the cost IS named,
      // the reason it was reached for has to agree with the socket count in the same object (F99).
      if (attempts.device.reason.includes("costs the app's JavaScript state")) {
        expect(attempts.device.reason).toContain(
          (report.commandSocketClients ?? 0) > 0
            ? 'nothing was seen to come of it'
            : 'no client was registered'
        );
      }
    }
  });

  // The form that `runtime:eval --help` documents. The registry belongs to the Metro require of a real
  // Expo bundle, which no stub has.
  it('runtime:eval reads an export of a module of the app', async () => {
    const appListed = await appIsListedAsync();
    const result = await runLiveEasAsync(
      run,
      projectRoot,
      [
        'runtime:eval',
        `typeof [...__r.getModules().values()].find(m => m.verboseName === 'src/app/_layout.tsx').publicModule.exports.default`,
        `--${CLOUD_PLATFORM}`,
        '--json',
      ],
      { label: 'eval-module-cloud', env: suiteEnv() }
    );
    expectExit(result, appListed ? 0 : 22);
    const report = parseJson(result);
    expect(appListed ? report.value : report.error.code).toBe(
      appListed ? 'function' : 'NO_APP_CONNECTED'
    );
  });

  // A stub chooses the words of its errors, and when it answers. Only a real app shows what Hermes
  // says for an error, and what its debugger does while JavaScript is blocked.
  onListedApp(
    'runtime:eval runs an expression one time, and says when no answer comes',
    async () => {
      const command = (label: string, args: string[]) =>
        runLiveEasAsync(run, projectRoot, [...args, `--${CLOUD_PLATFORM}`, '--json'], {
          label,
          env: suiteEnv(),
        });
      const count = 'globalThis.__liveRuns = (globalThis.__liveRuns || 0) + 1';

      const threw = await command('eval-throws-cloud', [
        'runtime:eval',
        `${count}, JSON.parse('{')`,
      ]);
      expectExit(threw, 20);
      const statement = await command('eval-statement-cloud', [
        'runtime:eval',
        `var n = ${count}; n`,
      ]);
      expectExit(statement, 0);
      expect(parseJson(statement).value, `${threw.all}\n${statement.all}`).toBe(2);

      const block = '(function () { var end = Date.now() + 20000; while (Date.now() < end); })()';
      const blocked = await command('eval-blocked-cloud', [
        'runtime:eval',
        block,
        '--timeout',
        '2s',
      ]);
      expectExit(blocked, 22);
      expect(parseJson(blocked).error.code).toBe('APP_NOT_ANSWERING');

      const during = await command('errors-blocked-cloud', [
        'runtime:errors',
        '--duration',
        '500ms',
      ]);
      const { error } = parseJson(during);
      // Printed, because EAS keeps no artifact and this is the only record of what a real app does.
      console.log(
        `runtime:errors on a blocked app: exit ${during.exitCode} ${JSON.stringify(error)}`
      );
      if (during.exitCode !== 0) {
        expectExit(during, 22);
        expect(error.code).toBe('APP_NOT_ANSWERING');
      }

      const back = await command('eval-unblocked-cloud', [
        'runtime:eval',
        '1 + 1',
        '--timeout',
        '30s',
      ]);
      expectExit(back, 0);
    }
  );

  it('runtime:reload --eas --route puts the app on the route it names', async () => {
    await waitForCloudPeersSettledAsync('before-reload-route');

    const result = await runLiveEasAsync(
      run,
      projectRoot,
      ['runtime:reload', '--eas', '--route', SECOND_ROUTE, '--timeout', RELOAD_TIMEOUT, '--json'],
      { label: 'reload-cloud-route', env: suiteEnv() }
    );
    expectExit(result, 0);
    const report = parseJson(result);
    expect(report.reloaded).toBe(true);
    expect(report).toMatchObject({ route: SECOND_ROUTE, ...ON_SECOND_ROUTE });
    expect(report.routeCheck.ok).toBe(true);
    // The link that was opened. A flag that names a target *is* the target (llp/0021), so a route
    // reload that opened the root would be a wrong report, not a slow one.
    expect(report.url).toBe(
      CLOUD_MODE === 'dev-build'
        ? `${EAS_EXAMPLE_SCHEME}://${SECOND_ROUTE.slice(1)}`
        : `exp://${publicHost}/--${SECOND_ROUTE}`
    );
  });

  it('smoke --eas --route proves the screen, and stays on the backend it was given', async () => {
    // The app leaves the second route first, so the screen below is the work of `smoke`.
    const home = await runLiveEasAsync(run, projectRoot, ['navigate', '/', '--eas', '--json'], {
      label: 'navigate-cloud-home',
      env: suiteEnv(),
    });
    expect(parseJson(home)).toMatchObject({ screen: read('/') });

    const result = await runLiveEasAsync(
      run,
      projectRoot,
      ['smoke', '--eas', `--${CLOUD_PLATFORM}`, '--route', SECOND_ROUTE, '--json'],
      {
        label: 'smoke-cloud',
        env: suiteEnv(),
      }
    );
    const report = parseJson(result);
    // 20 and 22 are both possible: the window can hold an error, and a runtime can give no answer.
    expect([0, 20, 22]).toContain(result.exitCode);
    expect(report.deviceBackend).toBe('cloud');
    expect(report, result.all).toMatchObject(ON_SECOND_ROUTE);
    // A `--cloud` follow-up names which cloud simulator by platform, so a follow-up on the session's
    // own platform is right — the CLI builds it on purpose and its own hermetic test asserts it
    // (followups reload-test.ts). What a cloud run must never do is send you to the *other* platform,
    // which this session is not: that follow-up would open nothing.
    const otherFlag = new RegExp(`--${OTHER_PLATFORM}\\b`);
    for (const followup of report.followups ?? []) {
      if (followup.command.includes('@expo/agent-cli')) {
        expect(followup.command).not.toMatch(otherFlag);
      }
    }
  });

  // @ref llp/0035-one-device-per-worktree.rfc.md §Readers
  // Beside a second emulator of one model, a run finds its own app by a mark in the device log. One
  // session cannot show two emulators. It shows the part that a stub cannot: the mark gets there.
  onAndroidDevBuild('an Android app writes a mark to the log of its device', async () => {
    const controllerAsync = (label: string, args: string[]) =>
      easAsync(label, cloudExecArgs([...args, '--json']));
    // The controller reads the log of the app it opened.
    const opened = await controllerAsync('log-open', [
      'open',
      EAS_EXAMPLE_PACKAGE,
      '--platform',
      'android',
    ]);
    const started = await controllerAsync('log-start', ['logs', 'clear', '--restart']);

    const mark = `live ${randomUUID()}`;
    let evaluated = '';
    const written = await waitForAsync(
      async () => {
        const result = await runLiveEasAsync(
          run,
          projectRoot,
          ['runtime:eval', logMarkExpression(mark), '--json'],
          { label: 'eval-mark', env: suiteEnv() }
        );
        evaluated = result.all;
        return result.exitCode === 0 && parseJson(result).value === 'written';
      },
      60_000,
      2_000
    );
    expect(written, evaluated).toBe(true);

    // One read gives the oldest lines after its cursor, at most 500.
    let cursor: string[] = [];
    let line: { source?: string; nativeLevel?: string } | undefined;
    let lastRead = '';
    await waitForAsync(
      async () => {
        const read = await controllerAsync('log-read', ['logs', 'read', '500', ...cursor]);
        lastRead = `${read.stdout}\n${read.stderr}`.slice(-2000);
        if (read.exitCode !== 0) return false;
        const { entries, endCursor } = JSON.parse(read.stdout).data;
        cursor = [endCursor];
        line = entries.find(({ raw }: { raw: string }) => raw.includes(mark));
        return line != null;
      },
      120_000,
      1_000
    );
    // The tag and the level that the run filters the device log by.
    expect(line, [opened.stderr, started.stdout, lastRead].join('\n')).toMatchObject({
      source: 'ReactNativeJS',
      nativeLevel: 'I',
    });
  });

  // @ref llp/0005-runtime-loop-tools.rfc.md §A reloading runtime answers like one with no debugger
  // A stub chooses what a reloading app answers, and when; only a real app shows it. Not in Expo Go,
  // which closes on this call.
  onDevBuild('runtime:eval never reads the empty runtime of a reload in silence', async () => {
    const evaluate = (expression: string, label: string) =>
      runLiveEasAsync(
        run,
        projectRoot,
        ['runtime:eval', expression, `--${CLOUD_PLATFORM}`, '--json'],
        { label, env: suiteEnv() }
      );
    await evaluate(`expo.reloadAppAsync('live-cloud')`, 'eval-reload-cloud');

    const answers: unknown[] = [];
    const isBack = await waitForAsync(async () => {
      const startedAt = Date.now();
      const result = await evaluate('typeof globalThis.__r', 'eval-in-reload-cloud');
      const report = parseJson(result);
      const warned = result.stderr.includes('ran no JavaScript bundle');
      const ms = Date.now() - startedAt;
      answers.push({
        exit: result.exitCode,
        value: report.value,
        code: report.error?.code,
        warned,
        ms,
      });
      if (report.value === 'undefined') expect(warned, result.all).toBe(true);
      return report.value === 'function';
    }, BOUND_MS);
    // Printed, because EAS keeps no artifact and this is the only record of what a real app does.
    console.log(`answers of an app that reloads: ${JSON.stringify(answers)}`);
    expect(isBack).toBe(true);
  });

  /** Device tools that report one device of this machine: of the suite's platform, named `deviceName`. */
  function localDeviceEnv(deviceName: string): Record<string, string> {
    const sdk = path.join(run.tempDir, 'fake-device-tools');
    const isIos = CLOUD_PLATFORM === 'ios';
    const simulators = [{ udid: 'LOCAL', name: deviceName, state: 'Booted' }];
    const emulator = `emulator-5554\tdevice model:${deviceName.split(' - ')[0]}`;
    const answers = {
      'platform-tools/adb': `List of devices attached\n${isIos ? '' : emulator}`,
      xcrun: JSON.stringify({
        devices: isIos ? { 'com.apple.CoreSimulator.SimRuntime.iOS-26-0': simulators } : {},
      }),
    };
    fs.mkdirSync(path.join(sdk, 'platform-tools'), { recursive: true });
    for (const [tool, answer] of Object.entries(answers)) {
      fs.writeFileSync(path.join(sdk, tool), `#!/bin/sh\ncat <<'END'\n${answer}\nEND\n`, {
        mode: 0o755,
      });
    }
    return { ANDROID_HOME: sdk, PATH: `${sdk}${path.delimiter}${process.env.PATH}` };
  }

  // The stub of the hermetic tier cannot show that a closed app leaves the list, and that its next
  // process registers under the same id.
  // @ref llp/0005-runtime-loop-tools.rfc.md §The app of an EAS session
  onListedApp('reads the app of the session when a local device has the same name', async () => {
    const list = await fetch(`http://127.0.0.1:${port}/json/list`);
    const [app] = (await list.json()) as { deviceName: string }[];
    const env = { ...suiteEnv(), ...localDeviceEnv(app!.deviceName) };
    const runAsync = (label: string, args: string[]) =>
      runLiveEasAsync(run, projectRoot, [...args, '--json'], { label, env });
    const evaluate = ['runtime:eval', '1 + 1', `--${CLOUD_PLATFORM}`];

    expect(parseJson(await runAsync('eval-unknown-app', evaluate)).error).toMatchObject({
      code: 'NO_APP_CONNECTED',
      message: expect.stringContaining("can be the session's"),
      suggestedCommand: `npx @expo/agent-cli navigate / --${CLOUD_PLATFORM} --eas`,
    });

    for (const learns of [true, false]) {
      const opened = await runAsync(`navigate-learns-${learns}`, ['navigate', '/', '--eas']);
      expectExit(opened, 0);
      expect(opened.all.includes('to learn which connected app')).toBe(learns);
      const read = await runAsync(`eval-after-learns-${learns}`, evaluate);
      expectExit(read, 0);
      expect(parseJson(read).value).toBe(2);
      // The next test needs the app that the last pass leaves open.
      if (learns) expectExit(await runAsync('stop-after-learn', ['runtime:stop', '--eas']), 0);
    }
  });

  // @ref llp/0018-interaction-commands.rfc.md §What covers the app
  // Last before `runtime:stop`, because it breaks the render of the app.
  onDevBuild('runtime:tap --verify and smoke name what is in front of the app', async () => {
    // What `dev --eas` records. `runtime:` commands have no `--eas`: they read the record.
    await acquireCloudBindingAsync(projectRoot, {
      platform: CLOUD_PLATFORM,
      id: sessionId!,
      origin: 'dotenv',
    });
    const cliAsync = async (label: string, args: string[], exitCode = 0) => {
      const result = await runLiveEasAsync(
        run,
        projectRoot,
        [...args, `--${CLOUD_PLATFORM}`, '--json'],
        { label: `covers-${label}`, env: { ...suiteEnv(), AGENT_CLI_NO_DEVICE: '1' } }
      );
      expectExit(result, exitCode);
      return parseJson(result);
    };
    const tapAsync = (testID: string) =>
      cliAsync(`tap-${testID}`, ['runtime:tap', testID, '--verify']);
    const suggestedAsync = async (label: string, command: string) => {
      const result = await execAsync('sh', ['-c', command], {
        cwd: projectRoot,
        timeoutMs: BOUND_MS,
      });
      run.writeArtifact(`covers-${label}.txt`, `$ ${command}\n${result.stdout}\n${result.stderr}`);
      expect(result.exitCode, `${command}\n${result.stdout}\n${result.stderr}`).toBe(0);
      return result.stdout;
    };

    await cliAsync('navigate', ['navigate', '/covers', '--eas']);
    expect(await cliAsync('tree', ['runtime:tree'])).toMatchObject({
      appMounted: true,
      coveredBy: { kind: 'unknown' },
    });

    // `agent-device` 0.22.21 gives no message on iOS. On Android it gives the title as a button,
    // because React Native makes the title focusable.
    const words = ['Delete parcel?', 'NO', 'YES'];
    if (CLOUD_PLATFORM === 'android') words.push('You cannot undo this.');
    const expectDialog = async ({ coveredBy }: any) => {
      // The elements name the cause when the controller gives an alert another name.
      const elements =
        coveredBy.kind === 'native-dialog'
          ? ''
          : await suggestedAsync('elements', cloudExecCommand(['snapshot', '--raw', '--json']));
      expect(coveredBy.kind, `${JSON.stringify(coveredBy)}\n${elements}`).toBe('native-dialog');
      expect([coveredBy.title, coveredBy.message, ...coveredBy.buttons]).toEqual(
        expect.arrayContaining(words)
      );
    };
    const opened = await tapAsync('open-alert');
    await expectDialog(opened);
    const smoke = ['smoke', '--eas', '--no-start', '--no-reload', '--no-screenshot'];
    await expectDialog(await cliAsync('smoke', smoke, 22));

    const [show] = opened.followups;
    const screen = await suggestedAsync('show', show.command);
    const button = /(@e\d+) \[button\] "YES"/.exec(screen)?.[1];
    expect(button, screen).toBeDefined();
    const press = /"([^"]* press @eN [^"]*)"/.exec(show.why)?.[1];
    expect(press, show.why).toBeDefined();
    const pressed = await suggestedAsync('press', press!.replace('@eN', button!));
    const isAnswered = await waitForAsync(async () => {
      const tree = await cliAsync('answered', ['runtime:tree', '--testID', 'alert-answer']);
      return JSON.stringify(tree.nodes).includes('Answer: YES');
    }, TREE_BOUND_MS);
    const later = isAnswered ? '' : await suggestedAsync('later', show.command);
    expect(isAnswered, `${screen}\n${pressed}\n${later}`).toBe(true);

    // JavaScript runs on in an Android app that is not in front. iOS suspends the app.
    if (CLOUD_PLATFORM === 'android') {
      await suggestedAsync('home', cloudExecCommand(['home']));
      expect((await cliAsync('tree-home', ['runtime:tree'])).coveredBy).toMatchObject({
        kind: 'app-not-active',
        reason: expect.stringContaining('"background"'),
      });
    }

    // A sheet of the app is the app. On iOS, `alert get` answers with it.
    const sheet = await cliAsync('smoke-sheet', [...smoke, '--route', '/sheet']);
    expect(sheet).toMatchObject({ focusedScreen: 'sheet', coveredBy: { kind: 'unknown' } });
    console.log(`[live] the cover of a sheet on ${CLOUD_PLATFORM}: ${sheet.coveredBy.reason}`);
    await tapAsync('close-sheet');

    expect(await tapAsync('break-render')).toMatchObject({ appMounted: false });
    // React Native opens LogBox after the error.
    let broken: any;
    await waitForAsync(async () => {
      broken = await cliAsync('tree-broken', ['runtime:tree', '--all']);
      return broken.coveredBy.kind === 'error-overlay';
    }, TREE_BOUND_MS);
    expect(broken).toMatchObject({
      appMounted: false,
      coveredBy: {
        kind: 'error-overlay',
        message: expect.stringContaining('Covers screen render failed'),
      },
      nodes: [],
    });
    // The command that the report suggests. The debugger gives old errors to each new connection.
    const errors = await cliAsync('errors', ['runtime:errors', '--fail-on-error'], 20);
    expect(JSON.stringify(errors.errors)).toContain('Covers screen render failed');
    // The next test watches an app with no error, and only a new process has none.
    await cliAsync('stop', ['runtime:stop', '--eas']);
    await cliAsync('open-again', ['navigate', '/', '--eas']);
  });

  // @ref llp/0005-runtime-loop-tools.rfc.md §A window that ends early. A stub closes the socket at a
  // chosen time; only a real app shows what its dev server and its runtime do when the app goes.
  it('runtime:stop --eas ends the app, not the session, and an open error window says so', async () => {
    const requestedMs = 120_000;
    const appListed = await appIsListedAsync();
    const watching = runLiveEasAsync(
      run,
      projectRoot,
      [
        'runtime:errors',
        `--${CLOUD_PLATFORM}`,
        '--duration',
        String(requestedMs),
        '--fail-on-error',
        '--json',
      ],
      { label: 'errors-cloud-app-stopped', env: suiteEnv() }
    );
    await delay(20_000);

    const result = await runLiveEasAsync(run, projectRoot, ['runtime:stop', '--eas', '--json'], {
      label: 'stop-cloud',
      env: suiteEnv(),
    });
    expectExit(result, 0);
    const report = parseJson(result);
    expect(report.deviceBackend).toBe('cloud');
    // S13: the follow-up asserted "the app was not running" while `wasRunning` was null — which is the
    // one thing the cloud backend cannot know, because its verb succeeds for any app id. Null is the
    // honest value here; a `false` would be a claim.
    expect([true, null]).toContain(report.wasRunning);

    const watched = await watching;
    expectExit(watched, 22);
    const window = parseJson(watched);
    // Printed, because EAS keeps no artifact and this is the only record of what a real app does.
    console.log(`error window of a stopped app: ${JSON.stringify(window)}`);
    if (appListed) {
      expect(['disconnect', 'no-answer']).toContain(window.endedBy);
      expect(window.durationMs).toBeLessThan(requestedMs);
    } else {
      expect(window.error.code).toBe('NO_APP_CONNECTED');
    }

    // S12: a failed cloud verb used to close the controller session and leave the device unusable
    // without saying so. Stopping the app is not stopping the session, and the service is the witness.
    const listed = await easAsync('simulator-list', [
      'simulator:list',
      '--status',
      'in-progress',
      '--non-interactive',
      '--json',
    ]);
    expect(listed.stdout).toContain(sessionId as string);
  });

  it('a --eas run against a platform the session is not is refused, not opened', async () => {
    // llp/0022-live-tier.plan.md §Limits — "a session has one platform" was the unasserted row. This
    // session is one platform, so a run for the other one has to be refused rather than opened onto
    // nothing.
    //
    // The refusal names the platform only once the CLI has read the session from the service. That
    // read is a cold `bunx eas-cli@latest`, which the registry can leave half-resolved and killed —
    // whose honest answer is `CLOUD_SIMULATOR_SESSION_UNKNOWN`, a transient rather than the platform
    // fact under test. A run that lands there is tried once more; a mismatch opens nothing, so the
    // retry bills no session.
    const attempt = () =>
      runLiveEasAsync(
        run,
        projectRoot,
        ['navigate', '/', '--eas', `--${OTHER_PLATFORM}`, '--json'],
        {
          label: 'navigate-cloud-mismatch',
          env: suiteEnv(),
        }
      );
    let result = await attempt();
    let report = parseJson(result);
    if (report?.error?.code === 'CLOUD_SIMULATOR_SESSION_UNKNOWN') {
      result = await attempt();
      report = parseJson(result);
    }
    expect(result.exitCode).not.toBe(0);
    expect(JSON.stringify(report)).toMatch(/platform/i);
  });
});
