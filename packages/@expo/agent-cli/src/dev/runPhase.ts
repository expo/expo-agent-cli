// @ref llp/0004-smart-start-and-project-state.rfc.md §Dev-server lock
// The refusal of a second `dev`, the plan's reason, follow-up and port row, `status` and
// `dev:stop --release` take their words from this table, so they agree. The detach report keeps
// its own words.

import type { DevRunInfo } from '../devLock';
import { PROGRAM_PREFIX } from '../programName';
import type { RebuildNeed } from '../plan/types';
import type { RunningDevServerPhase } from '../project/types';

/** `pid` is left out where the reader does not know it. `port` is null only for `planning`. */
export type RunAt = { port: number | null; pid?: number };

interface RunPhase {
  /** The clause that names the run, e.g. `This project's dev server is starting on port 8081`. */
  state(at: RunAt): string;
  /** What a second run would start: "the run stops instead of starting a second …". */
  second: 'one' | 'session';
  /** The plan's `Dev server:` row, after `port <n>`. */
  portState: string;
  /** The next command, or null for the smoke command on the caller's platform. */
  command: string | null;
  /** What {@link command} does, said after the state. */
  does: string;
  /** The `Why:` line of the refusal. */
  why(at: RunAt): string;
  /** The `How:` line of the refusal. */
  how(commands: { smoke: string; navigate: string }): string;
}

const pidOf = ({ pid }: RunAt) => (pid == null ? '' : ` (pid ${pid})`);
const stopAndRetry = `or stop it with "${PROGRAM_PREFIX} dev:stop" and run this command again.`;

export const RUN_PHASE: Record<
  Exclude<RunningDevServerPhase, 'serving'>,
  RunPhase & { command: string }
> & {
  serving: RunPhase & { command: null };
  /** No run stops on this phase: a second run waits. `status` and `dev:stop --release` name it. */
  planning: Pick<RunPhase, 'state' | 'does'> & { command: string };
} = {
  planning: {
    state: (at) =>
      `This project's dev run${pidOf(at)} is starting: it reads the project and gets its device ready`,
    command: `${PROGRAM_PREFIX} dev:logs`,
    does: `This shows a detached run; "${PROGRAM_PREFIX} dev:stop" stops it.`,
  },
  building: {
    state: (at) =>
      `This project's dev run${pidOf(at)} is building before it serves on port ${at.port}`,
    second: 'one',
    portState: ', building before it serves',
    command: `${PROGRAM_PREFIX} dev:logs`,
    does: `This shows the build; "${PROGRAM_PREFIX} dev:stop" stops it.`,
    why: () =>
      'one project has one dev run. Its lock says that it builds, and it starts its dev server when the build ends.',
    how: () =>
      `wait for it ("${PROGRAM_PREFIX} dev:logs" shows the build, "${PROGRAM_PREFIX} status" says when it serves), ${stopAndRetry}`,
  },
  serving: {
    state: (at) => `This project's dev server is already running on port ${at.port}${pidOf(at)}`,
    second: 'one',
    portState: ', already running',
    command: null,
    does: `This checks its bundle and its app; "${PROGRAM_PREFIX} dev:stop" stops it.`,
    why: () =>
      `one project has one dev server. A second one could not hold this project's lock, so "${PROGRAM_PREFIX} status" and "${PROGRAM_PREFIX} dev:stop" could not see it.`,
    how: ({ smoke, navigate }) =>
      `if you installed dependencies, added a platform-specific file, or changed the Metro config, stop the server with "${PROGRAM_PREFIX} dev:stop" and run this command again. Otherwise use the running server ("${smoke}" checks its bundle and its app, "${navigate}" opens a route).`,
  },
  starting: {
    state: (at) => `This project's dev server is starting on port ${at.port}${pidOf(at)}`,
    second: 'one',
    portState: ', still starting',
    command: `${PROGRAM_PREFIX} status`,
    does: `This says when it answers; "${PROGRAM_PREFIX} dev:stop" stops it.`,
    why: ({ port }) =>
      `its lock is published, and /status on port ${port} does not answer for this project yet: a Metro that is not up, or another project's Metro on that port, which this project's server moves off.`,
    how: () => `wait for it ("${PROGRAM_PREFIX} status" says when it answers), ${stopAndRetry}`,
  },
  finishing: {
    state: (at) => `This project's last dev run${pidOf(at)} is finishing its EAS session start`,
    second: 'session',
    portState: ', finishing its EAS session start',
    command: `${PROGRAM_PREFIX} dev:stop --eas`,
    does: 'This waits for that start and stops the session.',
    why: () =>
      'its dev server exited, and it binds the session its start returns to this worktree. A second run now would start a second session.',
    how: () =>
      `run "${PROGRAM_PREFIX} dev:stop --eas", which waits for that start and stops the session, then run this command again. Or wait until "${PROGRAM_PREFIX} status" shows no dev run.`,
  },
};

