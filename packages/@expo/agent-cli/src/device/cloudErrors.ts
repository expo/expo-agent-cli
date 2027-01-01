// @ref llp/0005-runtime-loop-tools.rfc.md §Cloud simulator
// The failures of the cloud backend, one builder for each way a cloud simulator run can fail.

import { findEasBlockerAsync } from '../needsHuman/easBlocker';
import { needsHumanErrorFrom } from '../needsHuman/error';
import { PROGRAM_PREFIX } from '../programName';
import { EAS_RUNNER_RECOVERY } from '../utils/easCli';
import { easFailureReason, readEasFailure } from '../utils/easFailure';
import { CommandError } from '../utils/errors';
import {
  checkBinaryCommand,
  looksLikeWrapperCrash,
  runnerCrashDetail,
} from '../utils/wrapperCrash';
import {
  CLOUD_SESSION_ENV_FILE,
  cloudSessionListCommand,
  cloudSessionStartCommand,
  type CloudPlatform,
  type CloudSessionProbe,
  type CloudVerbResult,
} from './cloudSimulator';
import { controllerErrorOf, describeControllerError } from './controllerAnswer';

/**
 * The failure for a project asked to use a cloud simulator that has no live session.
 *
 * Names the command that starts one, taken from the documented syntax rather than guessed, and
 * branches on which of the three "no session" states this is: an account without the feature is not
 * told to start a session it cannot have, and a session that has *ended* is named by its id so the
 * reader knows the file on disk is stale rather than wrong.
 */
export function cloudSessionUnavailableError(
  probe: Extract<CloudSessionProbe, { state: 'inactive' | 'none' | 'unavailable' }>,
  platform: CloudPlatform
): CommandError {
  const start = cloudSessionStartCommand(platform);

  if (probe.state === 'unavailable') {
    const error = new CommandError(
      'CLOUD_SIMULATOR_UNAVAILABLE',
      [
        'EAS Simulator is not enabled on this account, so there is no cloud simulator to open the link on.',
        `Why: ${probe.reason}. The plan of the account decides that, or a payment that is past due.`,
        `How: upgrade the account, or update its billing, at ${probe.upgradeUrl}. Until then, open the link on a local device — boot a simulator or attach a device and run this command again — or hand the URL to whatever can open it with "${PROGRAM_PREFIX} navigate <route> --print-url".`,
      ].join('\n')
    );
    error.suggestedCommand = `${PROGRAM_PREFIX} navigate / --print-url`;
    return error;
  }

  const error = new CommandError(
    'NO_CLOUD_SIMULATOR_SESSION',
    [
      'No EAS Simulator session this CLI can drive is running for this project, so there is no cloud simulator to open the link on.',
      `Why: ${probe.reason}. A cloud simulator is a session that is started, driven and stopped — unlike a local simulator, there is nothing to find that somebody else left booted.`,
      `How: start the app with "${start}". Once it opens, run this command again in another terminal. This starts a tunnelled dev server and selects Expo Go or a development build for the project. End the dev server and session with "${PROGRAM_PREFIX} dev:stop --eas" when done. To see this project's sessions, "${cloudSessionListCommand()}" lists them with their ids. To open the link elsewhere, "${PROGRAM_PREFIX} navigate <route> --print-url" prints the URL.`,
    ].join('\n')
  );
  error.suggestedCommand = start;
  return error;
}

/**
 * The failure for a session nothing could be established about.
 *
 * Deliberately not folded into {@link cloudSessionUnavailableError}: "start a session" is the wrong
 * instruction for a machine whose EAS CLI could not be asked, and following it would start a second
 * billed session next to one that may well be running. This is the `unknown` of the probe, which is
 * the same distinction `DeviceProbe.toolError` draws for `adb` (F49) — a tool that did not answer
 * has said nothing about the world.
 */
