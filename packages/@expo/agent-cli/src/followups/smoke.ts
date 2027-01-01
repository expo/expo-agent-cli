// @ref llp/0009-smart-followups.rfc.md §Examples per command — the smoke gate.
// Never suggest re-running `smoke` for a state a re-run cannot change.

import { shellWord } from '../utils/shellLine';
import { PROGRAM_PREFIX } from '../programName';
import type { RouteShown } from '../navigate/showRoute';
import type { BundleCheckResult } from '../runtime/bundleCheck';
import type { ScreenCover } from '../runtime/interact/screenCover';
import type { ExpoGoPlace, SmokeAppMismatchKind } from '../smoke/contract';
import { reconnectEasDevCommand } from '../smoke/suggest';
import { coverFollowUps } from './interact';
import { nativeCrashFollowUps } from './runtime';
import { brokenBundleFollowUps } from './smokeBundle';
import { expoGoIncompatibleFollowUps } from './smokeExpoGo';
import { notShownFollowUps } from './smokeScreen';
import { localDeviceRestartFollowUp, staleBuildFollowUps } from './smokeStaleBuild';
import { capFollowUps, type FollowUp } from './types';

export interface SmokeFollowUpInput {
  argv: readonly string[];
  outcome: 'passed' | 'failed' | 'inconclusive';
  devServerFound: boolean;
  /** The stopped dev server served the last dev's bound EAS session on this platform. */
  resumeEasDev?: boolean;
  bootstrap: boolean;
  foreignDevServer: boolean;
  bundle: Pick<BundleCheckResult, 'outcome' | 'error'> | null;
  appsConnected: number | null;
  runtimeSupported: boolean | null;
  /** What the app shows, when that is not the screen under test. */
  notShown?: RouteShown | null;
  coveredBy: ScreenCover;
  /** Records with their own stack (llp/0005 §The smoke gate). */
  failing: number;
  nativeCrash?: boolean;
  screenshotTaken: boolean;
  screenshotPath: string | null;
  route: string | null;
  /** Carried into every suggested command: a re-run that drops it is a different run. */
  platform: 'ios' | 'android';
  /** @ref llp/0005-runtime-loop-tools.rfc.md §It builds what the app needs, and says so first */
  buildAttempted: boolean;
  /** @ref llp/0005-runtime-loop-tools.rfc.md §Expo Go is only a target for a project that fits in it */
  appMismatch: string | null;
  appMismatchKind: SmokeAppMismatchKind | null;
  /** @see SmokeAppFit.expoGoPlace */
  expoGoPlace: ExpoGoPlace | undefined;
  /** @ref llp/0005-runtime-loop-tools.rfc.md §The app under test is the code on disk */
  reloadDisposition: 'not-needed' | 'reloaded' | 'unproved' | 'declined';
  /** @ref llp/0005-runtime-loop-tools.rfc.md §Cloud simulator */
  cloud: boolean;
  /** The app that does not match is on an EAS session, also when the caller did not type `--eas`. */
  onSession?: boolean;
  /** @ref llp/0035-one-device-per-worktree.rfc.md §Lifecycle smoke */
  serverStopped: boolean;
  deviceReleased: boolean;
  /** The run started the EAS session and ended it. */
  sessionEnded: boolean;
  port: string | null;
  /** The backend and target flags of the last `dev` request for this platform. */
  savedDevArgs: readonly string[];
}

