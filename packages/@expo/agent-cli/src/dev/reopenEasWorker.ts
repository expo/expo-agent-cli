import { fork } from 'child_process';
import fs from 'fs';
import path from 'path';

import { withRegistryLockAsync } from '../deviceBinding/registry';
import { readDevServerLockAsync, type DevServerLockInfo } from '../devLock';
import { EXIT_OUTCOME_TIMEOUT } from '../exitCodes';
import * as Log from '../log';
import { rerunDevCommand } from '../plan/rerun';
import { PROGRAM_PREFIX } from '../programName';
import { CommandError, isNeedsHumanError, NeedsHumanError, type NeedsHuman } from '../utils/errors';
import { detachedEventLogEnv } from '../utils/eventLogEnv';
import { resolveDevServerReachAsync } from './advertisedUrl';
import { recordLastDevRequest } from './lastRequest';
import { detachedLogPath } from './logFile';
import { isProcessAlive } from './processLiveness';
import { reopenEasAsync } from './reopenEas';
import type { DevOptions } from './resolveOptions';

export const EAS_REOPEN_OWNER_ENV = '__EXPO_AGENT_CLI_EAS_REOPEN_OWNER';

type Reopen = Awaited<ReturnType<typeof reopenEasAsync>>;
type Reply =
  | { kind: 'result'; result: Reopen }
  | { kind: 'busy' }
  | {
      kind: 'error';
      code: string;
      message: string;
      exitCode?: number;
      suggestedCommand?: string;
      data?: Record<string, unknown>;
      needsHuman?: NeedsHuman;
    };

export async function runEasReopenWorkerAsync(
  projectRoot: string,
  options: DevOptions,
  owner: number
) {
  let reply: Reply;
  try {
    const result = await withEasReopenLockAsync(projectRoot, async () => {
      const lock = await readDevServerLockAsync(projectRoot);
      if (lock?.phase !== 'serving' || lock.pid !== owner) {
        throw new CommandError(
          'DEV_DETACH_DIED',
          'The dev server changed before the EAS app could reopen.'
        );
      }
      const reach = await resolveDevServerReachAsync(projectRoot);
      const opened = await reopenEasAsync(
        projectRoot,
        options,
        lock.url,
        reach.advertised?.hostType === 'tunnel' ? reach.advertised.url : null,
        () => isProcessAlive(owner)
      );
      if (opened) recordLastDevRequest(projectRoot, options, { easOpened: true });
      return opened;
    });
    reply = { kind: 'result', result };
  } catch (error) {
    if (isReopenBusy(error)) {
      reply = { kind: 'busy' };
    } else {
      const message = error instanceof Error ? error.message : String(error);
      Log.warn(message);
      reply =
        error instanceof CommandError
          ? {
              kind: 'error',
              code: error.code,
              message,
              exitCode: error.exitCode,
              suggestedCommand: error.suggestedCommand,
              data: error.data,
              needsHuman: isNeedsHumanError(error) ? error.needsHuman : undefined,
            }
          : { kind: 'error', code: 'DEVICE_UNAVAILABLE', message };
    }
  }
  if (process.connected && process.send) {
    await new Promise<void>((resolve) => process.send!(reply, () => resolve()));
    if (process.connected) process.disconnect?.();
  }
}

function reopenLogPath(projectRoot: string): string {
  return path.join(path.dirname(detachedLogPath(projectRoot)), 'eas-reopen.log');
}

/** Both clients must claim the worktree before probing or starting a replacement session. */
function withEasReopenLockAsync<T>(projectRoot: string, work: () => Promise<T>): Promise<T> {
  return withRegistryLockAsync(work, {
    directory: path.join(path.dirname(detachedLogPath(projectRoot)), 'eas-reopen'),
    tools: { isPidAlive: isProcessAlive },
    waitMs: 0,
  });
}