export async function cloudSessionUnknownErrorAsync(
  projectRoot: string,
  probe: Extract<CloudSessionProbe, { state: 'unknown' }>
): Promise<CommandError> {
  // @ref llp/0027-everything-on-eas.rfc.md §What EAS said
  const blocker = probe.failure && (await findEasBlockerAsync(projectRoot, probe.failure));
  const error = new CommandError(
    'CLOUD_SIMULATOR_SESSION_UNKNOWN',
    [
      'Whether this project has a running EAS Simulator session could not be established, so nothing was opened on one.',
      `Why: ${probe.reason.replace(/\.$/, '')}. ${blocker ? `A check after that failure found that ${blocker.why} ` : ''}${
        probe.sessionId
          ? `${CLOUD_SESSION_ENV_FILE} names session ${probe.sessionId}, and whether that session is still up is exactly what could not be read — so this is not being reported as "no session", which would be an instruction to start a second billed one.`
          : 'What this project has running could not be listed, so "no session" would be a guess, and acting on it would start a second billed one next to any that is up.'
      }`,
      blocker
        ? `How: ${blocker.how}`
        : `How: run "${cloudSessionListCommand()}" to see what the CLI says, and check that the "eas" being run is the EAS CLI. Then run this command again, or open the URL elsewhere with "${PROGRAM_PREFIX} navigate <route> --print-url".`,
    ].join('\n')
  );
  error.suggestedCommand = cloudSessionListCommand();
  return blocker
    ? needsHumanErrorFrom(blocker.needsHuman, { code: error.code, message: error.message })
    : error;
}

/** "an iOS" or "an Android", for prose that names a session's platform. */
export function platformLabel(platform: CloudPlatform): string {
  return platform === 'ios' ? 'an iOS' : 'an Android';
}

/** The failure for a `--ios`/`--android` that names the platform the session is not. */
export function cloudPlatformMismatchError(
  wanted: CloudPlatform,
  session: CloudPlatform,
  sessionId: string | null
): CommandError {
  const error = new CommandError(
    'CLOUD_SIMULATOR_PLATFORM_MISMATCH',
    [
      `--${wanted} names a platform the cloud simulator session is not, so nothing was opened.`,
      `Why: an EAS Simulator session is created for one platform and keeps it for its whole life${sessionId ? ` — session ${sessionId} is ${session}` : ''}. There is no second device in it to switch to.`,
      `How: run this command with --${session} (or with no platform flag, which takes the session's own). A worktree drives one EAS session: "${PROGRAM_PREFIX} dev:stop --eas" ends ${sessionId ? `session ${sessionId}` : 'it'} and the dev server, then "${PROGRAM_PREFIX} dev --${wanted} --eas" starts ${platformLabel(wanted)} session.`,
    ].join('\n')
  );
  error.suggestedCommand = `${PROGRAM_PREFIX} navigate / --eas --${session}`;
  return error;
}

/**
 * The refusal of a `dev --<wanted> --eas` while this worktree has a live or queued session that is
 * not on `wanted`. `platform` is that session's platform, null when the service did not report it.
 */
// @ref llp/0035-one-device-per-worktree.rfc.md §One session per worktree
export function otherPlatformSessionError(
  platform: CloudPlatform | null,
  {
    wanted,
    sessionId,
    devServerRunning,
    drivable,
  }: {
    wanted: CloudPlatform;
    sessionId: string;
    devServerRunning: boolean;
    /** Whether the dotenv names this session. Every command that uses another session refuses. */
    drivable: boolean;
  }
): CommandError {
  const stop = `"${PROGRAM_PREFIX} dev:stop --eas" ends session ${sessionId} and the dev server; then "${PROGRAM_PREFIX} dev --${wanted} --eas --detach" starts ${platformLabel(wanted)} session.`;
  // Beside a running dev server `dev --eas --detach` only reports the server and opens nothing.
  const reuse =
    platform && drivable
      ? devServerRunning
        ? `"${PROGRAM_PREFIX} navigate / --eas --${platform}"`
        : `"${PROGRAM_PREFIX} dev --${platform} --eas --detach"`
      : null;
  const error = new CommandError(
    'CLOUD_SIMULATOR_PLATFORM_MISMATCH',
    [
      `--${wanted} names a platform this worktree's EAS Simulator session is not, so no session was started or opened.`,
      `Why: a worktree drives one EAS session, and session ${sessionId} ${platform ? `is ${platformLabel(platform)} session` : 'did not report its platform'}. "simulator:exec" drives only the session ${CLOUD_SESSION_ENV_FILE} names, so a second session would leave ${sessionId} undrivable while it bills.`,
      reuse ? `How: run ${reuse} to use session ${sessionId}. Or ${stop}` : `How: ${stop}`,
    ].join('\n')
  );
  error.suggestedCommand = `${PROGRAM_PREFIX} dev:stop --eas`;
  error.data = { sessionId, platform };
  return error;
}

