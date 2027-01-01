// @ref llp/0035-one-device-per-worktree.rfc.md §Session start
import { randomBytes } from 'crypto';

import { cloudStopCommand } from '../deviceBinding/cleanup';
import {
  parseSessionListJson,
  sessionPhase,
  type CloudSessionInfo,
} from '../device/cloudSessionList';
import { AGENT_DEVICE_VERSION } from '../device/cloudSimulator';
import type { NativePlatform } from '../plan/types';
import { easCliArgs, easCliLabel, type EasCli } from '../utils/easCli';
import { easFailureReason } from '../utils/easFailure';
import { shellLine } from '../utils/shellLine';
import { spawnCaptureAsync } from '../utils/spawnCapture';

/** The limit of the EAS CLI is the same [eas-cli 28.5.0], but leaves out the time in the queue. */
export const EAS_SESSION_START_TIMEOUT_MS = 15 * 60_000;

export function buildSessionStartArgs({
  platform,
  app,
  openUrl,
  name,
}: {
  platform: NativePlatform;
  app: { expoGo: true } | { expoGo: false; buildId: string };
  openUrl: string;
  name: string;
}): string[] {
  return [
    // Not `simulator:start`: only `simulator` takes `--expo-go`.
    'simulator',
    '--platform',
    platform,
    '--type',
    'agent-device',
    // The session and the verbs of `simulator:exec` run one version of the controller.
    '--package-version',
    AGENT_DEVICE_VERSION,
    ...(app.expoGo ? ['--expo-go'] : ['--build-id', app.buildId]),
    '--open-url',
    openUrl,
    '--non-interactive',
    '--name',
    name,
    '--max-idle-time-minutes',
    '30',
  ];
}

/** Asks EAS for the session with this name, in any status. */
export function buildSessionByNameArgs(name: string): string[] {
  return ['simulator:list', '--name', name, '--json', '--non-interactive'];
}

/** How long the run asks which session its start created: the session bills, and its id stops it. */
const LOOKUP_WINDOW_MS = 60_000;
/** A package runner on a busy machine can need more than the 20 s of each other listing. */
const LOOKUP_TIMEOUT_MS = 60_000;
const LOOKUP_PAUSE_MS = 5_000;

/** The name of a start, and whether its command failed. */
export interface NamedStart {
  name: string;
  failed: boolean;
}

/** The session that the start created. `unknown`: EAS did not say, so a session can be up. */
export async function findStartedSessionAsync(
  projectRoot: string,
  easCli: EasCli,
  { name, failed }: NamedStart
): Promise<CloudSessionInfo | 'none' | 'unknown'> {
  const args = easCliArgs(easCli, buildSessionByNameArgs(name));
  const result = await spawnCaptureAsync(easCli.command, args, {
    cwd: projectRoot,
    timeoutMs: LOOKUP_TIMEOUT_MS,
  });
  const sessions = result.exitCode === 0 ? parseSessionListJson(result.stdout) : null;
  // `--name` also matches the start of a longer name.
  const created = sessions?.find((session) => session.name === name);
  // A start that worked created a session, so an empty list is no answer then.
  return created ?? (sessions && failed ? 'none' : 'unknown');
}

/** What a start left. Each state but `none` can bill until something stops the session. */
export type SessionStartResult =
  | { state: 'ready'; session: CloudSessionInfo }
  /** The start failed, and its session is up. */
  | { state: 'left-up'; session: CloudSessionInfo; reason: string }
  /** EAS did not say which session has the name of this start. */
  | { state: 'unnamed'; start: NamedStart; reason: string }
  | { state: 'none'; reason: string };

/** Starts a session, and asks EAS which session the start created. */
export async function startEasSessionAsync(
  projectRoot: string,
  easCli: EasCli,
  {
    label,
    ...what
  }: Omit<Parameters<typeof buildSessionStartArgs>[0], 'name'> & {
    /** What a person reads in the list of sessions on expo.dev. */
    label: string;
  }
): Promise<SessionStartResult> {
  // No other start has this name, so the session list says which session this start created.
  const name = `${label.trim()} ${randomBytes(4).toString('hex')}`;
  const args = buildSessionStartArgs({ ...what, name });
  const result = await spawnCaptureAsync(easCli.command, easCliArgs(easCli, args), {
    cwd: projectRoot,
    timeoutMs: EAS_SESSION_START_TIMEOUT_MS,
  });
  const command = `${easCliLabel(easCli)} ${shellLine(args)}`;
  if (result.spawnError) {
    return { state: 'none', reason: `"${command}" could not be run (${result.spawnError})` };
  }
  const failure = result.exitCode === 0 ? null : easFailureReason(result, command);

  const start = { name, failed: failure !== null };
  const deadline = Date.now() + LOOKUP_WINDOW_MS;
  for (;;) {
    const created = await findStartedSessionAsync(projectRoot, easCli, start);
    // Only a failed start has this answer.
    if (created === 'none') return { state: 'none', reason: failure! };
    if (created !== 'unknown') {
      if (!isLiveSession(created)) {
        const ended = `EAS session ${created.id} ended before it was recorded; nothing is bound`;
        return { state: 'none', reason: failure ?? ended };
      }
      if (!failure) return { state: 'ready', session: created };
      const note = `session ${created.id} is still up and bills; "${cloudStopCommand(created.id)}" ends it`;
      return { state: 'left-up', session: created, reason: `${failure} — ${note}` };
    }
    if (Date.now() + LOOKUP_PAUSE_MS >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, LOOKUP_PAUSE_MS));
  }
  const why =
    failure ??
    'the session started, and EAS did not name it, so this run cannot open the app on it';
  // Not `dev:stop --eas`: nothing is bound, and a start that lost its connection wrote no dotenv.
  const list = `${easCliLabel(easCli)} ${shellLine(['simulator:list', '--name', name])}`;
  return {
    state: 'unnamed',
    start,
    reason: `${why} — the session of this start can be up, and then it bills: "${list}" shows it, and "${cloudStopCommand('<id>')}" stops it`,
  };
}

/** Whether the session bills: it is up, or on its way up. */
export function isLiveSession(session: CloudSessionInfo): boolean {
  return sessionPhase(session.status) !== null;
}
