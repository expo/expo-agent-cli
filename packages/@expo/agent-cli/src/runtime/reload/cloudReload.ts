// @ref llp/0005-runtime-loop-tools.rfc.md §Cloud simulator
// @ref llp/0021-honest-reports.rfc.md §The rules
// Reloading the app on an EAS Simulator session, which is a different act from reloading it here.
//
// **The premise this replaces.** `runtime:reload --eas` shipped believing the cloud changed only
// the fallback: "the dev-server broadcast reaches a cloud session already — a cloud session has to
// reach that dev server through a tunnel to be running the bundle at all". Live, the tunnel carried
// the **bundle** and not the client command socket. The broadcast reached nobody, the fallback
// force-stopped the app with `close`, and the relaunch was refused — leaving a billed session with
// nothing running on it and the controller's own session ended
// [observed — live run S12, 2026-08-26; hit again, 2026-08-27, with "1 app connected"
// on screen].
//
// **What it does instead.** Two controller verbs, both of them the controller's own answer to this
// exact question:
//
//     eas simulator:exec npx agent-device@latest open <app-id> --platform ios --relaunch
//     eas simulator:exec npx agent-device@latest open <url>      --platform ios
//
// `--relaunch` "terminate[s] the app process before launching it", so the force-stop and the
// restart are one call and nothing has to `close` first — `close` is what ends the controller's
// session [observed — `agent-device help open`, 0.20.10; and the controller's own React Native guide
// says "Do not use agent-device reload. Use open --relaunch for native startup reset."].
//
// **Why two verbs and not the shell-plus-link form.** `open <app-id> <url> --relaunch` is documented
// and it killed the app: Expo Go cold-launched with a dev-server URL died on its own updates
// database, `UNIQUE constraint failed: updates.scope_key, updates.commit_time`, on screen, twice out
// of two [observed — 2026-08-27, live cloud session]. Restarting the shell with no URL and then
// deep-linking the route into it is the sequence that loaded the project, with a fresh `Bundled`
// line on the dev server and the app's debugger target back. Neither verb hands the link to the
// system while nothing is running, so the "Open in 'Expo Go'?" dialog (S10) does not appear.
//
// **The URL is the load link of `navigate`** (`src/navigate/openRoute.ts`), and each check that can
// refuse it runs **before** anything is asked of the device. A run that stops the app and only then
// finds that the URL is unusable strands the app, which is the other half of the S12 fix.

import {
  openUrlOnCloudSimulatorAsync,
  readControllerError,
  type CloudPlatform,
  type CloudRunResult,
} from '../../device/cloudSimulator';
import { readHeldSessionName } from '../../device/cloudErrors';
import { type NavigateDevice } from '../../navigate/device';
import { prepareAppLoadAsync, type SentLink } from '../../navigate/openRoute';
import { easFailureReason, readEasFailure } from '../../utils/easFailure';
import { readConfiguredAppId, resolveAppId } from '../appId';
import { openOptionsOf, type RelaunchResult } from './deviceReload';
import { debugEvent } from './events';
import type { ReloadOptions } from './resolveOptions';

/**
 * Reload the app on this project's cloud simulator session, by relaunching it on the served bundle.
 *
 * @throws {CommandError} `CLOUD_SIMULATOR_UNREACHABLE_DEV_SERVER` for a dev server the session
 * cannot reach, `DEEP_LINK_UNRESOLVED` for a project with no resolvable URL, and the refusal of a
 * project with no session to drive — all of them **before** the app is touched, so a refusal never
 * leaves it closed.
 */