/** The failure for a live session whose platform the service did not report. */
export function cloudPlatformUnknownError(sessionId: string | null): CommandError {
  const error = new CommandError(
    'CLOUD_SIMULATOR_PLATFORM_UNKNOWN',
    [
      `The running cloud simulator did not say which platform it is, so nothing was opened on it.`,
      `Why: the URL shape, the connect URL and the check for the app attaching afterwards all differ between iOS and Android, and ${sessionId ? `session ${sessionId}` : 'the session'} reported no platform for this command to read. Guessing one would open a link built for the other.`,
      `How: name it — run this command again with --ios or --android.`,
    ].join('\n')
  );
  error.suggestedCommand = `${PROGRAM_PREFIX} navigate / --eas --ios`;
  return error;
}

/**
 * The failure for a cloud run against a dev server no cloud simulator can reach.
 *
 * The one precondition that differs from every local backend, and the reason it is refused rather
 * than attempted: `exp://127.0.0.1:<port>` names the loopback of whatever resolves it, and on a
 * machine in EAS's datacenter that is a port nothing listens on — the same shape as the Android
 * emulator finding of llp/0005 §Cloud simulator, with no `adb reverse`
 * available to fix it. A LAN address is no better: the session is not on this network.
 */
export function cloudNeedsTunnelError(
  url: string,
  hostType: string | null,
  platform: 'ios' | 'android',
  { eas = false }: { eas?: boolean } = {}
): CommandError {
  // `dev --eas` tunnels the dev server itself.
  const restart = `${PROGRAM_PREFIX} dev --${platform} ${eas ? '--eas --detach' : '--detach --tunnel'}`;
  const error = new CommandError(
    'CLOUD_SIMULATOR_UNREACHABLE_DEV_SERVER',
    [
      `The dev server is only reachable from ${hostType === 'localhost' ? 'this machine' : 'this network'}, so a cloud simulator cannot load ${url} and nothing was opened.`,
      `Why: the URL carries a ${hostType ?? 'local'} host, and the simulator runs on EAS infrastructure — ${hostType === 'localhost' ? 'that host is the loopback of whatever resolves it, which there is a machine in a datacenter' : 'that address is on this network and the session is not'}. Opening it would land the app on an error screen with the device tool reporting success, which is the class of false green this command exists to remove.`,
      `How: restart the dev server with a tunnel — "${restart}" — and run this command again. A tunnel serves the same dev server from any network, which is the one address a cloud simulator can use.`,
    ].join('\n')
  );
  error.suggestedCommand = restart;
  return error;
}

/**
 * What to do about a device that another controller session holds.
 *
 * @ref llp/0005-runtime-loop-tools.rfc.md §Cloud simulator — live run S14. The general advice, "start
 * a new one if the session has ended", bills a second machine here and leaves this one held.
 */
function heldDeviceHow(session: string | null): string {
  return [
    session
      ? `The device is held by the session named ${JSON.stringify(session)}, so bind this verb to that session — the controller takes --session ${session} — or wait for whatever is holding it to let go.`
      : 'Another controller session holds the device, so wait for it to let go.',
    `Do not start a second session: that bills another machine and leaves this one held. "${cloudSessionListCommand()}" shows which sessions are up.`,
  ].join(' ');
}

/**
 * The failure for a device verb that ran and did not work.
 *
 * The controller's answer is reported as its own code, reason and message, in `error.data.controller`
 * too. It does not show where the failure was, except for `dispatched: "no"`: then the controller
 * says that the device got no command. Without an answer, the run did not reach the controller, so
 * the text of the run is quoted. Who is signed in is not in question: the listing that named the
 * session needed the account.
 *
 * `cause` is the failure in one line, for a caller that quotes it in a sentence of its own.
 */