// oxlint-disable-next-line max-lines-per-function -- known debt: split this before it grows
export function buildSmokeFollowUps(input: SmokeFollowUpInput): FollowUp[] {
  const sameRoute = input.route == null ? '' : ` --route ${shellWord(input.route)}`;
  const onCloud = input.cloud ? ' --eas' : '';
  const onPort = input.port == null ? '' : ` --port ${input.port}`;
  const same = ` --${input.platform}${sameRoute}${onCloud}${onPort}`;
  const otherPlatform = input.platform === 'android' ? 'ios' : 'android';
  const retry = [PROGRAM_PREFIX, 'smoke', ...input.argv.map(shellWord)].join(' ');

  // @ref llp/0005-runtime-loop-tools.rfc.md §Expo Go is only a target for a project that fits in it
  // Above the dev-server rows: the same Expo Go will answer the same way for ever.
  if (input.appMismatch) {
    // @ref llp/0005-runtime-loop-tools.rfc.md §The Expo Go on the device is not the Expo Go the SDK wants
    // @ref llp/0005-runtime-loop-tools.rfc.md §A refused link is a device without the app
    // Each kind leads with a different command (@ref src/smoke/contract §SmokeAppMismatchKind).
    // These two come only from a local device, so the re-run drops `--eas`.
    if (input.appMismatchKind === 'app-not-installed') {
      return capFollowUps([
        {
          // @ref llp/0005-runtime-loop-tools.rfc.md §The gate installs the app, whichever app it is
          id: 'smoke-installs-it',
          command: `${PROGRAM_PREFIX} smoke --${input.platform}${sameRoute}${onPort}`,
          why: '--no-start told this run to change nothing, so it could not put the app on the device. A run without it installs what is missing — Expo Go by download, a development build by building it — and then reads the app.',
        },
        {
          id: 'status',
          command: `${PROGRAM_PREFIX} status`,
          why: 'Names which app this project runs and which devices this machine has, which is what decides whether the build above is needed or a different device already has it.',
        },
      ]);
    }

    if (input.appMismatchKind === 'expo-go-version') {
      return capFollowUps([
        {
          id: 'smoke-install-expo-go',
          // Without `--no-start`, which forbids the install.
          command: `${PROGRAM_PREFIX} smoke --${input.platform}${sameRoute}${onPort}`,
          why: 'The Expo Go on the device is built from another SDK, so it is not the app this project runs. A run allowed to bring its own environment installs the release this SDK ships and reads that instead.',
        },
        {
          id: 'status',
          command: `${PROGRAM_PREFIX} status`,
          why: 'Says which SDK this project is on, which is what decides which Expo Go belongs on the device.',
        },
      ]);
    }
    if (input.appMismatchKind === 'stale-build') {
      const devArgs = [
        ...input.savedDevArgs,
        ...(input.port == null ? [] : ['--port', input.port]),
      ];
      return capFollowUps(staleBuildFollowUps(input.platform, devArgs, input));
    }
    return capFollowUps(expoGoIncompatibleFollowUps(input, retry));
  }

  if (!input.devServerFound) {
    return capFollowUps([
      // @ref llp/0005 §It builds what the app needs, and says so first
      ...(input.buildAttempted
        ? [
            {
              id: 'dev-logs',
              command: `${PROGRAM_PREFIX} dev:logs`,
              why: 'The build this run started wrote why it stopped to the detached log, and reading it costs nothing — where starting another one costs the whole build again.',
            },
          ]
        : []),
      {
        id: 'dev-detach',
        command: input.resumeEasDev
          ? reconnectEasDevCommand(input.platform, input.port)
          : `${PROGRAM_PREFIX} dev --${input.platform} --detach --wait-ready`,
        why: input.resumeEasDev
          ? 'Restarts the dev server for the EAS session the last dev used. If that session has ended, this can start a billed session.'
          : input.bootstrap
            ? 'This run tried to start a dev server and could not, so starting one on its own reports what stops it — and leaves it running rather than taking it away again.'
            : 'Nothing answered as a dev server, and --no-start made this run attach-only. That starts one and gives the terminal back.',
      },
      ...(input.bootstrap || input.resumeEasDev
        ? []
        : [
            {
              id: 'smoke-start',
              command: `${PROGRAM_PREFIX} smoke${same}`,
              why: 'Runs the same gate without --no-start, which starts the dev server itself when there is none and stops it again afterwards.',
            },
          ]),
    ]);
  }

  if (input.foreignDevServer) {
    return capFollowUps([
      {
        id: 'smoke-dev-server-url',
        command: `${PROGRAM_PREFIX} status --json`,
        why: 'The dev server that answered was started for another project; this reports which one this project would talk to, so --dev-server-url can name it.',
      },
    ]);
  }

  if (input.bundle?.outcome === 'broken') {
    return brokenBundleFollowUps(input.bundle.error, retry);
  }

  // @ref llp/0035-one-device-per-worktree.rfc.md §Lifecycle smoke
  const start = input.cloud
    ? reconnectEasDevCommand(input.platform, input.port)
    : `${PROGRAM_PREFIX} dev --${input.platform} --detach --wait-ready${onPort}`;
  const isEnded = input.serverStopped || input.deviceReleased || input.sessionEnded;
  const isServerLeft = !input.serverStopped && !input.cloud;
  /** The step before each command that needs what this run ended. Empty when it ended nothing. */
  const startAgain: FollowUp[] = !isEnded
    ? []
    : isServerLeft
      ? [localDeviceRestartFollowUp(start)]
      : [
          {
            id: 'dev-detach',
            command: start,
            why: input.cloud
              ? 'This run ended the EAS session or the dev server that it started. This starts what is missing and keeps it running. A new session bills credits.'
              : input.deviceReleased
                ? 'This run stopped the dev server it started and released its device, so nothing is left to open the app on. This starts both again and keeps them running.'
                : 'This run stopped the dev server it started, so no dev server is left to open the app on. This starts it again and keeps it running.',
          },
        ];
  const open = `${PROGRAM_PREFIX} navigate ${shellWord(input.route ?? '/')} --${input.platform}${onCloud}`;

  if (input.nativeCrash) return nativeCrashFollowUps(`${PROGRAM_PREFIX} smoke${same}`);

  const again = (why: string): FollowUp => ({
    id: 'smoke-again',
    command: `${PROGRAM_PREFIX} smoke${same}`,
    why,
  });
  const cover =
    input.outcome === 'inconclusive' ? coverFollowUps({ ...input, appMounted: true, open }) : [];
  const lookAgain =
    input.appsConnected === 0 ||
    (input.outcome === 'inconclusive' && input.runtimeSupported !== false);
  if (lookAgain && isEnded) {
    return capFollowUps([
      ...startAgain,
      { id: 'navigate', command: open, why: 'Opens the app on the device of the command above.' },
      cover[0] ?? again('Runs the same gate again, which brings its own dev server and device.'),
    ]);
  }
  if (cover.length > 0) {
    return capFollowUps([
      ...cover,
      again('Runs the same gate when nothing is in front of the app.'),
    ]);
  }

  if (input.appsConnected === 0) {
    return capFollowUps([
      {
        id: 'navigate',
        command: open,
        why: input.cloud
          ? "No app is connected to the dev server, and this is what opens one on the project's EAS Simulator session."
          : 'No app is connected to the dev server, and this is what opens one on a booted device.',
      },
      again('Runs the same gate once the app is on screen.'),
    ]);
  }

  // Never a re-run: this never changes for this app on this platform (llp/0005-runtime-loop-tools.rfc.md §Android).
  if (input.runtimeSupported === false) {
    return capFollowUps([
      ...startAgain,
      {
        id: 'runtime-errors',
        // @ref ../runtime/runtimeAsync — falls back to the dev server's own log.
        command: `${PROGRAM_PREFIX} runtime:errors --${input.platform} --duration 5s`,
        why: "This runtime reports nothing over the debugger, so that command falls back to the dev server's own log, which does carry the app's errors — with a code frame. It needs a dev server started with --detach.",
      },
      // Not on a cloud run: the other platform would be a session this CLI was never told about.
      ...(input.cloud
        ? []
        : [
            {
              id: 'smoke-other-platform',
              command: `${PROGRAM_PREFIX} smoke --${otherPlatform}${sameRoute}`,
              why: `This gate needs a runtime with a debugger, and the app on ${otherPlatform === 'ios' ? 'iOS' : 'Android'} can have one.`,
            },
          ]),
    ]);
  }

  if (input.failing > 0) {
    // @ref llp/0005-runtime-loop-tools.rfc.md §The app under test is the code on disk
    const windowMightPredateTheFix =
      input.reloadDisposition === 'declined' || input.reloadDisposition === 'unproved';
    return capFollowUps([
      ...startAgain,
      ...(windowMightPredateTheFix
        ? [
            {
              id: 'runtime-reload',
              command: `${PROGRAM_PREFIX} runtime:reload --${input.platform}${onCloud}`,
              why: 'An error window is a property of the app’s session and the session outlives a fix, so reload before believing a second reading.',
            },
          ]
        : []),
      {
        id: 'runtime-errors',
        command: `${PROGRAM_PREFIX} runtime:errors --${input.platform} --duration 5s --json`,
        why: 'Prints the same records with their whole symbolicated stacks, which is more than this summary shows.',
      },
      ...(input.screenshotPath
        ? [
            {
              id: 'screenshot',
              command: `open ${shellWord(input.screenshotPath)}`,
              why: 'What the screen looked like while the window was open.',
            },
          ]
        : []),
    ]);
  }

  if (input.notShown) {
    return capFollowUps(notShownFollowUps(input.notShown, input));
  }

  // A pass: what this gate cannot see (llp/0010 §The fourth).
  const passed: FollowUp[] = [
    ...(isServerLeft ? startAgain : []),
    {
      id: 'typecheck',
      command: `${PROGRAM_PREFIX} typecheck`,
      why: `No error was reported${input.bundle?.outcome === 'ok' ? ' and the bundle compiled' : ''}, which is not the same as the types being right — a value that is undefined renders rather than throwing.`,
    },
  ];
  if (input.screenshotPath) {
    passed.push({
      id: 'screenshot',
      command: `open ${shellWord(input.screenshotPath)}`,
      why: 'The picture of the screen this run took, which is the half of "does it work" that no exit code answers.',
    });
  } else if (input.outcome !== 'passed') {
    passed.push(
      again(
        'Nothing was shown to be wrong and nothing was proved right; this runs the same gate again.'
      )
    );
  }
  if (!input.screenshotTaken && input.outcome === 'passed' && !input.sessionEnded) {
    passed.push({
      id: 'runtime-errors',
      command: `${PROGRAM_PREFIX} runtime:errors --${input.platform} --duration 10s --fail-on-error`,
      why: 'This window was short and only catches what happens while it is open, so a longer one covers more of the app settling.',
    });
  }
  return capFollowUps(passed);
}