export async function reloadOnCloudSimulatorAsync(
  projectRoot: string,
  options: ReloadOptions,
  {
    devServerUrl,
    targetAppIds,
    session,
  }: { devServerUrl: string; targetAppIds: string[]; session?: NavigateDevice }
): Promise<RelaunchResult> {
  const load = await prepareAppLoadAsync(projectRoot, {
    ...openOptionsOf(options, devServerUrl, session ?? null),
    route: options.route,
  });
  const { device } = load;

  // @see ../appId — the same rule the local device method applies: the dev server outranks the app
  // config, because the config says what a build of this project would be called and the dev server
  // says what is running. The targets come from the probe the caller already made.
  const appId = resolveAppId({
    platform: device.platform,
    appIdOverride: options.appId,
    targetAppIds,
    configured: readConfiguredAppId(projectRoot, device.platform),
  }).appId;

  // Step one: restart the app, **with no URL on the launch**.
  //
  // The URL is deliberately not part of this verb, and that is a live finding rather than a
  // preference. `open host.exp.Exponent exp://<host>/--/? --relaunch` cold-launched Expo Go with
  // the dev-server URL and Expo Go died on its own updates database every time:
  // `SQLiteGetResultsError: (code: 19; extendedCode: 2067; message: UNIQUE constraint failed:
  // updates.scope_key, updates.commit_time)`, on the screen, with the app unusable
  // [observed — 2026-08-27, twice, session `01a04378-bf7f-74d3-b9c9-7603b2ff27d3`, SDK 57 Expo Go
  // on an iOS cloud simulator]. Restarting the shell first and *then* sending the link is the
  // sequence that loaded the project, and llp/0010 §Upstream asks records the Expo Go bug.
  const relaunch = async (): Promise<CloudRunResult> =>
    await openUrlOnCloudSimulatorAsync({
      projectRoot,
      sessionId: device.deviceId,
      // The app id **as** the thing being opened: this verb starts the shell and nothing else.
      url: appId,
      platform: device.platform as CloudPlatform,
      relaunch: true,
      session: device.controllerSession,
    });

  let restarted = await relaunch();
  debugEvent('cloud_relaunch', { exitCode: restarted.exitCode, url: load.url, appId });

  // @ref llp/0005 §Cloud simulator — S14. The one controller refusal whose remedy is in its own
  // message: it names the session holding the device, and binding this verb to that session is the
  // fix. Once, and never a second session: another session bills another machine.
  const held = controllerErrorOf(restarted);
  if (held?.code === 'DEVICE_IN_USE') {
    // Each later verb of this run needs the name too, so the device keeps it.
    device.controllerSession = readHeldSessionName(held.message) ?? undefined;
    if (device.controllerSession != null) {
      restarted = await relaunch();
      debugEvent('cloud_relaunch_bound', {
        session: device.controllerSession,
        exitCode: restarted.exitCode,
      });
    }
  }

  if (restarted.spawnError || restarted.exitCode !== 0) {
    return {
      attempt: {
        method: 'device',
        ok: false,
        reason: refusalReason(restarted, 'the app was not restarted'),
        // Not known, and null is what llp/0006 keeps for a fact a run does not have: `--relaunch`
        // terminates before it launches, so a refusal says nothing about whether the app is still
        // on the screen. `explainReloadFailure` says that in words rather than guessing here.
        leftAppStopped: null,
      },
      device,
      url: null,
    };
  }

  // Step two: the link that names the dev server, into the app that is now running.
  let loaded: SentLink;
  try {
    loaded = await load.loadAsync();
  } catch (error: unknown) {
    const said = error instanceof Error ? error.message.split('\n') : [String(error)];
    return {
      attempt: {
        method: 'device',
        ok: false,
        reason: `the app was restarted and the device refused the link that loads this project, so ${appId} shows its own screen: ${said[1] ?? said[0]}`,
        leftAppStopped: null,
      },
      device,
      url: null,
    };
  }

  return {
    attempt: {
      method: 'device',
      ok: true,
      reason: `${restarted.command} restarted ${appId}, then ${loaded.command} opened ${loaded.url} on it`,
      leftAppStopped: null,
    },
    device,
    url: loaded.url,
  };
}

/** The controller's own refusal, when it is the controller that refused. */
function controllerErrorOf(result: CloudRunResult): { code: string; message: string } | null {
  return readControllerError(`${result.stderr}\n${result.stdout}`);
}

/**
 * Why the relaunch did not happen, in the words of whichever layer said no.
 *
 * The controller refusing and the bridge failing are different facts (llp/0005 §Cloud simulator), and a reason that flattened them would send a reader to
 * check a command that was already correct.
 */
function refusalReason(result: CloudRunResult, what: string): string {
  if (result.spawnError) {
    return `${what}: "${result.command}" could not be run (${result.spawnError})`;
  }
  const controller = controllerErrorOf(result);
  if (controller) {
    return `${what}: the session's controller answered ${controller.code} — "${controller.message}" — so the command reached the device and the device is what said no (${result.command})`;
  }
  const said = readEasFailure(result);
  if (said.kind === 'runner-only') {
    // simulator:exec relays an inner npx as well as the outer EAS runner. Only an explicit install
    // notice names the package; a generic runner line cannot establish that EAS never started.
    const packages = [
      ...`${result.stderr}\n${result.stdout}`.matchAll(
        /^\s*npm warn exec The following packages? (?:was|were) not found and will be installed: (.+)$/gm
      ),
    ].map((match) => match[1]!.trim());
    const isEas = (spec: string) => /^eas-cli(?:@\S+)?$/.test(spec);
    const innerPackage = packages.find((spec) => !isEas(spec));
    if (innerPackage || packages.length === 0) {
      const detail = innerPackage
        ? `the package runner printed only installation output for "${innerPackage}"`
        : `the package runner printed only "${said.runnerLine}"; the output does not identify which package was being installed`;
      return `${what}: "${result.command}" exited ${result.exitCode ?? 'on a signal'}: ${detail} — run this command again to retry; if it keeps failing, check the runner's output and access to the package registry`;
    }
  }
  return `${what}: ${easFailureReason(result, result.command)}`;
}