export function cloudVerbFailedError(
  result: CloudVerbResult,
  { what, how }: { what: string; how: string }
): CommandError {
  if (result.spawnError) {
    return new CommandError(
      'CLOUD_SIMULATOR_TOOL_MISSING',
      [
        `Could not run "${result.command}", so ${what}`,
        `Why: ${result.spawnError}`,
        `How: ${EAS_RUNNER_RECOVERY}`,
      ].join('\n')
    );
  }

  const controller = controllerErrorOf(result);
  if (controller) {
    const error = new CommandError(
      'CLOUD_SIMULATOR_COMMAND_FAILED',
      [
        `"${result.command}" ${controller.dispatched === 'no' ? 'did not run on the cloud simulator' : 'failed'}, so ${what}`,
        `Why: the session's controller answered ${describeControllerError(controller)}.`,
        `How: ${controller.code === 'DEVICE_IN_USE' ? heldDeviceHow(controller.session) : how}`,
      ].join('\n')
    );
    error.data = { controller };
    // For a session that may have ended, and for a held device. The listing starts nothing.
    error.suggestedCommand = cloudSessionListCommand();
    error.cause = `the session's controller answered ${describeControllerError(controller)}`;
    return error;
  }

  const wrapperCrash = looksLikeWrapperCrash({ tool: 'eas', ...result });
  const detail = wrapperCrash
    ? runnerCrashDetail({ tool: 'eas', exitCode: result.exitCode }, result.command)
    : `\nWhat the tool printed:\n${(result.stderr.trim() || result.stdout.trim() || 'nothing').trim()}`;

  const error = new CommandError(
    'CLOUD_SIMULATOR_COMMAND_FAILED',
    [
      `"${result.command}" exited ${result.exitCode ?? 'on a signal'}, so ${what}`,
      `Why: the EAS Simulator commands are experimental, so a verb or a flag this CLI sends may not be the one the installed eas-cli has. ${
        wrapperCrash
          ? 'What ran under that name did not behave like the EAS CLI at all, which is the first thing to check.'
          : 'The output below is what it said.'
      }`,
      `How: ${how} Check the syntax the installed CLI has with "${checkBinaryCommand(result.binPath ?? 'eas', ['simulator:exec', '--help'])}".`,
      detail,
    ].join('\n')
  );
  error.cause = easFailureReason(result, result.command);
  return error;
}

/**
 * What a failed verb said, as one line: the error of the controller, or all that the run printed.
 * Empty when it printed nothing.
 */
export function quoteCloudVerb(result: CloudVerbResult): string {
  const controller = controllerErrorOf(result);
  if (controller) return describeControllerError(controller);
  const said = readEasFailure(result);
  return said.kind === 'text' ? said.text : said.kind === 'runner-only' ? said.runnerLine : '';
}

/**
 * The failure for an act the cloud backend has no verb for.
 *
 * Kept for the acts that genuinely have none, and no longer used for `runtime:stop`: reading the
 * controller found `close <appId>`, which ends the named app and leaves the device up (llp/0005
 * §Cloud simulator). The distinction this text was protecting is real and
 * is now a **flag** — `close --shutdown` would stop the billed machine, and this CLI never passes
 * it — rather than a missing verb.
 */
export function cloudVerbNotSupportedError(action: string): CommandError {
  const error = new CommandError(
    'CLOUD_SIMULATOR_UNSUPPORTED',
    [
      `${action} is not something this CLI can do on a cloud simulator, so nothing ran.`,
      `Why: the controller that drives an EAS Simulator session has no verb for it. "eas simulator:stop" ends the whole session — the remote machine and everything on it — which is a larger act than the one asked for here, and doing it under this name would report a session teardown as the act that was requested.`,
      `How: to put the app back into a known state, open a route on it again with "${PROGRAM_PREFIX} navigate / --eas". To end the session itself, and its billing, run "${PROGRAM_PREFIX} dev:stop --eas".`,
    ].join('\n')
  );
  error.suggestedCommand = `${PROGRAM_PREFIX} dev:stop --eas`;
  return error;
}