function isReopenBusy(error: unknown): boolean {
  return error instanceof CommandError && error.code === 'DEVICE_REGISTRY_LOCKED';
}

const REOPEN_IN_PROGRESS = 'An EAS app reopen is already in progress in this worktree.';

function reopenPending(
  options: DevOptions,
  lock: DevServerLockInfo,
  tunnelUrl: string,
  startedAt: number,
  reason: string
): CommandError {
  const error = new CommandError(
    'DEV_DETACH_SESSION_PENDING',
    `${reason} This request targets ${lock.url} (pid ${lock.pid}). Stop the run and its session with "${PROGRAM_PREFIX} dev:stop --eas".`
  );
  error.exitCode = EXIT_OUTCOME_TIMEOUT;
  error.suggestedCommand = rerunDevCommand(options.platform, options.callerArgv);
  error.data = {
    pid: lock.pid,
    url: lock.url,
    tunnelUrl,
    platform: options.platform,
    waitedMs: Date.now() - startedAt,
  };
  return error;
}

export async function reopenEasOnClientAsync(
  projectRoot: string,
  options: DevOptions,
  lock: DevServerLockInfo,
  tunnelUrl: string
): Promise<Reopen> {
  const startedAt = Date.now();
  try {
    return await withEasReopenLockAsync(projectRoot, () =>
      reopenEasAsync(projectRoot, options, lock.url, tunnelUrl, () => isProcessAlive(lock.pid))
    );
  } catch (error) {
    if (!isReopenBusy(error)) throw error;
    throw reopenPending(options, lock, tunnelUrl, startedAt, REOPEN_IN_PROGRESS);
  }
}

export async function waitForEasReopenAsync(
  projectRoot: string,
  options: DevOptions,
  lock: DevServerLockInfo,
  tunnelUrl: string,
  readyBy: number,
  bin: string
): Promise<Reopen> {
  const startedAt = Date.now();
  const logFile = reopenLogPath(projectRoot);
  const pending = (reason: string) => reopenPending(options, lock, tunnelUrl, startedAt, reason);
  if (startedAt >= readyBy) {
    throw pending('The readiness budget expired before an EAS app reopen could start.');
  }

  Log.progress(`Waiting for the EAS app reopen. Log: ${logFile}`);
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const fd = fs.openSync(logFile, 'a', 0o600);
  const child = (() => {
    try {
      return fork(bin, ['dev', ...options.callerArgv], {
        cwd: projectRoot,
        detached: true,
        execArgv: [],
        stdio: ['ignore', fd, fd, 'ipc'],
        env: {
          ...detachedEventLogEnv(process.env),
          __EXPO_AGENT_CLI_INTERNAL_INVOCATION: '1',
          [EAS_REOPEN_OWNER_ENV]: String(lock.pid),
        },
      });
    } finally {
      fs.closeSync(fd);
    }
  })();

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const reply = await new Promise<Reply>((resolve, reject) => {
      child.once('message', (message: Reply) => resolve(message));
      child.once('error', reject);
      child.once('exit', () =>
        reject(
          new CommandError('DEVICE_UNAVAILABLE', `The EAS reopen process exited. Read ${logFile}.`)
        )
      );
      timer = setTimeout(
        () => reject(pending(`The EAS app reopen has not finished. Read ${logFile}.`)),
        Math.max(0, readyBy - Date.now())
      );
    });
    if (reply.kind === 'busy') throw pending(REOPEN_IN_PROGRESS);
    if (reply.kind === 'error') {
      const { code, message, exitCode, suggestedCommand, data, needsHuman } = reply;
      const error = needsHuman
        ? new NeedsHumanError(code, message, needsHuman)
        : new CommandError(code, message);
      throw Object.assign(error, { exitCode, suggestedCommand, data });
    }
    return reply.result;
  } finally {
    clearTimeout(timer);
    // The background worker still owns any allocation. Drop only the client connection.
    if (child.connected) child.disconnect();
    child.unref();
  }
}