export type RunPhaseName = keyof typeof RUN_PHASE;

/** The row of a run whose dev server gives no answer for this project. */
export function unansweredPhase<P extends DevRunInfo['phase']>(
  phase: P
): Exclude<P, 'serving'> | 'starting' {
  return phase === 'serving' ? 'starting' : (phase as Exclude<P, 'serving'>);
}

export function restartCommand(devCommand: string, { eas = false } = {}): string {
  return `${PROGRAM_PREFIX} dev:stop${eas ? ' --eas' : ''} && ${devCommand}`;
}

/**
 * The `serving` row when the plan must build.
 *
 * @ref llp/0004-smart-start-and-project-state.rfc.md §A native change beside a running dev server
 */
export function rebuildRow(
  devCommand: string,
  { eas = false } = {}
): RunPhase & { command: string; restarts: true } {
  const command = restartCommand(devCommand, { eas });
  const session = eas ? ' and ends any EAS Simulator session for this project' : '';
  const smoke = eas ? '' : ' Until then the smoke gate reads the app that is on the device now.';
  return {
    ...RUN_PHASE.serving,
    restarts: true,
    command,
    does: `This stops the dev server${session}, then runs the plan, which builds the app. No build runs beside a dev server.`,
    why: () =>
      'no build matches the native side of this project, so the plan builds the app. One project has one dev server, and this command does not stop a server that runs.',
    how: () =>
      `run "${command}". It stops the dev server for every platform${session}, then builds the app.${smoke}`,
  };
}

/** The `serving` row when the plan installs a build that already matches the project. */
function installRow(
  devCommand: string,
  rebuild: 'stored' | 'missing'
): RunPhase & { command: string; restarts: true } {
  const command = restartCommand(devCommand);
  const build = rebuild === 'stored' ? 'the stored development build' : 'the development build';
  const because =
    rebuild === 'stored'
      ? 'a stored local development build matches the native fingerprint'
      : 'the development build is not installed on the device of this worktree';
  return {
    ...RUN_PHASE.serving,
    restarts: true,
    command,
    does: `This stops the dev server, then installs ${build} and starts a dev server for it.`,
    why: () => `${because}. The dev server must stop before dev installs it.`,
    how: () => `run "${command}". It stops the dev server and installs ${build}.`,
  };
}

function otherAppRow(devCommand: string): RunPhase & { command: string; restarts: true } {
  const command = restartCommand(devCommand);
  return {
    ...RUN_PHASE.serving,
    restarts: true,
    command,
    does: 'This stops the dev server, then starts one for the app that the plan opens.',
    why: () =>
      'a dev server opens Expo Go or a development build, and the running one opens the other app.',
    how: () =>
      `run "${command}". It stops the dev server for every platform, then starts one for the app that this run opens.`,
  };
}

/** The `serving` row when the app on the EAS session is older than the project. */
function staleSessionRow(devCommand: string): RunPhase & { command: string; restarts: true } {
  const command = restartCommand(devCommand, { eas: true });
  return {
    ...RUN_PHASE.serving,
    restarts: true,
    command,
    does: 'This stops the dev server and the EAS Simulator session, then starts both with an app that matches the project.',
    why: () =>
      'the EAS Simulator session keeps the app it started with, and this project now needs another one. A change to the app config, a native package or a package.json script can cause this, and so can a change between Expo Go and a development build.',
    how: () =>
      `run "${command}". It stops the dev server and ends the session, then starts a session with a matching app. When that app is a development build that EAS does not have yet, EAS builds it, which takes many minutes. To keep the session, undo the change and run this command again.`,
  };
}

export function runningRow(
  { phase, rebuild }: { phase: RunningDevServerPhase; rebuild: RebuildNeed },
  devCommand: string,
  { eas = false } = {}
): RunPhase & { restarts?: true } {
  if (phase !== 'serving' || rebuild === 'none') return RUN_PHASE[phase];
  if (eas && rebuild === 'proven') return staleSessionRow(devCommand);
  if (rebuild === 'other-app') return otherAppRow(devCommand);
  return rebuild === 'stored' || rebuild === 'missing'
    ? installRow(devCommand, rebuild)
    : rebuildRow(devCommand, { eas });
}
